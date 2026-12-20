import { getYesterdayKey } from '../agents/dream/date.js';
import {
  nextMonthKey,
  nextWeekKey,
  previousCompletedMonthKeyKst,
  previousCompletedWeekKeyKst,
} from '../agents/reflection/period.js';
import { previousCronRun } from '../scheduler/cron.js';
import type { JsonlLogger } from './logger.js';
import type {
  CreateOperationResult,
  OperationRecord,
  OperationRequest,
} from './operations.js';

const DREAM_CRON = '0 2 * * *';
const WEEKLY_REFLECTION_CRON = '0 3 * * 1';
const MONTHLY_REFLECTION_CRON = '30 3 1 * *';
const MAINTENANCE_TIMEZONE = 'Asia/Seoul';
const DEFAULT_TICK_INTERVAL_MS = 30_000;
const DEFAULT_DREAM_RETRY_COOLDOWN_MS = 5 * 60 * 1_000;
const DEFAULT_MEMORY_IDLE_MS = 10 * 60 * 1_000;

type IntervalHandle = unknown;

type ScheduledWatermarkedJob = {
  operationId: string;
  targetKey: string;
  state: 'active' | 'persistence_pending';
  completion: Promise<void>;
  observer: AbortController;
  result?: unknown;
};

export type MaintenanceTicker = {
  start(): void;
  stop(): Promise<void>;
  waitForScheduledDream(): Promise<void>;
  abandonScheduledDream(): void;
};

export type MaintenanceTickerSubmission =
  | Extract<OperationRequest, { type: 'memory' }>
  | { type: 'dream'; date: string }
  | { type: 'reflection'; period: 'weekly' | 'monthly'; targetKey: string };

export type MaintenanceTickerOptions = {
  submitOperation(
    request: MaintenanceTickerSubmission,
  ): CreateOperationResult | Promise<CreateOperationResult>;
  waitForOperation(operationId: string, signal: AbortSignal): Promise<OperationRecord>;
  loadDreamWatermark(latestDueDate: string): string | null | Promise<string | null>;
  recordDreamSuccess(targetDate: string): void | Promise<void>;
  loadWeeklyReflectionWatermark?: (
    latestDueWeek: string,
  ) => string | null | Promise<string | null>;
  recordWeeklyReflectionSuccess?: (
    targetKey: string,
    result?: unknown,
  ) => void | Promise<void>;
  loadMonthlyReflectionWatermark?: (
    latestDueMonth: string,
  ) => string | null | Promise<string | null>;
  recordMonthlyReflectionSuccess?: (targetKey: string) => void | Promise<void>;
  checkSegmentRollover?: (currentTime: number) => unknown | Promise<unknown>;
  hasPendingMemoryWork?: (
    currentTime: number,
    memoryIdleMs: number,
  ) => boolean | Promise<boolean>;
  isConfigurationReady(): boolean | Promise<boolean>;
  logger: Pick<JsonlLogger, 'log'>;
  now?: () => number;
  tickIntervalMs?: number;
  dreamRetryCooldownMs?: number;
  memoryIdleMs?: number;
  setInterval?: (callback: () => void, delayMs: number) => IntervalHandle;
  clearInterval?: (handle: IntervalHandle) => void;
};

function nextDateKey(dateKey: string): string {
  return new Date(Date.parse(`${dateKey}T00:00:00.000Z`) + 24 * 60 * 60 * 1_000)
    .toISOString()
    .slice(0, 10);
}

export function latestDueDreamDate(currentTime: number): string {
  const occurrence = previousCronRun(DREAM_CRON, MAINTENANCE_TIMEZONE, currentTime + 1);
  return getYesterdayKey(new Date(occurrence));
}

export function latestDueWeeklyReflectionKey(currentTime: number): string {
  const occurrence = previousCronRun(WEEKLY_REFLECTION_CRON, MAINTENANCE_TIMEZONE, currentTime + 1);
  return previousCompletedWeekKeyKst(new Date(occurrence));
}

export function latestDueMonthlyReflectionKey(currentTime: number): string {
  const occurrence = previousCronRun(
    MONTHLY_REFLECTION_CRON,
    MAINTENANCE_TIMEZONE,
    currentTime + 1,
  );
  return previousCompletedMonthKeyKst(new Date(occurrence));
}

type WatermarkedRunnerSpec = {
  label: string;
  targetField: 'targetDate' | 'targetKey';
  latestDueKey(currentTime: number): string;
  nextKey(previousKey: string): string;
  loadWatermark(latestDue: string): string | null | Promise<string | null>;
  recordSuccess(targetKey: string, result?: unknown): void | Promise<void>;
  buildRequest(targetKey: string): MaintenanceTickerSubmission;
};

