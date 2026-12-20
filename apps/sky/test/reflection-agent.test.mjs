import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_REFLECTION_MODEL,
  extractWeeklyCheckin,
  runReflectionAgent,
} from '../dist/agents/reflection/agent.js';
import {
  isMonthKey,
  isWeekKey,
  monthKeyKst,
  monthWeekKeys,
  nextMonthKey,
  nextWeekKey,
  previousCompletedMonthKeyKst,
  previousCompletedWeekKeyKst,
  reflectionMonthlyFilePath,
  reflectionWeeklyFilePath,
  weekDateKeys,
  weekKeyKst,
} from '../dist/agents/reflection/period.js';

test('reflection period helpers handle KST ISO weeks, year boundaries, and months accurately', () => {
  assert.equal(weekKeyKst(new Date('2026-08-10T00:00:00+09:00')), '2026-W33');
  assert.equal(previousCompletedWeekKeyKst(new Date('2026-08-10T03:00:00+09:00')), '2026-W32');
  assert.equal(previousCompletedWeekKeyKst(new Date('2026-08-16T23:00:00+09:00')), '2026-W32');
  assert.equal(previousCompletedWeekKeyKst(new Date('2026-08-17T03:00:00+09:00')), '2026-W33');

  assert.deepEqual(weekDateKeys('2026-W32'), [
    '2026-08-03',
    '2026-08-04',
    '2026-08-05',
    '2026-08-06',
    '2026-08-07',
    '2026-08-08',
    '2026-08-09',
  ]);
  assert.deepEqual(weekDateKeys('2026-W01'), [
    '2025-12-29',
    '2025-12-30',
    '2025-12-31',
    '2026-01-01',
    '2026-01-02',
    '2026-01-03',
    '2026-01-04',
  ]);
  assert.equal(nextWeekKey('2026-W32'), '2026-W33');
  assert.equal(nextWeekKey('2026-W53'), '2027-W01');
  assert.equal(isWeekKey('2026-W32'), true);
  assert.equal(isWeekKey('2026-W53'), true);
  assert.equal(isWeekKey('2025-W53'), false);
  assert.equal(isWeekKey('2026-W00'), false);

  assert.equal(monthKeyKst(new Date('2026-09-01T03:30:00+09:00')), '2026-09');
  assert.equal(previousCompletedMonthKeyKst(new Date('2026-09-01T03:30:00+09:00')), '2026-08');
  assert.equal(previousCompletedMonthKeyKst(new Date('2026-01-01T03:30:00+09:00')), '2025-12');
  assert.equal(nextMonthKey('2026-12'), '2027-01');
  assert.equal(isMonthKey('2026-08'), true);
  assert.equal(isMonthKey('2026-13'), false);
  assert.equal(isMonthKey('2026-00'), false);

  const augWeeks = monthWeekKeys('2026-08');
  assert.deepEqual(augWeeks, ['2026-W31', '2026-W32', '2026-W33', '2026-W34', '2026-W35', '2026-W36']);
});

