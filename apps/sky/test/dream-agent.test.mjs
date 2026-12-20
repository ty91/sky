import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  dateKeyKst,
  getYesterdayKey,
  koreanDayOfWeek,
  kstDayRangeUtc,
  nowIsoKst,
} from '../dist/agents/dream/date.js';
import {
  extractEntriesInRange,
  parseTranscriptFile,
  renderEntriesForPrompt,
} from '../dist/agents/dream/transcripts.js';
import {
  DEFAULT_DREAM_MODEL,
  chunkMessagesForDigest,
  dreamDailyFilePath,
  normalizeDreamStep,
  runDreamAgent,
} from '../dist/agents/dream/agent.js';
import { createInMemoryConversationStore } from '../dist/conversation/store.js';

test('dateKeyKst returns the KST calendar date for a given instant', () => {
  assert.equal(dateKeyKst(new Date('2026-04-20T01:00:00Z')), '2026-04-20');
  assert.equal(dateKeyKst(new Date('2026-04-19T15:00:00Z')), '2026-04-20');
  assert.equal(dateKeyKst(new Date('2026-04-19T14:59:59Z')), '2026-04-19');
});

test('getYesterdayKey returns the prior KST date', () => {
  assert.equal(getYesterdayKey(new Date('2026-04-19T17:00:00Z')), '2026-04-19');
  assert.equal(getYesterdayKey(new Date('2026-04-19T15:05:00Z')), '2026-04-19');
  assert.equal(getYesterdayKey(new Date('2026-04-20T14:59:00Z')), '2026-04-19');
});

test('kstDayRangeUtc returns correct [start, end) for KST calendar day', () => {
  const { startUtc, endUtc } = kstDayRangeUtc('2026-04-19');
  assert.equal(startUtc.toISOString(), '2026-04-18T15:00:00.000Z');
  assert.equal(endUtc.toISOString(), '2026-04-19T15:00:00.000Z');
});

test('kstDayRangeUtc rejects invalid date keys', () => {
  assert.throws(() => kstDayRangeUtc('04-19'));
  assert.throws(() => kstDayRangeUtc('2026-4-19'));
  assert.throws(() => kstDayRangeUtc('nope'));
});

test('koreanDayOfWeek returns 일/월/... label matching KST weekday', () => {
  assert.equal(koreanDayOfWeek('2026-04-20'), '월');
  assert.equal(koreanDayOfWeek('2026-04-19'), '일');
  assert.equal(koreanDayOfWeek('2026-04-25'), '토');
});

test('nowIsoKst emits ISO 8601 with +09:00 offset', () => {
  const iso = nowIsoKst(new Date('2026-04-20T01:00:00Z'));
  assert.equal(iso, '2026-04-20T10:00:00+09:00');
});

test('parseTranscriptFile extracts role/timestamp/text entries', () => {
  const content =
    '### user (2026-04-19T07:30:00.000Z)\n\nhello there\n\n' +
    '### assistant (2026-04-19T07:31:00.000Z)\n\nhi!\n\n';
  const entries = parseTranscriptFile('chat1', 'sess1', content);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].role, 'user');
  assert.equal(entries[0].text, 'hello there');
  assert.equal(entries[1].role, 'assistant');
  assert.equal(entries[1].text, 'hi!');
  assert.equal(entries[0].chatId, 'chat1');
  assert.equal(entries[0].sessionId, 'sess1');
});

