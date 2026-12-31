import { isAgentBackend } from '../agents/backend/registry.js';
import type { AgentBackend } from '../agents/backend/types.js';
import type { ModelCatalogResponse } from '../model-catalog.js';
import {
  ConfigurationError,
  type ConfigurationErrorCode,
  type PublicConfiguration,
  type SecretName,
  type SettingsPatch,
} from '../configuration.js';
import type { DiagnosticsReport } from '../diagnostics.js';
import type {
  RuntimeAdmin,
  RuntimeScheduledJobsSnapshot,
  RuntimeSessionsSnapshot,
} from '../runtime/admin.js';
import type {
  ConnectionTarget,
  ConnectionsSnapshot,
} from '../connections.js';
import { LogCursorNotFoundError, type JsonlLogger, type LogHistory, type LogRecord } from './logger.js';
import type {
  OperationEvent,
  OperationRecord,
  OperationRegistry,
  OperationRequest,
} from './operations.js';
import type { DaemonStatus } from './types.js';
import { AppUpdateError } from '../app-update.js';
import type { AppUpdater, AppUpdateStatus } from './app-updater.js';
import type { WorkspacePromptSnapshot } from '../workspace-prompts.js';
import {
  InvalidMemoryPathError,
  type MemoryDocumentSnapshot,
  type WorkspaceMemoryOverview,
} from '../workspace-memory.js';
import { isMonthKey, isWeekKey } from '../agents/reflection/period.js';
import type { DreamStep } from '../agents/dream/agent.js';
import type {
  HostIdentity,
  LocalTokenGrant,
  PairedDevice,
  PairingCodeGrant,
} from './host-types.js';

export type ControlConfiguration = PublicConfiguration & {
  activeRevision: number | null;
  restartRequired: boolean;
};

export type ControlRestartResult =
  | { ok: true; instanceId: string }
  | { ok: false; code: string; message: string };

export type ControlDependencies = {
  getStatus(): DaemonStatus;
  getRuntimeAdmin?: () => RuntimeAdmin | undefined;
  requestRestart?: () => ControlRestartResult;
  appUpdater?: AppUpdater;
  operations?: OperationRegistry;
  logger?: JsonlLogger;
  protectSensitiveValues?: (values: readonly string[]) => void;
  getDiagnostics?: () => DiagnosticsReport | Promise<DiagnosticsReport>;
  getWorkspacePrompts?: () => WorkspacePromptSnapshot | Promise<WorkspacePromptSnapshot>;
  getWorkspaceMemory?: () => WorkspaceMemoryOverview | Promise<WorkspaceMemoryOverview>;
  readWorkspaceMemoryFile?: (
    relativePath: string,
  ) => MemoryDocumentSnapshot | Promise<MemoryDocumentSnapshot>;
  connections?: {
    get(): ConnectionsSnapshot;
    check(target: ConnectionTarget): Promise<ConnectionsSnapshot>;
  };
  models?: {
    list(options?: { backend?: AgentBackend; refresh?: boolean }): Promise<ModelCatalogResponse>;
  };
  configuration?: {
    get(): ControlConfiguration;
    patch(expectedRevision: number, patch: SettingsPatch): ControlConfiguration;
    setSecret(name: SecretName, value: string): ControlConfiguration;
    deleteSecret(name: SecretName): ControlConfiguration;
  };
  host?: {
    identity(): HostIdentity;
    provisionLocalToken(name?: string): LocalTokenGrant;
    createPairingCode(label?: string): PairingCodeGrant;
    listDevices(): PairedDevice[];
    revokeDevice(deviceId: string): boolean;
  };
};

type ConfigurationPatchBody = {
  expectedRevision: number;
  patch: SettingsPatch;
};

type SecretValueBody = {
  value: string;
};

