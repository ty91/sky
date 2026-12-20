import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import WebSocket from 'ws';
import { createScheduledToolSpecs } from '../dist/agents/tools/schedule.js';
import { createHostEventBus } from '../dist/conversation/events.js';
import { createConversationManager } from '../dist/conversation/manager.js';
import { createConversationService } from '../dist/conversation/service.js';
import {
  MainConversationProtectedError,
  createInMemoryConversationStore,
  openConversationStore,
} from '../dist/conversation/store.js';
import { createNativeScheduledDispatcher } from '../dist/scheduler/native-dispatcher.js';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';
import { startSkyd } from '../dist/skyd/app.js';
import { provisionHostLocalToken } from '../dist/skyd/control-uds.js';

function tempDatabase() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sky-v7-store-'));
  return { dir, dbPath: path.join(dir, 'sky.db') };
}

function createTempSkyHome() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'sky-v7-service-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  return { rootDir, skyHome };
}

function createV6Database(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE schema_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO schema_meta (name, value) VALUES ('conversation_schema_version', '6');
    CREATE TABLE host_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO host_meta (key, value) VALUES ('host_id', '11111111-1111-4111-8111-111111111111');
    CREATE TABLE conversations (
      id              TEXT PRIMARY KEY,
      title           TEXT,
      source          TEXT NOT NULL DEFAULT 'app',
      model           TEXT,
      archived_at     INTEGER,
      last_message_at INTEGER,
      last_read_seq   INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE TABLE conversation_links (
      provider        TEXT NOT NULL,
      external_id     TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      created_at      INTEGER NOT NULL,
      PRIMARY KEY (provider, external_id),
      UNIQUE (conversation_id, provider)
    );
    CREATE TABLE conversation_sessions (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      backend         TEXT NOT NULL,
      session_id      TEXT NOT NULL,
      resume_ref      TEXT,
      model           TEXT NOT NULL,
      agent_name      TEXT NOT NULL,
      system_prompt   TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, backend)
    );
    CREATE TABLE conversation_messages (
      seq             INTEGER PRIMARY KEY AUTOINCREMENT,
      id              TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      turn_id         TEXT,
      command_id      TEXT,
      role            TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      status          TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('streaming', 'completed', 'interrupted', 'failed')),
      content         TEXT NOT NULL,
      external_id     TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE TABLE conversation_attachments (
      id              TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      message_id      TEXT REFERENCES conversation_messages (id) ON DELETE SET NULL,
      filename        TEXT NOT NULL,
      mime_type       TEXT NOT NULL,
      size_bytes      INTEGER NOT NULL,
      storage_path    TEXT NOT NULL,
      created_at      INTEGER NOT NULL
    );

    INSERT INTO conversations (id, title, source, model, last_message_at, last_read_seq, created_at, updated_at)
    VALUES
      ('legacy-conv-1', '기존 대화', 'app', 'anthropic/claude-opus-4-7', 2000, 1, 1000, 2000),
      ('legacy-conv-2', 'Slack Thread', 'slack_dm', NULL, 2500, 0, 1200, 2500);

    INSERT INTO conversation_messages (id, conversation_id, role, status, content, created_at, updated_at)
    VALUES
      ('msg-legacy-1', 'legacy-conv-1', 'user', 'completed', '프로젝트 마일스톤 정리해줘', 1500, 1500),
      ('msg-legacy-2', 'legacy-conv-2', 'assistant', 'completed', 'Release checklist is ready for review', 2500, 2500);
  `);
  db.close();
}

test('v6 to v7 migration converts existing conversations to side chats, creates singleton main, and backfills FTS5', () => {
  const { dir, dbPath } = tempDatabase();
  try {
    createV6Database(dbPath);
    const store = openConversationStore(dbPath);

    assert.equal(store.getHostId(), '11111111-1111-4111-8111-111111111111');

    const main = store.getMainConversation();
    assert.equal(main.kind, 'main');
    assert.equal(main.memoryPolicy, 'include');
    assert.equal(main.title, 'Sky');
    assert.equal(main.source, 'app');

    const legacy1 = store.get('legacy-conv-1');
    assert.equal(legacy1?.kind, 'side');
    assert.equal(legacy1?.memoryPolicy, 'exclude');
    assert.equal(legacy1?.title, '기존 대화');

    const legacy2 = store.get('legacy-conv-2');
    assert.equal(legacy2?.kind, 'side');
    assert.equal(legacy2?.memoryPolicy, 'exclude');
    assert.equal(legacy2?.source, 'slack_dm');

    const koreanHits = store.searchMessages({ query: '마일스톤' });
    assert.equal(koreanHits.length, 1);
    assert.equal(koreanHits[0].message.id, 'msg-legacy-1');
    assert.equal(koreanHits[0].conversationKind, 'side');
    assert.equal(koreanHits[0].conversationTitle, '기존 대화');

    const englishHits = store.searchMessages({ query: 'CHECKLIST' });
    assert.equal(englishHits.length, 1);
    assert.equal(englishHits[0].message.id, 'msg-legacy-2');

    store.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    const version = db
      .prepare("SELECT value FROM schema_meta WHERE name = 'conversation_schema_version'")
      .get();
    assert.equal(version.value, '7');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function defineV7StoreTests(name, createStore) {
  test(`${name}: singleton main invariants, protection against delete/archive, pinning, parentMessageId, and memory policy`, () => {
    const store = createStore();
    try {
      const main = store.getMainConversation();
      assert.equal(main.kind, 'main');
      assert.equal(main.memoryPolicy, 'include');
      assert.equal(store.ensureMainConversation().id, main.id);

      assert.throws(() => store.create({ kind: 'main' }));
      assert.throws(() => store.deleteConversation(main.id), MainConversationProtectedError);
      assert.throws(
        () => store.updateConversation(main.id, { archivedAt: Date.now() }),
        MainConversationProtectedError,
      );

      const renamedMain = store.updateConversation(main.id, { title: 'Sky Main', archivedAt: null });
      assert.equal(renamedMain.title, 'Sky Main');

      const mainMsg = store.appendMessage({
        conversationId: main.id,
        role: 'user',
        origin: 'user',
        content: '메인 대화 메시지',
        createdAt: 1000,
      });

      const sideRecent = store.create({
        id: 'side-recent',
        title: 'Recent Side',
        createdAt: 2000,
      });
      const sidePinned = store.create({
        id: 'side-pinned',
        title: 'Pinned Side',
        parentMessageId: mainMsg.id,
        pinnedAt: 5000,
        memoryPolicy: 'include',
        createdAt: 1500,
      });
      assert.equal(sideRecent.kind, 'side');
      assert.equal(sideRecent.memoryPolicy, 'exclude');
      assert.equal(sidePinned.parentMessageId, mainMsg.id);
      assert.equal(sidePinned.pinnedAt, 5000);
      assert.equal(sidePinned.memoryPolicy, 'include');

      store.appendMessage({
        conversationId: sideRecent.id,
        role: 'user',
        content: '메모리 제외 메시지',
        createdAt: 3000,
      });
      const includedSideMsg = store.appendMessage({
        conversationId: sidePinned.id,
        role: 'user',
        content: '메모리 포함 사이드 메시지',
        createdAt: 2500,
      });

      assert.deepEqual(
        store.listConversations({ kind: 'side' }).map((item) => item.id),
        [sidePinned.id, sideRecent.id],
      );
      assert.deepEqual(
        store.listConversations().map((item) => item.id),
        [main.id, sidePinned.id, sideRecent.id],
      );

      store.updateConversation(sidePinned.id, { pinnedAt: null });
      assert.deepEqual(
        store.listConversations({ kind: 'side' }).map((item) => item.id),
        [sideRecent.id, sidePinned.id],
      );

      const streamingMainMsg = store.appendMessage({
        conversationId: main.id,
        role: 'assistant',
        status: 'streaming',
        content: '아직 스트리밍 중',
        createdAt: 2600,
      });
      assert.equal(streamingMainMsg.status, 'streaming');

      const memoryMessages = store.listMessagesForMemory();
      assert.deepEqual(
        memoryMessages.map((msg) => msg.id),
        [mainMsg.id, includedSideMsg.id],
      );
      assert.equal(memoryMessages[0].conversationKind, 'main');
      assert.equal(memoryMessages[1].conversationKind, 'side');
      assert.equal(memoryMessages[1].conversationTitle, 'Pinned Side');
      assert.deepEqual(
        store.listMessagesForMemory({ afterSeq: mainMsg.seq }).map((msg) => msg.id),
        [includedSideMsg.id],
      );
      assert.deepEqual(
        store.listMessagesForMemory({ startTime: 2000, endTime: 3000 }).map((msg) => msg.id),
        [includedSideMsg.id],
      );
      assert.deepEqual(
        store.listMessagesForMemory({ startTime: 2000, endTime: 2500 }).map((msg) => msg.id),
        [],
      );

      assert.equal(store.getMeta('l2_memory_cursor_seq'), undefined);
      store.setMeta('l2_memory_cursor_seq', '42');
      assert.equal(store.getMeta('l2_memory_cursor_seq'), '42');
      store.setMeta('l2_memory_cursor_seq', '99');
      assert.equal(store.getMeta('l2_memory_cursor_seq'), '99');

      const nested = store.create({
        id: 'side-nested',
        parentMessageId: includedSideMsg.id,
      });
      assert.equal(nested.parentMessageId, includedSideMsg.id);
      assert.equal(store.deleteConversation(sidePinned.id), true);
      assert.equal(store.get(nested.id)?.parentMessageId, undefined);
    } finally {
      store.close();
    }
  });

  test(`${name}: conversation_segments CRUD and metrics`, () => {
    const store = createStore();
    try {
      const main = store.getMainConversation();
      assert.equal(store.getActiveSegment(main.id), undefined);

      const seg1 = store.createSegment({
        conversationId: main.id,
        backend: 'claude-agent-sdk',
        sessionId: 'sess-1',
        resumeRef: 'sess-1',
        model: 'anthropic/claude-opus-4-7',
        startSeq: 1,
        createdAt: 1000,
      });
      assert.equal(seg1.segmentIndex, 1);
      assert.equal(seg1.status, 'active');
      assert.equal(seg1.turnCount, 0);
      assert.equal(store.getActiveSegment(main.id, 'claude-agent-sdk')?.id, seg1.id);
      assert.equal(store.getActiveSegment(main.id, 'pi'), undefined);

      const updated = store.updateSegment(seg1.id, {
        turnCount: 4,
        lastInputTokens: 42000,
        lastCacheReadTokens: 31000,
        lastCacheWriteTokens: 5000,
        lastTurnAt: 2000,
      });
      assert.equal(updated?.turnCount, 4);
      assert.equal(updated?.lastInputTokens, 42000);
      assert.equal(updated?.lastCacheReadTokens, 31000);
      assert.equal(updated?.lastCacheWriteTokens, 5000);
      assert.equal(updated?.lastTurnAt, 2000);

      const closed = store.closeSegment(seg1.id, {
        status: 'rolled_over',
        endSeq: 12,
        handoffSummary: 'Completed Phase 1 planning',
        closedAt: 3000,
      });
      assert.equal(closed?.status, 'rolled_over');
      assert.equal(closed?.endSeq, 12);
      assert.equal(closed?.handoffSummary, 'Completed Phase 1 planning');
      assert.equal(closed?.closedAt, 3000);
      assert.equal(store.getActiveSegment(main.id), undefined);

      const seg2 = store.createSegment({
        conversationId: main.id,
        backend: 'claude-agent-sdk',
        sessionId: 'sess-2',
        model: 'anthropic/claude-opus-4-7',
        startSeq: 13,
        createdAt: 4000,
      });
      assert.equal(seg2.segmentIndex, 2);
      assert.equal(store.getActiveSegment(main.id)?.id, seg2.id);

      assert.deepEqual(
        store.listSegments(main.id).map((seg) => seg.segmentIndex),
        [2, 1],
      );
      assert.deepEqual(
        store.listSegments(main.id, 1).map((seg) => seg.segmentIndex),
        [2],
      );
    } finally {
      store.close();
    }
  });

  test(`${name}: main_pending_deltas enqueue and consume lifecycle`, () => {
    const store = createStore();
    try {
      const d1 = store.enqueueMainDelta({
        kind: 'proactive_delivered',
        sourceId: 'job-1',
        summary: 'Morning briefing delivered',
        createdAt: 1000,
      });
      const d2 = store.enqueueMainDelta({
        kind: 'side_chat_promoted',
        sourceId: 'side-1',
        summary: 'Design review promoted',
        createdAt: 2000,
      });
      const d3 = store.enqueueMainDelta({
        kind: 'task_completed',
        sourceId: 'task-1',
        summary: 'Build completed',
        createdAt: 3000,
      });

      assert.deepEqual(
        store.listUnconsumedMainDeltas().map((delta) => delta.id),
        [d1.id, d2.id, d3.id],
      );

      assert.equal(store.consumeMainDeltas([d1.id, d2.id], 'seg-1'), 2);
      assert.equal(store.consumeMainDeltas([d1.id, d2.id], 'seg-2'), 0);

      assert.deepEqual(
        store.listUnconsumedMainDeltas().map((delta) => delta.id),
        [d3.id],
      );
    } finally {
      store.close();
    }
  });

  test(`${name}: Korean and English searchMessages supports FTS5 trigram, short query fallback, scopes, and updates`, () => {
    const store = createStore();
    try {
      const main = store.getMainConversation();
      const side = store.create({ id: 'side-search', title: '아키텍처 검토' });

      const m1 = store.appendMessage({
        conversationId: main.id,
        role: 'user',
        content: '오늘 저녁에 비 온대? AI 모델 배포 체크해줘',
        createdAt: 1000,
      });
      const m2 = store.appendMessage({
        conversationId: side.id,
        role: 'assistant',
        content: 'Kubernetes 배포 파이프라인 설계안입니다. 할일 목록도 정리했어요.',
        createdAt: 2000,
      });

      const koLong = store.searchMessages({ query: '파이프라인' });
      assert.deepEqual(
        koLong.map((hit) => hit.message.id),
        [m2.id],
      );
      assert.equal(koLong[0].conversationKind, 'side');
      assert.equal(koLong[0].conversationTitle, '아키텍처 검토');
      assert.ok(koLong[0].snippet.includes('파이프라인'));

      const enCase = store.searchMessages({ query: 'kubernetes' });
      assert.deepEqual(
        enCase.map((hit) => hit.message.id),
        [m2.id],
      );

      const shortKo = store.searchMessages({ query: '비' });
      assert.deepEqual(
        shortKo.map((hit) => hit.message.id),
        [m1.id],
      );

      const shortEn = store.searchMessages({ query: 'ai' });
      assert.deepEqual(
        shortEn.map((hit) => hit.message.id),
        [m1.id],
      );

      const multiTerm = store.searchMessages({ query: '배포 AI' });
      assert.deepEqual(
        multiTerm.map((hit) => hit.message.id),
        [m1.id],
      );

      const mainOnly = store.searchMessages({ query: '배포', scope: 'main' });
      assert.deepEqual(
        mainOnly.map((hit) => hit.message.id),
        [m1.id],
      );

      const sideOnly = store.searchMessages({ query: '배포', scope: 'side' });
      assert.deepEqual(
        sideOnly.map((hit) => hit.message.id),
        [m2.id],
      );

      store.updateMessage(m2.id, { content: 'Nomad 클러스터 배포 계획으로 변경되었습니다.' });
      assert.equal(store.searchMessages({ query: 'Kubernetes' }).length, 0);
      assert.deepEqual(
        store.searchMessages({ query: '클러스터' }).map((hit) => hit.message.id),
        [m2.id],
      );

      assert.equal(store.searchMessages({ query: '   ' }).length, 0);
    } finally {
      store.close();
    }
  });
}

defineV7StoreTests('sqlite conversation store v7', () => openConversationStore(':memory:'));
defineV7StoreTests('in-memory conversation store v7', () => createInMemoryConversationStore());

function createFakeSessionFactory(onPrompt) {
  let seq = 0;
  return Object.assign(
    async () => {
      const sessionId = `fake-v7-session-${++seq}`;
      const listeners = new Set();
      return {
        sessionId,
        prompt: async (text) => {
          await onPrompt(
            text,
            (event) => {
              for (const listener of listeners) listener(event);
            },
            sessionId,
          );
        },
        abort: async () => {},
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

test('ConversationService promoteSideChatToMain, rolloverMainSegment, and scheduled reminder to main thread', async () => {
  const { rootDir, skyHome } = createTempSkyHome();
  const store = openConversationStore(skyHome);
  const jobStore = openScheduledJobStore(':memory:');
  const eventBus = createHostEventBus();
  const events = [];
  eventBus.subscribe((event) => events.push(event));

  const seenSessionIds = [];
  const manager = createConversationManager({
    defaultCwd: skyHome.workspaceDir,
    store,
    createSession: createFakeSessionFactory(async (text, emit, sessionId) => {
      seenSessionIds.push(sessionId);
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
    agentConfigFactory: () => ({
      name: 'main',
      systemPrompt: 'system',
      model: 'anthropic/claude-opus-4-7',
      tools: ['Read'],
    }),
  });

  try {
    const main = service.getMainConversation();
    assert.equal(main.kind, 'main');
    assert.equal(service.createConversation({ kind: 'main' }).id, main.id);
    await assert.rejects(() => service.deleteConversation(main.id), MainConversationProtectedError);

    const side = service.createSideChat({ title: 'API 스펙 논의' });
    assert.equal(side.kind, 'side');
    assert.deepEqual(
      service.listSideChats().map((c) => c.id),
      [side.id],
    );

    const sideSent = service.sendMessage({ conversationId: side.id, text: 'WS 스키마 정리해줘' });
    assert.equal(sideSent.queued, false);
    await sideSent.done;

    const promoted = service.promoteSideChatToMain(side.id, 'WS 스키마 최종 확정 완료');
    assert.equal(promoted.mainMessage.conversationId, main.id);
    assert.equal(promoted.mainMessage.role, 'assistant');
    assert.equal(promoted.mainMessage.origin, 'promoted');
    assert.match(promoted.mainMessage.content, /API 스펙 논의/);
    assert.match(promoted.mainMessage.content, new RegExp(side.id));
    assert.match(promoted.mainMessage.content, /WS 스키마 최종 확정 완료/);
    assert.equal(promoted.delta.kind, 'side_chat_promoted');
    assert.equal(promoted.delta.sourceId, side.id);
    assert.ok(
      events.some(
        (event) => event.type === 'message_created' && event.message.id === promoted.mainMessage.id,
      ),
    );

    const firstMainTurn = service.sendMessage({ conversationId: main.id, text: '첫 턴' });
    await firstMainTurn.done;
    const activeSeg = service.getActiveSegment(main.id);
    assert.ok(activeSeg);
    assert.equal(activeSeg.sessionId, seenSessionIds[seenSessionIds.length - 1]);
    assert.equal(activeSeg.turnCount, 1);

    const rolled = await service.rolloverMainSegment('Manual rollover');
    assert.equal(rolled.closedSegment?.id, activeSeg.id);
    assert.equal(rolled.closedSegment?.status, 'rolled_over');
    assert.equal(service.getActiveSegment(main.id), undefined);

    const secondMainTurn = service.sendMessage({ conversationId: main.id, text: '롤오버 이후 턴' });
    await secondMainTurn.done;
    assert.notEqual(
      seenSessionIds[seenSessionIds.length - 1],
      seenSessionIds[seenSessionIds.length - 2],
    );

    const tools = createScheduledToolSpecs({
      store: jobStore,
      now: () => 1_700_000_000_000,
      createId: () => 'job-main-1',
    });
    const scheduleTool = tools.find((tool) => tool.name === 'schedule_reminder');
    const scheduled = await scheduleTool.execute({
      when: '2027-01-15T09:00:00+09:00',
      title: '치과 예약 확인',
      prompt: '치과 예약 확인하라고 알려줘',
    });
    assert.equal(scheduled.isError, undefined);
    assert.equal(jobStore.get('job-main-1')?.threadStrategy, 'main');

    const dispatcher = createNativeScheduledDispatcher({
      conversationService: service,
      scheduledJobStore: jobStore,
    });
    const claimed = jobStore.claim('job-main-1', 1_800_000_000_000);
    await dispatcher.dispatch(claimed);

    assert.equal(service.listSideChats().length, 1);
    const mainMessages = service.listMessages(main.id).messages;
    const proactiveMsg = mainMessages[mainMessages.length - 1];
    assert.equal(proactiveMsg.origin, 'proactive');
    assert.match(proactiveMsg.content, /치과 예약 확인/);
  } finally {
    await manager.closeAll();
    jobStore.close();
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('scheduler store migrates legacy new-root check constraint so main threadStrategy jobs work', () => {
  const { dir, dbPath } = tempDatabase();
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE scheduled_jobs (
        id              TEXT PRIMARY KEY,
        title           TEXT NOT NULL,
        kind            TEXT NOT NULL CHECK (kind IN ('once', 'cron')),
        next_run_at     INTEGER NOT NULL,
        cron_expr       TEXT,
        timezone        TEXT NOT NULL,
        target_channel  TEXT NOT NULL,
        thread_strategy TEXT NOT NULL CHECK (thread_strategy = 'new-root'),
        delivery_mode   TEXT NOT NULL CHECK (delivery_mode = 'agent'),
        prompt          TEXT NOT NULL,
        status          TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'cancelled', 'failed')),
        created_at      INTEGER NOT NULL,
        last_run_at     INTEGER,
        run_count       INTEGER NOT NULL DEFAULT 0,
        last_error      TEXT
      );
      INSERT INTO scheduled_jobs VALUES
        ('legacy-job', 'Legacy', 'once', 2000, NULL, 'Asia/Seoul', 'app', 'new-root', 'agent', 'hi', 'pending', 1000, NULL, 0, NULL);
    `);
    db.close();

    const store = openScheduledJobStore(dbPath);
    assert.equal(store.get('legacy-job')?.threadStrategy, 'new-root');
    const created = store.create({
      id: 'main-job',
      title: 'Main Reminder',
      kind: 'once',
      nextRunAt: 3000,
      timezone: 'Asia/Seoul',
      targetChannel: 'app',
      threadStrategy: 'main',
      deliveryMode: 'agent',
      prompt: 'ping',
      createdAt: 1500,
    });
    assert.equal(created.threadStrategy, 'main');
    assert.equal(store.get('main-job')?.threadStrategy, 'main');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function prepareConfiguredHome(homeDir) {
  const skyRoot = path.join(homeDir, '.sky');
  const workspace = path.join(skyRoot, 'workspace');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(path.join(workspace, 'SOUL.md'), '# Host Soul\n', 'utf8');
  await writeFile(
    path.join(skyRoot, 'settings.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      agentBackend: 'claude-agent-sdk',
      model: 'anthropic/claude-opus-4-7',
      effort: 'high',
      workspace,
    })}\n`,
    { mode: 0o600 },
  );
  await writeFile(
    path.join(skyRoot, 'secrets.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      secrets: {
        'claudeAgentSdk.oauthToken': {
          value: 'sk-ant-oat01-host-v7-token',
          updatedAt: '2026-08-03T00:00:00.000Z',
        },
      },
    })}\n`,
    { mode: 0o600 },
  );
}

