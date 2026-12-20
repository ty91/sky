import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createClaudeAgentSdkSessionFactory } from '../dist/agents/backend/claude.js';
import { createPiSessionFactoryWithDeps } from '../dist/agents/backend/pi.js';
import { startBotRuntime } from '../dist/bot.js';
import {
  buildSegmentBootEnvelope,
  formatKstTurnClock,
  MAX_MEMORY_CHARS,
  MAX_WORKING_CHARS,
} from '../dist/conversation/context-envelope.js';
import { createHostEventBus } from '../dist/conversation/events.js';
import { createConversationManager } from '../dist/conversation/manager.js';
import { createConversationService } from '../dist/conversation/service.js';
import {
  buildFallbackHandoffSummary,
  DEFAULT_STEWARD_THRESHOLDS,
  evaluateSegmentRollover,
} from '../dist/conversation/steward.js';
import { openConversationStore } from '../dist/conversation/store.js';
import { createRuntimeController } from '../dist/runtime/controller.js';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';

function createTempEnv() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'sky-steward-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  mkdirSync(path.join(skyHome.workspaceDir, 'memory'), { recursive: true });
  return { rootDir, skyHome };
}

function createFakeQuery(run) {
  const iterator = run();
  return Object.assign(iterator, {
    interrupt: async () => {},
    close: () => {},
  });
}