export type ControlExecuteRequest =
  | { type: 'status' }
  | { type: 'sessions.list' }
  | { type: 'session.reset'; threadKey?: string; conversationId?: string }
  | { type: 'scheduler.jobs.list' }
  | { type: 'scheduler.job.cancel'; jobId: string }
  | { type: 'diagnostics' }
  | { type: 'workspace.prompts.get' }
  | { type: 'workspace.memory.get' }
  | { type: 'workspace.memory.file'; path: string }
  | { type: 'connections.get' }
  | { type: 'connections.check'; target: ConnectionTarget }
  | { type: 'models.list'; backend?: AgentBackend; refresh?: boolean }
  | { type: 'configuration.get' }
  | { type: 'configuration.patch'; body: ConfigurationPatchBody }
  | { type: 'secret.put'; name: SecretName; body: SecretValueBody }
  | { type: 'secret.delete'; name: SecretName }
  | { type: 'restart' }
  | { type: 'app.update.status' }
  | { type: 'app.update.start'; version: string }
  | { type: 'operation.create'; body: OperationRequest }
  | { type: 'operation.get'; operationId: string }
  | { type: 'logs.history'; cursor?: string; limit?: number }
  | { type: 'host.identity' }
  | { type: 'host.localToken.provision'; name?: string }
  | { type: 'host.pairing.create'; label?: string }
  | { type: 'host.devices.list' }
  | { type: 'host.devices.revoke'; deviceId: string };

export type ControlSubscribeRequest =
  | { type: 'operation.events'; operationId: string; after?: number; signal?: AbortSignal }
  | { type: 'logs.stream'; cursor?: string; signal?: AbortSignal };

export type ControlExecuteResult<Request extends ControlExecuteRequest> =
  Request extends { type: 'status' }
    ? DaemonStatus
    : Request extends { type: 'app.update.status' } | { type: 'app.update.start' }
    ? AppUpdateStatus
    : Request extends { type: 'sessions.list' }
      ? RuntimeSessionsSnapshot
      : Request extends { type: 'session.reset' }
        ? { reset: boolean }
        : Request extends { type: 'scheduler.jobs.list' }
          ? RuntimeScheduledJobsSnapshot
          : Request extends { type: 'scheduler.job.cancel' }
            ? { cancelled: true }
            : Request extends { type: 'diagnostics' }
              ? DiagnosticsReport
              : Request extends { type: 'workspace.prompts.get' }
                ? WorkspacePromptSnapshot
                : Request extends { type: 'workspace.memory.get' }
                  ? WorkspaceMemoryOverview
                  : Request extends { type: 'workspace.memory.file' }
                    ? MemoryDocumentSnapshot
                    : Request extends { type: 'connections.get' } | { type: 'connections.check' }
                  ? ConnectionsSnapshot
                  : Request extends { type: 'models.list' }
                    ? ModelCatalogResponse
                  : Request extends
                      | { type: 'configuration.get' }
                      | { type: 'configuration.patch' }
                      | { type: 'secret.put' }
                      | { type: 'secret.delete' }
                    ? ControlConfiguration
                    : Request extends { type: 'restart' }
                      ? { accepted: true; instanceId: string }
                      : Request extends { type: 'operation.create' }
                        ? { operationId: string }
                        : Request extends { type: 'operation.get' }
                          ? OperationRecord
                          : Request extends { type: 'logs.history' }
                            ? LogHistory
                            : Request extends { type: 'host.identity' }
                              ? HostIdentity
                              : Request extends { type: 'host.localToken.provision' }
                                ? LocalTokenGrant
                                : Request extends { type: 'host.pairing.create' }
                                  ? PairingCodeGrant
                                  : Request extends { type: 'host.devices.list' }
                                    ? { devices: PairedDevice[] }
                                    : Request extends { type: 'host.devices.revoke' }
                                      ? { revoked: boolean }
                                      : never;

export type ControlSubscribeResult<Request extends ControlSubscribeRequest> =
  Request extends { type: 'operation.events' } ? AsyncIterable<OperationEvent> : AsyncIterable<LogRecord>;

export type DaemonControl = {
  execute<Request extends ControlExecuteRequest>(
    request: Request,
  ): Promise<ControlExecuteResult<Request>>;
  subscribe<Request extends ControlSubscribeRequest>(
    request: Request,
  ): ControlSubscribeResult<Request>;
};