async function waitForRuntimeReady(daemon, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (daemon.status().runtime.state === 'ready') return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for runtime ready; state=${daemon.status().runtime.state}`);
}

function connectWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const queue = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8'));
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
      const nextFrame = (predicate = () => true, timeoutMs = 5_000) => {
        const queuedIndex = queue.findIndex(predicate);
        if (queuedIndex !== -1) {
          return Promise.resolve(queue.splice(queuedIndex, 1)[0]);
        }
        return new Promise((resolveFrame, rejectFrame) => {
          const timer = setTimeout(() => {
            const index = waiters.indexOf(entry);
            if (index !== -1) waiters.splice(index, 1);
            rejectFrame(new Error('Timed out waiting for WebSocket frame.'));
          }, timeoutMs);
          const entry = { predicate, resolve: resolveFrame, timer };
          waiters.push(entry);
        });
      };

      const sendCommand = async (requestId, command, payload = {}) => {
        ws.send(JSON.stringify({ type: 'command', requestId, command, payload }));
        return nextFrame((frame) => frame.type === 'command_result' && frame.requestId === requestId);
      };

      resolve({ ws, nextFrame, sendCommand });
    });

    ws.once('error', reject);
  });
}

test('Host WebSocket v7 exposes mainConversation, sideChats, activeTasks, and v7 commands', async () => {
  const homeDir = await mkdtemp(path.join(tmpdir(), 'sky-host-v7-'));
  await prepareConfiguredHome(homeDir);
  const daemon = await startSkyd({
    homeDir,
    supervisionMode: 'foreground',
    productVersion: 'v7-test',
    hostApi: { host: '127.0.0.1', port: 0, detectMagicDnsName: async () => null },
    runtimeDependencies: {
      createSession: createFakeSessionFactory(async (text, emit) => {
        emit({ type: 'text_delta', delta: `Echo: ${text}` });
        emit({ type: 'assistant_message', text: `Echo: ${text}` });
        emit({ type: 'turn_end', text: `Echo: ${text}` });
      }),
    },
  });

  try {
    await waitForRuntimeReady(daemon);
    const local = await provisionHostLocalToken(daemon.paths.socketFile, { name: 'V7 Client' });
    const client = await connectWs(`ws://127.0.0.1:${daemon.hostApi.port}/v1/ws`, {
      authorization: `Bearer ${local.token}`,
    });

    await client.nextFrame((frame) => frame.type === 'hello');
    client.ws.send(JSON.stringify({ type: 'subscribe_shell' }));
    const snap = await client.nextFrame((frame) => frame.type === 'shell_snapshot');

    assert.ok(snap.mainConversation);
    assert.equal(snap.mainConversation.kind, 'main');
    assert.equal(snap.mainConversation.memoryPolicy, 'include');
    assert.deepEqual(snap.sideChats, []);
    assert.deepEqual(snap.activeTasks, []);
    assert.equal(snap.conversations.length, 1);

    const mainId = snap.mainConversation.id;

    const deleteMain = await client.sendCommand('del-main', 'delete_conversation', {
      conversationId: mainId,
    });
    assert.equal(deleteMain.ok, false);
    assert.equal(deleteMain.error.code, 'main_conversation_protected');

    const archiveMain = await client.sendCommand('arch-main', 'update_conversation', {
      conversationId: mainId,
      archived: true,
    });
    assert.equal(archiveMain.ok, false);
    assert.equal(archiveMain.error.code, 'main_conversation_protected');

    const mainSend = await client.sendCommand('send-main', 'send_message', {
      conversationId: mainId,
      text: '메인에서 검색될 키워드 텔레메트리',
    });
    assert.equal(mainSend.ok, true);
    await client.nextFrame(
      (frame) => frame.type === 'shell_event' && frame.event.type === 'turn_completed',
    );

    const createdSide = await client.sendCommand('side-1', 'create_side_chat', {
      title: '사이드 리서치',
      parentMessageId: mainSend.result.userMessage.id,
      memoryPolicy: 'include',
      pinned: true,
    });
    assert.equal(createdSide.ok, true);
    assert.equal(createdSide.result.kind, 'side');
    assert.equal(createdSide.result.memoryPolicy, 'include');
    assert.equal(createdSide.result.parentMessageId, mainSend.result.userMessage.id);
    assert.ok(typeof createdSide.result.pinnedAt === 'number');

    const sideId = createdSide.result.id;
    const updatedSide = await client.sendCommand('upd-side', 'update_conversation', {
      conversationId: sideId,
      pinned: false,
      memoryPolicy: 'exclude',
    });
    assert.equal(updatedSide.ok, true);
    assert.equal(updatedSide.result.pinnedAt, undefined);
    assert.equal(updatedSide.result.memoryPolicy, 'exclude');

    const sideSend = await client.sendCommand('send-side', 'send_message', {
      conversationId: sideId,
      text: '사이드에서 검색될 키워드 벤치마크',
    });
    assert.equal(sideSend.ok, true);
    await client.nextFrame(
      (frame) => frame.type === 'shell_event' && frame.event.type === 'turn_completed',
    );

    const promoted = await client.sendCommand('promo-1', 'promote_side_chat', {
      conversationId: sideId,
      summary: '벤치마크 결과 요약 승격',
    });
    assert.equal(promoted.ok, true);
    assert.equal(promoted.result.mainMessage.origin, 'promoted');
    assert.equal(promoted.result.delta.kind, 'side_chat_promoted');

    const searchMain = await client.sendCommand('search-1', 'search_messages', {
      query: '텔레메트리',
      scope: 'main',
    });
    assert.equal(searchMain.ok, true);
    assert.ok(searchMain.result.results.length >= 1);
    assert.equal(searchMain.result.results[0].conversationKind, 'main');

    const searchSide = await client.sendCommand('search-2', 'search_messages', {
      query: '벤치마크',
      scope: 'side',
    });
    assert.equal(searchSide.ok, true);
    assert.ok(searchSide.result.results.length >= 1);
    assert.equal(searchSide.result.results[0].conversationId, sideId);

    const rollover = await client.sendCommand('roll-1', 'rollover_main_segment', {
      reason: 'User requested fresh segment',
    });
    assert.equal(rollover.ok, true);
    assert.equal(rollover.result.rolledOver, true);

    client.ws.close();
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});
