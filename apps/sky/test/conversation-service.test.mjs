import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createClaudeAgentSdkSessionFactory } from '../dist/agents/backend/claude.js';
import { createPiSessionFactoryWithDeps } from '../dist/agents/backend/pi.js';
import {
  ATTACH_FILES_TOOL_NAME,
  createAttachFilesToolSpec,
} from '../dist/agents/tools/attach-files.js';
import { createScheduledToolSpecs } from '../dist/agents/tools/schedule.js';
import { createHostEventBus } from '../dist/conversation/events.js';
import { createConversationManager } from '../dist/conversation/manager.js';
import { createConversationService } from '../dist/conversation/service.js';
import { openConversationStore } from '../dist/conversation/store.js';
import { createRuntimeController } from '../dist/runtime/controller.js';
import { createNativeScheduledDispatcher } from '../dist/scheduler/native-dispatcher.js';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';

const BASE_AGENT = {
  name: 'main',
  systemPrompt: 'system',
  model: 'anthropic/claude-opus-4-7',
  tools: ['Read', 'Bash'],
};

function createTempSkyHome() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'sky-conv-service-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  return { rootDir, skyHome };
}

function createFakeSessionFactory(onPrompt, { onAbort } = {}) {
  return Object.assign(
    async (config) => {
      const listeners = new Set();
      const customTools = config.agent.customToolsFactory?.({
        conversationId: config.conversation.id,
        links: config.conversation.links,
      }) ?? [];
      return {
        sessionId: 'fake-session-1',
        prompt: async (text) => {
          await onPrompt(text, (event) => {
            for (const listener of listeners) listener(event);
          }, customTools);
        },
        abort: async () => {
          await onAbort?.();
        },
        dispose: () => {},
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
    { backend: 'claude-agent-sdk' },
  );
}

test('ConversationService streams text_delta and tool_activity, persists transcript, and deduplicates commandId', async () => {
  const { rootDir, skyHome } = createTempSkyHome();
  const store = openConversationStore(skyHome);
  const eventBus = createHostEventBus();
  const events = [];
  eventBus.subscribe((event) => events.push(event));

  const seenPrompts = [];
  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(async (text, emit) => {
      seenPrompts.push(text);
      emit({
        type: 'tool_start',
        toolCallId: 'tool-1',
        toolName: 'Bash',
        summary: 'ls -la',
      });
      emit({
        type: 'tool_end',
        toolCallId: 'tool-1',
        toolName: 'Bash',
      });
      emit({ type: 'text_delta', delta: '안녕 ' });
      emit({ type: 'text_delta', delta: '태영님' });
      emit({ type: 'assistant_message', text: '안녕 태영님' });
      emit({ type: 'turn_end', text: '안녕 태영님' });
    }),
  });
  const runtimeController = createRuntimeController({ supervisionMode: 'foreground' });
  const service = createConversationService({
    store,
    conversationManager: manager,
    eventBus,
    runtimeController,
    skyHome,
    agentConfigFactory: () => BASE_AGENT,
  });

  try {
    const conv = service.createConversation();
    const attachment = service.saveAttachment({
      conversationId: conv.id,
      filename: 'notes.txt',
      mimeType: 'text/plain',
      data: Buffer.from('hello attachment'),
    });

    const first = service.sendMessage({
      conversationId: conv.id,
      text: '이 파일 봐줘',
      commandId: 'cmd-123',
      attachmentIds: [attachment.id],
    });
    assert.equal(first.deduplicated, false);

    const dup = service.sendMessage({
      conversationId: conv.id,
      text: '이 파일 봐줘',
      commandId: 'cmd-123',
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.userMessage.id, first.userMessage.id);

    const turnResult = await first.done;
    assert.equal(turnResult.kind, 'ok');
    assert.equal(runtimeController.activeCount(), 0);
    assert.equal(seenPrompts.length, 1);
    assert.ok(seenPrompts[0].includes(attachment.storagePath));
    assert.ok(seenPrompts[0].includes('이 파일 봐줘'));

    assert.equal(service.listAttachmentsForMessage(first.userMessage.id).length, 1);
    const readBack = service.readAttachmentData(attachment.id);
    assert.equal(readBack?.data.toString('utf8'), 'hello attachment');

    const messages = service.listMessages(conv.id).messages;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].content, '이 파일 봐줘');
    assert.equal(messages[1].role, 'assistant');
    assert.equal(messages[1].status, 'completed');
    assert.equal(messages[1].content, '안녕 태영님');

    const transcriptPath = path.join(skyHome.transcriptsDir, conv.id, 'fake-session-1.md');
    assert.equal(existsSync(transcriptPath), true);
    const transcriptContent = readFileSync(transcriptPath, 'utf8');
    assert.ok(transcriptContent.includes('이 파일 봐줘'));
    assert.ok(transcriptContent.includes('안녕 태영님'));

    assert.ok(events.some((e) => e.type === 'turn_started' && e.turnId === first.turnId));
    assert.deepEqual(
      events.filter((e) => e.type === 'text_delta').map((e) => e.delta),
      ['안녕 ', '태영님'],
    );
    assert.deepEqual(
      events
        .filter((e) => e.type === 'tool_activity')
        .map((e) => ({ toolCallId: e.toolCallId, toolName: e.toolName, status: e.status, summary: e.summary })),
      [
        { toolCallId: 'tool-1', toolName: 'Bash', status: 'running', summary: 'ls -la' },
        { toolCallId: 'tool-1', toolName: 'Bash', status: 'completed', summary: undefined },
      ],
    );
    assert.ok(events.some((e) => e.type === 'turn_completed' && e.message.content === '안녕 태영님'));
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ConversationService abortTurn interrupts an active turn and marks assistant message interrupted', async () => {
  const { rootDir, skyHome } = createTempSkyHome();
  const store = openConversationStore(skyHome);
  const eventBus = createHostEventBus();
  const events = [];
  eventBus.subscribe((event) => events.push(event));

  let releasePrompt;
  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(
      async (_text, emit) => {
        emit({ type: 'text_delta', delta: '부분 응답' });
        await new Promise((resolve) => {
          releasePrompt = resolve;
        });
      },
      {
        onAbort: async () => {
          releasePrompt?.();
        },
      },
    ),
  });
  const service = createConversationService({
    store,
    conversationManager: manager,
    eventBus,
    skyHome,
    agentConfigFactory: () => BASE_AGENT,
  });

  try {
    const conv = service.createConversation();
    const sent = service.sendMessage({ conversationId: conv.id, text: '오래 걸리는 작업' });
    assert.equal(sent.deduplicated, false);

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(service.getActiveTurn(conv.id)?.turnId, sent.turnId);

    const aborted = await service.abortTurn(conv.id);
    assert.equal(aborted, true);

    const result = await sent.done;
    assert.equal(result.kind, 'interrupted');
    assert.equal(service.getActiveTurn(conv.id), undefined);

    const assistantMsg = service.listMessages(conv.id).messages[1];
    assert.equal(assistantMsg.status, 'interrupted');
    assert.equal(assistantMsg.content, '부분 응답');
    assert.ok(events.some((e) => e.type === 'turn_interrupted' && e.messageId === sent.assistantMessageId));
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('attach_files tool copies local files into skyHome.attachmentsDir and links them to the active assistant message', async () => {
  const { rootDir, skyHome } = createTempSkyHome();
  const store = openConversationStore(skyHome);
  const sampleFile = path.join(rootDir, 'summary.md');
  writeFileSync(sampleFile, '# Report\nAll good.', 'utf8');

  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(async (_text, emit, customTools) => {
      const attachTool = customTools.find((tool) => tool.name === ATTACH_FILES_TOOL_NAME);
      assert.ok(attachTool);
      const toolRes = await attachTool.execute({ paths: [sampleFile] });
      assert.equal(toolRes.details.attachedCount, 1);
      emit({ type: 'text_delta', delta: '파일을 첨부했습니다.' });
      emit({ type: 'assistant_message', text: '파일을 첨부했습니다.' });
      emit({ type: 'turn_end', text: '파일을 첨부했습니다.' });
    }),
  });

  let service;
  service = createConversationService({
    store,
    conversationManager: manager,
    skyHome,
    agentConfigFactory: () => ({
      ...BASE_AGENT,
      tools: [...BASE_AGENT.tools, ATTACH_FILES_TOOL_NAME],
      customToolsFactory: ({ conversationId }) => [
        createAttachFilesToolSpec({
          conversationId,
          saveAttachment: (input) =>
            service.saveTurnAttachment(input.conversationId, {
              filename: input.filename,
              mimeType: input.mimeType,
              data: input.data,
            }),
        }),
      ],
    }),
  });

  try {
    const conv = service.createConversation();
    const sent = service.sendMessage({ conversationId: conv.id, text: '리포트 첨부해줘' });
    assert.equal(sent.deduplicated, false);
    const result = await sent.done;
    assert.equal(result.kind, 'ok');

    const attached = service.listAttachmentsForMessage(sent.assistantMessageId);
    assert.equal(attached.length, 1);
    assert.equal(attached[0].filename, 'summary.md');
    assert.equal(attached[0].mimeType, 'text/markdown');
    assert.ok(attached[0].storagePath.startsWith(skyHome.attachmentsDir));
    assert.equal(
      service.readAttachmentData(attached[0].id)?.data.toString('utf8'),
      '# Report\nAll good.',
    );

    const standaloneTool = createAttachFilesToolSpec({
      conversationId: conv.id,
      saveAttachment: (input) => service.saveAttachment(input),
    });
    await assert.rejects(
      () => standaloneTool.execute({ paths: [path.join(rootDir, 'missing.txt')] }),
      /File validation failed/,
    );
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('createNativeScheduledDispatcher runs proactive turns, reports failures, and schedule_reminder defaults channelId to app', async () => {
  const { rootDir, skyHome } = createTempSkyHome();
  const store = openConversationStore(skyHome);
  const jobStore = openScheduledJobStore(':memory:');
  const eventBus = createHostEventBus();
  const events = [];
  eventBus.subscribe((event) => events.push(event));

  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(async (_text, emit) => {
      emit({ type: 'text_delta', delta: '여권을 챙기세요!' });
      emit({ type: 'assistant_message', text: '여권을 챙기세요!' });
      emit({ type: 'turn_end', text: '여권을 챙기세요!' });
    }),
  });
  const service = createConversationService({
    store,
    conversationManager: manager,
    eventBus,
    skyHome,
    agentConfigFactory: () => BASE_AGENT,
  });
  const dispatcher = createNativeScheduledDispatcher({
    conversationService: service,
    scheduledJobStore: jobStore,
  });

  try {
    const tools = createScheduledToolSpecs({
      store: jobStore,
      now: () => 1_700_000_000_000,
      createId: () => 'job-native-1',
    });
    const scheduleTool = tools.find((tool) => tool.name === 'schedule_reminder');
    const scheduled = await scheduleTool.execute({
      when: '2027-01-15T09:00:00+09:00',
      title: '여권 챙기기',
      prompt: '여권 챙기라고 알려줘',
    });
    assert.equal(scheduled.isError, undefined);
    assert.equal(scheduled.details.channelId, 'app');

    const claimed = jobStore.claim('job-native-1', 1_800_000_000_000);
    assert.ok(claimed);
    assert.equal(dispatcher.isAvailable(claimed), true);

    await dispatcher.dispatch(claimed);

    const main = service.getMainConversation();
    assert.equal(service.getConversation(claimed.run.conversationId), undefined);
    const msgs = service.listMessages(main.id).messages;
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].role, 'assistant');
    assert.equal(msgs[0].origin, 'proactive');
    assert.equal(msgs[0].content, '여권을 챙기세요!');
    assert.ok(events.some((e) => e.type === 'scheduler_updated'));

    await dispatcher.notifyFailure(claimed, new Error('backend timeout'), 3);
    const afterFailure = service.listMessages(main.id).messages;
    assert.equal(afterFailure.length, 2);
    assert.equal(afterFailure[1].role, 'system');
    assert.equal(afterFailure[1].origin, 'proactive');
    assert.match(afterFailure[1].content, /여권 챙기기/);
    assert.match(afterFailure[1].content, /3회 실패/);
    assert.match(afterFailure[1].content, /backend timeout/);
  } finally {
    await manager.closeAll();
    jobStore.close();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

async function* claudeToolEventsStream() {
  yield { type: 'system', subtype: 'init', session_id: 'claude-tool-1', tools: [], mcp_servers: [] };
  yield {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking files...' },
        { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/tmp/hello.ts' } },
        { type: 'tool_use', id: 'tu-2', name: 'Bash', input: { command: 'echo ok' } },
      ],
    },
  };
  yield {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: false }],
    },
  };
  yield { type: 'result', subtype: 'success', session_id: 'claude-tool-1', result: 'Done' };
}

