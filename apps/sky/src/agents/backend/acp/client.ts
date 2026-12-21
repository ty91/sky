import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

const MAX_STDERR_BYTES = 4096;
const CLOSE_KILL_TIMEOUT_MS = 2000;

export type AcpJsonRpcError = {
  code: number;
  message: string;
  data?: unknown;
};

export class AcpRequestError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, options?: { code?: number; data?: unknown }) {
    super(message);
    this.name = 'AcpRequestError';
    this.code = options?.code;
    this.data = options?.data;
  }
}

export type AcpSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export type SpawnAcpClientOptions = {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: AcpSpawnFn;
  requestTimeoutMs?: number;
  onServerRequest?: (method: string, params: unknown) => Promise<unknown> | unknown;
};

export type AcpClient = {
  readonly closed: boolean;
  readonly stderrOutput: string;
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  notify(method: string, params?: unknown): void;
  onNotification(listener: (method: string, params: unknown) => void): () => void;
  onClose(listener: (reason: string) => void): () => void;
  close(): Promise<void>;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultServerRequestHandler(method: string, params: unknown): unknown {
  if (method === 'session/request_permission') {
    const record = isRecord(params) ? params : {};
    const toolCall = isRecord(record.toolCall) ? record.toolCall : undefined;
    const toolCallId = typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : '';
    if (toolCallId.startsWith('interaction_')) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const options = Array.isArray(record.options) ? record.options : [];
    const normalized = options
      .filter(isRecord)
      .map((option) => ({
        optionId: typeof option.optionId === 'string' ? option.optionId : undefined,
        kind: typeof option.kind === 'string' ? option.kind : undefined,
      }))
      .filter((option): option is { optionId: string; kind: string | undefined } =>
        Boolean(option.optionId),
      );

    const preferred =
      normalized.find((option) => option.kind === 'allow_once' || option.optionId === 'allow_once') ??
      normalized.find((option) => option.kind === 'allow_always' || option.optionId === 'allow_always') ??
      normalized[0];

    if (preferred) {
      return { outcome: { outcome: 'selected', optionId: preferred.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  if (method === 'elicitation/create') {
    return { action: 'cancel' };
  }

  throw new AcpRequestError(`Method not found: ${method}`, { code: -32601 });
}

export function spawnAcpClient(options: SpawnAcpClientOptions): AcpClient {
  const spawnFn = options.spawn ?? nodeSpawn;
  const child = spawnFn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map<string | number, PendingRequest>();
  const notificationListeners = new Set<(method: string, params: unknown) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  let nextId = 1;
  let closed = false;
  let exited = false;
  let stderrBuffer = '';
  let stdoutBuffer = '';
  let closePromise: Promise<void> | undefined;
  let resolveExit: (() => void) | undefined;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const appendStderr = (chunk: string): void => {
    stderrBuffer += chunk;
    if (Buffer.byteLength(stderrBuffer, 'utf8') > MAX_STDERR_BYTES) {
      stderrBuffer = Buffer.from(stderrBuffer, 'utf8')
        .subarray(-MAX_STDERR_BYTES)
        .toString('utf8');
    }
  };

  const writeLine = (message: Record<string, unknown>): void => {
    if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return;
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const failPending = (reason: string): void => {
    const suffix = stderrBuffer.trim() ? ` (${stderrBuffer.trim()})` : '';
    const error = new Error(`${reason}${suffix}`);
    for (const entry of pending.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      entry.reject(error);
    }
    pending.clear();
  };

  const markClosed = (reason: string): void => {
    if (closed) {
      return;
    }
    closed = true;
    failPending(reason);
    for (const listener of closeListeners) {
      listener(reason);
    }
    closeListeners.clear();
  };

  const handleServerRequest = async (
    id: string | number | null,
    method: string,
    params: unknown,
  ): Promise<void> => {
    try {
      const result = options.onServerRequest
        ? await options.onServerRequest(method, params)
        : defaultServerRequestHandler(method, params);
      writeLine({ jsonrpc: '2.0', id, result });
    } catch (error) {
      const code =
        error instanceof AcpRequestError && typeof error.code === 'number'
          ? error.code
          : -32603;
      const message = error instanceof Error ? error.message : String(error);
      writeLine({
        jsonrpc: '2.0',
        id,
        error: { code, message },
      });
    }
  };

  const handleLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) {
      return;
    }

    const hasId = Object.hasOwn(parsed, 'id') && (typeof parsed.id === 'number' || typeof parsed.id === 'string');
    if (hasId && (Object.hasOwn(parsed, 'result') || Object.hasOwn(parsed, 'error'))) {
      const id = parsed.id as string | number;
      const entry = pending.get(id);
      if (!entry) {
        return;
      }
      pending.delete(id);
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      if (isRecord(parsed.error)) {
        const message =
          typeof parsed.error.message === 'string'
            ? parsed.error.message
            : 'ACP JSON-RPC request failed.';
        const code = typeof parsed.error.code === 'number' ? parsed.error.code : undefined;
        entry.reject(new AcpRequestError(message, { code, data: parsed.error.data }));
        return;
      }
      entry.resolve(parsed.result);
      return;
    }

    if (typeof parsed.method === 'string') {
      if (Object.hasOwn(parsed, 'id')) {
        const requestId =
          typeof parsed.id === 'number' || typeof parsed.id === 'string' || parsed.id === null
            ? parsed.id
            : null;
        void handleServerRequest(requestId, parsed.method, parsed.params);
        return;
      }
      for (const listener of notificationListeners) {
        listener(parsed.method, parsed.params);
      }
    }
  };

  child.stdin?.on('error', () => {});

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    let newlineIndex = stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex);
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      handleLine(line);
      newlineIndex = stdoutBuffer.indexOf('\n');
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    appendStderr(chunk);
  });

  child.once('error', (error) => {
    exited = true;
    resolveExit?.();
    markClosed(`ACP process error: ${error.message}`);
  });

  child.once('exit', (code, signal) => {
    if (stdoutBuffer.trim().length > 0) {
      handleLine(stdoutBuffer);
      stdoutBuffer = '';
    }
    exited = true;
    resolveExit?.();
    const detail = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;
    markClosed(`ACP process exited with ${detail}`);
  });

  return {
    get closed() {
      return closed;
    },
    get stderrOutput() {
      return stderrBuffer;
    },
    request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
      if (closed) {
        return Promise.reject(new Error(`ACP client is closed while calling ${method}.`));
      }
      const id = nextId;
      nextId += 1;

      const effectiveTimeout = timeoutMs ?? options.requestTimeoutMs;
      return new Promise<T>((resolve, reject) => {
        const entry: PendingRequest = {
          resolve: (value) => resolve(value as T),
          reject,
        };
        if (effectiveTimeout !== undefined && Number.isFinite(effectiveTimeout) && effectiveTimeout > 0) {
          entry.timer = setTimeout(() => {
            pending.delete(id);
            const timeoutError = new Error(`ACP request timed out: ${method}`);
            timeoutError.name = 'TimeoutError';
            reject(timeoutError);
          }, effectiveTimeout);
          entry.timer.unref?.();
        }
        pending.set(id, entry);
        writeLine({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      });
    },
    notify(method: string, params?: unknown): void {
      writeLine({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      });
    },
    onNotification(listener) {
      notificationListeners.add(listener);
      return () => {
        notificationListeners.delete(listener);
      };
    },
    onClose(listener) {
      if (closed) {
        return () => {};
      }
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close() {
      closePromise ??= (async () => {
        markClosed('ACP client closed');
        try {
          child.stdin?.end();
        } catch {
          void 0;
        }
        if (exited || child.exitCode !== null || child.signalCode !== null) {
          return;
        }
        try {
          child.kill('SIGTERM');
        } catch {
          return;
        }
        let killTimer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            exitPromise,
            new Promise<void>((resolve) => {
              killTimer = setTimeout(() => {
                if (!exited) {
                  try {
                    child.kill('SIGKILL');
                  } catch {
                    void 0;
                  }
                }
                resolve();
              }, CLOSE_KILL_TIMEOUT_MS);
              killTimer.unref?.();
            }),
          ]);
        } finally {
          if (killTimer) {
            clearTimeout(killTimer);
          }
        }
      })();
      return closePromise;
    },
  };
}
