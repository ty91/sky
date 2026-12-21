export type SupervisionMode = 'launchd' | 'foreground';

export type RuntimeActivityKind =
  | 'agent_turn'
  | 'scheduler_dispatch'
  | 'maintenance'
  | 'background_task';

export type RuntimeActivityLease = {
  release(): void;
};

export type RestartRejection = {
  code: string;
  message: string;
};

export type RestartRequestResult =
  | { ok: true }
  | ({ ok: false } & RestartRejection);

type ShutdownRequest = {
  reason: 'restart' | 'stop';
  timeoutMs: number;
};

export type RuntimeController = {
  readonly supervisionMode: SupervisionMode;
  readonly drainingSignal: AbortSignal;
  isAccepting(): boolean;
  activeCount(): number;
  lease(kind: RuntimeActivityKind): RuntimeActivityLease | undefined;
  requestRestart(prepare?: () => RestartRejection | undefined): RestartRequestResult;
  requestStop(): void;
  drain(): Promise<{ timedOut: boolean }>;
  finish(): void;
};

export type RuntimeControllerOptions = {
  supervisionMode: SupervisionMode;
  restartTimeoutMs?: number;
  stopTimeoutMs?: number;
};

const DEFAULT_RESTART_TIMEOUT_MS = 120_000;
const DEFAULT_STOP_TIMEOUT_MS = 20_000;

export function createRuntimeController(options: RuntimeControllerOptions): RuntimeController {
  const restartTimeoutMs = options.restartTimeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const drainingController = new AbortController();
  let state: 'accepting' | 'draining' | 'finished' = 'accepting';
  let activeCount = 0;
  let shutdownRequest: ShutdownRequest | undefined;
  let drainDeadlineAt: number | undefined;
  const deadlineWaiters = new Set<(deadlineAt: number) => void>();
  let resolveShutdown!: (request: ShutdownRequest) => void;
  const shutdownRequested = new Promise<ShutdownRequest>((resolve) => {
    resolveShutdown = resolve;
  });
  const idleWaiters = new Set<() => void>();

  const beginShutdown = (request: ShutdownRequest) => {
    const requestedDeadline = Date.now() + request.timeoutMs;
    if (state === 'finished') return;
    if (state === 'draining') {
      if (drainDeadlineAt !== undefined && requestedDeadline < drainDeadlineAt) {
        drainDeadlineAt = requestedDeadline;
        for (const update of deadlineWaiters) update(requestedDeadline);
      }
      return;
    }
    state = 'draining';
    shutdownRequest = request;
    drainDeadlineAt = requestedDeadline;
    drainingController.abort(request.reason);
    resolveShutdown(request);
  };

  const controller: RuntimeController = {
    supervisionMode: options.supervisionMode,
    drainingSignal: drainingController.signal,

    isAccepting() {
      return state === 'accepting';
    },

    activeCount() {
      return activeCount;
    },

    lease(_kind) {
      if (state !== 'accepting') return undefined;
      activeCount += 1;
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          activeCount -= 1;
          if (activeCount === 0) {
            for (const resolve of idleWaiters) resolve();
            idleWaiters.clear();
          }
        },
      };
    },

    requestRestart(prepare) {
      if (options.supervisionMode === 'foreground') {
        return {
          ok: false,
          code: 'restart_unsupported_foreground',
          message: 'Restart is unavailable in foreground mode because no supervisor can replace skyd.',
        };
      }
      if (state !== 'accepting') {
        return {
          ok: false,
          code: 'restart_in_progress',
          message: 'The daemon is already draining.',
        };
      }
      const rejection = prepare?.();
      if (rejection) return { ok: false, ...rejection };
      beginShutdown({ reason: 'restart', timeoutMs: restartTimeoutMs });
      return { ok: true };
    },

    requestStop() {
      beginShutdown({ reason: 'stop', timeoutMs: stopTimeoutMs });
    },

    async drain() {
      const request = shutdownRequest ?? (await shutdownRequested);
      if (activeCount === 0) return { timedOut: false };

      let timeout: NodeJS.Timeout | undefined;
      let onIdle!: () => void;
      const idle = new Promise<'idle'>((resolve) => {
        onIdle = () => resolve('idle');
        idleWaiters.add(onIdle);
      });
      let onDeadlineUpdate!: (deadlineAt: number) => void;
      const expired = new Promise<'timeout'>((resolve) => {
        const schedule = (deadlineAt: number) => {
          if (timeout) clearTimeout(timeout);
          const remainingMs = Math.max(0, deadlineAt - Date.now());
          timeout = setTimeout(() => resolve('timeout'), remainingMs);
        };
        onDeadlineUpdate = schedule;
        deadlineWaiters.add(onDeadlineUpdate);
        schedule(drainDeadlineAt ?? Date.now() + request.timeoutMs);
      });
      const result = await Promise.race([idle, expired]);
      idleWaiters.delete(onIdle);
      deadlineWaiters.delete(onDeadlineUpdate);
      if (timeout) clearTimeout(timeout);
      if (result === 'timeout') {
        return { timedOut: true };
      }
      return { timedOut: false };
    },

    finish() {
      state = 'finished';
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
      deadlineWaiters.clear();
    },
  };

  return controller;
}