test('Claude and Pi backends emit tool_start and tool_end events', async () => {
  const claudeFactory = createClaudeAgentSdkSessionFactory({
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
    tool: (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler }),
    createSdkMcpServer: (options) => ({ name: options.name, tools: options.tools }),
    query: () => Object.assign(claudeToolEventsStream(), { interrupt: async () => {}, close: () => {} }),
  });

  const claudeSession = await claudeFactory({
    conversation: { id: 'c1', links: [] },
    agent: BASE_AGENT,
    cwd: '/tmp',
  });
  const claudeEvents = [];
  claudeSession.subscribe((event) => claudeEvents.push(event));
  await claudeSession.prompt('check');

  assert.deepEqual(
    claudeEvents.filter((e) => e.type === 'tool_start' || e.type === 'tool_end'),
    [
      { type: 'tool_start', toolCallId: 'tu-1', toolName: 'Read', summary: '/tmp/hello.ts' },
      { type: 'tool_start', toolCallId: 'tu-2', toolName: 'Bash', summary: 'echo ok' },
      { type: 'tool_end', toolCallId: 'tu-1', toolName: 'Read' },
      { type: 'tool_end', toolCallId: 'tu-2', toolName: 'Bash' },
    ],
  );

  const piListeners = new Set();
  const piFactory = createPiSessionFactoryWithDeps({
    ModelRuntime: { create: async () => ({ getModel: (p, id) => ({ provider: p, id }) }) },
    getAgentDir: () => '/tmp/pi',
    DefaultResourceLoader: class {
      async reload() {}
    },
    SessionManager: {
      create: () => ({ sessionId: 'pi-tool-1', sessionFile: '/tmp/pi.jsonl' }),
      open: (sessionFile) => ({ sessionId: 'pi-tool-1', sessionFile }),
    },
    createAgentSession: async () => ({
      session: {
        sessionId: 'pi-tool-1',
        sessionFile: '/tmp/pi.jsonl',
        prompt: async () => {
          for (const listener of piListeners) {
            listener({
              type: 'tool_execution_start',
              toolCallId: 'pi-t1',
              toolName: 'bash',
              args: { command: 'pwd' },
            });
            listener({
              type: 'tool_execution_end',
              toolCallId: 'pi-t1',
              toolName: 'bash',
              isError: true,
            });
          }
        },
        abort: async () => {},
        dispose: () => {},
        subscribe: (listener) => {
          piListeners.add(listener);
          return () => piListeners.delete(listener);
        },
      },
    }),
  });

  const piSession = await piFactory({
    conversation: { id: 'c2', links: [] },
    agent: BASE_AGENT,
    cwd: '/tmp',
  });
  const piEvents = [];
  piSession.subscribe((event) => piEvents.push(event));
  await piSession.prompt('check');

  assert.deepEqual(piEvents, [
    { type: 'tool_start', toolCallId: 'pi-t1', toolName: 'bash', summary: 'pwd' },
    { type: 'tool_end', toolCallId: 'pi-t1', toolName: 'bash', isError: true },
  ]);
});

