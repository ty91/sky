import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMainAgentConfig } from '../dist/agents/main.js';
import { createScheduledToolSpecs } from '../dist/agents/tools/schedule.js';
import { createScheduledJobScheduler } from '../dist/scheduler/loop.js';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { createNativeSchedulerHarness } from './helpers/scheduler.mjs';

test('next Monday 09:00 KST reminder survives restart and delivers to the main conversation', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sky-reminder-e2e-'));
  const dbPath = path.join(directory, 'sky.db');
  let store = openScheduledJobStore(dbPath);
  let scheduler;
  let harness;

  try {
    const scheduleReminder = createScheduledToolSpecs({
      store,
      channelId: 'app',
      now: () => Date.parse('2026-07-18T12:00:00+09:00'),
      createId: () => 'international-license',
    }).find((tool) => tool.name === 'schedule_reminder');

    const registration = await scheduleReminder.execute({
      when: '2026-07-20T09:00:00+09:00',
      title: '국제운전면허증 신청',
      prompt: '국제운전면허증 발급을 신청하라고 알려줘',
    });
    assert.deepEqual(registration.details, {
      id: 'international-license',
      title: '국제운전면허증 신청',
      when: '2026-07-20T00:00:00.000Z',
      timezone: 'Asia/Seoul',
      channelId: 'app',
    });

    store.close();
    store = openScheduledJobStore(dbPath);

    harness = createNativeSchedulerHarness({
      finalText: '국제운전면허증 발급을 신청할 시간입니다.',
      scheduledJobStore: store,
      agent: createMainAgentConfig({ systemPrompt: 'system' }),
    });
    let currentTime = Date.parse('2026-07-20T08:59:00+09:00');
    scheduler = createScheduledJobScheduler({
      store,
      dispatcher: harness.dispatcher,
      now: () => currentTime,
      setInterval: () => ({ id: 'timer' }),
      clearInterval: () => undefined,
    });

    await scheduler.start();
    currentTime = Date.parse('2026-07-20T09:00:00+09:00');
    await scheduler.tick();

    const runs = store.listRuns('international-license');
    assert.equal(runs.length, 1);
    assert.equal(harness.store.get(runs[0].conversationId), undefined);
    const main = harness.store.getMainConversation();
    assert.equal(main.kind, 'main');
    const messages = harness.store.listMessages(main.id).messages;
    assert.deepEqual(
      messages.map(({ role, origin, content }) => ({ role, origin, content })),
      [
        {
          role: 'assistant',
          origin: 'proactive',
          content: '국제운전면허증 발급을 신청할 시간입니다.',
        },
      ],
    );
    assert.equal(store.list()[0].status, 'done');
    assert.equal(store.list()[0].runCount, 1);
  } finally {
    await scheduler?.stop();
    await harness?.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