type ErrorContext = 'default' | 'restart';

function errorStatus(code: string, context: ErrorContext): number {
  if (context === 'restart') return 409;
  switch (code) {
    case 'not_found':
    case 'unknown_secret':
    case 'operation_not_found':
    case 'scheduled_job_not_found':
      return 404;
    case 'method_not_allowed':
      return 405;
    case 'log_cursor_expired':
      return 410;
    case 'revision_conflict':
    case 'settings_unsafe':
    case 'secrets_unsafe':
    case 'migration_conflict':
    case 'configuration_draining':
    case 'operation_active':
    case 'update_in_progress':
    case 'update_not_newer':
    case 'update_unsupported':
    case 'scheduled_job_status_conflict':
      return 409;
    case 'configuration_incomplete':
    case 'secret_missing':
      return 422;
    case 'daemon_draining':
    case 'host_unavailable':
    case 'runtime_unavailable':
      return 503;
    case 'internal_error':
      return 500;
    default:
      return 400;
  }
}

export class ControlError extends Error {
  readonly statusCode: number;

  constructor(
    readonly code: string,
    readonly details: Record<string, unknown> = {},
    context: ErrorContext = 'default',
  ) {
    super(`Control request failed with ${code}.`);
    this.name = 'ControlError';
    this.statusCode = errorStatus(code, context);
  }
}

function asResult<Request extends ControlExecuteRequest>(
  value: unknown,
): ControlExecuteResult<Request> {
  return value as ControlExecuteResult<Request>;
}

function asSubscription<Request extends ControlSubscribeRequest>(
  value: AsyncIterable<OperationEvent> | AsyncIterable<LogRecord>,
): ControlSubscribeResult<Request> {
  return value as ControlSubscribeResult<Request>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidConfigurationRequest(code: ConfigurationErrorCode = 'invalid_value'): never {
  throw new ConfigurationError(code, 'The request is invalid.');
}

function parseConfigurationPatch(value: unknown): ConfigurationPatchBody {
  if (!isRecord(value)) invalidConfigurationRequest();
  if (
    Object.keys(value).some((key) => key !== 'expectedRevision' && key !== 'patch') ||
    !isRecord(value.patch)
  ) {
    invalidConfigurationRequest();
  }
  return {
    expectedRevision: value.expectedRevision as number,
    patch: value.patch as SettingsPatch,
  };
}

function parseSecretValue(value: unknown): SecretValueBody {
  if (!isRecord(value)) invalidConfigurationRequest();
  if (Object.keys(value).some((key) => key !== 'value')) {
    invalidConfigurationRequest('unknown_field');
  }
  return { value: value.value as string };
}

const VALID_DREAM_STEPS = new Set<DreamStep>([
  'digest',
  'synthesize',
  'tidy',
  'summarize',
  'knowledge',
]);

function parseOperationRequest(value: unknown): OperationRequest | undefined {
  if (!isRecord(value)) return undefined;
  if (value.type === 'memory' && Object.keys(value).length === 1) return { type: 'memory' };
  if (value.type === 'reflection') {
    if (value.period !== 'weekly' && value.period !== 'monthly') return undefined;
    if (
      value.targetKey !== undefined &&
      (typeof value.targetKey !== 'string' ||
        (value.period === 'weekly'
          ? !isWeekKey(value.targetKey)
          : !isMonthKey(value.targetKey)))
    ) {
      return undefined;
    }
    if (Object.keys(value).some((key) => key !== 'type' && key !== 'period' && key !== 'targetKey')) {
      return undefined;
    }
    return {
      type: 'reflection',
      period: value.period,
      ...(typeof value.targetKey === 'string' ? { targetKey: value.targetKey } : {}),
    };
  }
  if (value.type !== 'dream') return undefined;
  if (
    value.date !== undefined &&
    (typeof value.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.date))
  ) {
    return undefined;
  }
  if (
    value.step !== undefined &&
    (typeof value.step !== 'string' || !VALID_DREAM_STEPS.has(value.step as DreamStep))
  ) {
    return undefined;
  }
  if (Object.keys(value).some((key) => key !== 'type' && key !== 'date' && key !== 'step')) {
    return undefined;
  }
  return {
    type: 'dream',
    ...(typeof value.date === 'string' ? { date: value.date } : {}),
    ...(typeof value.step === 'string' ? { step: value.step as DreamStep } : {}),
  };
}