function createFakeSessionFactory(onPrompt, options = {}) {
  let seq = 0;
  return Object.assign(
    async (config) => {
      seq += 1;
      const sessionId = `seg-session-${seq}`;
      const listeners = new Set();
      options.onSessionCreated?.({ sessionId, config });
      return {
        sessionId,
        systemPrompt: config.agent.systemPromptLoader
          ? config.agent.systemPromptLoader()
          : config.agent.systemPrompt,
        prompt: async (text) => {
          await onPrompt(
            text,
            (event) => {
              for (const listener of listeners) listener(event);
            },
            { sessionId, config },
          );
        },
        abort: async () => {
          await options.onAbort?.();
        },
        dispose: () => {},
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
    { backend: options.backend ?? 'claude-agent-sdk' },
  );
}

test('formatKstTurnClock formats Asia/Seoul timestamp with Korean weekday deterministically', () => {
  const sundayMorningUtc = Date.parse('2026-12-20T00:15:00Z');
  assert.equal(formatKstTurnClock(sundayMorningUtc), '[현재 시각: 2026-12-20 (일) 09:15 KST]');

  const mondayMidnightUtc = Date.parse('2026-12-20T15:00:00Z');
  assert.equal(formatKstTurnClock(mondayMidnightUtc), '[현재 시각: 2026-12-21 (월) 00:00 KST]');
});

test('Layer 0 systemPrompt and tool set remain byte-identical across turns and across Main + Side Chat', async () => {
  const { rootDir, skyHome } = createTempEnv();
  writeFileSync(path.join(skyHome.workspaceDir, 'SOUL.md'), 'SOUL_CONTENT', 'utf8');
  writeFileSync(path.join(skyHome.workspaceDir, 'AGENTS.md'), 'AGENTS_CONTENT', 'utf8');
  writeFileSync(path.join(skyHome.workspaceDir, 'USER.md'), 'USER_CONTENT', 'utf8');
  writeFileSync(path.join(skyHome.workspaceDir, 'MEMORY.md'), 'MEMORY_V1', 'utf8');
  writeFileSync(path.join(skyHome.workspaceDir, 'memory', '_working.md'), 'WORKING_V1', 'utf8');

  const capturedSessions = [];
  const runtimeController = createRuntimeController({ supervisionMode: 'foreground' });
  const scheduledJobStore = openScheduledJobStore(':memory:');
  const runtime = await startBotRuntime(
    {
      workspace: skyHome.workspaceDir,
      model: 'anthropic/claude-opus-4-7',
      agentBackend: 'claude-agent-sdk',
    },
    runtimeController,
    skyHome,
    scheduledJobStore,
    {
      createSession: createFakeSessionFactory(
        async (_text, emit) => {
          emit({ type: 'text_delta', delta: 'ok' });
          emit({ type: 'assistant_message', text: 'ok' });
          emit({ type: 'turn_end', text: 'ok' });
        },
        {
          onSessionCreated: ({ config }) => {
            const resolvedSystemPrompt = config.agent.systemPromptLoader
              ? config.agent.systemPromptLoader()
              : config.agent.systemPrompt;
            capturedSessions.push({
              conversationId: config.conversation.id,
              systemPrompt: resolvedSystemPrompt,
              tools: [...(config.agent.tools ?? [])],
            });
          },
        },
      ),
    },
  );

  try {
    const main = runtime.conversationService.getMainConversation();
    const t1 = runtime.conversationService.sendMessage({ conversationId: main.id, text: 'hello main 1' });
    await t1.done;

    writeFileSync(path.join(skyHome.workspaceDir, 'MEMORY.md'), 'MEMORY_V2_CHANGED', 'utf8');
    writeFileSync(path.join(skyHome.workspaceDir, 'memory', '_working.md'), 'WORKING_V2_CHANGED', 'utf8');

    const t2 = runtime.conversationService.sendMessage({ conversationId: main.id, text: 'hello main 2' });
    await t2.done;

    const side = runtime.conversationService.createSideChat({ title: 'Side Check' });
    const s1 = runtime.conversationService.sendMessage({ conversationId: side.id, text: 'hello side 1' });
    await s1.done;

    assert.equal(capturedSessions.length, 2);
    assert.equal(capturedSessions[0].systemPrompt, 'SOUL_CONTENT\n\nAGENTS_CONTENT\n\nUSER_CONTENT');
    assert.equal(capturedSessions[1].systemPrompt, capturedSessions[0].systemPrompt);
    assert.deepEqual(capturedSessions[1].tools, capturedSessions[0].tools);
    assert.ok(capturedSessions[0].tools.includes('list_conversations'));
    assert.ok(capturedSessions[0].tools.includes('list_segments'));
    assert.ok(capturedSessions[0].tools.includes('search_history'));
    assert.ok(capturedSessions[0].tools.includes('read_history_window'));
    assert.ok(runtime.segmentSteward);
  } finally {
    await runtime.close();
    scheduledJobStore.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Layer 1 boot envelope is injected only on turn 1, Layer 2 KST clock + pending deltas inject & consume cleanly', async () => {
  const { rootDir, skyHome } = createTempEnv();
  writeFileSync(path.join(skyHome.workspaceDir, 'MEMORY.md'), 'Long term preference: Korean polite tone', 'utf8');
  writeFileSync(path.join(skyHome.workspaceDir, 'memory', '_working.md'), 'Active project: Sky redesign', 'utf8');
  writeFileSync(path.join(skyHome.workspaceDir, 'memory', '_recent.md'), 'Legacy recent fallback', 'utf8');

  const store = openConversationStore(skyHome);
  const seenPrompts = [];
  let fakeNow = Date.parse('2026-12-20T01:30:00Z');

  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(async (text, emit) => {
      seenPrompts.push(text);
      emit({ type: 'text_delta', delta: '응답 완료' });
      emit({ type: 'assistant_message', text: '응답 완료' });
      emit({
        type: 'turn_end',
        text: '응답 완료',
        usage: {
          inputTokens: 1200,
          outputTokens: 300,
          cacheReadTokens: 8000,
          cacheWriteTokens: 400,
        },
      });
    }),
  });

  const service = createConversationService({
    store,
    conversationManager: manager,
    skyHome,
    workspace: skyHome.workspaceDir,
    backendName: 'claude-agent-sdk',
    now: () => fakeNow,
    agentConfigFactory: () => ({
      name: 'main',
      systemPrompt: 'layer0',
      model: 'anthropic/claude-opus-4-7',
      tools: ['Read'],
    }),
  });

  try {
    const main = service.getMainConversation();
    store.enqueueMainDelta({
      kind: 'side_chat_promoted',
      sourceId: 'side-1',
      summary: 'WS 스키마 확정됨',
      createdAt: fakeNow - 1000,
    });
    store.enqueueMainDelta({
      kind: 'task_completed',
      sourceId: 'task-9',
      summary: '빌드 성공',
      createdAt: fakeNow - 500,
    });

    const first = service.sendMessage({ conversationId: main.id, text: '오늘 일정 알려줘' });
    await first.done;

    assert.equal(seenPrompts.length, 1);
    assert.ok(seenPrompts[0].includes('<segment-boot>'));
    assert.ok(seenPrompts[0].includes('Long term preference: Korean polite tone'));
    assert.ok(seenPrompts[0].includes('Active project: Sky redesign'));
    assert.equal(seenPrompts[0].includes('Legacy recent fallback'), false);
    assert.ok(seenPrompts[0].includes('[현재 시각: 2026-12-20 (일) 10:30 KST]'));
    assert.ok(seenPrompts[0].includes('<context-delta>'));
    assert.ok(seenPrompts[0].includes('- [side_chat_promoted] WS 스키마 확정됨'));
    assert.ok(seenPrompts[0].includes('- [task_completed] 빌드 성공'));
    assert.ok(seenPrompts[0].endsWith('오늘 일정 알려줘'));

    assert.equal(store.listUnconsumedMainDeltas().length, 0);

    const dbMessages = service.listMessages(main.id).messages;
    assert.equal(dbMessages[0].role, 'user');
    assert.equal(dbMessages[0].content, '오늘 일정 알려줘');

    const segAfterTurn1 = service.getActiveSegment(main.id);
    assert.ok(segAfterTurn1);
    assert.equal(segAfterTurn1.turnCount, 1);
    assert.equal(segAfterTurn1.lastInputTokens, 9600);
    assert.equal(segAfterTurn1.lastCacheReadTokens, 8000);
    assert.equal(segAfterTurn1.lastCacheWriteTokens, 400);
    assert.equal(segAfterTurn1.lastTurnAt, fakeNow);

    fakeNow += 5 * 60 * 1000;
    const second = service.sendMessage({ conversationId: main.id, text: '후속 질문이야' });
    await second.done;

    assert.equal(seenPrompts.length, 2);
    assert.equal(seenPrompts[1].includes('<segment-boot>'), false);
    assert.equal(seenPrompts[1].includes('<context-delta>'), false);
    assert.ok(seenPrompts[1].includes('[현재 시각: 2026-12-20 (일) 10:35 KST]'));
    assert.ok(seenPrompts[1].endsWith('후속 질문이야'));

    const segAfterTurn2 = service.getActiveSegment(main.id);
    assert.equal(segAfterTurn2?.id, segAfterTurn1.id);
    assert.equal(segAfterTurn2?.turnCount, 2);
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('buildSegmentBootEnvelope falls back to memory/_recent.md when _working.md is missing and enforces char caps', () => {
  const { rootDir, skyHome } = createTempEnv();
  writeFileSync(path.join(skyHome.workspaceDir, 'MEMORY.md'), 'M'.repeat(MAX_MEMORY_CHARS + 500), 'utf8');
  writeFileSync(
    path.join(skyHome.workspaceDir, 'memory', '_recent.md'),
    'R'.repeat(MAX_WORKING_CHARS + 300),
    'utf8',
  );

  const store = openConversationStore(skyHome);
  try {
    const main = store.ensureMainConversation();
    const boot = buildSegmentBootEnvelope({
      conversation: main,
      workspace: skyHome.workspaceDir,
      store,
    });
    assert.ok(boot.includes('<segment-boot>'));
    assert.ok(boot.includes('[MEMORY.md]'));
    assert.ok(boot.includes('[memory/_recent.md]'));
    assert.equal(boot.includes('M'.repeat(MAX_MEMORY_CHARS + 1)), false);
    assert.equal(boot.includes('R'.repeat(MAX_WORKING_CHARS + 1)), false);
  } finally {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ClaudeAgentSdkSession extracts usage from SDK result and updates conversation_segments metrics', async () => {
  const { rootDir, skyHome } = createTempEnv();
  const store = openConversationStore(skyHome);
  const eventBus = createHostEventBus();
  const upsertedEvents = [];
  eventBus.subscribe((event) => {
    if (event.type === 'conversation_upserted') {
      upsertedEvents.push(event);
    }
  });

  const claudeFactory = createClaudeAgentSdkSessionFactory({
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token' },
    resolveClaudeCodeExecutable: () => undefined,
    tool: (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler }),
    createSdkMcpServer: (options) => ({ type: 'sdk', name: options.name, instance: {} }),
    query: (params) =>
      createFakeQuery(async function* () {
        const input = params.prompt[Symbol.asyncIterator]();
        await input.next();
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'claude-usage-sess-1',
          tools: [],
          mcp_servers: [],
        };
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'claude-usage-sess-1',
          is_error: false,
          result: 'usage checked',
          usage: {
            input_tokens: 1500,
            output_tokens: 250,
            cache_read_input_tokens: 12000,
            cache_creation_input_tokens: 3000,
          },
        };
        await input.next();
      }),
  });

  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: claudeFactory,
  });

  const service = createConversationService({
    store,
    conversationManager: manager,
    eventBus,
    skyHome,
    workspace: skyHome.workspaceDir,
    backendName: 'claude-agent-sdk',
    agentConfigFactory: () => ({
      name: 'main',
      systemPrompt: 'layer0',
      model: 'anthropic/claude-opus-4-7',
      tools: ['Read'],
    }),
  });

  try {
    const main = service.getMainConversation();
    const sent = service.sendMessage({ conversationId: main.id, text: 'check usage' });
    const turnResult = await sent.done;
    assert.equal(turnResult.kind, 'ok');
    assert.deepEqual(turnResult.usage, {
      inputTokens: 1500,
      outputTokens: 250,
      cacheReadTokens: 12000,
      cacheWriteTokens: 3000,
    });

    const segment = service.getActiveSegment(main.id);
    assert.ok(segment);
    assert.equal(segment.sessionId, 'claude-usage-sess-1');
    assert.equal(segment.turnCount, 1);
    assert.equal(segment.lastInputTokens, 16500);
    assert.equal(segment.lastCacheReadTokens, 12000);
    assert.equal(segment.lastCacheWriteTokens, 3000);
    assert.ok(upsertedEvents.length >= 2);
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Pi session factory extracts usage from last assistant message in agent_end when present', async () => {
  const listeners = new Set();
  const piFactory = createPiSessionFactoryWithDeps({
    getAgentDir: () => '/tmp/pi-agent',
    ModelRuntime: {
      create: async () => ({
        getModel: () => ({ id: 'claude-opus-4-7' }),
      }),
    },
    DefaultResourceLoader: class {
      async reload() {}
    },
    SessionManager: {
      create: () => ({}),
      open: () => ({}),
    },
    createAgentSession: async () => ({
      session: {
        sessionId: 'pi-usage-1',
        sessionFile: '/tmp/pi-usage-1.jsonl',
        prompt: async () => {
          for (const listener of listeners) {
            listener({
              type: 'agent_end',
              messages: [
                { role: 'user', content: [{ type: 'text', text: 'hi' }] },
                {
                  role: 'assistant',
                  content: [{ type: 'text', text: 'hello from pi' }],
                  usage: {
                    input: 400,
                    output: 80,
                    cacheRead: 2500,
                    cacheWrite: 100,
                  },
                },
              ],
            });
          }
        },
        abort: async () => {},
        dispose: () => {},
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    }),
  });

  const session = await piFactory({
    conversation: { id: 'conv-pi', links: [] },
    agent: { name: 'main', systemPrompt: 'sys', model: 'anthropic/claude-opus-4-7' },
    cwd: '/tmp',
  });
  const events = [];
  session.subscribe((event) => events.push(event));
  await session.prompt('hi');

  assert.deepEqual(events, [
    {
      type: 'turn_end',
      text: 'hello from pi',
      usage: {
        inputTokens: 400,
        outputTokens: 80,
        cacheReadTokens: 2500,
        cacheWriteTokens: 100,
      },
    },
  ]);
});

test('evaluateSegmentRollover detects all 4 automatic triggers and ignores non-eligible segments', () => {
  const baseTime = Date.parse('2026-12-20T14:45:00Z');
  const baseSegment = {
    id: 'seg-1',
    conversationId: 'main-1',
    segmentIndex: 1,
    backend: 'claude-agent-sdk',
    sessionId: 'sess-1',
    model: 'anthropic/claude-opus-4-7',
    status: 'active',
    startSeq: 1,
    endSeq: 10,
    turnCount: 3,
    lastInputTokens: 5_000,
    lastCacheReadTokens: 4_000,
    lastCacheWriteTokens: 0,
    lastTurnAt: baseTime,
    createdAt: baseTime - 60_000,
  };

  assert.equal(
    evaluateSegmentRollover(
      { ...baseSegment, lastInputTokens: DEFAULT_STEWARD_THRESHOLDS.hardCapTokens },
      baseTime + DEFAULT_STEWARD_THRESHOLDS.hardCapQuietMs - 1,
    ),
    null,
  );
  assert.equal(
    evaluateSegmentRollover(
      { ...baseSegment, lastInputTokens: DEFAULT_STEWARD_THRESHOLDS.hardCapTokens },
      baseTime + DEFAULT_STEWARD_THRESHOLDS.hardCapQuietMs,
    ),
    'token_hard_cap',
  );
  assert.equal(
    evaluateSegmentRollover(
      { ...baseSegment, lastInputTokens: DEFAULT_STEWARD_THRESHOLDS.emergencyCapTokens },
      baseTime + 1_000,
    ),
    'token_hard_cap',
  );

  assert.equal(
    evaluateSegmentRollover(
      { ...baseSegment, lastInputTokens: DEFAULT_STEWARD_THRESHOLDS.idleTokenThreshold },
      baseTime + DEFAULT_STEWARD_THRESHOLDS.idleMs - 1,
    ),
    null,
  );
  assert.equal(
    evaluateSegmentRollover(
      { ...baseSegment, lastInputTokens: DEFAULT_STEWARD_THRESHOLDS.idleTokenThreshold },
      baseTime + DEFAULT_STEWARD_THRESHOLDS.idleMs,
    ),
    'idle_token_threshold',
  );

  assert.equal(
    evaluateSegmentRollover(
      { ...baseSegment, turnCount: DEFAULT_STEWARD_THRESHOLDS.idleTurnThreshold },
      baseTime + DEFAULT_STEWARD_THRESHOLDS.idleMs,
    ),
    'idle_turn_threshold',
  );

  const kst2345 = Date.parse('2026-12-20T14:45:00Z');
  const kst0005NextDay = Date.parse('2026-12-20T15:05:00Z');
  const kst0020NextDay = Date.parse('2026-12-20T15:20:00Z');
  assert.equal(
    evaluateSegmentRollover({ ...baseSegment, lastTurnAt: kst2345 }, kst0005NextDay),
    null,
  );
  assert.equal(
    evaluateSegmentRollover({ ...baseSegment, lastTurnAt: kst2345 }, kst0020NextDay),
    'idle_day_boundary',
  );

  assert.equal(
    evaluateSegmentRollover(
      { ...baseSegment, status: 'rolled_over', lastInputTokens: 100_000 },
      baseTime + 60 * 60 * 1000,
    ),
    null,
  );
});

test('segmentSteward skips rollover while active turn runs, rolls over when idle, and injects handoff + last 4 messages on next segment turn 1', async () => {
  const { rootDir, skyHome } = createTempEnv();
  writeFileSync(path.join(skyHome.workspaceDir, 'MEMORY.md'), 'Core memory facts', 'utf8');

  const store = openConversationStore(skyHome);
  const seenPrompts = [];
  const seenSessionIds = [];
  let fakeNow = Date.parse('2026-12-20T05:00:00Z');
  let holdTurn = false;
  let releaseTurn;

  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(async (text, emit, { sessionId }) => {
      seenPrompts.push(text);
      seenSessionIds.push(sessionId);
      if (holdTurn) {
        await new Promise((resolve) => {
          releaseTurn = resolve;
        });
      }
      const userLine = text.split('\n\n').at(-1) ?? '';
      emit({ type: 'text_delta', delta: `reply:${userLine}` });
      emit({ type: 'assistant_message', text: `reply:${userLine}` });
      emit({
        type: 'turn_end',
        text: `reply:${userLine}`,
        usage: {
          inputTokens: 10_000,
          outputTokens: 500,
          cacheReadTokens: 75_000,
          cacheWriteTokens: 0,
        },
      });
    }),
  });

  const service = createConversationService({
    store,
    conversationManager: manager,
    skyHome,
    workspace: skyHome.workspaceDir,
    backendName: 'claude-agent-sdk',
    now: () => fakeNow,
    onBeforeSegmentRollover: async (context) =>
      `Handoff (${context.reason}): discussed ${context.messages.length} messages`,
    agentConfigFactory: () => ({
      name: 'main',
      systemPrompt: 'layer0',
      model: 'anthropic/claude-opus-4-7',
      tools: ['Read'],
    }),
  });

  try {
    const main = service.getMainConversation();
    for (let i = 1; i <= 3; i += 1) {
      fakeNow += 60_000;
      const sent = service.sendMessage({ conversationId: main.id, text: `msg-${i}` });
      await sent.done;
    }

    holdTurn = true;
    fakeNow += 60_000;
    const held = service.sendMessage({ conversationId: main.id, text: 'msg-4' });
    while (seenPrompts.length < 4) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const skippedWhileActive = await service.segmentSteward.checkAndRolloverMain(
      fakeNow + DEFAULT_STEWARD_THRESHOLDS.hardCapQuietMs,
    );
    assert.equal(skippedWhileActive.rolledOver, false);

    holdTurn = false;
    releaseTurn?.();
    await held.done;

    const skippedDuringQuietGrace = await service.segmentSteward.checkAndRolloverMain(
      fakeNow + 10_000,
    );
    assert.equal(skippedDuringQuietGrace.rolledOver, false);

    const rolled = await service.segmentSteward.checkAndRolloverMain(
      fakeNow + DEFAULT_STEWARD_THRESHOLDS.hardCapQuietMs,
    );
    assert.equal(rolled.rolledOver, true);
    assert.equal(rolled.reason, 'token_hard_cap');
    assert.ok(rolled.handoffSummary?.includes('Handoff (token_hard_cap)'));
    assert.equal(service.getActiveSegment(main.id), undefined);

    const historySegments = service.listSegments(main.id);
    assert.equal(historySegments.length, 1);
    assert.equal(historySegments[0].status, 'rolled_over');
    assert.equal(historySegments[0].handoffSummary, rolled.handoffSummary);

    fakeNow += 60_000;
    const nextSegTurn1 = service.sendMessage({ conversationId: main.id, text: 'fresh-segment-1' });
    await nextSegTurn1.done;

    const bootPrompt = seenPrompts[seenPrompts.length - 1];
    assert.ok(bootPrompt.includes('<segment-boot>'));
    assert.ok(bootPrompt.includes('[Previous Segment Handoff]'));
    assert.ok(bootPrompt.includes('Handoff (token_hard_cap)'));
    assert.ok(bootPrompt.includes('[Recent Messages]'));
    assert.ok(bootPrompt.includes('msg-3'));
    assert.ok(bootPrompt.includes('reply:msg-3'));
    assert.ok(bootPrompt.includes('msg-4'));
    assert.ok(bootPrompt.includes('reply:msg-4'));
    assert.equal(bootPrompt.includes('msg-1'), false);
    assert.equal(bootPrompt.includes('msg-2'), false);
    assert.notEqual(seenSessionIds[seenSessionIds.length - 1], seenSessionIds[0]);

    const newActiveSeg = service.getActiveSegment(main.id);
    assert.ok(newActiveSeg);
    assert.equal(newActiveSeg.segmentIndex, 2);
    assert.equal(newActiveSeg.turnCount, 1);

    fakeNow += 60_000;
    const nextSegTurn2 = service.sendMessage({ conversationId: main.id, text: 'fresh-segment-2' });
    await nextSegTurn2.done;

    const turn2Prompt = seenPrompts[seenPrompts.length - 1];
    assert.equal(turn2Prompt.includes('<segment-boot>'), false);
    assert.ok(turn2Prompt.endsWith('fresh-segment-2'));
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('buildFallbackHandoffSummary summarizes segment messages deterministically within maxChars', () => {
  const summary = buildFallbackHandoffSummary(
    [
      {
        seq: 1,
        id: 'm1',
        conversationId: 'c1',
        role: 'user',
        status: 'completed',
        content: '배포 일정 확인해줘',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        seq: 2,
        id: 'm2',
        conversationId: 'c1',
        role: 'assistant',
        status: 'completed',
        content: '내일 오전 10시에 배포 예정입니다.',
        createdAt: 2,
        updatedAt: 2,
      },
    ],
    200,
  );
  assert.ok(summary.includes('- User: 배포 일정 확인해줘'));
  assert.ok(summary.includes('- Assistant: 내일 오전 10시에 배포 예정입니다.'));
  assert.ok(summary.length <= 200);
});

test('Side Chat boot envelope includes MEMORY.md and parent message context, omits Main _working.md and handoff', async () => {
  const { rootDir, skyHome } = createTempEnv();
  writeFileSync(path.join(skyHome.workspaceDir, 'MEMORY.md'), 'Shared user memory', 'utf8');
  writeFileSync(path.join(skyHome.workspaceDir, 'memory', '_working.md'), 'SECRET_MAIN_WORKING', 'utf8');

  const store = openConversationStore(skyHome);
  const seenPrompts = [];

  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(async (text, emit) => {
      seenPrompts.push(text);
      emit({ type: 'text_delta', delta: 'side ok' });
      emit({ type: 'assistant_message', text: 'side ok' });
      emit({ type: 'turn_end', text: 'side ok' });
    }),
  });

  const service = createConversationService({
    store,
    conversationManager: manager,
    skyHome,
    workspace: skyHome.workspaceDir,
    backendName: 'claude-agent-sdk',
    agentConfigFactory: () => ({
      name: 'main',
      systemPrompt: 'layer0',
      model: 'anthropic/claude-opus-4-7',
      tools: ['Read'],
    }),
  });

  try {
    const main = service.getMainConversation();
    store.appendMessage({ conversationId: main.id, role: 'user', content: '이전 메시지 0' });
    const prevMsg = store.appendMessage({ conversationId: main.id, role: 'user', content: '부모 직전 메시지' });
    const parentMsg = store.appendMessage({
      conversationId: main.id,
      role: 'assistant',
      content: '부모 핵심 답변',
    });
    const nextMsg = store.appendMessage({ conversationId: main.id, role: 'user', content: '부모 직후 메시지' });
    store.appendMessage({ conversationId: main.id, role: 'assistant', content: '멀리 떨어진 메시지' });

    store.createSegment({
      conversationId: main.id,
      backend: 'claude-agent-sdk',
      sessionId: 'old-main',
      model: 'anthropic/claude-opus-4-7',
      status: 'rolled_over',
      startSeq: 1,
      handoffSummary: 'SECRET_MAIN_HANDOFF',
    });

    const side = service.createSideChat({
      title: '부모 답변 깊게 파기',
      parentMessageId: parentMsg.id,
    });

    const turn1 = service.sendMessage({ conversationId: side.id, text: '이 부분 자세히 설명해줘' });
    await turn1.done;

    assert.equal(seenPrompts.length, 1);
    assert.ok(seenPrompts[0].includes('<side-chat-boot>'));
    assert.ok(seenPrompts[0].includes('Shared user memory'));
    assert.ok(seenPrompts[0].includes(prevMsg.content));
    assert.ok(seenPrompts[0].includes(parentMsg.content));
    assert.ok(seenPrompts[0].includes('(parent)'));
    assert.ok(seenPrompts[0].includes(nextMsg.content));
    assert.equal(seenPrompts[0].includes('이전 메시지 0'), false);
    assert.equal(seenPrompts[0].includes('멀리 떨어진 메시지'), false);
    assert.equal(seenPrompts[0].includes('SECRET_MAIN_WORKING'), false);
    assert.equal(seenPrompts[0].includes('SECRET_MAIN_HANDOFF'), false);
    assert.equal(seenPrompts[0].includes('<segment-boot>'), false);

    const turn2 = service.sendMessage({ conversationId: side.id, text: '예시 하나 더 줘' });
    await turn2.done;

    assert.equal(seenPrompts.length, 2);
    assert.equal(seenPrompts[1].includes('<side-chat-boot>'), false);
    assert.ok(seenPrompts[1].endsWith('예시 하나 더 줘'));
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('automatic rollover discards commit without aborting when a new turn starts during summarizeSegment', async () => {
  const { rootDir, skyHome } = createTempEnv();
  const store = openConversationStore(skyHome);
  let fakeNow = Date.parse('2026-12-20T14:39:00Z');
  let holdNewTurn = false;
  let releaseNewTurn;
  let newTurnStarted;
  const newTurnStartedPromise = new Promise((resolve) => {
    newTurnStarted = resolve;
  });
  let summarizeStarted;
  const summarizeStartedPromise = new Promise((resolve) => {
    summarizeStarted = resolve;
  });
  let releaseSummarize;
  let summarizeCalls = 0;
  let abortCalls = 0;

  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(
      async (text, emit) => {
        if (holdNewTurn) {
          newTurnStarted();
          await new Promise((resolve) => {
            releaseNewTurn = resolve;
          });
        }
        const userLine = text.split('\n\n').at(-1) ?? '';
        emit({ type: 'text_delta', delta: `reply:${userLine}` });
        emit({ type: 'assistant_message', text: `reply:${userLine}` });
        emit({
          type: 'turn_end',
          text: `reply:${userLine}`,
          usage: {
            inputTokens: 15_000,
            outputTokens: 500,
            cacheReadTokens: 100_000,
            cacheWriteTokens: 0,
          },
        });
      },
      {
        onAbort: () => {
          abortCalls += 1;
        },
      },
    ),
  });

  const service = createConversationService({
    store,
    conversationManager: manager,
    skyHome,
    workspace: skyHome.workspaceDir,
    backendName: 'claude-agent-sdk',
    now: () => fakeNow,
    onBeforeSegmentRollover: async () => {
      summarizeCalls += 1;
      summarizeStarted();
      await new Promise((resolve) => {
        releaseSummarize = resolve;
      });
      return 'Summary produced during race';
    },
    agentConfigFactory: () => ({
      name: 'main',
      systemPrompt: 'layer0',
      model: 'anthropic/claude-opus-4-7',
      tools: ['Read'],
    }),
  });

  try {
    const main = service.getMainConversation();
    const first = service.sendMessage({ conversationId: main.id, text: 'turn-1' });
    await first.done;

    const segBefore = service.getActiveSegment(main.id);
    assert.ok(segBefore);

    const rolloverCheckTime = fakeNow + DEFAULT_STEWARD_THRESHOLDS.hardCapQuietMs;
    const rolloverPromise = service.segmentSteward.checkAndRolloverMain(rolloverCheckTime);
    await summarizeStartedPromise;

    const duplicateWhileInFlight = await service.segmentSteward.checkAndRolloverMain(
      rolloverCheckTime + 1_000,
    );
    assert.equal(duplicateWhileInFlight.rolledOver, false);
    assert.equal(summarizeCalls, 1);

    holdNewTurn = true;
    fakeNow = rolloverCheckTime + 1_500;
    const concurrentTurn = service.sendMessage({ conversationId: main.id, text: 'turn-2' });
    await newTurnStartedPromise;

    releaseSummarize?.();
    const rolloverResult = await rolloverPromise;
    assert.equal(rolloverResult.rolledOver, false);
    assert.equal(abortCalls, 0);

    holdNewTurn = false;
    releaseNewTurn?.();
    const turnResult = await concurrentTurn.done;
    assert.equal(turnResult.kind, 'ok');

    const segAfter = service.getActiveSegment(main.id);
    assert.ok(segAfter);
    assert.equal(segAfter.id, segBefore.id);
    assert.equal(segAfter.status, 'active');
    assert.equal(segAfter.turnCount, 2);

    const messages = service.listMessages(main.id).messages;
    assert.equal(messages[messages.length - 1].status, 'completed');
    assert.equal(messages[messages.length - 1].content, 'reply:turn-2');
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('automatic rollover discards commit when a quick turn starts and finishes during summarizeSegment', async () => {
  const { rootDir, skyHome } = createTempEnv();
  const store = openConversationStore(skyHome);
  let fakeNow = Date.parse('2026-12-20T14:39:00Z');
  let summarizeStarted;
  const summarizeStartedPromise = new Promise((resolve) => {
    summarizeStarted = resolve;
  });
  let releaseSummarize;

  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(async (text, emit) => {
      const userLine = text.split('\n\n').at(-1) ?? '';
      emit({ type: 'text_delta', delta: `reply:${userLine}` });
      emit({ type: 'assistant_message', text: `reply:${userLine}` });
      emit({
        type: 'turn_end',
        text: `reply:${userLine}`,
        usage: {
          inputTokens: 15_000,
          outputTokens: 500,
          cacheReadTokens: 100_000,
          cacheWriteTokens: 0,
        },
      });
    }),
  });

  const service = createConversationService({
    store,
    conversationManager: manager,
    skyHome,
    workspace: skyHome.workspaceDir,
    backendName: 'claude-agent-sdk',
    now: () => fakeNow,
    onBeforeSegmentRollover: async () => {
      summarizeStarted();
      await new Promise((resolve) => {
        releaseSummarize = resolve;
      });
      return 'Stale summary';
    },
    agentConfigFactory: () => ({
      name: 'main',
      systemPrompt: 'layer0',
      model: 'anthropic/claude-opus-4-7',
      tools: ['Read'],
    }),
  });

  try {
    const main = service.getMainConversation();
    const first = service.sendMessage({ conversationId: main.id, text: 'turn-1' });
    await first.done;

    const segBefore = service.getActiveSegment(main.id);
    assert.ok(segBefore);

    const rolloverCheckTime = fakeNow + DEFAULT_STEWARD_THRESHOLDS.hardCapQuietMs;
    const rolloverPromise = service.segmentSteward.checkAndRolloverMain(rolloverCheckTime);
    await summarizeStartedPromise;

    fakeNow = rolloverCheckTime + 1_000;
    const quickTurn = service.sendMessage({ conversationId: main.id, text: 'quick-turn-2' });
    const quickResult = await quickTurn.done;
    assert.equal(quickResult.kind, 'ok');
    assert.equal(service.getActiveTurn(main.id), undefined);

    releaseSummarize?.();
    const rolloverResult = await rolloverPromise;
    assert.equal(rolloverResult.rolledOver, false);

    const segAfter = service.getActiveSegment(main.id);
    assert.ok(segAfter);
    assert.equal(segAfter.id, segBefore.id);
    assert.equal(segAfter.status, 'active');
    assert.equal(segAfter.turnCount, 2);
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
