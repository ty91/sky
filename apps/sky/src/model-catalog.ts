import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  query as claudeQuery,
  type ModelInfo,
  type Query as ClaudeQuery,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { ModelRuntime as PiModelRuntime } from '@earendil-works/pi-coding-agent';
import { listAgyAcpModels } from './agents/backend/agy-acp.js';
import {
  claudeDebugQueryOptions,
  startClaudeQueryAttempt,
  type ClaudeQueryDiagnostics,
} from './agents/backend/claude-observability.js';
import { AGENT_BACKENDS, type AgentBackend } from './agents/backend/types.js';
import { AGENT_EFFORT_LEVELS, type AgentEffort } from './agents/effort.js';
import type { Configuration } from './configuration.js';
import type { SkyHome } from './sky-home.js';

export type ModelCatalogEntry = {
  id: string;
  name: string;
  supportedEfforts?: AgentEffort[];
};

export type ModelCatalogSource = 'live' | 'fallback';

export type ModelCatalogResponse = {
  backend: AgentBackend;
  models: ModelCatalogEntry[];
  source: ModelCatalogSource;
  fetchedAt: string;
};

export type ModelCatalog = {
  list(options?: { backend?: AgentBackend; refresh?: boolean }): Promise<ModelCatalogResponse>;
  invalidate(backend?: AgentBackend): void;
};

export type ModelCatalogOptions = {
  skyHome?: SkyHome;
  homeDir?: string;
  claudeQuery?: typeof claudeQuery;
  claudeDiagnostics?: ClaudeQueryDiagnostics;
  listPiModels?: (input: { homeDir: string }) => Promise<ModelCatalogEntry[]>;
  listClaudeModels?: (input: {
    token: string;
    workspace: string;
    timeoutMs: number;
  }) => Promise<ModelCatalogEntry[]>;
  listAgyModels?: (input: {
    skyHome?: SkyHome;
    cwd: string;
    homeDir: string;
    timeoutMs: number;
  }) => Promise<ModelCatalogEntry[]>;
  cacheTtlMs?: number;
  claudeTimeoutMs?: number;
  agyTimeoutMs?: number;
  now?: () => Date;
};

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;
const DEFAULT_CLAUDE_TIMEOUT_MS = 10_000;
const DEFAULT_AGY_TIMEOUT_MS = 12_000;

