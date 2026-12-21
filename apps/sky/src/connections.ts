import path from 'node:path';
import {
  query as claudeQuery,
  type AccountInfo,
  type Query as ClaudeQuery,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  claudeDebugQueryOptions,
  startClaudeQueryAttempt,
  type ClaudeQueryDiagnostics,
} from './agents/backend/claude-observability.js';
import { inspectAgyAcpBackend } from './agents/backend/agy-acp.js';
import type { SkyHome } from './sky-home.js';
import {
  ModelRuntime as PiModelRuntime,
  readStoredCredential,
} from '@earendil-works/pi-coding-agent';
import type {
  Configuration,
  PublicSettings,
  SecretName,
} from './configuration.js';

export type ConnectionTarget = 'agent';

export type ConnectionCheckStatus =
  | 'ok'
  | 'not_configured'
  | 'invalid_credential'
  | 'timeout'
  | 'rate_limited'
  | 'unavailable'
  | 'invalid_configuration'
  | 'model_not_found'
  | 'credential_missing'
  | 'effort_unsupported';

export type ConnectionCheck = {
  target: ConnectionTarget;
  status: ConnectionCheckStatus;
  checkedAt: string;
  summary: string;
  details: {
    retryAfterSeconds?: number | null;
    account?: {
      email: string | null;
      organization: string | null;
      subscriptionType: string | null;
      tokenSource: string | null;
      apiProvider: AccountInfo['apiProvider'] | null;
    };
    backend?: {
      name: PublicSettings['agentBackend'];
      provider: string | null;
      model: string | null;
      effort: PublicSettings['effort'];
      credentialSource: string | null;
    };
  };
};

export type ConnectionsSnapshot = {
  schemaVersion: 1;
  checks: Record<ConnectionTarget, ConnectionCheck | null>;
};

export type Connections = {
  get(): ConnectionsSnapshot;
  check(target: ConnectionTarget): Promise<ConnectionsSnapshot>;
  invalidate(target: ConnectionTarget): void;
};

export type ConnectionsOptions = {
  claudeAccountInfo?: (input: {
    token: string;
    workspace: string;
    timeoutMs: number;
  }) => Promise<AccountInfo>;
  claudeQuery?: typeof claudeQuery;
  claudeDiagnostics?: ClaudeQueryDiagnostics;
  agyInspect?: typeof inspectAgyAcpBackend;
  skyHome?: SkyHome;
  homeDir: string;
  now?: () => Date;
  timeoutMs?: number;
};

type PiRuntimeOptions = NonNullable<Parameters<typeof PiModelRuntime.create>[0]>;

export type PiBackendInspection = {
  provider: string;
  model: string;
  modelFound: boolean;
  credentialConfigured: boolean;
  credentialSource: string | null;
  effortCompatible: boolean;
};

class ProbeFailure extends Error {
  constructor(
    readonly status: Extract<
      ConnectionCheckStatus,
      'invalid_credential' | 'timeout' | 'rate_limited' | 'unavailable'
    >,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(status);
  }
}

function normalizeProbeFailure(error: unknown): ProbeFailure {
  if (error instanceof ProbeFailure) return error;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new ProbeFailure('timeout');
  }
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (message.includes('rate limit') || message.includes('rate_limit')) {
    return new ProbeFailure('rate_limited');
  }
  if (
    message.includes('auth') ||
    message.includes('oauth') ||
    message.includes('credential') ||
    message.includes('token') ||
    message.includes('login')
  ) {
    return new ProbeFailure('invalid_credential');
  }
  return new ProbeFailure('unavailable');
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProbeFailure('timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function externalString(value: unknown, protectedValue: string): string | null {
  const parsed = stringOrNull(value);
  return parsed && !parsed.includes(protectedValue) ? parsed : null;
}

function pendingInput(signal: AbortSignal): AsyncIterable<SDKUserMessage> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          signal.aborted
            ? Promise.resolve({ value: undefined, done: true } as IteratorResult<SDKUserMessage>)
            : new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
                signal.addEventListener(
                  'abort',
                  () => resolve({ value: undefined, done: true }),
                  { once: true },
                );
              }),
      };
    },
  };
}

function claudeEnvironment(token: string): Record<string, string | undefined> {
  return {
    ...process.env,
    ANTHROPIC_API_KEY: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_AGENT_SDK_CLIENT_APP: 'sky/connections',
  };
}

