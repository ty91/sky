import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduledJobScheduler } from '../dist/scheduler/loop.js';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { createRuntimeController } from '../dist/runtime/controller.js';
import { createNativeSchedulerHarness } from './helpers/scheduler.mjs';

function createJob(store, overrides = {}) {
  return store.create({
    id: 'job-1',
    title: '여권 챙기기',
    kind: 'once',
    nextRunAt: 1_000,
    timezone: 'Asia/Seoul',
    targetChannel: 'app',
    threadStrategy: 'new-root',
    deliveryMode: 'agent',
    prompt: '여권을 챙기라고 알려줘',
    createdAt: 500,
    ...overrides,
  });
}

test('scheduler does not claim or dispatch jobs after drain begins', async () => {
  const store = openScheduledJobStore(':memory:');
  createJob(store);
  const harness = createNativeSchedulerHarness({
    finalText: '보내지 않음',
    scheduledJobStore: store,
  });
  try {
    const runtimeController = createRuntimeController({ supervisionMode: 'launchd' });
    assert.equal(runtimeController.requestRestart().ok, true);
    const scheduler = createScheduledJobScheduler({
      store,
      dispatcher: harness.dispatcher,
      now: () => 1_000,
      runtimeController,
    });

    await scheduler.tick();

    assert.equal(harness.prompts.length, 0);
    assert.equal(store.list()[0].status, 'pending');
  } finally {
    await harness.close();
    store.close();
  }
});

test('scheduler tick dispatches a due reminder once and marks it done', async () => {
  const store = openScheduledJobStore(':memory:');
  createJob(store);
  const harness = createNativeSchedulerHarness({
    finalText: '여권을 챙기세요.',
    scheduledJobStore: store,
  });
  try {
    const scheduler = createScheduledJobScheduler({
      store,
      dispatcher: harness.dispatcher,
      now: () => 1_000,
    });

    await scheduler.tick();
    await scheduler.tick();

    const runs = store.listRuns('job-1');
    assert.equal(runs.length, 1);
    const messages = harness.store.listMessages(runs[0].conversationId).messages;
    assert.deepEqual(
      messages.map(({ role, content }) => ({ role, content })),
      [{ role: 'assistant', content: '여권을 챙기세요.' }],
    );
    assert.deepEqual(
      store.list().map(({ status, runCount, lastRunAt }) => ({
        status,
        runCount,
        lastRunAt,
      })),
      [{ status: 'done', runCount: 1, lastRunAt: 1_000 }],
    );
  } finally {
    await harness.close();
    store.close();
  }
});

test('scheduler retries a failed reminder three times before reporting failure', async () => {
  const store = openScheduledJobStore(':memory:');
  createJob(store);
  const harness = createNativeSchedulerHarness({
    error: new Error('agent unavailable'),
    scheduledJobStore: store,
  });
  try {
    let currentTime = 1_000;
    const scheduler = createScheduledJobScheduler({
      store,
      dispatcher: harness.dispatcher,
      now: () => currentTime,
    });

    await scheduler.tick();
    assert.deepEqual(
      store.list().map(({ status, nextRunAt, runCount, lastError }) => ({
        status,
        nextRunAt,
        runCount,
        lastError,
      })),
      [
        {
          status: 'pending',
          nextRunAt: 61_000,
          runCount: 1,
          lastError: 'agent unavailable',
        },
      ],
    );

    currentTime = 61_000;
    await scheduler.tick();
    currentTime = 121_000;
    await scheduler.tick();

    assert.equal(store.list()[0].status, 'failed');
    assert.equal(store.list()[0].runCount, 3);
    assert.equal(store.list()[0].lastError, 'agent unavailable');

    const runs = store.listRuns('job-1');
    const systemMessages = harness.store
      .listMessages(runs[0].conversationId)
      .messages.filter((message) => message.role === 'system');
    assert.equal(systemMessages.length, 1);
    assert.match(systemMessages[0].content, /여권 챙기기/);
    assert.match(systemMessages[0].content, /3회/);
  } finally {
    await harness.close();
    store.close();
  }
});

test('scheduler start and stop manage a 30 second ticker', async () => {
  const store = openScheduledJobStore(':memory:');
  const harness = createNativeSchedulerHarness({
    finalText: 'unused',
    scheduledJobStore: store,
  });
  try {
    const intervals = [];
    const cleared = [];
    const scheduler = createScheduledJobScheduler({
      store,
      dispatcher: harness.dispatcher,
      now: () => 1_000,
      setInterval: (callback, milliseconds) => {
        const handle = { callback, milliseconds };
        intervals.push(handle);
        return handle;
      },
      clearInterval: (handle) => cleared.push(handle),
    });

    await scheduler.start();
    await scheduler.stop();

    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].milliseconds, 30_000);
    assert.deepEqual(cleared, [intervals[0]]);
  } finally {
    await harness.close();
    store.close();
  }
});