function terminalOperation(state: OperationRecord['state']): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}

function translateError(error: unknown): ControlError {
  if (error instanceof ControlError) return error;
  if (error instanceof InvalidMemoryPathError) return new ControlError('invalid_path');
  if (error instanceof ConfigurationError) return new ControlError(error.code, error.details);
  if (error instanceof AppUpdateError) {
    return new ControlError(error.code, { message: error.message });
  }
  if (error instanceof LogCursorNotFoundError) return new ControlError('log_cursor_expired');
  return new ControlError('internal_error');
}

function translateConfigurationError(error: unknown): ControlError {
  if (error instanceof ControlError) return error;
  if (error instanceof ConfigurationError) return new ControlError(error.code, error.details);
  return new ControlError('invalid_request');
}

function bufferedStream<T>(
  initial: readonly T[],
  subscribe: ((listener: (value: T) => void) => () => void) | undefined,
  terminal: (value: T) => boolean,
  signal?: AbortSignal,
  initiallyEnded = false,
): AsyncIterable<T> {
  let queue = [...initial];
  const waiters: Array<(result: IteratorResult<T>) => void> = [];
  let ended = initiallyEnded || initial.some(terminal);
  let consumed = false;
  let unsubscribe: (() => void) | undefined;

  const removeAbortListener = () => signal?.removeEventListener('abort', abort);
  const finish = (discardQueued = false) => {
    if (ended && !discardQueued) return;
    ended = true;
    unsubscribe?.();
    unsubscribe = undefined;
    removeAbortListener();
    if (discardQueued) queue = [];
    while (waiters.length > 0) {
      waiters.shift()?.({ value: undefined as T, done: true });
    }
  };
  const abort = () => finish(true);
  const push = (value: T) => {
    if (ended) return;
    const waiter = waiters.shift();
    if (waiter) waiter({ value, done: false });
    else queue.push(value);
    if (terminal(value)) finish();
  };

  if (!ended && subscribe) unsubscribe = subscribe(push);
  if (signal?.aborted) abort();
  else if (!ended) signal?.addEventListener('abort', abort, { once: true });

  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      if (consumed) throw new Error('A control subscription can only be consumed once.');
      consumed = true;
      return {
        next(): Promise<IteratorResult<T>> {
          const value = queue.shift();
          if (value !== undefined) return Promise.resolve({ value, done: false });
          if (ended) return Promise.resolve({ value: undefined as T, done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
        return(): Promise<IteratorResult<T>> {
          finish(true);
          return Promise.resolve({ value: undefined as T, done: true });
        },
      };
    },
  };
}

export function createDaemonControl(dependencies: ControlDependencies): DaemonControl {
  const runtimeAdmin = () => {
    const admin = dependencies.getRuntimeAdmin?.();
    if (!admin) throw new ControlError('runtime_unavailable');
    return admin;
  };

  return {
    async execute<Request extends ControlExecuteRequest>(
      request: Request,
    ): Promise<ControlExecuteResult<Request>> {
      try {
        if (
          request.type === 'secret.put' &&
          isRecord(request.body) &&
          typeof request.body.value === 'string'
        ) {
          dependencies.protectSensitiveValues?.([request.body.value]);
        }
        switch (request.type) {
          case 'status':
            return asResult<Request>(dependencies.getStatus());
          case 'app.update.status':
            if (!dependencies.appUpdater) throw new ControlError('not_found');
            return asResult<Request>(dependencies.appUpdater.status());
          case 'app.update.start':
            if (!dependencies.appUpdater) throw new ControlError('not_found');
            if (dependencies.getStatus().runtime.state === 'draining') {
              throw new ControlError('daemon_draining');
            }
            return asResult<Request>(dependencies.appUpdater.start(request.version));
          case 'sessions.list':
            return asResult<Request>({ sessions: await runtimeAdmin().listSessions() });
          case 'session.reset':
            if (Boolean(request.threadKey) === Boolean(request.conversationId)) {
              throw new ControlError('invalid_request');
            }
            return asResult<Request>(await runtimeAdmin().resetSession(
              request.threadKey ? { threadKey: request.threadKey } : { conversationId: request.conversationId! },
            ));
          case 'scheduler.jobs.list':
            return asResult<Request>({ jobs: runtimeAdmin().listScheduledJobs() });
          case 'scheduler.job.cancel': {
            if (!request.jobId) throw new ControlError('invalid_request');
            const result = runtimeAdmin().cancelScheduledJob(request.jobId);
            if (result.ok) return asResult<Request>({ cancelled: true });
            if (result.reason === 'not_found') throw new ControlError('scheduled_job_not_found');
            throw new ControlError('scheduled_job_status_conflict', { status: result.status });
          }
          case 'diagnostics':
            if (!dependencies.getDiagnostics) throw new ControlError('not_found');
            return asResult<Request>(await dependencies.getDiagnostics());
          case 'workspace.prompts.get':
            if (!dependencies.getWorkspacePrompts) throw new ControlError('not_found');
            return asResult<Request>(await dependencies.getWorkspacePrompts());
          case 'workspace.memory.get':
            if (!dependencies.getWorkspaceMemory) throw new ControlError('not_found');
            return asResult<Request>(await dependencies.getWorkspaceMemory());
          case 'workspace.memory.file':
            if (!dependencies.readWorkspaceMemoryFile) throw new ControlError('not_found');
            return asResult<Request>(await dependencies.readWorkspaceMemoryFile(request.path));
          case 'connections.get':
            if (!dependencies.connections) throw new ControlError('not_found');
            return asResult<Request>(dependencies.connections.get());
          case 'connections.check':
            if (!dependencies.connections) throw new ControlError('not_found');
            if (request.target !== 'agent') {
              throw new ControlError('invalid_value');
            }
            return asResult<Request>(await dependencies.connections.check(request.target));
          case 'models.list':
            if (!dependencies.models) throw new ControlError('not_found');
            if (request.backend !== undefined && !isAgentBackend(request.backend)) {
              throw new ControlError('invalid_value');
            }
            return asResult<Request>(
              await dependencies.models.list({
                ...(request.backend !== undefined ? { backend: request.backend } : {}),
                ...(request.refresh !== undefined ? { refresh: request.refresh } : {}),
              }),
            );
          case 'configuration.get':
            if (!dependencies.configuration) throw new ControlError('not_found');
            return asResult<Request>(dependencies.configuration.get());
          case 'configuration.patch': {
            if (!dependencies.configuration) throw new ControlError('not_found');
            if (dependencies.getStatus().runtime.state === 'draining') {
              throw new ControlError('configuration_draining');
            }
            const body = parseConfigurationPatch(request.body);
            try {
              return asResult<Request>(
                dependencies.configuration.patch(body.expectedRevision, body.patch),
              );
            } catch (error) {
              if (error instanceof ConfigurationError && error.code === 'revision_conflict') {
                throw new ControlError('revision_conflict', {
                  current: dependencies.configuration.get(),
                });
              }
              throw error;
            }
          }
          case 'secret.put': {
            if (!dependencies.configuration) throw new ControlError('not_found');
            if (dependencies.getStatus().runtime.state === 'draining') {
              throw new ControlError('configuration_draining');
            }
            const body = parseSecretValue(request.body);
            return asResult<Request>(
              dependencies.configuration.setSecret(request.name, body.value),
            );
          }
          case 'secret.delete':
            if (!dependencies.configuration) throw new ControlError('not_found');
            if (dependencies.getStatus().runtime.state === 'draining') {
              throw new ControlError('configuration_draining');
            }
            return asResult<Request>(
              dependencies.configuration.deleteSecret(request.name),
            );
          case 'restart': {
            if (!dependencies.requestRestart) throw new ControlError('not_found');
            const result = dependencies.requestRestart();
            if (!result.ok) {
              throw new ControlError(result.code, { message: result.message }, 'restart');
            }
            return asResult<Request>({ accepted: true, instanceId: result.instanceId });
          }
          case 'operation.create': {
            if (!dependencies.operations) throw new ControlError('not_found');
            const input = parseOperationRequest(request.body);
            if (!input) throw new ControlError('invalid_operation');
            const result = dependencies.operations.create(input);
            if (!result.ok) {
              throw new ControlError(
                result.code,
                result.code === 'operation_active'
                  ? { activeOperationId: result.activeOperationId }
                  : {},
              );
            }
            return asResult<Request>({ operationId: result.operation.id });
          }
          case 'operation.get': {
            if (!dependencies.operations) throw new ControlError('not_found');
            const operation = dependencies.operations.get(request.operationId);
            if (!operation) throw new ControlError('operation_not_found');
            return asResult<Request>(operation);
          }
          case 'logs.history': {
            if (!dependencies.logger) throw new ControlError('not_found');
            const limit = request.limit ?? 200;
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
              throw new ControlError('invalid_limit');
            }
            return asResult<Request>(dependencies.logger.history(request.cursor, limit));
          }
          case 'host.identity':
            if (!dependencies.host) throw new ControlError('host_unavailable');
            return asResult<Request>(dependencies.host.identity());
          case 'host.localToken.provision': {
            if (!dependencies.host) throw new ControlError('host_unavailable');
            const grant = dependencies.host.provisionLocalToken(request.name);
            dependencies.protectSensitiveValues?.([grant.token]);
            return asResult<Request>(grant);
          }
          case 'host.pairing.create': {
            if (!dependencies.host) throw new ControlError('host_unavailable');
            const grant = dependencies.host.createPairingCode(request.label);
            dependencies.protectSensitiveValues?.([grant.code]);
            return asResult<Request>(grant);
          }
          case 'host.devices.list':
            if (!dependencies.host) throw new ControlError('host_unavailable');
            return asResult<Request>({ devices: dependencies.host.listDevices() });
          case 'host.devices.revoke': {
            if (!dependencies.host) throw new ControlError('host_unavailable');
            if (!request.deviceId) throw new ControlError('invalid_request');
            return asResult<Request>({ revoked: dependencies.host.revokeDevice(request.deviceId) });
          }
        }
      } catch (error) {
        if (
          request.type === 'configuration.get' ||
          request.type === 'configuration.patch' ||
          request.type === 'secret.put' ||
          request.type === 'secret.delete'
        ) {
          throw translateConfigurationError(error);
        }
        throw translateError(error);
      }
    },

    subscribe<Request extends ControlSubscribeRequest>(
      request: Request,
    ): ControlSubscribeResult<Request> {
      try {
        if (request.type === 'operation.events') {
          if (!dependencies.operations) throw new ControlError('not_found');
          const after = request.after ?? 0;
          if (!Number.isSafeInteger(after) || after < 0) {
            throw new ControlError('invalid_cursor');
          }
          const source = dependencies.operations.events(request.operationId, after);
          if (!source) throw new ControlError('operation_not_found');
          return asSubscription<Request>(
            bufferedStream(
              source.events,
              source.subscribe,
              (event) => terminalOperation(event.type as OperationRecord['state']),
              request.signal,
              terminalOperation(source.operation.state),
            ),
          );
        }

        if (!dependencies.logger) throw new ControlError('not_found');
        const history = dependencies.logger.history(request.cursor, 1_000);
        return asSubscription<Request>(
          bufferedStream(history.records, dependencies.logger.subscribe, () => false, request.signal),
        );
      } catch (error) {
        throw translateError(error);
      }
    },
  };
}