async function defaultClaudeAccountInfo(input: {
  token: string;
  workspace: string;
  timeoutMs: number;
}, deps: {
  query: typeof claudeQuery;
  diagnostics?: ClaudeQueryDiagnostics;
}): Promise<AccountInfo> {
  const abortController = new AbortController();
  let query: ClaudeQuery | undefined;
  const env = claudeEnvironment(input.token);
  const observation = startClaudeQueryAttempt({
    diagnostics: deps.diagnostics,
    purpose: 'connection_check',
    cwd: input.workspace,
    env,
  });
  const timeout = setTimeout(() => abortController.abort(), input.timeoutMs);
  timeout.unref?.();
  try {
    query = deps.query({
      prompt: pendingInput(abortController.signal),
      options: {
        abortController,
        cwd: input.workspace,
        env,
        settingSources: [],
        settings: { disableBundledSkills: true },
        tools: [],
        persistSession: false,
        ...claudeDebugQueryOptions(deps.diagnostics),
      },
    });
    observation.queryCreated();
    const account = await query.accountInfo();
    observation.completed();
    return account;
  } catch (error) {
    observation.failed(error);
    if (
      abortController.signal.aborted ||
      (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
    ) {
      throw new ProbeFailure('timeout');
    }
    throw normalizeProbeFailure(error);
  } finally {
    clearTimeout(timeout);
    abortController.abort();
    query?.close();
  }
}

function checkResult(
  target: ConnectionTarget,
  status: ConnectionCheckStatus,
  checkedAt: string,
  summary: string,
  details: ConnectionCheck['details'] = {},
): ConnectionCheck {
  return { target, status, checkedAt, summary, details };
}

function failureResult(
  target: ConnectionTarget,
  error: unknown,
  checkedAt: string,
): ConnectionCheck {
  const failure = normalizeProbeFailure(error);
  const summary = {
    invalid_credential: 'The credential was rejected.',
    timeout: 'The connection check timed out.',
    rate_limited: 'The external service rate-limited the check.',
    unavailable: 'The external service could not be reached.',
  }[failure.status];
  return checkResult(
    target,
    failure.status,
    checkedAt,
    summary,
    failure.status === 'rate_limited'
      ? { retryAfterSeconds: failure.retryAfterSeconds }
      : {},
  );
}

export async function inspectPiBackend(
  settings: PublicSettings,
  homeDir: string,
): Promise<PiBackendInspection> {
  const model = settings.model ?? '';
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error('invalid_model');
  }
  const provider = model.slice(0, slash);
  const modelId = model.slice(slash + 1);
  const agentDir = path.join(homeDir, '.pi', 'agent');
  let storedCredential = readStoredCredential(provider, path.join(agentDir, 'auth.json'));
  const credentials: NonNullable<PiRuntimeOptions['credentials']> = {
    async read(providerId) {
      return providerId === provider ? storedCredential : undefined;
    },
    async list() {
      return storedCredential ? [{ providerId: provider, type: storedCredential.type }] : [];
    },
    async modify(providerId, update) {
      const current = providerId === provider ? storedCredential : undefined;
      const next = await update(current);
      if (providerId === provider) storedCredential = next;
      return next;
    },
    async delete(providerId) {
      if (providerId === provider) storedCredential = undefined;
    },
  };
  const modelsStore: NonNullable<PiRuntimeOptions['modelsStore']> = {
    async read() {
      return undefined;
    },
    async write() {},
    async delete() {},
  };
  const runtime = await PiModelRuntime.create({
    credentials,
    modelsPath: path.join(agentDir, 'models.json'),
    modelsStore,
    allowModelNetwork: false,
  });
  const registryModel = runtime.getModel(provider, modelId);
  const auth = runtime.getProviderAuthStatus(provider);
  return {
    provider,
    model,
    modelFound: registryModel !== undefined,
    credentialConfigured: auth.configured,
    credentialSource: auth.source ?? null,
    effortCompatible: !settings.effort || registryModel?.reasoning === true,
  };
}

function notConfigured(
  target: ConnectionTarget,
  checkedAt: string,
): ConnectionCheck {
  return checkResult(target, 'not_configured', checkedAt, 'No credential is configured.');
}