test('extractEntriesInRange filters by [startUtc, endUtc) and sorts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-transcripts-'));
  try {
    const chatDir = path.join(tmp, 'chat1');
    fs.mkdirSync(chatDir, { recursive: true });
    fs.writeFileSync(
      path.join(chatDir, 'sess1.md'),
      '### user (2026-04-18T14:00:00.000Z)\n\nbefore window\n\n' +
        '### user (2026-04-18T15:00:00.000Z)\n\nstart boundary (included)\n\n' +
        '### assistant (2026-04-19T03:00:00.000Z)\n\nmid day\n\n' +
        '### user (2026-04-19T15:00:00.000Z)\n\nend boundary (excluded)\n\n',
      'utf8',
    );
    const chatDir2 = path.join(tmp, 'chat2');
    fs.mkdirSync(chatDir2, { recursive: true });
    fs.writeFileSync(
      path.join(chatDir2, 'sess2.md'),
      '### user (2026-04-19T00:30:00.000Z)\n\nearly morning\n\n',
      'utf8',
    );

    const { startUtc, endUtc } = kstDayRangeUtc('2026-04-19');
    const entries = extractEntriesInRange(startUtc, endUtc, tmp);

    assert.equal(entries.length, 3);
    assert.deepEqual(
      entries.map((e) => e.text),
      ['start boundary (included)', 'early morning', 'mid day'],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('renderEntriesForPrompt includes HH:MM KST, role, chat/session markers', () => {
  const entries = [
    {
      chatId: 'chat1',
      sessionId: 'sess1',
      role: 'user',
      timestampIso: '2026-04-19T07:30:00.000Z',
      timestamp: new Date('2026-04-19T07:30:00.000Z'),
      text: 'hi',
    },
  ];
  const rendered = renderEntriesForPrompt(entries);
  assert.match(rendered, /### user \[16:30 KST\] \(chat=chat1, session=sess1\)/);
  assert.match(rendered, /\nhi\n/);
});

test('chunkMessagesForDigest groups by conversation and splits oversized groups within maxChars', () => {
  const baseTime = Date.parse('2026-04-19T01:00:00.000Z');
  const makeMsg = (seq, conversationId, conversationKind, content, conversationTitle) => ({
    seq,
    id: `m-${seq}`,
    conversationId,
    conversationKind,
    ...(conversationTitle ? { conversationTitle } : {}),
    role: seq % 2 === 1 ? 'user' : 'assistant',
    status: 'completed',
    content,
    createdAt: baseTime + seq * 60_000,
    updatedAt: baseTime + seq * 60_000,
  });

  const messages = [
    makeMsg(1, 'main', 'main', 'A'.repeat(300)),
    makeMsg(2, 'main', 'main', 'B'.repeat(300)),
    makeMsg(3, 'side-1', 'side', 'Side chat message', '리서치'),
    makeMsg(4, 'main', 'main', 'C'.repeat(300)),
  ];

  const chunks = chunkMessagesForDigest(messages, 500);
  assert.equal(chunks.length, 4);
  for (const chunk of chunks) {
    assert.ok(chunk.charCount <= 500, `chunk ${chunk.index} exceeded 500 chars: ${chunk.charCount}`);
  }
  assert.deepEqual(
    chunks.map((c) => c.conversationId),
    ['main', 'main', 'main', 'side-1'],
  );
  assert.equal(chunks[3].conversationTitle, '리서치');
});

test('runDreamAgent executes Map-Reduce-Tidy pipeline from SQLite messages', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-l3-'));
  const store = createInMemoryConversationStore();

  try {
    const main = store.getMainConversation();
    const excludedSide = store.create({ title: '제외 사이드', kind: 'side', memoryPolicy: 'exclude' });
    const includedSide = store.create({ title: '포함 사이드', kind: 'side', memoryPolicy: 'include' });

    const { startUtc } = kstDayRangeUtc('2026-04-19');
    store.appendMessage({
      conversationId: main.id,
      role: 'user',
      content: `첫 번째 긴 대화 ${'가'.repeat(300)}`,
      createdAt: startUtc.getTime() + 60 * 60 * 1000,
    });
    store.appendMessage({
      conversationId: main.id,
      role: 'assistant',
      content: `두 번째 긴 응답 ${'나'.repeat(300)}`,
      createdAt: startUtc.getTime() + 61 * 60 * 1000,
    });
    store.appendMessage({
      conversationId: excludedSide.id,
      role: 'user',
      content: '제외되어야 할 메시지',
      createdAt: startUtc.getTime() + 62 * 60 * 1000,
    });
    store.appendMessage({
      conversationId: includedSide.id,
      role: 'user',
      content: '포함 사이드 요약 대상',
      createdAt: startUtc.getTime() + 63 * 60 * 1000,
    });

    const dailyDir = path.join(workspace, 'memory', 'episodes', 'daily');
    fs.mkdirSync(dailyDir, { recursive: true });
    const staleDaily = dreamDailyFilePath(workspace, '2026-04-19');
    fs.writeFileSync(staleDaily, '# stale previous summary\n', 'utf8');

    const calls = { runTurn: [], close: [] };
    const conversationManager = {
      create: ({ id }) => id,
      runTurn: async (key, agent, text) => {
        calls.runTurn.push({ key, agent, text });
        return { kind: 'ok', text: `digest-or-summary:${key}`, messages: [], handle: { sessionId: key } };
      },
      close: async (key) => calls.close.push(key),
      closeAll: async () => {},
    };

    const result = await runDreamAgent({
      conversationManager,
      workspace,
      store,
      targetDate: '2026-04-19',
      maxChunkChars: 450,
    });

    assert.equal(result.targetDate, '2026-04-19');
    assert.equal(result.entryCount, 3);
    assert.equal(result.chunkCount, 3);
    assert.equal(result.quietDay, false);
    assert.equal(result.dailyFile, staleDaily);
    assert.equal(result.digest?.ran, true);
    assert.equal(result.digest?.chunkCount, 3);
    assert.equal(result.synthesize?.ran, true);
    assert.equal(result.tidy?.ran, true);

    assert.equal(fs.existsSync(staleDaily), false);

    assert.deepEqual(
      calls.runTurn.map((c) => [c.key, c.agent.name, c.agent.model, c.agent.tools.length]),
      [
        ['dream:digest:1', 'dream-digest', DEFAULT_DREAM_MODEL, 0],
        ['dream:digest:2', 'dream-digest', DEFAULT_DREAM_MODEL, 0],
        ['dream:digest:3', 'dream-digest', DEFAULT_DREAM_MODEL, 0],
        ['dream:synthesize', 'dream-synthesize', DEFAULT_DREAM_MODEL, 5],
        ['dream:tidy', 'dream-tidy', DEFAULT_DREAM_MODEL, 5],
      ],
    );
    assert.ok(calls.runTurn[3].text.includes('digest-or-summary:dream:digest:1'));
    assert.ok(calls.runTurn[3].text.includes('digest-or-summary:dream:digest:3'));
    assert.equal(
      calls.runTurn.some((c) => c.text.includes('제외되어야 할 메시지')),
      false,
    );
    assert.ok(calls.runTurn[4].text.includes(path.join(workspace, 'MEMORY.md')));
    assert.deepEqual(calls.close, [
      'dream:digest:1',
      'dream:digest:2',
      'dream:digest:3',
      'dream:synthesize',
      'dream:tidy',
    ]);
  } finally {
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('runDreamAgent writes deterministic quiet-day daily file with 0 LLM calls', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-quiet-'));
  const store = createInMemoryConversationStore();

  try {
    let turnCount = 0;
    const conversationManager = {
      create: ({ id }) => id,
      runTurn: async () => {
        turnCount += 1;
        return { kind: 'ok', text: 'unexpected', messages: [], handle: { sessionId: 'x' } };
      },
      close: async () => {},
      closeAll: async () => {},
    };

    const result = await runDreamAgent({
      conversationManager,
      workspace,
      store,
      targetDate: '2026-04-19',
      now: new Date('2026-04-20T02:00:00+09:00'),
    });

    assert.equal(result.entryCount, 0);
    assert.equal(result.chunkCount, 0);
    assert.equal(result.quietDay, true);
    assert.equal(result.digest?.ran, false);
    assert.equal(result.synthesize?.ran, true);
    assert.equal(result.tidy?.ran, false);
    assert.equal(turnCount, 0);

    const written = fs.readFileSync(result.dailyFile, 'utf8');
    assert.ok(written.includes('# 2026-04-19 (일)'));
    assert.ok(written.includes('조용한 하루'));
    assert.ok(written.includes('## 📝 지식 업데이트 내역'));
  } finally {
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('runDreamAgent respects onlyStep and legacy step aliases (summarize -> digest, knowledge -> synthesize)', async () => {
  assert.equal(normalizeDreamStep('summarize'), 'digest');
  assert.equal(normalizeDreamStep('knowledge'), 'synthesize');
  assert.equal(normalizeDreamStep('tidy'), 'tidy');

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-step-'));
  const store = createInMemoryConversationStore();

  try {
    const main = store.getMainConversation();
    const { startUtc } = kstDayRangeUtc('2026-04-19');
    store.appendMessage({
      conversationId: main.id,
      role: 'user',
      content: '스텝 테스트 메시지',
      createdAt: startUtc.getTime() + 1_000,
    });

    const runKeys = [];
    const conversationManager = {
      create: ({ id }) => id,
      runTurn: async (key) => {
        runKeys.push(key);
        return { kind: 'ok', text: `ok:${key}`, messages: [], handle: { sessionId: key } };
      },
      close: async () => {},
      closeAll: async () => {},
    };

    const digestOnly = await runDreamAgent({
      conversationManager,
      workspace,
      store,
      targetDate: '2026-04-19',
      onlyStep: 'summarize',
    });
    assert.equal(digestOnly.digest?.ran, true);
    assert.equal(digestOnly.synthesize, undefined);
    assert.equal(digestOnly.tidy, undefined);
    assert.deepEqual(runKeys, ['dream:digest:1']);

    runKeys.length = 0;
    const synthOnly = await runDreamAgent({
      conversationManager,
      workspace,
      store,
      targetDate: '2026-04-19',
      onlyStep: 'knowledge',
    });
    assert.equal(synthOnly.digest, undefined);
    assert.equal(synthOnly.synthesize?.ran, true);
    assert.equal(synthOnly.tidy, undefined);
    assert.deepEqual(runKeys, ['dream:synthesize']);

    runKeys.length = 0;
    const tidyOnly = await runDreamAgent({
      conversationManager,
      workspace,
      store,
      targetDate: '2026-04-19',
      onlyStep: 'tidy',
    });
    assert.equal(tidyOnly.digest, undefined);
    assert.equal(tidyOnly.synthesize, undefined);
    assert.equal(tidyOnly.tidy?.ran, true);
    assert.deepEqual(runKeys, ['dream:tidy']);
  } finally {
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
