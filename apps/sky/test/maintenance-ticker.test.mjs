import assert from 'node:assert/strict';
import test from 'node:test';
import { createMaintenanceTicker } from '../dist/skyd/maintenance-ticker.js';

function createDeferred() {
  let resolve;
  const promise = new Promise((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

test('maintenance ticker collapses overlapping callbacks, invokes rollover check, and runs L2 memory only when pending + idle', async () => {
  let now = Date.parse('2026-08-10T00:00:01.000Z');
  let intervalCallback;
  let intervalDelay;
  let cleared = false;
  let readinessChecks = 0;
  let rolloverChecks = 0;
  let hasPending = false;
  const readiness = createDeferred();
  const submissions = [];
  const logs = [];
  const ticker = createMaintenanceTicker({
    now: () => now,
    setInterval(callback, delayMs) {
      intervalCallback = callback;
      intervalDelay = delayMs;
      return 'maintenance-interval';
    },
    clearInterval(handle) {
      assert.equal(handle, 'maintenance-interval');
      cleared = true;
    },
    isConfigurationReady() {
      readinessChecks += 1;
      return readiness.promise;
    },
    checkSegmentRollover() {
      rolloverChecks += 1;
    },
    hasPendingMemoryWork(_currentTime, idleMs) {
      assert.equal(idleMs, 10 * 60 * 1_000);
      return hasPending;
    },
    loadDreamWatermark() {
      return '2026-08-09';
    },
    recordDreamSuccess() {},
    waitForOperation() {
      throw new Error('no dream operation expected');
    },
    submitOperation(request) {
      submissions.push(request);
      return {
        ok: true,
        operation: { id: `scheduled-${submissions.length}` },
      };
    },
    logger: {
      log(level, scope, message, context) {
        logs.push({ level, scope, message, context });
      },
    },
  });

  ticker.start();
  assert.equal(intervalDelay, 30_000);
  intervalCallback();
  intervalCallback();
  assert.equal(readinessChecks, 1);

  readiness.resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rolloverChecks, 1);
  assert.deepEqual(submissions, []);

  hasPending = true;
  now += 30_000;
  intervalCallback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rolloverChecks, 2);
  assert.deepEqual(submissions, [{ type: 'memory' }]);
  assert.deepEqual(logs, [
    {
      level: 'info',
      scope: 'maintenance',
      message: 'Scheduled memory operation submitted.',
      context: { operationId: 'scheduled-1' },
    },
  ]);

  await ticker.stop();
  assert.equal(cleared, true);
});

test('maintenance ticker schedules L3 daily dream, L4 weekly reflection (Mon 03:00 KST), and L4 monthly reflection (1st 03:30 KST)', async () => {
  let now = Date.parse('2026-09-01T03:35:00+09:00');
  let intervalCallback;
  let dreamWatermark = '2026-08-30';
  let weeklyWatermark = '2026-W34';
  let monthlyWatermark = '2026-07';
  const submissions = [];

  const ticker = createMaintenanceTicker({
    now: () => now,
    setInterval(callback) {
      intervalCallback = callback;
      return 'ticker-2';
    },
    clearInterval() {},
    isConfigurationReady: () => true,
    loadDreamWatermark: () => dreamWatermark,
    recordDreamSuccess: (date) => {
      dreamWatermark = date;
    },
    loadWeeklyReflectionWatermark: () => weeklyWatermark,
    recordWeeklyReflectionSuccess: (key) => {
      weeklyWatermark = key;
    },
    loadMonthlyReflectionWatermark: () => monthlyWatermark,
    recordMonthlyReflectionSuccess: (key) => {
      monthlyWatermark = key;
    },
    hasPendingMemoryWork: () => false,
    waitForOperation: async (operationId) => ({
      id: operationId,
      state: 'succeeded',
    }),
    submitOperation(request) {
      submissions.push(request);
      return {
        ok: true,
        operation: { id: `op-${submissions.length}` },
      };
    },
    logger: { log() {} },
  });

  ticker.start();
  intervalCallback();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(submissions, [{ type: 'dream', date: '2026-08-31' }]);
  assert.equal(dreamWatermark, '2026-08-31');

  now += 30_000;
  intervalCallback();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(submissions, [
    { type: 'dream', date: '2026-08-31' },
    { type: 'reflection', period: 'weekly', targetKey: '2026-W35' },
  ]);
  assert.equal(weeklyWatermark, '2026-W35');

  now += 30_000;
  intervalCallback();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(submissions, [
    { type: 'dream', date: '2026-08-31' },
    { type: 'reflection', period: 'weekly', targetKey: '2026-W35' },
    { type: 'reflection', period: 'monthly', targetKey: '2026-08' },
  ]);
  assert.equal(monthlyWatermark, '2026-08');

  await ticker.stop();
});
