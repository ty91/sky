import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import WebSocket from 'ws';
import { createHistoryToolSpecs, READ_HISTORY_WINDOW_TOOL_NAME } from '../dist/agents/tools/history.js';
import { DEFAULT_TOOL_OUTPUT_MAX_CHARS, gateToolOutput } from '../dist/agents/tools/output-gate.js';
import { createScheduledToolSpecs } from '../dist/agents/tools/schedule.js';
import { createHostEventBus } from '../dist/conversation/events.js';
import { createConversationManager } from '../dist/conversation/manager.js';
import { createConversationService, RuntimeDrainingError } from '../dist/conversation/service.js';
import { openConversationStore } from '../dist/conversation/store.js';
import { createBackgroundTaskRunner } from '../dist/conversation/task-runner.js';
import { createRuntimeController } from '../dist/runtime/controller.js';
import { createScheduledJobScheduler } from '../dist/scheduler/loop.js';
import {
  createIsolatedProactiveWorker,
  createNativeScheduledDispatcher,
  PROACTIVE_SILENCE_SENTINELS,
} from '../dist/scheduler/native-dispatcher.js';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';
import { startSkyd } from '../dist/skyd/app.js';
import { provisionHostLocalToken } from '../dist/skyd/control-uds.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function connectWs(port, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const queue = [];
    const waiters = [];
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString('utf8'));
      const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(frame));
      if (waiterIndex !== -1) {
        const [waiter] = waiters.splice(waiterIndex, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
        return;
      }
      queue.push(frame);
    });
    ws.once('open', () => {
      resolve({
        ws,
        nextFrame(timeoutMs = 5_000) {
          return this.nextMatching(() => true, timeoutMs);
        },
        nextMatching(predicate, timeoutMs = 5_000) {
          const existingIndex = queue.findIndex((frame) => predicate(frame));
          if (existingIndex !== -1) {
            const [frame] = queue.splice(existingIndex, 1);
            return Promise.resolve(frame);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const index = waiters.indexOf(entry);
              if (index !== -1) waiters.splice(index, 1);
              rej(new Error(`Timed out waiting for matching WebSocket frame after ${timeoutMs}ms`));
            }, timeoutMs);
            const entry = {
              predicate,
              timer,
              resolve: res,
            };
            waiters.push(entry);
          });
        },
        send(payload) {
          ws.send(JSON.stringify(payload));
        },
        async command(requestId, command, payload = {}) {
          this.send({ type: 'command', requestId, command, payload });
          return this.nextMatching(
            (frame) => frame.type === 'command_result' && frame.requestId === requestId,
          );
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.once('close', () => res());
            ws.close();
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

async function waitForRuntimeReady(daemon, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (daemon.status().runtime.state === 'ready') return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for runtime ready; state=${daemon.status().runtime.state}`);
}

async function prepareConfiguredHome(homeDir) {
  const skyRoot = path.join(homeDir, '.sky');
  const workspace = path.join(skyRoot, 'workspace');
  await mkdir(path.join(workspace, 'memory'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(workspace, 'SOUL.md'), '# Sky Soul\n', 'utf8');
  await writeFile(path.join(workspace, 'AGENTS.md'), '# Sky Agents\n', 'utf8');
  await writeFile(path.join(workspace, 'USER.md'), '# Taeyoung\n', 'utf8');
  await writeFile(path.join(workspace, 'MEMORY.md'), 'Long-term core memory facts.', 'utf8');
  await writeFile(path.join(workspace, 'memory', '_working.md'), 'Active project: Sky redesign.', 'utf8');
  await writeFile(
    path.join(skyRoot, 'settings.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      agentBackend: 'claude-agent-sdk',
      model: 'anthropic/claude-opus-4-7',
      effort: 'high',
      workspace,
    }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  await writeFile(
    path.join(skyRoot, 'secrets.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      secrets: {
        'claudeAgentSdk.oauthToken': {
          value: 'sk-ant-oat01-step4-test-token',
          updatedAt: '2026-08-03T00:00:00.000Z',
        },
      },
    }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  return { skyRoot, workspace };
}

test('gateToolOutput passes through under cap and spills over-cap output to private 0600 file', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-output-gate-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);

  try {
    assert.equal(DEFAULT_TOOL_OUTPUT_MAX_CHARS, 8_000);

    const shortText = 'short tool output';
    const under = gateToolOutput({ text: shortText, skyHome, label: 'unit_test' });
    assert.deepEqual(under, {
      text: shortText,
      spilled: false,
      originalChars: shortText.length,
    });

    const largeText = `${'A'.repeat(6_000)}${'B'.repeat(4_500)}`;
    const over = gateToolOutput({ text: largeText, skyHome, label: 'unit_test' });
    assert.equal(over.spilled, true);
    assert.equal(over.originalChars, largeText.length);
    assert.ok(over.spillPath);
    assert.ok(over.spillPath.startsWith(path.join(skyHome.rootDir, 'spill')));
    assert.ok(over.text.length < largeText.length);
    assert.ok(over.text.includes(over.spillPath));
    assert.match(over.text, /3700 of 10500 chars omitted/);

    const spilledContent = await readFile(over.spillPath, 'utf8');
    assert.equal(spilledContent, largeText);
    const fileStats = await stat(over.spillPath);
    assert.equal(fileStats.mode & 0o777, 0o600);

    const store = openConversationStore(skyHome);
    try {
      const main = store.ensureMainConversation();
      const longMessage = store.appendMessage({
        conversationId: main.id,
        role: 'assistant',
        content: 'X'.repeat(9_500),
      });
      const tools = createHistoryToolSpecs({ store, skyHome });
      const readWindow = tools.find((tool) => tool.name === READ_HISTORY_WINDOW_TOOL_NAME);
      const res = await readWindow.execute({
        conversationId: main.id,
        aroundSeq: longMessage.seq,
      });
      assert.equal(res.details.spilled, true);
      assert.ok(res.details.spillPath);
      assert.ok(res.content[0].text.includes(res.details.spillPath));
      const fullWindowText = await readFile(res.details.spillPath, 'utf8');
      assert.ok(fullWindowText.includes('X'.repeat(9_500)));
    } finally {
      store.close();
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('spawn_task isolates background worker, streams task_updated, delivers proactive report and task_completed delta, and supports cancellation', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-bg-task-'));
  let daemon;
  let client;

  try {
    await prepareConfiguredHome(homeDir);

    const sessionConfigs = [];
    const mainPrompts = [];
    const workerPrompts = [];
    const cancelGate = createDeferred();
    let abortedWorkerCount = 0;

    const createSession = Object.assign(
      async (config) => {
        sessionConfigs.push(config);
        const listeners = new Set();
        const customTools =
          config.agent.customToolsFactory?.({
            conversationId: config.conversation.id,
            links: config.conversation.links,
          }) ?? [];
        const isWorker = config.conversation.id.startsWith('task:');
        let aborted = false;

        return {
          sessionId: isWorker ? `worker-session-${config.conversation.id}` : `chat-session-${config.conversation.id}`,
          async prompt(text) {
            if (isWorker) {
              workerPrompts.push({ conversationId: config.conversation.id, text, tools: config.agent.tools });
              if (text.includes('LONG_CANCEL_JOB')) {
                await cancelGate.promise;
                if (aborted) {
                  return;
                }
                for (const listener of listeners) {
                  listener({ type: 'turn_end', text: 'should not complete' });
                }
                return;
              }
              const report = text.includes('HUGE_REPORT')
                ? `HUGE_PREFIX:${'Z'.repeat(9_000)}`
                : '배경 리서치 완료: 핵심 결과 3건을 정리했습니다.';
              for (const listener of listeners) {
                listener({ type: 'assistant_message', text: report });
                listener({ type: 'turn_end', text: report });
              }
              return;
            }

            mainPrompts.push({ conversationId: config.conversation.id, text, tools: config.agent.tools });

            if (text.includes('trigger-spawn-normal')) {
              const spawnTool = customTools.find((t) => t.name === 'spawn_task');
              assert.ok(spawnTool);
              const spawnResult = await spawnTool.execute({
                title: '시장 리서치',
                instruction: '최신 경쟁사 동향을 조사해줘',
              });
              assert.equal(spawnResult.isError, undefined);
              for (const listener of listeners) {
                listener({ type: 'turn_end', text: `시작했습니다: ${spawnResult.details.task.id}` });
              }
              return;
            }

            if (text.includes('trigger-spawn-huge')) {
              const spawnTool = customTools.find((t) => t.name === 'spawn_task');
              const spawnResult = await spawnTool.execute({
                title: '대용량 분석',
                instruction: 'HUGE_REPORT 분석 실행',
              });
              for (const listener of listeners) {
                listener({ type: 'turn_end', text: `대용량 시작: ${spawnResult.details.task.id}` });
              }
              return;
            }

            if (text.includes('trigger-spawn-cancel')) {
              const spawnTool = customTools.find((t) => t.name === 'spawn_task');
              const spawnResult = await spawnTool.execute({
                title: '취소될 작업',
                instruction: 'LONG_CANCEL_JOB 기다려줘',
              });
              for (const listener of listeners) {
                listener({ type: 'turn_end', text: `취소 작업 시작: ${spawnResult.details.task.id}` });
              }
              return;
            }

            for (const listener of listeners) {
              listener({ type: 'turn_end', text: '일반 응답 완료' });
            }
          },
          async abort() {
            if (isWorker) {
              aborted = true;
              abortedWorkerCount += 1;
              cancelGate.resolve();
            }
          },
          dispose() {},
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        };
      },
      { backend: 'claude-agent-sdk' },
    );

    daemon = await startSkyd({
      homeDir,
      hostApi: { port: 0, host: '127.0.0.1' },
      runtimeDependencies: { createSession },
    });

    await waitForRuntimeReady(daemon);

    const grant = await provisionHostLocalToken(daemon.paths.socketFile, 'step4-test');
    client = await connectWs(daemon.hostApi.port, grant.token);
    const hello = await client.nextFrame();
    assert.equal(hello.type, 'hello');

    client.send({ type: 'subscribe_shell' });
    const initialShell = await client.nextMatching((frame) => frame.type === 'shell_snapshot');
    assert.deepEqual(initialShell.activeTasks, []);
    const mainId = initialShell.mainConversation.id;

    const sideCreated = await client.command('req-side', 'create_side_chat', { title: 'Side Check' });
    assert.equal(sideCreated.ok, true);
    const sideId = sideCreated.result.id;

    await client.command('req-side-turn', 'send_message', {
      conversationId: sideId,
      text: '사이드 채팅 확인',
    });
    await client.nextMatching(
      (frame) =>
        frame.type === 'shell_event' &&
        frame.event.type === 'turn_completed' &&
        frame.event.conversationId === sideId,
    );

    const taskEvents = [];
    await client.command('req-spawn-1', 'send_message', {
      conversationId: mainId,
      text: 'trigger-spawn-normal',
    });

    const runningEvent = await client.nextMatching(
      (frame) =>
        frame.type === 'shell_event' &&
        frame.event.type === 'task_updated' &&
        frame.event.task.status === 'running',
    );
    taskEvents.push(runningEvent.event.task);
    const completedEvent = await client.nextMatching(
      (frame) =>
        frame.type === 'shell_event' &&
        frame.event.type === 'task_updated' &&
        frame.event.task.id === runningEvent.event.task.id &&
        frame.event.task.status === 'completed',
    );
    taskEvents.push(completedEvent.event.task);

    assert.equal(taskEvents[0].title, '시장 리서치');
    assert.equal(taskEvents[1].status, 'completed');
    assert.match(taskEvents[1].summary, /핵심 결과 3건/);

    const mainSessionConfig = sessionConfigs.find((cfg) => cfg.conversation.id === mainId);
    const sideSessionConfig = sessionConfigs.find((cfg) => cfg.conversation.id === sideId);
    assert.equal(mainSessionConfig.agent.systemPrompt, sideSessionConfig.agent.systemPrompt);
    assert.deepEqual(mainSessionConfig.agent.tools, sideSessionConfig.agent.tools);
    assert.equal(mainSessionConfig.agent.tools.includes('spawn_task'), true);
    assert.equal(mainSessionConfig.agent.tools.includes('list_tasks'), true);

    assert.equal(workerPrompts.length, 1);
    assert.equal(workerPrompts[0].tools.includes('spawn_task'), false);
    assert.match(workerPrompts[0].text, /Long-term core memory facts\./);
    assert.match(workerPrompts[0].text, /KST\]/);

    client.send({ type: 'subscribe_shell' });
    const afterTaskShell = await client.nextMatching((frame) => frame.type === 'shell_snapshot');
    assert.equal(afterTaskShell.activeTasks.length, 1);
    assert.equal(afterTaskShell.activeTasks[0].id, completedEvent.event.task.id);
    assert.equal(afterTaskShell.conversations.some((c) => c.id.startsWith('task:')), false);

    const listedTasks = await client.command('req-list-tasks', 'list_background_tasks');
    assert.equal(listedTasks.ok, true);
    assert.equal(listedTasks.result.tasks.length, 1);

    client.send({ type: 'subscribe_thread', conversationId: mainId });
    const threadSnapshot = await client.nextMatching((frame) => frame.type === 'thread_snapshot');
    const proactiveMessage = threadSnapshot.messages.find((msg) => msg.origin === 'proactive');
    assert.ok(proactiveMessage);
    assert.equal(proactiveMessage.role, 'assistant');
    assert.match(proactiveMessage.content, /\[백그라운드 작업 완료: 시장 리서치\]/);
    assert.match(proactiveMessage.content, /핵심 결과 3건/);

    await client.command('req-followup', 'send_message', {
      conversationId: mainId,
      text: '방금 완료된 리서치 결과 확인했어?',
    });
    await client.nextMatching(
      (frame) =>
        frame.type === 'shell_event' &&
        frame.event.type === 'turn_completed' &&
        frame.event.conversationId === mainId,
    );
    const followupPrompt = mainPrompts.find((entry) =>
      entry.text.includes('방금 완료된 리서치 결과 확인했어?'),
    );
    assert.ok(followupPrompt);
    assert.match(followupPrompt.text, /<context-delta>/);
    assert.match(followupPrompt.text, /\[task_completed\]/);
    assert.match(followupPrompt.text, /시장 리서치/);

    await client.command('req-spawn-huge', 'send_message', {
      conversationId: mainId,
      text: 'trigger-spawn-huge',
    });
    const hugeCompleted = await client.nextMatching(
      (frame) =>
        frame.type === 'shell_event' &&
        frame.event.type === 'task_updated' &&
        frame.event.task.title === '대용량 분석' &&
        frame.event.task.status === 'completed',
    );
    assert.ok(hugeCompleted.event.task.spillPath);
    assert.ok(hugeCompleted.event.task.summary.length <= 1_500);
    const spilled = await readFile(hugeCompleted.event.task.spillPath, 'utf8');
    assert.match(spilled, /^HUGE_PREFIX:Z+/);

    await client.command('req-spawn-cancel', 'send_message', {
      conversationId: mainId,
      text: 'trigger-spawn-cancel',
    });
    const cancelRunning = await client.nextMatching(
      (frame) =>
        frame.type === 'shell_event' &&
        frame.event.type === 'task_updated' &&
        frame.event.task.title === '취소될 작업' &&
        frame.event.task.status === 'running',
    );

    const cancelResp = await client.command('req-cancel-task', 'cancel_background_task', {
      taskId: cancelRunning.event.task.id,
    });
    assert.equal(cancelResp.ok, true);
    assert.deepEqual(cancelResp.result, {
      taskId: cancelRunning.event.task.id,
      cancelled: true,
    });

    const cancelEvent = await client.nextMatching(
      (frame) =>
        frame.type === 'shell_event' &&
        frame.event.type === 'task_updated' &&
        frame.event.task.id === cancelRunning.event.task.id &&
        frame.event.task.status === 'cancelled',
    );
    assert.equal(cancelEvent.event.task.status, 'cancelled');
    assert.equal(abortedWorkerCount, 1);

    const secondCancel = await client.command('req-cancel-again', 'cancel_background_task', {
      taskId: cancelRunning.event.task.id,
    });
    assert.equal(secondCancel.ok, true);
    assert.equal(secondCancel.result.cancelled, false);
  } finally {
    await client?.close();
    await daemon?.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('background task runner throws RuntimeDrainingError when runtime is draining', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-bg-drain-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  const store = openConversationStore(skyHome);
  const eventBus = createHostEventBus();
  const runtimeController = createRuntimeController({ supervisionMode: 'foreground' });
  const createSession = Object.assign(async () => {
    throw new Error('should not start session while draining');
  }, { backend: 'pi' });
  const manager = createConversationManager({ defaultCwd: rootDir, createSession, store });
  const service = createConversationService({
    store,
    conversationManager: manager,
    eventBus,
    runtimeController,
    skyHome,
    agentConfigFactory: () => ({ name: 'main', systemPrompt: 'system' }),
  });
  const runner = createBackgroundTaskRunner({
    createSession,
    defaultCwd: rootDir,
    skyHome,
    conversationService: service,
    eventBus,
    runtimeController,
    agentConfigFactory: () => ({ name: 'main', systemPrompt: 'system' }),
  });

  try {
    runtimeController.requestStop();
    assert.throws(
      () =>
        runner.spawn({
          title: 'Draining check',
          instruction: 'Should fail immediately',
          sourceConversationId: store.ensureMainConversation().id,
        }),
      RuntimeDrainingError,
    );
  } finally {
    await runner.closeAll();
    await manager.closeAll();
    store.close();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('scheduled job store migrates legacy delivery_mode constraint and supports direct reminders with 0 LLM calls', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-proactive-direct-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);

  const legacyDb = new DatabaseSync(skyHome.databaseFile);
  legacyDb.exec(`
    CREATE TABLE scheduled_jobs (
      id              TEXT PRIMARY KEY,
      title           TEXT NOT NULL,
      kind            TEXT NOT NULL CHECK (kind IN ('once', 'cron')),
      next_run_at     INTEGER NOT NULL,
      cron_expr       TEXT,
      timezone        TEXT NOT NULL,
      target_channel  TEXT NOT NULL,
      thread_strategy TEXT NOT NULL DEFAULT 'main' CHECK (thread_strategy IN ('main', 'new-root')),
      delivery_mode   TEXT NOT NULL CHECK (delivery_mode = 'agent'),
      prompt          TEXT NOT NULL,
      status          TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'cancelled', 'failed')),
      created_at      INTEGER NOT NULL,
      last_run_at     INTEGER,
      run_count       INTEGER NOT NULL DEFAULT 0,
      last_error      TEXT
    );
  `);
  legacyDb.close();

  const jobStore = openScheduledJobStore(skyHome);
  const convStore = openConversationStore(skyHome);
  const eventBus = createHostEventBus();
  const events = [];
  const unsubscribe = eventBus.subscribe((event) => events.push(event));

  let llmCalls = 0;
  const createSession = Object.assign(
    async () => {
      llmCalls += 1;
      throw new Error('direct delivery must never invoke an LLM session');
    },
    { backend: 'pi' },
  );
  const manager = createConversationManager({
    defaultCwd: rootDir,
    createSession,
    store: convStore,
  });
  const service = createConversationService({
    store: convStore,
    conversationManager: manager,
    eventBus,
    skyHome,
    agentConfigFactory: () => ({ name: 'main', systemPrompt: 'system' }),
  });

  const dispatcher = createNativeScheduledDispatcher({
    conversationService: service,
    scheduledJobStore: jobStore,
    runIsolatedWorker: async () => {
      llmCalls += 1;
      return { kind: 'ok', text: 'unexpected' };
    },
  });

  let nowMs = Date.parse('2026-12-20T09:00:00+09:00');
  const scheduler = createScheduledJobScheduler({
    store: jobStore,
    dispatcher,
    now: () => nowMs,
    setInterval: () => ({ id: 't' }),
    clearInterval: () => undefined,
  });

  try {
    const tools = createScheduledToolSpecs({
      store: jobStore,
      channelId: 'app',
      now: () => nowMs,
      createId: () => 'direct-job-1',
    });
    const scheduleTool = tools.find((t) => t.name === 'schedule_reminder');
    const created = await scheduleTool.execute({
      when: '2026-12-20T09:30:00+09:00',
      title: '치과 출발',
      prompt: '30분 뒤 치과 예약입니다. 지금 출발하세요!',
      deliveryMode: 'direct',
    });
    assert.equal(created.isError, undefined);
    assert.equal(created.details.deliveryMode, 'direct');
    assert.equal(jobStore.get('direct-job-1')?.deliveryMode, 'direct');

    await scheduler.start();
    nowMs = Date.parse('2026-12-20T09:30:00+09:00');
    await scheduler.tick();

    assert.equal(llmCalls, 0);
    assert.equal(jobStore.get('direct-job-1')?.status, 'done');

    const main = convStore.getMainConversation();
    const messages = convStore.listMessages(main.id).messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, 'assistant');
    assert.equal(messages[0].origin, 'proactive');
    assert.equal(messages[0].content, '30분 뒤 치과 예약입니다. 지금 출발하세요!');

    const deltas = convStore.listUnconsumedMainDeltas();
    assert.equal(deltas.length, 1);
    assert.equal(deltas[0].kind, 'proactive_delivered');
    assert.equal(deltas[0].sourceId, 'direct-job-1');
    assert.match(deltas[0].summary, /치과 출발/);
    assert.equal(events.some((e) => e.type === 'scheduler_updated'), true);
    assert.equal(events.some((e) => e.type === 'message_created'), true);
  } finally {
    unsubscribe();
    await scheduler.stop();
    await manager.closeAll();
    convStore.close();
    jobStore.close();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('proactive agent isolated worker suppresses NOTHING_NEW/SKIP and delivers actionable messages without disturbing Main active turn', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-proactive-agent-'));
  const workspace = path.join(rootDir, 'workspace');
  await mkdir(path.join(workspace, 'memory'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(workspace, 'MEMORY.md'), 'Prefers concise Korean briefings.', 'utf8');
  await writeFile(path.join(workspace, 'memory', '_working.md'), 'Tracking flight price drop.', 'utf8');

  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  const jobStore = openScheduledJobStore(skyHome);
  const convStore = openConversationStore(skyHome);
  const eventBus = createHostEventBus();

  assert.equal(PROACTIVE_SILENCE_SENTINELS.has('NOTHING_NEW'), true);
  assert.equal(PROACTIVE_SILENCE_SENTINELS.has('SKIP'), true);

  const mainTurnGate = createDeferred();
  const mainTurnStarted = createDeferred();
  const observedMainPrompts = [];
  const observedWorkerPrompts = [];
  const workerOutputs = ['NOTHING_NEW', '  SKIP  ', '도쿄행 항공권 가격이 20% 하락했습니다!'];

  const createSession = Object.assign(
    async (config) => {
      const listeners = new Set();
      const isWorker = config.conversation.id.startsWith('proactive:');
      return {
        sessionId: isWorker ? `proactive-sess-${config.conversation.id}` : 'main-sess-1',
        async prompt(text) {
          if (isWorker) {
            observedWorkerPrompts.push(text);
            const reply = workerOutputs.shift() ?? 'NOTHING_NEW';
            for (const listener of listeners) {
              listener({ type: 'assistant_message', text: reply });
              listener({ type: 'turn_end', text: reply });
            }
            return;
          }
          observedMainPrompts.push(text);
          if (text.includes('hold-main-turn')) {
            mainTurnStarted.resolve();
            await mainTurnGate.promise;
          }
          for (const listener of listeners) {
            listener({ type: 'turn_end', text: '메인 응답 완료' });
          }
        },
        async abort() {},
        dispose() {},
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
    { backend: 'pi' },
  );

  const manager = createConversationManager({
    defaultCwd: workspace,
    createSession,
    store: convStore,
  });
  const service = createConversationService({
    store: convStore,
    conversationManager: manager,
    eventBus,
    skyHome,
    workspace,
    agentConfigFactory: () => ({ name: 'main', systemPrompt: 'system' }),
  });

  const dispatcher = createNativeScheduledDispatcher({
    conversationService: service,
    scheduledJobStore: jobStore,
    workspace,
    runIsolatedWorker: createIsolatedProactiveWorker({
      createSession,
      defaultCwd: workspace,
      agent: { name: 'main', systemPrompt: 'system' },
    }),
  });

  let nowMs = Date.parse('2026-12-20T10:00:00+09:00');
  const scheduler = createScheduledJobScheduler({
    store: jobStore,
    dispatcher,
    now: () => nowMs,
    setInterval: () => ({ id: 't2' }),
    clearInterval: () => undefined,
  });

  try {
    const main = service.getMainConversation();
    const activeTurn = service.sendMessage({
      conversationId: main.id,
      text: 'hold-main-turn',
    });
    assert.equal(activeTurn.queued, false);
    await mainTurnStarted.promise;

    for (const [id, title, offsetMin] of [
      ['silent-1', '체크 1', 1],
      ['silent-2', '체크 2', 2],
      ['alert-1', '항공권 알림', 3],
    ]) {
      jobStore.create({
        id,
        title,
        kind: 'once',
        nextRunAt: nowMs + offsetMin * 60_000,
        timezone: 'Asia/Seoul',
        targetChannel: 'app',
        threadStrategy: 'main',
        deliveryMode: 'agent',
        prompt: `${title} 확인해줘`,
        createdAt: nowMs,
      });
    }

    await scheduler.start();

    nowMs += 60_000;
    await scheduler.tick();
    nowMs += 60_000;
    await scheduler.tick();

    const afterSilentMessages = convStore
      .listMessages(main.id)
      .messages.filter((m) => m.origin === 'proactive');
    assert.equal(afterSilentMessages.length, 0);
    assert.equal(convStore.listUnconsumedMainDeltas().length, 0);

    nowMs += 60_000;
    await scheduler.tick();

    const afterAlertMessages = convStore
      .listMessages(main.id)
      .messages.filter((m) => m.origin === 'proactive');
    assert.equal(afterAlertMessages.length, 1);
    assert.equal(afterAlertMessages[0].content, '도쿄행 항공권 가격이 20% 하락했습니다!');

    assert.equal(observedWorkerPrompts.length, 3);
    assert.match(observedWorkerPrompts[2], /Prefers concise Korean briefings\./);
    assert.match(observedWorkerPrompts[2], /Tracking flight price drop\./);
    assert.match(observedWorkerPrompts[2], /NOTHING_NEW/);

    assert.ok(service.getActiveTurn(main.id));
    assert.equal(convStore.listConversations({ includeArchived: true }).length, 1);

    mainTurnGate.resolve();
    await activeTurn.done;

    const nextTurn = service.sendMessage({
      conversationId: main.id,
      text: '항공권 확인해줘',
    });
    assert.equal(nextTurn.queued, false);
    await nextTurn.done;

    const secondMainPrompt = observedMainPrompts[1];
    assert.ok(secondMainPrompt);
    assert.match(secondMainPrompt, /<context-delta>/);
    assert.match(secondMainPrompt, /\[proactive_delivered\]/);
    assert.match(secondMainPrompt, /도쿄행 항공권 가격이 20% 하락했습니다!/);
    assert.equal(convStore.listUnconsumedMainDeltas().length, 0);
  } finally {
    mainTurnGate.resolve();
    await scheduler.stop();
    await manager.closeAll();
    convStore.close();
    jobStore.close();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('scheduled L4 weekly reflection delivers checkinMessage proactively to Main when runtime is ready', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-weekly-checkin-'));
  let daemon;
  let client;

  try {
    await prepareConfiguredHome(homeDir);
    let tickCallback;
    const nowMs = Date.parse('2026-09-07T03:05:00+09:00');
    await writeFile(
      path.join(homeDir, '.sky', 'maintenance-state.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        dream: { lastSuccessfulTargetDate: '2026-09-06' },
        weeklyReflection: { lastSuccessfulTargetKey: '2026-W35' },
        monthlyReflection: { lastSuccessfulTargetKey: '2026-08' },
      })}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    const createSession = Object.assign(
      async () => ({
        sessionId: 'noop-session',
        async prompt() {},
        async abort() {},
        dispose() {},
        subscribe() {
          return () => {};
        },
      }),
      { backend: 'claude-agent-sdk' },
    );

    daemon = await startSkyd({
      homeDir,
      hostApi: { port: 0, host: '127.0.0.1' },
      runtimeDependencies: { createSession },
      runOperation: async (request) => {
        if (request.type === 'reflection' && request.period === 'weekly') {
          return {
            period: 'weekly',
            targetKey: request.targetKey,
            sourceCount: 5,
            targetFile: '/tmp/weekly.md',
            summary: 'Weekly reflection summary',
            checkinMessage: '지난주 회고를 마쳤어요. 미완료 항목 2건을 이번 주에 함께 정리해볼까요?',
          };
        }
        return {};
      },
      maintenanceTicker: {
        now: () => nowMs,
        setInterval(cb) {
          tickCallback = cb;
          return 'weekly-ticker';
        },
        clearInterval() {},
      },
    });

    await waitForRuntimeReady(daemon);

    const grant = await provisionHostLocalToken(daemon.paths.socketFile, 'weekly-test');
    client = await connectWs(daemon.hostApi.port, grant.token);
    await client.nextFrame();
    client.send({ type: 'subscribe_shell' });
    const shell = await client.nextMatching((frame) => frame.type === 'shell_snapshot');
    const mainId = shell.mainConversation.id;

    client.send({ type: 'subscribe_thread', conversationId: mainId });
    await client.nextMatching((frame) => frame.type === 'thread_snapshot');

    assert.ok(tickCallback);
    tickCallback();

    const created = await client.nextMatching(
      (frame) =>
        frame.type === 'thread_event' &&
        frame.event.type === 'message_created' &&
        frame.event.message.origin === 'proactive',
    );
    assert.equal(
      created.event.message.content,
      '지난주 회고를 마쳤어요. 미완료 항목 2건을 이번 주에 함께 정리해볼까요?',
    );
  } finally {
    await client?.close();
    await daemon?.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});