test('runReflectionAgent weekly reads 7 daily files, _working.md, index.md, and parses optional <weekly-checkin>', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-reflect-weekly-'));
  try {
    const dailyDir = path.join(workspace, 'memory', 'episodes', 'daily');
    fs.mkdirSync(dailyDir, { recursive: true });
    fs.writeFileSync(path.join(dailyDir, '2026-08-03.md'), '# 2026-08-03\n월요일 하이라이트', 'utf8');
    fs.writeFileSync(path.join(dailyDir, '2026-08-07.md'), '# 2026-08-07\n금요일 결정사항', 'utf8');
    fs.writeFileSync(
      path.join(workspace, 'memory', '_working.md'),
      '# Working State\n\n## 🔥 Open Loops\n- [open] (2026-07-15) 오래된 루프 점검',
      'utf8',
    );
    fs.writeFileSync(path.join(workspace, 'memory', 'index.md'), '# Vault Index\n- [[sky]]', 'utf8');

    const seen = [];
    const manager = {
      create: ({ id }) => id,
      runTurn: async (key, agent, text) => {
        seen.push({ key, agent, text });
        return {
          kind: 'ok',
          text:
            'Wrote weekly reflection for 2026-W32.\n\n' +
            '<weekly-checkin>\n태영님, 7월 15일부터 열려있는 루프를 이번 주에 정리해볼까요?\n</weekly-checkin>',
          messages: [],
          handle: { sessionId: 'ref-w32' },
        };
      },
      close: async () => {},
      closeAll: async () => {},
    };

    const result = await runReflectionAgent({
      conversationManager: manager,
      workspace,
      period: 'weekly',
      now: new Date('2026-08-10T03:00:00+09:00'),
    });

    assert.equal(result.period, 'weekly');
    assert.equal(result.targetKey, '2026-W32');
    assert.equal(result.sourceCount, 2);
    assert.equal(result.targetFile, reflectionWeeklyFilePath(workspace, '2026-W32'));
    assert.equal(
      result.checkinMessage,
      '태영님, 7월 15일부터 열려있는 루프를 이번 주에 정리해볼까요?',
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0].agent.name, 'reflection-weekly');
    assert.equal(seen[0].agent.model, DEFAULT_REFLECTION_MODEL);
    assert.ok(seen[0].text.includes('월요일 하이라이트'));
    assert.ok(seen[0].text.includes('금요일 결정사항'));
    assert.ok(seen[0].text.includes('오래된 루프 점검'));
    assert.ok(seen[0].text.includes('# Vault Index'));
    assert.ok(seen[0].text.includes(reflectionWeeklyFilePath(workspace, '2026-W32')));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('runReflectionAgent monthly reads weekly episodes and MEMORY.md, and omits checkinMessage', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-reflect-monthly-'));
  try {
    const weeklyDir = path.join(workspace, 'memory', 'episodes', 'weekly');
    fs.mkdirSync(weeklyDir, { recursive: true });
    fs.writeFileSync(path.join(weeklyDir, '2026-W32.md'), '# 2026-W32\n8월 둘째 주 회고', 'utf8');
    fs.writeFileSync(path.join(weeklyDir, '2026-W34.md'), '# 2026-W34\n8월 넷째 주 회고', 'utf8');
    fs.writeFileSync(path.join(workspace, 'MEMORY.md'), '# Core Memory\n- Sky redesign', 'utf8');

    const seen = [];
    const manager = {
      create: ({ id }) => id,
      runTurn: async (key, agent, text) => {
        seen.push({ key, agent, text });
        return {
          kind: 'ok',
          text: 'Wrote monthly reflection for 2026-08.',
          messages: [],
          handle: { sessionId: 'ref-m08' },
        };
      },
      close: async () => {},
      closeAll: async () => {},
    };

    const result = await runReflectionAgent({
      conversationManager: manager,
      workspace,
      period: 'monthly',
      now: new Date('2026-09-01T03:30:00+09:00'),
    });

    assert.equal(result.period, 'monthly');
    assert.equal(result.targetKey, '2026-08');
    assert.equal(result.sourceCount, 2);
    assert.equal(result.targetFile, reflectionMonthlyFilePath(workspace, '2026-08'));
    assert.equal(result.checkinMessage, undefined);
    assert.equal(seen[0].agent.name, 'reflection-monthly');
    assert.ok(seen[0].text.includes('8월 둘째 주 회고'));
    assert.ok(seen[0].text.includes('8월 넷째 주 회고'));
    assert.ok(seen[0].text.includes('Sky redesign'));
    assert.equal(extractWeeklyCheckin('No checkin tag here'), undefined);
    assert.equal(extractWeeklyCheckin('<weekly-checkin>   </weekly-checkin>'), undefined);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