const FALLBACK_MODELS: Readonly<Record<AgentBackend, readonly ModelCatalogEntry[]>> = {
  pi: [
    {
      id: 'anthropic/claude-opus-5-5',
      name: 'Claude Opus 5.5',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
    {
      id: 'anthropic/claude-sonnet-5-5',
      name: 'Claude Sonnet 5.5',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
    {
      id: 'anthropic/claude-opus-4-7',
      name: 'Claude Opus 4.7',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
    {
      id: 'openai/gpt-5',
      name: 'GPT-5',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
  ],
  'claude-agent-sdk': [
    {
      id: 'anthropic/claude-opus-5-5',
      name: 'Claude Opus 5.5',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
    {
      id: 'anthropic/claude-sonnet-5-5',
      name: 'Claude Sonnet 5.5',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
    {
      id: 'anthropic/claude-opus-4-7',
      name: 'Claude Opus 4.7',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
    {
      id: 'anthropic/claude-sonnet-4-5',
      name: 'Claude Sonnet 4.5',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
  ],
  'agy-acp': [
    {
      id: 'antigravity/gemini-4-neon',
      name: 'Gemini 4 Neon',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
    {
      id: 'antigravity/gemini-4-carbon',
      name: 'Gemini 4 Carbon',
      supportedEfforts: ['medium', 'high'],
    },
    {
      id: 'antigravity/gemini-helium',
      name: 'Gemini Helium',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    },
    {
      id: 'antigravity/claude-opus-5-5',
      name: 'Claude Opus 5.5',
      supportedEfforts: ['medium', 'high'],
    },
    {
      id: 'antigravity/claude-sonnet-5-5',
      name: 'Claude Sonnet 5.5',
      supportedEfforts: ['medium', 'high'],
    },
  ],
};

type PiRuntimeOptions = NonNullable<Parameters<typeof PiModelRuntime.create>[0]>;
type PiCredentialStore = NonNullable<PiRuntimeOptions['credentials']>;
type PiStoredCredential = Awaited<ReturnType<PiCredentialStore['read']>>;

function readStoredPiCredentials(
  authPath: string,
): Record<string, NonNullable<PiStoredCredential>> {
  try {
    const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, NonNullable<PiStoredCredential>> = {};
    for (const [providerId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        typeof (value as { type?: unknown }).type === 'string'
      ) {
        result[providerId] = value as NonNullable<PiStoredCredential>;
      }
    }
    return result;
  } catch {
    return {};
  }
}

async function defaultListPiModels(input: { homeDir: string }): Promise<ModelCatalogEntry[]> {
  const agentDir = path.join(input.homeDir, '.pi', 'agent');
  const stored = readStoredPiCredentials(path.join(agentDir, 'auth.json'));
  const credentials: PiCredentialStore = {
    async read(providerId) {
      return stored[providerId];
    },
    async list() {
      return Object.entries(stored).map(([providerId, credential]) => ({
        providerId,
        type: credential.type,
      }));
    },
    async modify(providerId, update) {
      return update(stored[providerId]);
    },
    async delete() {},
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
  const available = await runtime.getAvailable();
  const sourceModels = available.length > 0 ? available : runtime.getModels();
  const seen = new Set<string>();
  const entries: ModelCatalogEntry[] = [];
  for (const model of sourceModels) {
    if (!model.provider || !model.id) continue;
    const id = `${model.provider}/${model.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({
      id,
      name: model.name || model.id,
      supportedEfforts: model.reasoning ? [...AGENT_EFFORT_LEVELS] : [],
    });
  }
  return entries;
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
    CLAUDE_AGENT_SDK_CLIENT_APP: 'sky/model-catalog',
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Model catalog request timed out after ${timeoutMs}ms.`);
          error.name = 'TimeoutError';
          reject(error);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function mapClaudeModels(infos: readonly ModelInfo[]): ModelCatalogEntry[] {
  const seen = new Set<string>();
  const entries: ModelCatalogEntry[] = [];
  for (const info of infos) {
    const rawId = (info.resolvedModel?.trim() || info.value?.trim() || '').trim();
    if (!rawId) continue;
    const id = rawId.startsWith('anthropic/') ? rawId : `anthropic/${rawId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    let supportedEfforts: AgentEffort[] | undefined;
    if (Array.isArray(info.supportedEffortLevels)) {
      const allowed = new Set<string>(info.supportedEffortLevels);
      supportedEfforts = AGENT_EFFORT_LEVELS.filter((level) => allowed.has(level));
    } else if (info.supportsEffort === false) {
      supportedEfforts = [];
    }
    entries.push({
      id,
      name: info.displayName?.trim() || info.value,
      ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
    });
  }
  return entries;
}

async function defaultListClaudeModels(
  input: { token: string; workspace: string; timeoutMs: number },
  deps: { query: typeof claudeQuery; diagnostics?: ClaudeQueryDiagnostics },
): Promise<ModelCatalogEntry[]> {
  const abortController = new AbortController();
  let query: ClaudeQuery | undefined;
  const env = claudeEnvironment(input.token);
  const observation = startClaudeQueryAttempt({
    diagnostics: deps.diagnostics,
    purpose: 'model_catalog',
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
    const models = await withTimeout(query.supportedModels(), input.timeoutMs);
    observation.completed();
    return mapClaudeModels(models);
  } catch (error) {
    observation.failed(error);
    throw error;
  } finally {
    clearTimeout(timeout);
    abortController.abort();
    query?.close();
  }
}

function cloneEntries(entries: readonly ModelCatalogEntry[]): ModelCatalogEntry[] {
  return entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    ...(entry.supportedEfforts !== undefined
      ? { supportedEfforts: [...entry.supportedEfforts] }
      : {}),
  }));
}

function cloneResponse(response: ModelCatalogResponse): ModelCatalogResponse {
  return {
    backend: response.backend,
    models: cloneEntries(response.models),
    source: response.source,
    fetchedAt: response.fetchedAt,
  };
}

function deduplicateEntries(entries: readonly ModelCatalogEntry[]): ModelCatalogEntry[] {
  const seen = new Set<string>();
  const result: ModelCatalogEntry[] = [];
  for (const entry of entries) {
    if (!entry.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    result.push({
      id: entry.id,
      name: entry.name || entry.id,
      ...(entry.supportedEfforts !== undefined
        ? { supportedEfforts: [...entry.supportedEfforts] }
        : {}),
    });
  }
  return result;
}

export function createModelCatalog(
  configuration: Configuration,
  options: ModelCatalogOptions = {},
): ModelCatalog {
  const homeDir = options.homeDir ?? os.homedir();
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const claudeTimeoutMs = options.claudeTimeoutMs ?? DEFAULT_CLAUDE_TIMEOUT_MS;
  const agyTimeoutMs = options.agyTimeoutMs ?? DEFAULT_AGY_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());

  const listPi = options.listPiModels ?? defaultListPiModels;
  const listClaude =
    options.listClaudeModels ??
    ((input: { token: string; workspace: string; timeoutMs: number }) =>
      defaultListClaudeModels(input, {
        query: options.claudeQuery ?? claudeQuery,
        diagnostics: options.claudeDiagnostics,
      }));
  const listAgy = options.listAgyModels ?? listAgyAcpModels;

  const cache = new Map<AgentBackend, { response: ModelCatalogResponse; expiresAt: number }>();
  const inFlight = new Map<AgentBackend, Promise<ModelCatalogResponse>>();
  const generations = new Map<AgentBackend, number>();

  const getGeneration = (backend: AgentBackend): number => generations.get(backend) ?? 0;

  const bumpGeneration = (backend: AgentBackend): number => {
    const next = getGeneration(backend) + 1;
    generations.set(backend, next);
    return next;
  };

  const resolveWorkspaceCwd = (): string => {
    const workspace = configuration.inspect().public.settings.workspace;
    return workspace && existsSync(workspace) ? workspace : homeDir;
  };

  const fetchLiveModels = async (backend: AgentBackend): Promise<ModelCatalogEntry[] | null> => {
    switch (backend) {
      case 'pi': {
        const models = await listPi({ homeDir });
        return models.length > 0 ? deduplicateEntries(models) : null;
      }
      case 'claude-agent-sdk': {
        const credential = configuration.resolveSecret('claudeAgentSdk.oauthToken');
        if (!credential.value) {
          return null;
        }
        const models = await listClaude({
          token: credential.value,
          workspace: resolveWorkspaceCwd(),
          timeoutMs: claudeTimeoutMs,
        });
        return models.length > 0 ? deduplicateEntries(models) : null;
      }
      case 'agy-acp': {
        const models = await listAgy({
          skyHome: options.skyHome,
          cwd: resolveWorkspaceCwd(),
          homeDir,
          timeoutMs: agyTimeoutMs,
        });
        return models.length > 0 ? deduplicateEntries(models) : null;
      }
    }
  };

  const fetchBackend = async (backend: AgentBackend): Promise<ModelCatalogResponse> => {
    try {
      const liveModels = await fetchLiveModels(backend);
      if (liveModels && liveModels.length > 0) {
        return {
          backend,
          models: liveModels,
          source: 'live',
          fetchedAt: now().toISOString(),
        };
      }
    } catch {
      void 0;
    }
    return {
      backend,
      models: cloneEntries(FALLBACK_MODELS[backend]),
      source: 'fallback',
      fetchedAt: now().toISOString(),
    };
  };

  return {
    async list(listOptions = {}): Promise<ModelCatalogResponse> {
      const backend =
        listOptions.backend ?? configuration.inspect().public.settings.agentBackend;
      const refresh = listOptions.refresh === true;

      if (!refresh) {
        const cached = cache.get(backend);
        if (cached && now().getTime() < cached.expiresAt) {
          return cloneResponse(cached.response);
        }
        const existing = inFlight.get(backend);
        if (existing) {
          return cloneResponse(await existing);
        }
      }

      const generation = refresh ? bumpGeneration(backend) : getGeneration(backend);
      const pending = fetchBackend(backend).then((response) => {
        if (getGeneration(backend) === generation) {
          cache.set(backend, {
            response,
            expiresAt: now().getTime() + cacheTtlMs,
          });
        }
        return response;
      });

      const tracked = pending.finally(() => {
        if (inFlight.get(backend) === tracked) {
          inFlight.delete(backend);
        }
      });

      inFlight.set(backend, tracked);
      return cloneResponse(await tracked);
    },

    invalidate(backend?: AgentBackend): void {
      if (backend !== undefined) {
        bumpGeneration(backend);
        cache.delete(backend);
        inFlight.delete(backend);
        return;
      }
      for (const candidate of AGENT_BACKENDS) {
        bumpGeneration(candidate);
      }
      cache.clear();
      inFlight.clear();
    },
  };
}