type WatermarkedRunner = {
  run(currentTime: number): Promise<boolean>;
  wait(): Promise<void>;
  abandon(): void;
};

export function createMaintenanceTicker(options: MaintenanceTickerOptions): MaintenanceTicker {
  const now = options.now ?? Date.now;
  const tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  const retryCooldownMs = options.dreamRetryCooldownMs ?? DEFAULT_DREAM_RETRY_COOLDOWN_MS;
  const memoryIdleMs = options.memoryIdleMs ?? DEFAULT_MEMORY_IDLE_MS;
  const setTickerInterval =
    options.setInterval ?? ((callback, delayMs) => setInterval(callback, delayMs));
  const clearTickerInterval =
    options.clearInterval ?? ((handle) => clearInterval(handle as NodeJS.Timeout));

  let intervalHandle: IntervalHandle | undefined;
  let activeTick: Promise<void> | undefined;

  const createWatermarkedRunner = (spec: WatermarkedRunnerSpec): WatermarkedRunner => {
    let retryAt = 0;
    let scheduled: ScheduledWatermarkedJob | undefined;

    const delayRetry = (currentTime: number) => {
      retryAt = currentTime + retryCooldownMs;
    };

    const persistSuccess = async (job: ScheduledWatermarkedJob) => {
      try {
        await spec.recordSuccess(job.targetKey, job.result);
        options.logger.log('info', 'maintenance', `${spec.label} maintenance watermark advanced.`, {
          operationId: job.operationId,
          [spec.targetField]: job.targetKey,
        });
        if (scheduled === job) scheduled = undefined;
        retryAt = 0;
      } catch (error) {
        job.state = 'persistence_pending';
        delayRetry(now());
        options.logger.log(
          'error',
          'maintenance',
          `${spec.label} maintenance watermark update failed (${error instanceof Error ? error.name : 'unknown_error'}).`,
          {
            operationId: job.operationId,
            [spec.targetField]: job.targetKey,
            retryAt: new Date(retryAt).toISOString(),
          },
        );
      }
    };

    const completeJob = async (job: ScheduledWatermarkedJob) => {
      let operation: OperationRecord;
      try {
        operation = await options.waitForOperation(job.operationId, job.observer.signal);
      } catch (error) {
        if (scheduled !== job) return;
        scheduled = undefined;
        delayRetry(now());
        options.logger.log(
          'error',
          'maintenance',
          `Scheduled ${spec.label.toLowerCase()} observation failed (${error instanceof Error ? error.name : 'unknown_error'}).`,
          {
            operationId: job.operationId,
            [spec.targetField]: job.targetKey,
            retryAt: new Date(retryAt).toISOString(),
          },
        );
        return;
      }
      if (scheduled !== job) return;
      if (operation.state === 'succeeded') {
        job.result = operation.result;
        await persistSuccess(job);
        return;
      }
      scheduled = undefined;
      delayRetry(now());
      options.logger.log(
        'warn',
        'maintenance',
        `Scheduled ${spec.label.toLowerCase()} operation did not succeed.`,
        {
          operationId: job.operationId,
          [spec.targetField]: job.targetKey,
          retryAt: new Date(retryAt).toISOString(),
        },
      );
    };

    const run = async (currentTime: number): Promise<boolean> => {
      try {
        if (scheduled?.state === 'active') return true;
        if (scheduled?.state === 'persistence_pending') {
          if (currentTime < retryAt) return false;
          await persistSuccess(scheduled);
          if (scheduled) return false;
        }
        if (currentTime < retryAt || scheduled) return false;
        const latestDue = spec.latestDueKey(currentTime);
        const watermarkRaw = spec.loadWatermark(latestDue);
        const watermark = watermarkRaw instanceof Promise ? await watermarkRaw : watermarkRaw;
        if (watermark === latestDue) return false;
        const targetKey = watermark === null ? latestDue : spec.nextKey(watermark);
        if (targetKey > latestDue) return false;

        const resultRaw = options.submitOperation(spec.buildRequest(targetKey));
        const result = resultRaw instanceof Promise ? await resultRaw : resultRaw;
        if (!result.ok) {
          if (result.code === 'operation_active') delayRetry(currentTime);
          return true;
        }
        const job: ScheduledWatermarkedJob = {
          operationId: result.operation.id,
          targetKey,
          state: 'active',
          completion: Promise.resolve(),
          observer: new AbortController(),
        };
        scheduled = job;
        job.completion = completeJob(job);
        options.logger.log(
          'info',
          'maintenance',
          `Scheduled ${spec.label.toLowerCase()} operation submitted.`,
          {
            operationId: result.operation.id,
            [spec.targetField]: targetKey,
          },
        );
        return true;
      } catch (error) {
        delayRetry(currentTime);
        options.logger.log(
          'error',
          'maintenance',
          `${spec.label} maintenance check failed (${error instanceof Error ? error.name : 'unknown_error'}).`,
          { retryAt: new Date(retryAt).toISOString() },
        );
        return false;
      }
    };

    return {
      run,

      async wait(): Promise<void> {
        await scheduled?.completion;
      },

      abandon(): void {
        const current = scheduled;
        scheduled = undefined;
        current?.observer.abort();
      },
    };
  };

  const dreamRunner = createWatermarkedRunner({
    label: 'Dream',
    targetField: 'targetDate',
    latestDueKey: latestDueDreamDate,
    nextKey: nextDateKey,
    loadWatermark: (latestDue) => options.loadDreamWatermark(latestDue),
    recordSuccess: (targetDate) => options.recordDreamSuccess(targetDate),
    buildRequest: (date) => ({ type: 'dream', date }),
  });

  const weeklyRunner =
    options.loadWeeklyReflectionWatermark && options.recordWeeklyReflectionSuccess
      ? createWatermarkedRunner({
          label: 'Weekly reflection',
          targetField: 'targetKey',
          latestDueKey: latestDueWeeklyReflectionKey,
          nextKey: nextWeekKey,
          loadWatermark: (latestDue) => options.loadWeeklyReflectionWatermark!(latestDue),
          recordSuccess: (targetKey, result) =>
            options.recordWeeklyReflectionSuccess!(targetKey, result),
          buildRequest: (targetKey) => ({ type: 'reflection', period: 'weekly', targetKey }),
        })
      : undefined;

  const monthlyRunner =
    options.loadMonthlyReflectionWatermark && options.recordMonthlyReflectionSuccess
      ? createWatermarkedRunner({
          label: 'Monthly reflection',
          targetField: 'targetKey',
          latestDueKey: latestDueMonthlyReflectionKey,
          nextKey: nextMonthKey,
          loadWatermark: (latestDue) => options.loadMonthlyReflectionWatermark!(latestDue),
          recordSuccess: (targetKey) => options.recordMonthlyReflectionSuccess!(targetKey),
          buildRequest: (targetKey) => ({ type: 'reflection', period: 'monthly', targetKey }),
        })
      : undefined;

  const runTick = async () => {
    const currentTime = now();
    const readyRaw = options.isConfigurationReady();
    const ready = readyRaw instanceof Promise ? await readyRaw : readyRaw;
    if (!ready) return;

    if (options.checkSegmentRollover) {
      try {
        const rolloverRaw = options.checkSegmentRollover(currentTime);
        if (rolloverRaw instanceof Promise) {
          await rolloverRaw;
        }
      } catch (error) {
        const reason = error instanceof Error ? error.name : 'unknown_error';
        options.logger.log(
          'error',
          'maintenance',
          `Segment rollover check failed (${reason}).`,
        );
      }
    }

    if (await dreamRunner.run(currentTime)) return;
    if (weeklyRunner && (await weeklyRunner.run(currentTime))) return;
    if (monthlyRunner && (await monthlyRunner.run(currentTime))) return;

    if (!options.hasPendingMemoryWork) return;
    const pendingRaw = options.hasPendingMemoryWork(currentTime, memoryIdleMs);
    const hasPending = pendingRaw instanceof Promise ? await pendingRaw : pendingRaw;
    if (!hasPending) return;

    const resultRaw = options.submitOperation({ type: 'memory' });
    const result = resultRaw instanceof Promise ? await resultRaw : resultRaw;
    if (!result.ok) return;

    options.logger.log('info', 'maintenance', 'Scheduled memory operation submitted.', {
      operationId: result.operation.id,
    });
  };

  const tick = () => {
    if (activeTick) return activeTick;
    activeTick = runTick()
      .catch((error) => {
        const reason = error instanceof Error ? error.name : 'unknown_error';
        options.logger.log('error', 'maintenance', `Maintenance tick failed (${reason}).`);
      })
      .finally(() => {
        activeTick = undefined;
      });
    return activeTick;
  };

  return {
    start() {
      if (intervalHandle !== undefined) return;
      intervalHandle = setTickerInterval(() => {
        void tick();
      }, tickIntervalMs);
    },

    async stop() {
      if (intervalHandle !== undefined) {
        clearTickerInterval(intervalHandle);
        intervalHandle = undefined;
      }
      await activeTick;
    },

    async waitForScheduledDream() {
      await Promise.all([
        dreamRunner.wait(),
        weeklyRunner?.wait(),
        monthlyRunner?.wait(),
      ]);
    },

    abandonScheduledDream() {
      dreamRunner.abandon();
      weeklyRunner?.abandon();
      monthlyRunner?.abandon();
    },
  };
}
