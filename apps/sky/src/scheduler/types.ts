export type ScheduledJobKind = 'once' | 'cron';
export type ScheduledJobStatus = 'pending' | 'running' | 'done' | 'cancelled' | 'failed';
export type ScheduledJobThreadStrategy = 'main' | 'new-root';
export type ScheduledJobDeliveryMode = 'direct' | 'agent';
export type ScheduledJobFailureOutcome = 'retrying' | 'failed';
export type ScheduledJobRunStatus = 'running' | 'retrying' | 'succeeded' | 'failed' | 'cancelled';

export type ScheduledJob = {
  id: string;
  title: string;
  kind: ScheduledJobKind;
  nextRunAt: number;
  cronExpr: string | null;
  timezone: string;
  targetChannel: string;
  threadStrategy: ScheduledJobThreadStrategy;
  deliveryMode: ScheduledJobDeliveryMode;
  prompt: string;
  status: ScheduledJobStatus;
  createdAt: number;
  lastRunAt: number | null;
  runCount: number;
  lastError: string | null;
};

export type ScheduledJobRun = {
  id: string;
  jobId: string;
  conversationId: string;
  scheduledFor: number;
  status: ScheduledJobRunStatus;
  attempts: number;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  lastError: string | null;
};

export type ClaimedScheduledJob = ScheduledJob & {
  run: ScheduledJobRun;
};

export type NewScheduledJob = Omit<
  ScheduledJob,
  | 'cronExpr'
  | 'threadStrategy'
  | 'deliveryMode'
  | 'status'
  | 'lastRunAt'
  | 'runCount'
  | 'lastError'
> & {
  cronExpr?: string | null;
  threadStrategy?: ScheduledJobThreadStrategy;
  deliveryMode?: ScheduledJobDeliveryMode;
};

export interface ScheduledJobStore {
  create(job: NewScheduledJob): ScheduledJob;
  get(id: string): ScheduledJob | undefined;
  list(): ScheduledJob[];
  cancel(id: string): boolean;
  claim(id: string, now: number): ClaimedScheduledJob | undefined;
  listRuns(jobId: string): ScheduledJobRun[];
  advancePendingCron(id: string, nextRunAt: number): boolean;
  rearmCron(id: string, nextRunAt: number, lastError?: string | null): boolean;
  markDone(id: string): boolean;
  recordFailure(
    id: string,
    error: string,
    retryAt: number,
    maxAttempts: number,
  ): ScheduledJobFailureOutcome | undefined;
  failRunningBefore(before: number, error: string): ScheduledJob[];
  close(): void;
}