export function createConnections(
  configuration: Configuration,
  options: ConnectionsOptions,
): Connections {
  const accountInfo =
    options.claudeAccountInfo ??
    ((input: { token: string; workspace: string; timeoutMs: number }) =>
      defaultClaudeAccountInfo(input, {
        query: options.claudeQuery ?? claudeQuery,
        diagnostics: options.claudeDiagnostics,
      }));
  const agyInspect = options.agyInspect ?? inspectAgyAcpBackend;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? 8_000;
  const checks: Record<ConnectionTarget, ConnectionCheck | null> = {
    agent: null,
  };
  const snapshot = (): ConnectionsSnapshot => ({
    schemaVersion: 1,
    checks: {
      agent: checks.agent ? structuredClone(checks.agent) : null,
    },
  });

  const checkAgent = async (checkedAt: string): Promise<ConnectionCheck> => {
    const settings = configuration.inspect().public.settings;
    switch (settings.agentBackend) {
      case 'pi': {
        try {
          const inspection = await inspectPiBackend(settings, options.homeDir);
          const details: ConnectionCheck['details'] = {
            backend: {
              name: 'pi',
              provider: inspection.provider,
              model: inspection.model,
              effort: settings.effort,
              credentialSource: inspection.credentialSource,
            },
          };
          if (!inspection.modelFound) {
            return checkResult(
              'agent',
              'model_not_found',
              checkedAt,
              'The selected model is not present in the local Pi registry.',
              details,
            );
          }
          if (!inspection.credentialConfigured) {
            return checkResult(
              'agent',
              'credential_missing',
              checkedAt,
              'No provider credential is configured for the selected Pi model.',
              details,
            );
          }
          if (!inspection.effortCompatible) {
            return checkResult(
              'agent',
              'effort_unsupported',
              checkedAt,
              'The selected Pi model does not support the configured effort level.',
              details,
            );
          }
          return checkResult(
            'agent',
            'ok',
            checkedAt,
            'The Pi model, provider credential, and effort are compatible.',
            details,
          );
        } catch {
          return checkResult(
            'agent',
            'invalid_configuration',
            checkedAt,
            'The local Pi model configuration could not be inspected.',
          );
        }
      }
      case 'claude-agent-sdk': {
        const credential = configuration.resolveSecret('claudeAgentSdk.oauthToken');
        if (credential.value === undefined) return notConfigured('agent', checkedAt);
        if (!settings.model?.startsWith('anthropic/')) {
          return checkResult(
            'agent',
            'invalid_configuration',
            checkedAt,
            'Claude Agent SDK requires an anthropic/model selection.',
          );
        }
        try {
          const account = await withTimeout(
            accountInfo({
              token: credential.value,
              workspace: settings.workspace,
              timeoutMs,
            }),
            timeoutMs,
          );
          return checkResult(
            'agent',
            'ok',
            checkedAt,
            'Claude Agent SDK authentication is valid.',
            {
              account: {
                email: externalString(account.email, credential.value),
                organization: externalString(account.organization, credential.value),
                subscriptionType: externalString(account.subscriptionType, credential.value),
                tokenSource: externalString(account.tokenSource, credential.value),
                apiProvider: account.apiProvider ?? null,
              },
              backend: {
                name: 'claude-agent-sdk',
                provider: 'anthropic',
                model: settings.model,
                effort: settings.effort,
                credentialSource: credential.source,
              },
            },
          );
        } catch (error) {
          return failureResult('agent', error, checkedAt);
        }
      }
      case 'agy-acp': {
        const inspection = await agyInspect({
          settings,
          skyHome: options.skyHome,
          homeDir: options.homeDir,
          timeoutMs,
        });
        return checkResult(
          'agent',
          inspection.status,
          checkedAt,
          inspection.summary,
          {
            backend: {
              name: 'agy-acp',
              provider: inspection.provider,
              model: inspection.model,
              effort: inspection.effort,
              credentialSource: inspection.credentialSource,
            },
          },
        );
      }
      default: {
        const exhaustive: never = settings.agentBackend;
        throw new Error(`Unsupported agent backend: ${String(exhaustive)}`);
      }
    }
  };

  return {
    get: snapshot,
    async check(target) {
      const checkedAt = now().toISOString();
      checks[target] = await checkAgent(checkedAt);
      return snapshot();
    },
    invalidate(target) {
      checks[target] = null;
    },
  };
}

export function connectionTargetForSecret(_name: SecretName): ConnectionTarget {
  return 'agent';
}
