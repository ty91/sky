import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createHistoryToolSpecs,
  LIST_CONVERSATIONS_TOOL_NAME,
  LIST_SEGMENTS_TOOL_NAME,
  parseHistoryTimeBound,
  READ_HISTORY_WINDOW_TOOL_NAME,
  SEARCH_HISTORY_TOOL_NAME,
} from '../dist/agents/tools/history.js';
import { startBotRuntime } from '../dist/bot.js';
import {
  createInMemoryConversationStore,
  openConversationStore,
} from '../dist/conversation/store.js';
import { createRuntimeController } from '../dist/runtime/controller.js';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';

function createTempStore() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'sky-history-tools-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  const store = openConversationStore(skyHome);
  return { rootDir, skyHome, store };
}

function getTool(tools, name) {
  const tool = tools.find((entry) => entry.name === name);
  assert.ok(tool, `expected tool ${name}`);
  return tool;
}

test('search_history searches Korean and English messages across scopes with KST timestamps', async () => {
  const { rootDir, store } = createTempStore();

  try {
    const main = store.ensureMainConversation();
    const side = store.create({ kind: 'side', title: 'Architecture Notes' });

    const baseTime = Date.parse('2026-12-20T03:10:00Z');
    const m1 = store.appendMessage({
      conversationId: main.id,
      role: 'user',
      content: '치과 예약을 다음 주 화요일로 옮겼어',
      createdAt: baseTime,
    });
    store.appendMessage({
      conversationId: main.id,
      role: 'assistant',
      content: '네, 치과 예약 변경 사항 기억해두겠습니다.',
      createdAt: baseTime + 60_000,
    });
    const s1 = store.appendMessage({
      conversationId: side.id,
      role: 'user',
      content: 'Let us verify KV cache hit rate telemetry in Claude SDK',
      createdAt: baseTime + 120_000,
    });
    store.appendMessage({
      conversationId: side.id,
      role: 'assistant',
      content: '치과가 아니라 캐시 텔레메트리 이야기입니다.',
      createdAt: baseTime + 180_000,
    });

    const tools = createHistoryToolSpecs({ store });
    const searchTool = getTool(tools, SEARCH_HISTORY_TOOL_NAME);

    const koreanShort = await searchTool.execute({ query: '치과', scope: 'all' });
    assert.equal(koreanShort.isError, undefined);
    assert.equal(koreanShort.details.count, 3);
    assert.ok(koreanShort.content[0].text.includes('2026-12-20 12:10 KST'));
    assert.ok(koreanShort.content[0].text.includes(`seq ${m1.seq}`));

    const koreanMainOnly = await searchTool.execute({ query: '치과 예약', scope: 'main' });
    assert.equal(koreanMainOnly.details.count, 2);
    assert.ok(koreanMainOnly.details.matches.every((m) => m.conversationKind === 'main'));

    const englishSide = await searchTool.execute({ query: 'telemetry', scope: 'side' });
    assert.equal(englishSide.details.count, 1);
    assert.equal(englishSide.details.matches[0].conversationId, side.id);
    assert.equal(englishSide.details.matches[0].conversationTitle, 'Architecture Notes');
    assert.equal(englishSide.details.matches[0].seq, s1.seq);
    assert.ok(englishSide.content[0].text.includes('KV cache hit rate telemetry'));

    const convFiltered = await searchTool.execute({
      query: '치과',
      conversationId: side.id,
      limit: 5,
    });
    assert.equal(convFiltered.details.count, 1);
    assert.equal(convFiltered.details.matches[0].conversationId, side.id);

    const noMatch = await searchTool.execute({ query: '존재하지않는단어xyz' });
    assert.equal(noMatch.details.count, 0);
    assert.match(noMatch.content[0].text, /No matching messages found/);
  } finally {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('read_history_window returns bounded message window around target seq and handles missing conversations', async () => {
  const { rootDir, store } = createTempStore();

  try {
    const main = store.ensureMainConversation();
    const baseTime = Date.parse('2026-12-20T04:00:00Z');
    const created = [];
    for (let i = 1; i <= 40; i += 1) {
      created.push(
        store.appendMessage({
          conversationId: main.id,
          role: i % 2 === 1 ? 'user' : 'assistant',
          content: `메시지 번호 ${i} (message-${i})`,
          createdAt: baseTime + i * 60_000,
        }),
      );
    }

    const tools = createHistoryToolSpecs({ store });
    const windowTool = getTool(tools, READ_HISTORY_WINDOW_TOOL_NAME);

    const targetSeq = created[19].seq;
    const defaultWindow = await windowTool.execute({
      conversationId: main.id,
      aroundSeq: targetSeq,
    });
    assert.equal(defaultWindow.isError, undefined);
    assert.equal(defaultWindow.details.count, 11);
    assert.equal(defaultWindow.details.messages[0].seq, created[14].seq);
    assert.equal(defaultWindow.details.messages[5].seq, targetSeq);
    assert.equal(defaultWindow.details.messages[10].seq, created[24].seq);
    assert.equal(defaultWindow.details.hasMoreBefore, true);
    assert.equal(defaultWindow.details.hasMoreAfter, true);
    assert.ok(defaultWindow.content[0].text.includes('메시지 번호 20'));
    assert.ok(defaultWindow.content[0].text.includes('KST'));

    const cappedWindow = await windowTool.execute({
      conversationId: main.id,
      aroundSeq: targetSeq,
      before: 25,
      after: 25,
    });
    assert.equal(cappedWindow.isError, undefined);
    assert.ok(cappedWindow.details.count <= 30);

    const missingConv = await windowTool.execute({
      conversationId: 'does-not-exist',
      aroundSeq: 1,
    });
    assert.equal(missingConv.isError, true);
  } finally {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('parseHistoryTimeBound interprets KST date-only, local datetime, and explicit offset timestamps', () => {
  assert.equal(
    parseHistoryTimeBound('2026-12-20', 'start'),
    Date.parse('2026-12-20T00:00:00.000+09:00'),
  );
  assert.equal(
    parseHistoryTimeBound('2026-12-20', 'end'),
    Date.parse('2026-12-20T23:59:59.999+09:00'),
  );
  assert.equal(
    parseHistoryTimeBound('2026-12-20 18:30', 'start'),
    Date.parse('2026-12-20T18:30:00.000+09:00'),
  );
  assert.equal(
    parseHistoryTimeBound('2026-12-20 18:30', 'end'),
    Date.parse('2026-12-20T18:30:59.999+09:00'),
  );
  assert.equal(
    parseHistoryTimeBound('2026-12-20T09:00:00Z', 'start'),
    Date.parse('2026-12-20T09:00:00Z'),
  );
  assert.equal(parseHistoryTimeBound('2026-02-30', 'start'), undefined);
  assert.equal(parseHistoryTimeBound('not-a-date', 'start'), undefined);
});

for (const [storeLabel, makeStore] of [
  [
    'sqlite',
    () => {
      const { rootDir, store } = createTempStore();
      return {
        store,
        cleanup: () => {
          store.close();
          rmSync(rootDir, { recursive: true, force: true });
        },
      };
    },
  ],
  [
    'in-memory',
    () => {
      const store = createInMemoryConversationStore();
      return {
        store,
        cleanup: () => {
          store.close();
        },
      };
    },
  ],
]) {
  test(`${storeLabel}: list_conversations, list_segments, search_history filters/fallback/titles/segments, and read_history_window modes`, async () => {
    const { store, cleanup } = makeStore();

    try {
      const main = store.ensureMainConversation();
      const activeSide = store.create({
        kind: 'side',
        title: '인프라 배포 계획',
        memoryPolicy: 'exclude',
        createdAt: Date.parse('2026-12-18T10:00:00+09:00'),
      });
      const archivedSide = store.create({
        kind: 'side',
        title: '세금 정산 메모',
        memoryPolicy: 'exclude',
        createdAt: Date.parse('2026-12-10T10:00:00+09:00'),
      });
      store.updateConversation(archivedSide.id, {
        archivedAt: Date.parse('2026-12-12T10:00:00+09:00'),
      });

      const day1Morning = Date.parse('2026-12-18T09:30:00+09:00');
      const day1Evening = Date.parse('2026-12-18T20:15:00+09:00');
      const day2Morning = Date.parse('2026-12-19T10:00:00+09:00');

      const m1 = store.appendMessage({
        conversationId: main.id,
        turnId: 'turn-1',
        role: 'user',
        origin: 'user',
        content: '치과 예약변경 확인했어, 다음 주 화요일 오전이야',
        createdAt: day1Morning,
      });
      const m2 = store.appendMessage({
        conversationId: main.id,
        turnId: 'turn-1',
        role: 'assistant',
        origin: 'proactive',
        content: '알겠습니다. 화요일 오전 치과 일정 리마인더를 준비해둘게요.',
        createdAt: day1Morning + 60_000,
      });
      const m3 = store.appendMessage({
        conversationId: main.id,
        turnId: 'turn-2',
        role: 'user',
        origin: 'user',
        content: '저녁에는 릴리즈 체크리스트 검토하자',
        createdAt: day1Evening,
      });
      const m4 = store.appendMessage({
        conversationId: main.id,
        turnId: 'turn-2',
        role: 'assistant',
        status: 'interrupted',
        content: '릴리즈 체크리스트 초안을 정리하다가 중단되었습니다.',
        createdAt: day1Evening + 60_000,
      });
      store.appendMessage({
        conversationId: main.id,
        turnId: 'turn-current',
        role: 'user',
        content: '치과 예약변경 언제였지?',
        createdAt: day2Morning,
      });
      store.appendMessage({
        conversationId: main.id,
        turnId: 'turn-current',
        role: 'assistant',
        status: 'streaming',
        content: '',
        createdAt: day2Morning + 1_000,
      });
      store.appendMessage({
        conversationId: main.id,
        turnId: 'turn-failed',
        role: 'assistant',
        status: 'failed',
        content: '치과 예약변경 실패한 응답',
        createdAt: day1Morning + 120_000,
      });

      store.appendMessage({
        conversationId: activeSide.id,
        role: 'user',
        content: '도커 이미지 빌드 캐시 최적화 방법 정리해줘',
        createdAt: Date.parse('2026-12-18T15:00:00+09:00'),
      });
      const archivedMsg = store.appendMessage({
        conversationId: archivedSide.id,
        role: 'user',
        content: '연말정산 영수증은 홈택스에서 내려받았고 치과 의료비도 포함됐어',
        createdAt: Date.parse('2026-12-11T14:00:00+09:00'),
      });

      const seg1 = store.createSegment({
        conversationId: main.id,
        backend: 'claude-agent-sdk',
        sessionId: 'seg-1',
        model: 'anthropic/claude-opus-4-7',
        status: 'rolled_over',
        startSeq: m1.seq,
        turnCount: 4,
        handoffSummary: '병원 방문 일정과 항공권 마일리지 정산을 논의함',
        createdAt: day1Morning,
        lastTurnAt: day1Evening,
      });
      store.closeSegment(seg1.id, {
        status: 'rolled_over',
        endSeq: m4.seq,
        handoffSummary: '병원 방문 일정과 항공권 마일리지 정산을 논의함',
        closedAt: day1Evening + 300_000,
      });

      store.createAttachment({
        conversationId: main.id,
        messageId: m2.id,
        filename: 'dentist-schedule.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 4096,
        storagePath: '/tmp/attachments/dentist-schedule.pdf',
      });

      const tools = createHistoryToolSpecs({
        store,
        getCurrentTurnId: () => 'turn-current',
      });
      const listConversationsTool = getTool(tools, LIST_CONVERSATIONS_TOOL_NAME);
      const listSegmentsTool = getTool(tools, LIST_SEGMENTS_TOOL_NAME);
      const searchTool = getTool(tools, SEARCH_HISTORY_TOOL_NAME);
      const readTool = getTool(tools, READ_HISTORY_WINDOW_TOOL_NAME);

      const allConvs = await listConversationsTool.execute({});
      assert.equal(allConvs.isError, undefined);
      assert.equal(allConvs.details.count, 3);
      const archivedEntry = allConvs.details.conversations.find(
        (c) => c.conversationId === archivedSide.id,
      );
      assert.ok(archivedEntry);
      assert.equal(archivedEntry.archived, true);
      assert.equal(archivedEntry.memoryPolicy, 'exclude');

      const activeOnlyConvs = await listConversationsTool.execute({ includeArchived: false });
      assert.equal(activeOnlyConvs.details.count, 2);

      const titleFilteredConvs = await listConversationsTool.execute({ titleQuery: '배포' });
      assert.equal(titleFilteredConvs.details.count, 1);
      assert.equal(titleFilteredConvs.details.conversations[0].conversationId, activeSide.id);

      const dateFilteredConvs = await listConversationsTool.execute({
        from: '2026-12-10',
        to: '2026-12-13',
      });
      assert.equal(dateFilteredConvs.details.count, 1);
      assert.equal(dateFilteredConvs.details.conversations[0].conversationId, archivedSide.id);

      const segments = await listSegmentsTool.execute({ conversationId: 'main' });
      assert.equal(segments.isError, undefined);
      assert.equal(segments.details.count, 1);
      assert.equal(segments.details.segments[0].startSeq, m1.seq);
      assert.equal(segments.details.segments[0].endSeq, m4.seq);
      assert.ok(segments.content[0].text.includes('항공권 마일리지'));

      const outOfRangeSegments = await listSegmentsTool.execute({
        from: '2026-12-01',
        to: '2026-12-05',
      });
      assert.equal(outOfRangeSegments.details.count, 0);

      const mixedKorean = await searchTool.execute({ query: '치과 예약변경' });
      assert.equal(mixedKorean.isError, undefined);
      assert.equal(mixedKorean.details.matchMode, 'exact_all');
      assert.equal(mixedKorean.details.count, 1);
      assert.equal(mixedKorean.details.matches[0].seq, m1.seq);

      const archivedIncludedByDefault = await searchTool.execute({ query: '치과' });
      const archivedHit = archivedIncludedByDefault.details.matches.find(
        (m) => m.conversationId === archivedSide.id,
      );
      assert.ok(archivedHit);
      assert.equal(archivedHit.seq, archivedMsg.seq);
      assert.equal(archivedHit.conversationArchived, true);
      assert.ok(archivedIncludedByDefault.content[0].text.includes('archived'));

      const archivedExcluded = await searchTool.execute({
        query: '치과',
        includeArchived: false,
      });
      assert.equal(
        archivedExcluded.details.matches.some((m) => m.conversationId === archivedSide.id),
        false,
      );

      const relaxed = await searchTool.execute({ query: '치과 마일리지' });
      assert.equal(relaxed.isError, undefined);
      assert.equal(relaxed.details.matchMode, 'relaxed');
      assert.ok(relaxed.details.count > 0);
      assert.ok(relaxed.content[0].text.includes('Relaxed match'));
      assert.ok(relaxed.details.segmentMatches.length === 1);
      assert.ok(relaxed.content[0].text.includes('Matching Segment Summaries'));

      const titleOnlySearch = await searchTool.execute({ query: '인프라 배포' });
      assert.equal(titleOnlySearch.isError, undefined);
      assert.equal(titleOnlySearch.details.titleMatches.length, 1);
      assert.equal(titleOnlySearch.details.titleMatches[0].conversationId, activeSide.id);
      assert.ok(titleOnlySearch.content[0].text.includes('Matching Conversation Titles'));

      const roleFiltered = await searchTool.execute({
        query: '릴리즈 체크리스트',
        role: 'assistant',
      });
      assert.equal(roleFiltered.details.count, 1);
      assert.equal(roleFiltered.details.matches[0].seq, m4.seq);
      assert.equal(roleFiltered.details.matches[0].status, 'interrupted');

      const timeRangeRead = await readTool.execute({
        conversationId: 'main',
        from: '2026-12-18 19:00',
        to: '2026-12-18 22:00',
      });
      assert.equal(timeRangeRead.isError, undefined);
      assert.equal(timeRangeRead.details.mode, 'range');
      assert.deepEqual(
        timeRangeRead.details.messages.map((m) => m.seq),
        [m3.seq, m4.seq],
      );
      assert.ok(timeRangeRead.content[0].text.includes('(interrupted)'));

      const aroundWithAttachments = await readTool.execute({
        conversationId: 'main',
        aroundSeq: m2.seq,
        before: 1,
        after: 1,
      });
      assert.equal(aroundWithAttachments.details.messages[1].attachments.length, 1);
      assert.equal(
        aroundWithAttachments.details.messages[1].attachments[0].filename,
        'dentist-schedule.pdf',
      );
      assert.ok(aroundWithAttachments.content[0].text.includes('dentist-schedule.pdf'));
      assert.ok(aroundWithAttachments.content[0].text.includes('(proactive)'));

      const invalidRange = await searchTool.execute({
        query: '치과',
        from: '2026-12-20',
        to: '2026-12-19',
      });
      assert.equal(invalidRange.isError, true);
    } finally {
      cleanup();
    }
  });
}

test('search_history supports cursor pagination, relevance sorting, and adaptive/explicit deduplication', async () => {
  const { rootDir, store } = createTempStore();

  try {
    const main = store.ensureMainConversation();
    const side = store.create({ kind: 'side', title: 'Old Topic' });
    const baseTime = Date.parse('2026-12-15T10:00:00+09:00');

    const oldSideMsg = store.appendMessage({
      conversationId: side.id,
      role: 'user',
      content: '배포 파이프라인 구성 논의',
      createdAt: baseTime,
    });

    const mainBurst = [];
    for (let i = 0; i < 8; i += 1) {
      mainBurst.push(
        store.appendMessage({
          conversationId: main.id,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content:
            i === 2
              ? '배포 파이프라인 배포 파이프라인 배포 파이프라인 핵심 점검'
              : `배포 파이프라인 진행 상황 ${i}`,
          createdAt: baseTime + (i + 1) * 60_000,
        }),
      );
    }

    const tools = createHistoryToolSpecs({ store });
    const searchTool = getTool(tools, SEARCH_HISTORY_TOOL_NAME);

    const adaptiveDeduped = await searchTool.execute({
      query: '배포 파이프라인',
      limit: 3,
    });
    assert.equal(adaptiveDeduped.isError, undefined);
    assert.ok(adaptiveDeduped.details.matches.some((m) => m.conversationId === side.id));
    assert.ok(adaptiveDeduped.details.matches.some((m) => (m.nearbyMatches ?? 0) > 0));

    const page1 = await searchTool.execute({
      query: '배포 파이프라인',
      dedupeWindow: 0,
      limit: 3,
    });
    assert.equal(page1.details.count, 3);
    assert.equal(page1.details.hasMore, true);
    assert.equal(page1.details.nextBeforeSeq, mainBurst[5].seq);

    const page2 = await searchTool.execute({
      query: '배포 파이프라인',
      dedupeWindow: 0,
      beforeSeq: page1.details.nextBeforeSeq,
      limit: 10,
    });
    assert.equal(page2.details.count, 6);
    assert.equal(page2.details.matches[page2.details.matches.length - 1].seq, oldSideMsg.seq);

    const relevanceSorted = await searchTool.execute({
      query: '배포 파이프라인',
      sort: 'relevance',
      dedupeWindow: 0,
      limit: 5,
    });
    assert.equal(relevanceSorted.details.matches[0].seq, mainBurst[2].seq);
  } finally {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('read_history_window truncates oversized messages by default and supports full: true and cursor paging', async () => {
  const { rootDir, store } = createTempStore();

  try {
    const main = store.ensureMainConversation();
    const baseTime = Date.parse('2026-12-20T10:00:00+09:00');
    const m1 = store.appendMessage({
      conversationId: main.id,
      role: 'user',
      content: '앞쪽 짧은 질문',
      createdAt: baseTime,
    });
    const hugeBody = `${'A'.repeat(2_000)}TAIL_MARKER_XYZ`;
    const m2 = store.appendMessage({
      conversationId: main.id,
      role: 'assistant',
      content: hugeBody,
      createdAt: baseTime + 60_000,
    });
    const m3 = store.appendMessage({
      conversationId: main.id,
      role: 'user',
      content: '뒤쪽 짧은 후속 질문',
      createdAt: baseTime + 120_000,
    });

    const tools = createHistoryToolSpecs({ store });
    const readTool = getTool(tools, READ_HISTORY_WINDOW_TOOL_NAME);

    const compact = await readTool.execute({
      conversationId: main.id,
      aroundSeq: m2.seq,
      before: 1,
      after: 1,
      maxCharsPerMessage: 300,
    });
    assert.equal(compact.details.count, 3);
    assert.equal(compact.details.messages[1].truncated, true);
    assert.ok(compact.content[0].text.includes('앞쪽 짧은 질문'));
    assert.ok(compact.content[0].text.includes('뒤쪽 짧은 후속 질문'));
    assert.equal(compact.content[0].text.includes('TAIL_MARKER_XYZ'), false);

    const full = await readTool.execute({
      conversationId: main.id,
      aroundSeq: m2.seq,
      before: 0,
      after: 0,
      full: true,
    });
    assert.equal(full.details.messages[0].truncated, undefined);
    assert.ok(full.content[0].text.includes('TAIL_MARKER_XYZ'));

    const pagedBack = await readTool.execute({
      conversationId: main.id,
      beforeSeq: m3.seq,
      limit: 1,
    });
    assert.deepEqual(
      pagedBack.details.messages.map((m) => m.seq),
      [m2.seq],
    );
    assert.equal(pagedBack.details.hasMoreBefore, true);
    assert.equal(pagedBack.details.hasMoreAfter, true);
    assert.equal(m1.seq < m2.seq, true);
  } finally {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('v7 to v8 migration creates created_at indexes without losing data', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sky-v8-migration-'));
  const dbPath = path.join(dir, 'sky.db');

  try {
    const initial = openConversationStore(dbPath);
    const main = initial.ensureMainConversation();
    initial.appendMessage({
      conversationId: main.id,
      role: 'user',
      content: '마이그레이션 보존 테스트',
      createdAt: Date.parse('2026-12-19T12:00:00+09:00'),
    });
    initial.close();

    const downgrade = new DatabaseSync(dbPath);
    downgrade.exec('DROP INDEX IF EXISTS idx_conversation_messages_conv_created');
    downgrade.exec('DROP INDEX IF EXISTS idx_conversation_messages_created');
    downgrade
      .prepare("INSERT OR REPLACE INTO schema_meta (name, value) VALUES ('conversation_schema_version', '7')")
      .run();
    downgrade.close();

    const upgraded = openConversationStore(dbPath);
    const hits = upgraded.searchMessages({ query: '마이그레이션' });
    assert.equal(hits.length, 1);
    upgraded.close();

    const verify = new DatabaseSync(dbPath, { readOnly: true });
    const version = verify
      .prepare("SELECT value FROM schema_meta WHERE name = 'conversation_schema_version'")
      .get();
    assert.equal(version.value, '8');
    const indexes = verify
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'conversation_messages'")
      .all()
      .map((row) => row.name);
    assert.ok(indexes.includes('idx_conversation_messages_conv_created'));
    assert.ok(indexes.includes('idx_conversation_messages_created'));
    verify.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startBotRuntime excludes active turn messages from search_history across multi-turn sessions', async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'sky-history-runtime-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  mkdirSync(path.join(skyHome.workspaceDir, 'memory'), { recursive: true });
  writeFileSync(path.join(skyHome.workspaceDir, 'SOUL.md'), 'soul', 'utf8');

  let activeCustomTools = [];
  const runtimeController = createRuntimeController({ supervisionMode: 'foreground' });
  const scheduledJobStore = openScheduledJobStore(':memory:');
  let turnNumber = 0;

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
      createSession: Object.assign(
        async (config) => {
          activeCustomTools =
            config.agent.customToolsFactory?.({
              conversationId: config.conversation.id,
              links: config.conversation.links,
            }) ?? [];
          const listeners = new Set();
          return {
            sessionId: 'session-echo-check',
            systemPrompt: config.agent.systemPrompt,
            prompt: async () => {
              turnNumber += 1;
              if (turnNumber === 2) {
                const searchTool = getTool(activeCustomTools, SEARCH_HISTORY_TOOL_NAME);
                const result = await searchTool.execute({ query: '유니크토큰XYZ' });
                assert.equal(result.details.count, 1);
                assert.ok(result.details.matches[0].snippet.includes('첫 번째 턴'));
              }
              for (const listener of listeners) {
                listener({ type: 'text_delta', delta: `reply-${turnNumber}` });
                listener({ type: 'assistant_message', text: `reply-${turnNumber}` });
                listener({ type: 'turn_end', text: `reply-${turnNumber}` });
              }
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
      ),
    },
  );

  try {
    const main = runtime.conversationService.getMainConversation();
    const first = runtime.conversationService.sendMessage({
      conversationId: main.id,
      text: '첫 번째 턴에서 남긴 유니크토큰XYZ 기록',
    });
    await first.done;

    const second = runtime.conversationService.sendMessage({
      conversationId: main.id,
      text: '두 번째 턴에서 유니크토큰XYZ 다시 찾아줘',
    });
    await second.done;

    assert.equal(turnNumber, 2);
  } finally {
    await runtime.close();
    scheduledJobStore.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
