import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidCronExpr, nextCronRun } from '../dist/scheduler/cron.js';
import { createScheduledJobScheduler } from '../dist/scheduler/loop.js';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { createNativeSchedulerHarness } from './helpers/scheduler.mjs';

test('nextCronRun computes the next daily 08:30 KST occurrence', () => {
  const after = Date.parse('2026-07-20T00:00:00+09:00');
  const next = nextCronRun('30 8 * * *', 'Asia/Seoul', after);
  assert.equal(new Date(next).toISOString(), '2026-07-19T23:30:00.000Z');
});

test('nextCronRun rolls forward to the next day when the time has passed', () => {
  const after = Date.parse('2026-07-20T09:00:00+09:00');
  const next = nextCronRun('30 8 * * *', 'Asia/Seoul', after);
  assert.equal(new Date(next).toISOString(), '2026-07-20T23:30:00.000Z');
});

test('isValidCronExpr accepts standard expressions and rejects garbage', () => {
  assert.equal(isValidCronExpr('30 8 * * *'), true);
  assert.equal(isValidCronExpr('*/15 * * * 1-5'), true);
  assert.equal(isValidCronExpr('bogus'), false);
});

test('claim reserves a due cron occurrence once and rearmCron reschedules it', () => {
  const store = openScheduledJobStore(':memory:');
  store.create({
    id: 'cron-1',
    title: '아침 브리핑',
    kind: 'cron',
    nextRunAt: 1_000,
    cronExpr: '30 8 * * *',
    timezone: 'Asia/Seoul',
    targetChannel: 'app',
    threadStrategy: 'new-root',
    deliveryMode: 'agent',
    prompt: 'brief',
    createdAt: 500,
  });

  const claimed = [store.claim('cron-1', 1_000)].filter(Boolean);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].status, 'running');
  assert.equal(claimed[0].cronExpr, '30 8 * * *');
  assert.deepEqual([store.claim('cron-1', 1_000)].filter(Boolean), []);

  assert.equal(store.rearmCron('cron-1', 2_000, null), true);
  const job = store.list()[0];
  assert.equal(job.status, 'pending');
  assert.equal(job.nextRunAt, 2_000);
  assert.equal(job.runCount, 1);

  store.close();
});

test('scheduler tick dispatches a due cron job and re-arms it for the next day', async () => {
  const store = openScheduledJobStore(':memory:');
  const firstRun = Date.parse('2026-07-20T08:30:00+09:00');
  store.create({
    id: 'cron-1',
    title: '아침 브리핑',
    kind: 'cron',
    nextRunAt: firstRun,
    cronExpr: '30 8 * * *',
    timezone: 'Asia/Seoul',
    targetChannel: 'app',
    threadStrategy: 'new-root',
    deliveryMode: 'agent',
    prompt: 'brief',
    createdAt: firstRun - 1_000,
  });

  const harness = createNativeSchedulerHarness({
    finalText: '브리핑',
    scheduledJobStore: store,
  });
  try {
    const scheduler = createScheduledJobScheduler({
      store,
      dispatcher: harness.dispatcher,
      now: () => firstRun,
    });

    await scheduler.tick();

    const runs = store.listRuns('cron-1');
    assert.equal(runs.length, 1);
    const messages = harness.store.listMessages(runs[0].conversationId).messages;
    assert.deepEqual(
      messages.map(({ role, content }) => ({ role, content })),
      [{ role: 'assistant', content: '브리핑' }],
    );

    const job = store.list()[0];
    assert.equal(job.status, 'pending');
    assert.equal(job.kind, 'cron');
    assert.equal(new Date(job.nextRunAt).toISOString(), '2026-07-20T23:30:00.000Z');

    await scheduler.tick();
    assert.equal(harness.prompts.length, 1);
  } finally {
    await harness.close();
    store.close();
  }
});

test('cron schedule survives a failed run and still re-arms', async () => {
  const store = openScheduledJobStore(':memory:');
  const firstRun = Date.parse('2026-07-20T08:30:00+09:00');
  store.create({
    id: 'cron-1',
    title: '아침 브리핑',
    kind: 'cron',
    nextRunAt: firstRun,
    cronExpr: '30 8 * * *',
    timezone: 'Asia/Seoul',
    targetChannel: 'app',
    threadStrategy: 'new-root',
    deliveryMode: 'agent',
    prompt: 'brief',
    createdAt: firstRun - 1_000,
  });

  const harness = createNativeSchedulerHarness({
    error: new Error('agent down'),
    scheduledJobStore: store,
  });
  try {
    const scheduler = createScheduledJobScheduler({
      store,
      dispatcher: harness.dispatcher,
      now: () => firstRun,
    });

    await scheduler.tick();

    const job = store.list()[0];
    assert.equal(job.status, 'pending');
    assert.equal(new Date(job.nextRunAt).toISOString(), '2026-07-20T23:30:00.000Z');
    assert.match(job.lastError, /agent down/);

    const runs = store.listRuns('cron-1');
    const systemMessages = harness.store
      .listMessages(runs[0].conversationId)
      .messages.filter((message) => message.role === 'system');
    assert.equal(systemMessages.length, 1);
    assert.match(systemMessages[0].content, /아침 브리핑/);
  } finally {
    await harness.close();
    store.close();
  }
});