test('ConversationService queues follow-ups, drains FIFO on completion, and supports edit/cancel', async () => {
  const { rootDir, skyHome } = createTempSkyHome();
  const store = openConversationStore(skyHome);
  const eventBus = createHostEventBus();
  const events = [];
  eventBus.subscribe((event) => events.push(event));

  const seenPrompts = [];
  const releases = [];
  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(async (text, emit) => {
      seenPrompts.push(text);
      await new Promise((resolve) => releases.push(resolve));
      emit({ type: 'text_delta', delta: `reply:${text}` });
      emit({ type: 'assistant_message', text: `reply:${text}` });
      emit({ type: 'turn_end', text: `reply:${text}` });
    }),
  });
  const service = createConversationService({
    store,
    conversationManager: manager,
    eventBus,
    skyHome,
    agentConfigFactory: () => BASE_AGENT,
  });

  try {
    const conv = service.createConversation();
    const first = service.sendMessage({ conversationId: conv.id, text: 'first' });
    assert.equal(first.deduplicated, false);
    assert.equal(first.queued, false);

    while (releases.length < 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const second = service.sendMessage({
      conversationId: conv.id,
      text: 'second-draft',
      commandId: 'q-cmd-2',
      mode: 'queue',
    });
    assert.equal(second.deduplicated, false);
    assert.equal(second.queued, true);

    const dupQueued = service.sendMessage({
      conversationId: conv.id,
      text: 'second-draft',
      commandId: 'q-cmd-2',
      mode: 'queue',
    });
    assert.equal(dupQueued.deduplicated, true);
    assert.equal(dupQueued.queued, true);
    assert.equal(dupQueued.queuedMessage.id, second.queuedMessage.id);

    const third = service.sendMessage({
      conversationId: conv.id,
      text: 'third-remove-me',
      mode: 'queue',
    });
    assert.equal(third.queued, true);

    const updated = service.updateQueuedMessage({
      conversationId: conv.id,
      queuedMessageId: second.queuedMessage.id,
      text: 'second-edited',
    });
    assert.equal(updated?.text, 'second-edited');

    const cancelled = service.cancelQueuedMessage(conv.id, third.queuedMessage.id);
    assert.equal(cancelled, true);
    assert.deepEqual(
      service.listQueuedMessages(conv.id).map((item) => item.text),
      ['second-edited'],
    );

    releases.shift()();
    const firstResult = await first.done;
    assert.equal(firstResult.kind, 'ok');

    while (releases.length < 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(service.listQueuedMessages(conv.id).length, 0);

    releases.shift()();
    while (service.getActiveTurn(conv.id)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.equal(seenPrompts.length, 2);
    for (const prompt of seenPrompts) {
      assert.match(prompt, /^\[현재 시각: \d{4}-\d{2}-\d{2} \([일월화수목금토]\) \d{2}:\d{2} KST\]/);
    }
    assert.deepEqual(
      seenPrompts.map((prompt) => prompt.split('\n\n').at(-1)),
      ['first', 'second-edited'],
    );
    const messages = service.listMessages(conv.id).messages;
    assert.deepEqual(
      messages.map((m) => [m.role, m.status, m.role === 'user' ? m.content : m.content.split('\n\n').at(-1)]),
      [
        ['user', 'completed', 'first'],
        ['assistant', 'completed', 'first'],
        ['user', 'completed', 'second-edited'],
        ['assistant', 'completed', 'second-edited'],
      ],
    );
    assert.ok(events.some((e) => e.type === 'queue_updated'));
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ConversationService steer interrupts active turn while preserving queue, and abort preserves queue without auto-drain', async () => {
  const { rootDir, skyHome } = createTempSkyHome();
  const store = openConversationStore(skyHome);
  const seenPrompts = [];
  let releaseCurrent;

  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(
      async (text, emit) => {
        seenPrompts.push(text);
        emit({ type: 'text_delta', delta: `start:${text}` });
        await new Promise((resolve) => {
          releaseCurrent = resolve;
        });
        emit({ type: 'text_delta', delta: `:done` });
        emit({ type: 'assistant_message', text: `start:${text}:done` });
        emit({ type: 'turn_end', text: `start:${text}:done` });
      },
      {
        onAbort: async () => {
          releaseCurrent?.();
        },
      },
    ),
  });
  const service = createConversationService({
    store,
    conversationManager: manager,
    skyHome,
    agentConfigFactory: () => BASE_AGENT,
  });

  try {
    const conv = service.createConversation();
    const first = service.sendMessage({ conversationId: conv.id, text: 'one' });
    while (seenPrompts.length < 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const queued = service.sendMessage({ conversationId: conv.id, text: 'later', mode: 'queue' });
    assert.equal(queued.queued, true);

    const steered = service.sendMessage({ conversationId: conv.id, text: 'steer-now', mode: 'steer' });
    assert.equal(steered.queued, false);
    assert.equal((await first.done).kind, 'interrupted');

    while (seenPrompts.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(
      service.listQueuedMessages(conv.id).map((item) => item.text),
      ['later'],
    );

    const aborted = await service.abortTurn(conv.id);
    assert.equal(aborted, true);
    assert.equal((await steered.done).kind, 'interrupted');
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(service.getActiveTurn(conv.id), undefined);
    assert.deepEqual(
      service.listQueuedMessages(conv.id).map((item) => item.text),
      ['later'],
    );

    const promoted = service.promoteQueuedMessage(conv.id, queued.queuedMessage.id);
    assert.ok(promoted);
    assert.equal(service.listQueuedMessages(conv.id).length, 0);

    while (seenPrompts.length < 3) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    releaseCurrent?.();
    assert.equal((await promoted.done).kind, 'ok');
    assert.deepEqual(
      seenPrompts.map((prompt) => prompt.split('\n\n').at(-1)),
      ['one', 'steer-now', 'later'],
    );
  } finally {
    await manager.closeAll();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
