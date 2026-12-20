import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MEMORY_MODEL,
  L2_MEMORY_CURSOR_META_KEY,
  extractActiveHandoff,
  hasPendingMemoryMessages,
  runMemoryAgent,
  workingStateFilePath,
} from '../dist/agents/memory/agent.js';
import { createInMemoryConversationStore } from '../dist/conversation/store.js';

function createFakeManager(onTurn) {
  const calls = { runTurn: [], close: [] };
  return {
    calls,
    manager: {
      create: ({ id }) => id,
      runTurn: async (key, agent, text) => {
        calls.runTurn.push({ key, agent, text });
        return onTurn(key, agent, text);
      },
      close: async (key) => {
        calls.close.push(key);
      },
      closeAll: async () => {},
    },
  };
}

test('L2 memory agent reads memory_policy=include completed SQLite messages, excludes side chats, advances cursor, and extracts handoffSummary', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-l2-memory-'));
  const store = createInMemoryConversationStore();

  try {
    const main = store.getMainConversation();
    const excludedSide = store.create({ title: '사이드(제외)', kind: 'side', memoryPolicy: 'exclude' });
    const includedSide = store.create({ title: '사이드(포함)', kind: 'side', memoryPolicy: 'include' });

    const m1 = store.appendMessage({
      conversationId: main.id,
      role: 'user',
      content: 'Phase 3 메모리 아키텍처를 SQLite 단일 소스로 가자.',
      createdAt: Date.parse('2026-08-09T02:00:00.000Z'),
    });
    store.appendMessage({
      conversationId: excludedSide.id,
      role: 'user',
      content: '이 사이드 챗은 메모리에 포함되면 안 됨',
      createdAt: Date.parse('2026-08-09T02:01:00.000Z'),
    });
    store.appendMessage({
      conversationId: main.id,
      role: 'assistant',
      status: 'streaming',
      content: '미완료 스트리밍 응답',
      createdAt: Date.parse('2026-08-09T02:02:00.000Z'),
    });
    const m4 = store.appendMessage({
      conversationId: includedSide.id,
      role: 'user',
      content: '포함 사이드 결정: Opus 기본 사용',
      createdAt: Date.parse('2026-08-09T02:03:00.000Z'),
    });

    assert.equal(hasPendingMemoryMessages(store), true);

    const targetFile = workingStateFilePath(workspace);
    const { manager, calls } = createFakeManager(async () => {
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.writeFileSync(
        targetFile,
        [
          '---',
          'updated: 2026-08-09T11:10:00+09:00',
          'tags: [meta/working]',
          '---',
          '',
          '# Working State',
          '',
          '## 🔥 Open Loops',
          '',
          '- [open] (2026-08-09) Phase 3 L1-L4 구현 마무리',
          '',
          '## 🧵 Active Handoff',
          '',
          '- 현재 포커스: SQLite 단일 소스 기반 L2/L3/L4 전환 진행 중.',
          '- 다음 단계: Dream Map-Reduce 파이프라인 검증.',
          '',
          '## 💡 Decision Ledger',
          '',
          `- **결정:** SQLite 단일 소스 채택 | **전제(근거):** [전제 미언급] (seq:${m1.seq})`,
          '',
        ].join('\n'),
        'utf8',
      );
      return {
        kind: 'ok',
        text: 'Updated _working.md with Phase 3 decisions.',
        messages: ['Updated _working.md with Phase 3 decisions.'],
        handle: { sessionId: 'mem-1' },
      };
    });

    const first = await runMemoryAgent({
      conversationManager: manager,
      workspace,
      store,
      now: new Date('2026-08-09T02:10:00.000Z'),
    });

    assert.equal(first.processed, 2);
    assert.equal(first.skipped, false);
    assert.equal(first.workingFile, targetFile);
    assert.equal(first.summary, 'Updated _working.md with Phase 3 decisions.');
    assert.match(first.handoffSummary ?? '', /SQLite 단일 소스 기반/);
    assert.equal(calls.runTurn.length, 1);
    assert.equal(calls.runTurn[0].agent.model, DEFAULT_MEMORY_MODEL);
    assert.ok(calls.runTurn[0].text.includes(targetFile));
    assert.ok(calls.runTurn[0].text.includes('Phase 3 메모리 아키텍처를 SQLite 단일 소스로 가자.'));
    assert.ok(calls.runTurn[0].text.includes('포함 사이드 결정: Opus 기본 사용'));
    assert.equal(calls.runTurn[0].text.includes('이 사이드 챗은 메모리에 포함되면 안 됨'), false);
    assert.equal(calls.runTurn[0].text.includes('미완료 스트리밍 응답'), false);
    assert.deepEqual(calls.close, ['memory:run']);

    assert.equal(store.getMeta(L2_MEMORY_CURSOR_META_KEY), String(m4.seq));
    assert.equal(hasPendingMemoryMessages(store), false);

    const second = await runMemoryAgent({
      conversationManager: manager,
      workspace,
      store,
    });
    assert.deepEqual(second, {
      processed: 0,
      skipped: true,
      summary: 'No new memory-eligible messages.',
      workingFile: targetFile,
    });
    assert.equal(calls.runTurn.length, 1);
  } finally {
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('L2 memory agent advances cursor on SKIP and supports explicit rollover messages', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-l2-skip-'));
  const store = createInMemoryConversationStore();

  try {
    const main = store.getMainConversation();
    const greeting = store.appendMessage({
      conversationId: main.id,
      role: 'user',
      content: 'ㅇㅇ 고마워',
      createdAt: Date.parse('2026-08-09T03:00:00.000Z'),
    });

    const { manager, calls } = createFakeManager(async () => ({
      kind: 'ok',
      text: 'SKIP',
      messages: ['SKIP'],
      handle: { sessionId: 'mem-skip' },
    }));

    const skipped = await runMemoryAgent({
      conversationManager: manager,
      workspace,
      store,
      model: 'anthropic/custom-opus',
    });

    assert.equal(skipped.processed, 1);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.summary, 'SKIP (no meaningful update)');
    assert.equal(calls.runTurn[0].agent.model, 'anthropic/custom-opus');
    assert.equal(store.getMeta(L2_MEMORY_CURSOR_META_KEY), String(greeting.seq));

    const rolloverMsg = store.appendMessage({
      conversationId: main.id,
      role: 'user',
      content: '세그먼트 롤오버 핸드오프 테스트',
      createdAt: Date.parse('2026-08-09T04:00:00.000Z'),
    });

    const rolloverManager = createFakeManager(async () => ({
      kind: 'ok',
      text: '## 🧵 Active Handoff\n- 롤오버 핸드오프 요약 본문',
      messages: [],
      handle: { sessionId: 'mem-roll' },
    }));

    const rollover = await runMemoryAgent({
      conversationManager: rolloverManager.manager,
      workspace,
      store,
      messages: [{ ...rolloverMsg, conversationKind: 'main', conversationTitle: 'Sky' }],
      reason: 'segment_rollover:idle_token_threshold',
    });

    assert.equal(rollover.processed, 1);
    assert.equal(rollover.skipped, false);
    assert.equal(rollover.handoffSummary, '- 롤오버 핸드오프 요약 본문');
    assert.equal(store.getMeta(L2_MEMORY_CURSOR_META_KEY), String(rolloverMsg.seq));
    assert.ok(rolloverManager.calls.runTurn[0].text.includes('segment_rollover:idle_token_threshold'));
  } finally {
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('extractActiveHandoff parses only the Active Handoff section', () => {
  const markdown = [
    '# Working State',
    '',
    '## 🔥 Open Loops',
    '- [open] (2026-08-01) item A',
    '',
    '## 🧵 Active Handoff',
    '- Focus: finishing L2-L4',
    '- Next: run full test suite',
    '',
    '## 💡 Decision Ledger',
    '- **결정:** X | **전제(근거):** Y (seq:1)',
  ].join('\n');

  assert.equal(
    extractActiveHandoff(markdown),
    '- Focus: finishing L2-L4\n- Next: run full test suite',
  );
  assert.equal(extractActiveHandoff('# No handoff section here'), undefined);
});
