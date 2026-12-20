import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createHistoryToolSpecs,
  READ_HISTORY_WINDOW_TOOL_NAME,
  SEARCH_HISTORY_TOOL_NAME,
} from '../dist/agents/tools/history.js';
import { openConversationStore } from '../dist/conversation/store.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';

function createTempStore() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'sky-history-tools-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  const store = openConversationStore(skyHome);
  return { rootDir, store };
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
    const searchTool = tools.find((tool) => tool.name === SEARCH_HISTORY_TOOL_NAME);
    assert.ok(searchTool);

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
    const windowTool = tools.find((tool) => tool.name === READ_HISTORY_WINDOW_TOOL_NAME);
    assert.ok(windowTool);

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
