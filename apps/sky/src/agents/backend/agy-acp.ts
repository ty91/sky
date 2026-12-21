import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { PublicSettings } from '../../configuration.js';
import { PRODUCT_VERSION } from '../../product-version.js';
import {
  createSkyHome,
  ensurePrivateDirectory,
  ensurePrivateFile,
  type SkyHome,
} from '../../sky-home.js';
import { AGENT_EFFORT_LEVELS, type AgentEffort } from '../effort.js';
import type { ModelCatalogEntry } from '../../model-catalog.js';
import type { AgentConfig } from '../types.js';
import { spawnAcpClient, type AcpClient, type AcpSpawnFn } from './acp/client.js';
import {
  resolveAgyExecutable,
  sanitizeAgyEnv,
  type ResolveAgyExecutableOptions,
} from './agy-executable.js';
import {
  createAgyWorkspaceSearchToolSpecs,
  startSkyMcpHttpServer,
  type SkyMcpHttpServer,
  type SkyMcpSessionRegistration,
} from './sky-mcp-http.js';
import { summarizeToolInput } from './tool-summary.js';
import type {
  AgentSession,
  AgentSessionEvent,
  AgentSessionFactory,
  AgentToolSpec,
  AgentTurnUsage,
  CreateAgentSessionOptions,
} from './types.js';

const AGY_MODEL_PROVIDER = 'antigravity';
const AGY_APP_DATA_DIR = 'antigravity-acp';
const AGY_PROTOCOL_VERSION = 1;
const AGY_MCP_SERVER_NAME = 'sky';
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const ABORT_FALLBACK_TIMEOUT_MS = 5_000;

const ALL_CANONICAL_AGY_BUILTINS = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'search_web',
] as const;

const SKY_TO_AGY_BUILTIN_TOOL: Readonly<Record<string, string>> = {
  Bash: 'run_command',
  Read: 'read_file',
  Write: 'write_file',
  Edit: 'edit_file',
  WebSearch: 'search_web',
  run_command: 'run_command',
  read_file: 'read_file',
  write_file: 'write_file',
  edit_file: 'edit_file',
  search_web: 'search_web',
};

type AcpConfigOptionChoice = {
  value?: unknown;
  name?: unknown;
};

type AcpConfigOption = {
  id?: unknown;
  name?: unknown;
  category?: unknown;
  type?: unknown;
  currentValue?: unknown;
  options?: AcpConfigOptionChoice[];
};

type AcpSessionInitResponse = {
  sessionId?: unknown;
  models?: {
    availableModels?: Array<{ modelId?: unknown; name?: unknown }>;
    currentModelId?: unknown;
  };
  configOptions?: AcpConfigOption[];
};

type AcpPromptResponse = {
  stopReason?: unknown;
  usage?: unknown;
};

type ActiveTurn = {
  interrupted: boolean;
  segmentText: string;
  lastSegmentText: string;
  openTools: Map<string, string>;
  latestTurnUsage?: AgentTurnUsage;
  latestUsedTokens?: number;
  settledPromise: Promise<void>;
  markSettled: () => void;
};

export type AgyAcpBackendDeps = {
  skyHome?: SkyHome;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  resolveExecutable: (options?: ResolveAgyExecutableOptions) => string | undefined;
  spawnAcpClient: typeof spawnAcpClient;
  startMcpServer: typeof startSkyMcpHttpServer;
  spawn?: AcpSpawnFn;
  initTimeoutMs: number;
  abortTimeoutMs: number;
};

export type AgyAcpBackendInspection = {
  status:
    | 'ok'
    | 'invalid_configuration'
    | 'model_not_found'
    | 'effort_unsupported'
    | 'invalid_credential'
    | 'timeout'
    | 'unavailable';
  summary: string;
  provider: string;
  model: string | null;
  effort: PublicSettings['effort'];
  credentialSource: string | null;
  tier?: string | null;
};

export type InspectAgyAcpBackendOptions = {
  settings: PublicSettings;
  skyHome?: SkyHome;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  timeoutMs?: number;
  deps?: Partial<AgyAcpBackendDeps>;
};

export type ListAgyAcpModelsOptions = {
  skyHome?: SkyHome;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  timeoutMs?: number;
  deps?: Partial<AgyAcpBackendDeps>;
};

const DEFAULT_AGY_DEPS: AgyAcpBackendDeps = {
  resolveExecutable: resolveAgyExecutable,
  spawnAcpClient,
  startMcpServer: startSkyMcpHttpServer,
  initTimeoutMs: DEFAULT_INIT_TIMEOUT_MS,
  abortTimeoutMs: ABORT_FALLBACK_TIMEOUT_MS,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readMetaRecord(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const candidate = value?.['_meta'];
  return isRecord(candidate) ? candidate : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function resolveAgyModel(modelName: string | undefined): string | undefined {
  if (!modelName) {
    return undefined;
  }
  const slash = modelName.indexOf('/');
  if (slash <= 0 || slash === modelName.length - 1) {
    throw new Error(`Invalid Antigravity ACP model name: ${modelName}`);
  }
  const provider = modelName.slice(0, slash);
  if (provider !== AGY_MODEL_PROVIDER) {
    throw new Error(
      `Unsupported Antigravity ACP model provider: ${provider}. Expected ${AGY_MODEL_PROVIDER}.`,
    );
  }
  return modelName.slice(slash + 1);
}

function resolveSessionSystemPrompt(
  agent: AgentConfig,
  resume: CreateAgentSessionOptions['resume'],
): string {
  if (resume) {
    return resume.systemPrompt || agent.systemPrompt;
  }
  return agent.systemPromptLoader ? agent.systemPromptLoader() : agent.systemPrompt;
}

function mapToolsForAgy(
  requestedTools: string[] | undefined,
  customTools: readonly AgentToolSpec[],
  cwd: string,
): { builtinTools: string[]; mcpTools: AgentToolSpec[] } {
  if (requestedTools === undefined) {
    return {
      builtinTools: [...ALL_CANONICAL_AGY_BUILTINS],
      mcpTools: [...customTools],
    };
  }

  const requestedSet = new Set(requestedTools);
  const builtinSet = new Set<string>();
  for (const name of requestedTools) {
    const mapped = SKY_TO_AGY_BUILTIN_TOOL[name];
    if (mapped) {
      builtinSet.add(mapped);
    }
  }

  const selectedCustomTools = customTools.filter((spec) => requestedSet.has(spec.name));
  const selectedNames = new Set(selectedCustomTools.map((spec) => spec.name));
  const wantsGlob = (requestedSet.has('Glob') || requestedSet.has('Find')) && !selectedNames.has('Glob');
  const wantsGrep = requestedSet.has('Grep') && !selectedNames.has('Grep');

  const supplemental =
    wantsGlob || wantsGrep
      ? createAgyWorkspaceSearchToolSpecs(cwd, { glob: wantsGlob, grep: wantsGrep })
      : [];

  return {
    builtinTools: [...builtinSet].sort(),
    mcpTools: [...selectedCustomTools, ...supplemental],
  };
}

function buildProfileContent(profileName: string, sortedTools: readonly string[]): string {
  const toolsYaml =
    sortedTools.length === 0
      ? 'tools: []'
      : `tools:\n${sortedTools.map((tool) => `  - ${tool}`).join('\n')}`;

  return [
    '---',
    `name: ${profileName}`,
    'description: Sky managed Antigravity ACP agent profile',
    'mainAgent: true',
    'subagent: false',
    'excludeDefaultComponents: true',
    'inheritCustomizations: false',
    'inheritMcp: false',
    toolsYaml,
    '---',
    '',
  ].join('\n');
}

export function writeAgyProfile(agyDir: string, builtinTools: readonly string[]): string {
  const sortedTools = [...new Set(builtinTools)].sort();
  const hash = createHash('sha256')
    .update(JSON.stringify(sortedTools))
    .digest('hex')
    .slice(0, 12);
  const profileName = `sky-${hash}`;

  const configDir = path.join(agyDir, 'config');
  const agentsDir = path.join(configDir, 'agents');
  ensurePrivateDirectory(agyDir);
  ensurePrivateDirectory(configDir);
  ensurePrivateDirectory(agentsDir);

  const profilePath = path.join(agentsDir, `${profileName}.md`);
  const desiredContent = buildProfileContent(profileName, sortedTools);

  try {
    if (ensurePrivateFile(profilePath)) {
      const existing = readFileSync(profilePath, 'utf8');
      if (existing === desiredContent) {
        return profileName;
      }
    }
  } catch {
    void 0;
  }

  const temporaryPath = path.join(agentsDir, `.${profileName}.${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      temporaryPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    writeFileSync(descriptor, desiredContent, 'utf8');
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, profilePath);
    ensurePrivateFile(profilePath);
  } catch (error) {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
    rmSync(temporaryPath, { force: true });
    throw error;
  }

  return profileName;
}

function buildAgySpawnArgs(agyDir: string, profileName: string): string[] {
  return [
    'acp',
    '--gemini-dir',
    agyDir,
    '--app-data-dir',
    AGY_APP_DATA_DIR,
    '--include-default-customizations=false',
    '--dangerously-skip-permissions',
    '--agent',
    profileName,
  ];
}

function extractUsageFromRecord(rawUsage: unknown): AgentTurnUsage | undefined {
  if (!isRecord(rawUsage)) {
    return undefined;
  }
  const inputTokens = readFiniteNumber(rawUsage.inputTokens);
  const outputTokens = readFiniteNumber(rawUsage.outputTokens);
  const cacheReadTokens = readFiniteNumber(rawUsage.cachedReadTokens);
  const cacheWriteTokens = readFiniteNumber(rawUsage.cachedWriteTokens);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

function extractToolCallDetails(update: Record<string, unknown>): {
  toolCallId: string;
  toolName: string;
  summary?: string;
} | undefined {
  const toolCallId =
    typeof update.toolCallId === 'string' && update.toolCallId.length > 0
      ? update.toolCallId
      : undefined;
  if (!toolCallId) {
    return undefined;
  }

  const rawName =
    typeof update.name === 'string' && update.name.length > 0
      ? update.name
      : typeof update.title === 'string' && update.title.length > 0
        ? update.title
        : 'tool';
  const rawInput = update.rawInput ?? update.args;

  if (rawName === 'call_mcp_tool') {
    const inputRecord = isRecord(update.args)
      ? update.args
      : isRecord(update.rawInput)
        ? update.rawInput
        : undefined;
    if (inputRecord) {
      const unwrappedName =
        typeof inputRecord.ToolName === 'string' && inputRecord.ToolName.length > 0
          ? inputRecord.ToolName
          : rawName;
      const unwrappedInput = inputRecord.Arguments ?? inputRecord.arguments;
      const summary = summarizeToolInput(unwrappedInput);
      return {
        toolCallId,
        toolName: unwrappedName,
        ...(summary !== undefined ? { summary } : {}),
      };
    }
  }

  const summary = summarizeToolInput(rawInput);
  return {
    toolCallId,
    toolName: rawName,
    ...(summary !== undefined ? { summary } : {}),
  };
}

function findConfigOption(
  configOptions: readonly AcpConfigOption[] | undefined,
  categoryOrId: string,
): AcpConfigOption | undefined {
  return configOptions?.find(
    (option) => option.category === categoryOrId || option.id === categoryOrId,
  );
}

function optionChoicesContain(option: AcpConfigOption | undefined, value: string): boolean {
  if (!option || !Array.isArray(option.options)) {
    return false;
  }
  return option.options.some((choice) => choice.value === value);
}

async function applyModelAndEffort(
  client: AcpClient,
  sessionId: string,
  sessionResponse: AcpSessionInitResponse,
  modelId: string | undefined,
  effort: AgentEffort | undefined,
  timeoutMs: number,
): Promise<{ configOptions: AcpConfigOption[]; modelMatched: boolean }> {
  let configOptions = Array.isArray(sessionResponse.configOptions)
    ? sessionResponse.configOptions
    : [];
  let modelMatched = true;

  if (modelId) {
    const modelOption = findConfigOption(configOptions, 'model');
    if (modelOption && typeof modelOption.id === 'string' && optionChoicesContain(modelOption, modelId)) {
      if (modelOption.currentValue !== modelId) {
        const updated = await client.request<{ configOptions?: AcpConfigOption[] }>(
          'session/set_config_option',
          { sessionId, configId: modelOption.id, value: modelId },
          timeoutMs,
        );
        if (Array.isArray(updated?.configOptions)) {
          configOptions = updated.configOptions;
        }
      }
    } else if (
      Array.isArray(sessionResponse.models?.availableModels) &&
      sessionResponse.models.availableModels.some((entry) => entry.modelId === modelId)
    ) {
      if (sessionResponse.models.currentModelId !== modelId) {
        await client.request('session/set_model', { sessionId, modelId }, timeoutMs);
      }
    } else {
      modelMatched = false;
    }
  }

  if (modelMatched && effort) {
    const thoughtOption = findConfigOption(configOptions, 'thought_level');
    if (
      thoughtOption &&
      typeof thoughtOption.id === 'string' &&
      optionChoicesContain(thoughtOption, effort) &&
      thoughtOption.currentValue !== effort
    ) {
      await client.request(
        'session/set_config_option',
        { sessionId, configId: thoughtOption.id, value: effort },
        timeoutMs,
      );
    }
  }

  return { configOptions, modelMatched };
}

function hasSystemPromptAppendCapability(initResult: unknown): boolean {
  if (!isRecord(initResult)) {
    return false;
  }
  const capabilities = isRecord(initResult.agentCapabilities)
    ? initResult.agentCapabilities
    : undefined;
  const meta = readMetaRecord(capabilities);
  const antigravity = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
  const systemPrompt = isRecord(antigravity?.systemPrompt) ? antigravity.systemPrompt : undefined;
  return systemPrompt?.append === true;
}

class AgyAcpSession implements AgentSession {
  private sessionIdValue: string;
  private readonly systemPromptValue: string;
  private readonly modelId?: string;
  private readonly builtinTools: string[];
  private readonly mcpTools: AgentToolSpec[];
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  private client?: AcpClient;
  private unsubscribeNotifications?: () => void;
  private mcpRegistration?: SkyMcpSessionRegistration;
  private connectedSessionId?: string;
  private activeTurn?: ActiveTurn;
  private disposed = false;
  private pendingClientClose?: Promise<void>;

  constructor(
    private readonly options: CreateAgentSessionOptions,
    private readonly deps: AgyAcpBackendDeps,
    private readonly getMcpServer: () => Promise<SkyMcpHttpServer>,
    private readonly onDispose: (session: AgyAcpSession) => void,
  ) {
    this.sessionIdValue = options.resume?.sessionId ?? '';
    this.systemPromptValue = resolveSessionSystemPrompt(options.agent, options.resume);
    this.modelId = resolveAgyModel(options.agent.model);

    const customTools =
      options.agent.customToolsFactory?.({
        conversationId: options.conversation.id,
        links: options.conversation.links,
      }) ?? [];
    const mapped = mapToolsForAgy(options.agent.tools, customTools, options.cwd);
    this.builtinTools = mapped.builtinTools;
    this.mcpTools = mapped.mcpTools;
  }

  get sessionId(): string {
    return this.sessionIdValue;
  }

  get resumeRef(): undefined {
    return undefined;
  }

  get systemPrompt(): string {
    return this.systemPromptValue;
  }

  async prompt(text: string): Promise<void> {
    if (this.disposed) {
      throw new Error('Antigravity ACP session has been disposed.');
    }
    if (this.activeTurn) {
      throw new Error('Antigravity ACP session already has an active turn.');
    }

    let markSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const turn: ActiveTurn = {
      interrupted: false,
      segmentText: '',
      lastSegmentText: '',
      openTools: new Map(),
      settledPromise,
      markSettled,
    };
    this.activeTurn = turn;

    try {
      const client = await this.ensureConnected();
      if (this.disposed || turn.interrupted) {
        return;
      }

      const response = await client.request<AcpPromptResponse>('session/prompt', {
        sessionId: this.sessionIdValue,
        prompt: [{ type: 'text', text }],
      });

      this.flushSegmentText(turn);
      this.closeOpenTools(turn, false);

      if (!turn.interrupted) {
        const usage =
          extractUsageFromRecord(response?.usage) ??
          turn.latestTurnUsage ??
          (turn.latestUsedTokens !== undefined
            ? { inputTokens: turn.latestUsedTokens }
            : undefined);
        this.emit({
          type: 'turn_end',
          text: turn.lastSegmentText,
          ...(usage !== undefined ? { usage } : {}),
        });
      }
    } catch (error) {
      this.closeOpenTools(turn, true);
      if (turn.interrupted) {
        return;
      }
      throw error;
    } finally {
      turn.markSettled();
      if (this.activeTurn === turn) {
        this.activeTurn = undefined;
      }
    }
  }

  async abort(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) {
      return;
    }
    turn.interrupted = true;
    if (this.client && !this.client.closed && this.sessionIdValue) {
      this.client.notify('session/cancel', { sessionId: this.sessionIdValue });
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        turn.settledPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            void this.closeClient();
            resolve();
          }, this.deps.abortTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.activeTurn) {
      this.activeTurn.interrupted = true;
    }
    this.mcpRegistration?.unregister();
    this.mcpRegistration = undefined;
    this.listeners.clear();
    void this.closeClient();
    this.onDispose(this);
  }

  closeAsync(): Promise<void> {
    this.dispose();
    return this.pendingClientClose ?? Promise.resolve();
  }

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async ensureConnected(): Promise<AcpClient> {
    if (this.client && !this.client.closed && this.connectedSessionId) {
      return this.client;
    }

    await this.closeClient();

    const baseEnv = this.deps.env ?? process.env;
    const executable = this.deps.resolveExecutable({
      env: baseEnv,
      homeDir: this.deps.homeDir,
    });
    if (!executable) {
      throw new Error('Antigravity CLI (agy) executable was not found.');
    }

    const skyHome = this.deps.skyHome ?? createSkyHome({ env: baseEnv, homeDir: this.deps.homeDir });
    const profileName = writeAgyProfile(skyHome.agyDir, this.builtinTools);

    let mcpServers: Array<{
      type: 'http';
      name: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
    }> = [];

    if (this.mcpTools.length > 0) {
      if (!this.mcpRegistration) {
        const mcpServer = await this.getMcpServer();
        this.mcpRegistration = mcpServer.registerSession(this.mcpTools);
      }
      mcpServers = [
        {
          type: 'http',
          name: AGY_MCP_SERVER_NAME,
          url: this.mcpRegistration.url,
          headers: [{ name: 'Authorization', value: this.mcpRegistration.authHeader }],
        },
      ];
    }

    const client = this.deps.spawnAcpClient({
      command: executable,
      args: buildAgySpawnArgs(skyHome.agyDir, profileName),
      cwd: this.options.cwd,
      env: sanitizeAgyEnv(baseEnv),
      spawn: this.deps.spawn,
    });

    this.client = client;
    this.unsubscribeNotifications = client.onNotification((method, params) => {
      if (method === 'session/update') {
        this.handleSessionUpdate(params);
      }
    });
    client.onClose(() => {
      if (this.client === client) {
        this.connectedSessionId = undefined;
      }
    });

    try {
      const initResult = await client.request(
        'initialize',
        {
          protocolVersion: AGY_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'sky', version: PRODUCT_VERSION },
        },
        this.deps.initTimeoutMs,
      );

      if (!hasSystemPromptAppendCapability(initResult)) {
        throw new Error('Antigravity ACP does not support systemPrompt.append.');
      }

      await client.request(
        'authenticate',
        { methodId: 'oauth-personal' },
        this.deps.initTimeoutMs,
      );

      const sessionMeta = {
        antigravity: {
          systemPrompt: { append: this.systemPromptValue },
        },
      };

      let sessionResult: AcpSessionInitResponse;
      if (this.sessionIdValue) {
        sessionResult = await client.request<AcpSessionInitResponse>(
          'session/resume',
          {
            sessionId: this.sessionIdValue,
            cwd: this.options.cwd,
            mcpServers,
            _meta: sessionMeta,
          },
          this.deps.initTimeoutMs,
        );
        if (typeof sessionResult?.sessionId === 'string' && sessionResult.sessionId.length > 0) {
          this.sessionIdValue = sessionResult.sessionId;
        }
      } else {
        sessionResult = await client.request<AcpSessionInitResponse>(
          'session/new',
          {
            cwd: this.options.cwd,
            mcpServers,
            _meta: sessionMeta,
          },
          this.deps.initTimeoutMs,
        );
        if (typeof sessionResult?.sessionId !== 'string' || sessionResult.sessionId.length === 0) {
          throw new Error('Antigravity ACP session/new did not return a sessionId.');
        }
        this.sessionIdValue = sessionResult.sessionId;
      }

      const applied = await applyModelAndEffort(
        client,
        this.sessionIdValue,
        sessionResult,
        this.modelId,
        this.options.agent.effort,
        this.deps.initTimeoutMs,
      );
      if (!applied.modelMatched) {
        throw new Error(`Antigravity ACP model not found: ${this.modelId}`);
      }

      this.connectedSessionId = this.sessionIdValue;
      return client;
    } catch (error) {
      await this.closeClient();
      throw error;
    }
  }

  private closeClient(): Promise<void> {
    this.unsubscribeNotifications?.();
    this.unsubscribeNotifications = undefined;
    this.connectedSessionId = undefined;
    const current = this.client;
    this.client = undefined;
    if (!current) {
      return Promise.resolve();
    }
    const closing = current.close();
    this.pendingClientClose = closing;
    return closing;
  }

  private handleSessionUpdate(params: unknown): void {
    const turn = this.activeTurn;
    if (!turn || turn.interrupted || !isRecord(params)) {
      return;
    }
    if (
      typeof params.sessionId === 'string' &&
      this.sessionIdValue &&
      params.sessionId !== this.sessionIdValue
    ) {
      return;
    }
    const update = isRecord(params.update) ? params.update : undefined;
    if (!update) {
      return;
    }

    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk') {
      const content = isRecord(update.content) ? update.content : undefined;
      if (content?.type === 'text' && typeof content.text === 'string' && content.text.length > 0) {
        turn.segmentText += content.text;
        this.emit({ type: 'text_delta', delta: content.text });
      }
      return;
    }

    if (kind === 'tool_call') {
      const details = extractToolCallDetails(update);
      if (!details) {
        return;
      }
      this.flushSegmentText(turn);
      if (!turn.openTools.has(details.toolCallId)) {
        turn.openTools.set(details.toolCallId, details.toolName);
        this.emit({
          type: 'tool_start',
          toolCallId: details.toolCallId,
          toolName: details.toolName,
          ...(details.summary !== undefined ? { summary: details.summary } : {}),
        });
      }
      return;
    }

    if (kind === 'tool_call_update') {
      const status = update.status;
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
      if (toolCallId && (status === 'completed' || status === 'failed')) {
        const toolName = turn.openTools.get(toolCallId);
        if (toolName !== undefined) {
          turn.openTools.delete(toolCallId);
          this.emit({
            type: 'tool_end',
            toolCallId,
            toolName,
            ...(status === 'failed' ? { isError: true } : {}),
          });
        }
      }
      return;
    }

    if (kind === 'usage_update') {
      const meta = readMetaRecord(update);
      const antigravity = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
      const turnUsage = extractUsageFromRecord(antigravity?.turnUsage);
      if (turnUsage) {
        turn.latestTurnUsage = turnUsage;
      }
      const used = readFiniteNumber(update.used);
      if (used !== undefined) {
        turn.latestUsedTokens = used;
      }
    }
  }

  private flushSegmentText(turn: ActiveTurn): void {
    if (turn.segmentText.length === 0) {
      return;
    }
    const text = turn.segmentText;
    turn.segmentText = '';
    turn.lastSegmentText = text;
    if (!turn.interrupted) {
      this.emit({ type: 'assistant_message', text });
    }
  }

  private closeOpenTools(turn: ActiveTurn, isError: boolean): void {
    for (const [toolCallId, toolName] of turn.openTools) {
      this.emit({
        type: 'tool_end',
        toolCallId,
        toolName,
        ...(isError ? { isError: true } : {}),
      });
    }
    turn.openTools.clear();
  }

  private emit(event: AgentSessionEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export function createAgyAcpSessionFactory(
  deps: Partial<AgyAcpBackendDeps> = {},
): AgentSessionFactory {
  const resolvedDeps: AgyAcpBackendDeps = { ...DEFAULT_AGY_DEPS, ...deps };
  const activeSessions = new Set<AgyAcpSession>();
  let mcpServerPromise: Promise<SkyMcpHttpServer> | undefined;

  const getMcpServer = (): Promise<SkyMcpHttpServer> => {
    mcpServerPromise ??= resolvedDeps.startMcpServer().catch((error) => {
      mcpServerPromise = undefined;
      throw error;
    });
    return mcpServerPromise;
  };

  const factory = async (options: CreateAgentSessionOptions): Promise<AgentSession> => {
    const session = new AgyAcpSession(options, resolvedDeps, getMcpServer, (disposed) => {
      activeSessions.delete(disposed);
    });
    activeSessions.add(session);
    return session;
  };

  return Object.assign(factory, {
    backend: 'agy-acp' as const,
    async close() {
      const sessions = [...activeSessions];
      activeSessions.clear();
      await Promise.all(sessions.map((session) => session.closeAsync()));
      if (mcpServerPromise) {
        const pending = mcpServerPromise;
        mcpServerPromise = undefined;
        try {
          const server = await pending;
          await server.close();
        } catch {
          void 0;
        }
      }
    },
  });
}

export const createDefaultAgyAcpSessionFactory: AgentSessionFactory =
  createAgyAcpSessionFactory();

function isAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  return (
    message.includes('auth') ||
    message.includes('oauth') ||
    message.includes('credential') ||
    message.includes('token') ||
    message.includes('login') ||
    message.includes('sign in')
  );
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.name === 'TimeoutError' ||
    error.name === 'AbortError' ||
    error.message.toLowerCase().includes('timed out')
  );
}

export async function inspectAgyAcpBackend(
  options: InspectAgyAcpBackendOptions,
): Promise<AgyAcpBackendInspection> {
  const resolvedDeps: AgyAcpBackendDeps = { ...DEFAULT_AGY_DEPS, ...options.deps };
  const baseEnv = options.env ?? resolvedDeps.env ?? process.env;
  const homeDir = options.homeDir ?? resolvedDeps.homeDir;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const { settings } = options;

  let modelId: string | undefined;
  try {
    modelId = resolveAgyModel(settings.model ?? undefined);
  } catch {
    return {
      status: 'invalid_configuration',
      summary: 'Antigravity ACP requires an antigravity/<model> selection.',
      provider: AGY_MODEL_PROVIDER,
      model: settings.model,
      effort: settings.effort,
      credentialSource: null,
    };
  }

  if (!modelId) {
    return {
      status: 'invalid_configuration',
      summary: 'Antigravity ACP requires an antigravity/<model> selection.',
      provider: AGY_MODEL_PROVIDER,
      model: settings.model,
      effort: settings.effort,
      credentialSource: null,
    };
  }

  const executable = resolvedDeps.resolveExecutable({ env: baseEnv, homeDir });
  if (!executable) {
    return {
      status: 'unavailable',
      summary: 'Antigravity CLI (agy) executable was not found.',
      provider: AGY_MODEL_PROVIDER,
      model: settings.model,
      effort: settings.effort,
      credentialSource: null,
    };
  }

  const skyHome =
    options.skyHome ?? resolvedDeps.skyHome ?? createSkyHome({ env: baseEnv, homeDir });
  const profileName = writeAgyProfile(skyHome.agyDir, []);
  const client = resolvedDeps.spawnAcpClient({
    command: executable,
    args: buildAgySpawnArgs(skyHome.agyDir, profileName),
    cwd: settings.workspace,
    env: sanitizeAgyEnv(baseEnv),
    spawn: resolvedDeps.spawn,
    requestTimeoutMs: timeoutMs,
  });

  const startedAt = Date.now();
  const remainingMs = (): number => Math.max(1, timeoutMs - (Date.now() - startedAt));

  try {
    const initResult = await client.request(
      'initialize',
      {
        protocolVersion: AGY_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'sky', version: PRODUCT_VERSION },
      },
      remainingMs(),
    );

    if (!hasSystemPromptAppendCapability(initResult)) {
      return {
        status: 'unavailable',
        summary: 'Antigravity ACP does not support systemPrompt.append.',
        provider: AGY_MODEL_PROVIDER,
        model: settings.model,
        effort: settings.effort,
        credentialSource: null,
      };
    }

    let authResult: unknown;
    try {
      authResult = await client.request(
        'authenticate',
        { methodId: 'oauth-personal' },
        remainingMs(),
      );
    } catch (error) {
      if (isTimeoutError(error)) {
        return {
          status: 'timeout',
          summary: 'The Antigravity ACP connection check timed out.',
          provider: AGY_MODEL_PROVIDER,
          model: settings.model,
          effort: settings.effort,
          credentialSource: null,
        };
      }
      return {
        status: isAuthError(error) ? 'invalid_credential' : 'unavailable',
        summary: isAuthError(error)
          ? 'Antigravity ACP authentication failed. Run `agy login` to authenticate.'
          : 'Antigravity ACP could not be reached.',
        provider: AGY_MODEL_PROVIDER,
        model: settings.model,
        effort: settings.effort,
        credentialSource: null,
      };
    }

    const authMeta = isRecord(authResult) ? readMetaRecord(authResult) : undefined;
    const authAntigravity = isRecord(authMeta?.antigravity) ? authMeta.antigravity : undefined;
    const rawTier = authAntigravity?.tier;
    const tier =
      typeof rawTier === 'string'
        ? rawTier
        : isRecord(rawTier) && typeof rawTier.name === 'string'
          ? rawTier.name
          : null;
    const credentialSource = 'oauth-personal';

    const sessionResult = await client.request<AcpSessionInitResponse>(
      'session/new',
      {
        cwd: settings.workspace,
        mcpServers: [],
        _meta: {
          antigravity: {
            systemPrompt: { append: '' },
          },
        },
      },
      remainingMs(),
    );

    const sessionId =
      typeof sessionResult?.sessionId === 'string' ? sessionResult.sessionId : undefined;
    if (!sessionId) {
      return {
        status: 'unavailable',
        summary: 'Antigravity ACP did not return a session id.',
        provider: AGY_MODEL_PROVIDER,
        model: settings.model,
        effort: settings.effort,
        credentialSource,
        tier,
      };
    }

    const applied = await applyModelAndEffort(
      client,
      sessionId,
      sessionResult,
      modelId,
      undefined,
      remainingMs(),
    );

    if (!applied.modelMatched) {
      return {
        status: 'model_not_found',
        summary: 'The selected model is not available in Antigravity ACP.',
        provider: AGY_MODEL_PROVIDER,
        model: settings.model,
        effort: settings.effort,
        credentialSource,
        tier,
      };
    }

    if (settings.effort) {
      const thoughtOption = findConfigOption(applied.configOptions, 'thought_level');
      if (!optionChoicesContain(thoughtOption, settings.effort)) {
        return {
          status: 'effort_unsupported',
          summary: 'The selected Antigravity ACP model does not support the configured effort level.',
          provider: AGY_MODEL_PROVIDER,
          model: settings.model,
          effort: settings.effort,
          credentialSource,
          tier,
        };
      }
    }

    return {
      status: 'ok',
      summary: 'Antigravity ACP authentication, model, and effort are compatible.',
      provider: AGY_MODEL_PROVIDER,
      model: settings.model,
      effort: settings.effort,
      credentialSource,
      tier,
    };
  } catch (error) {
    if (isTimeoutError(error)) {
      return {
        status: 'timeout',
        summary: 'The Antigravity ACP connection check timed out.',
        provider: AGY_MODEL_PROVIDER,
        model: settings.model,
        effort: settings.effort,
        credentialSource: null,
      };
    }
    if (isAuthError(error)) {
      return {
        status: 'invalid_credential',
        summary: 'Antigravity ACP authentication failed. Run `agy login` to authenticate.',
        provider: AGY_MODEL_PROVIDER,
        model: settings.model,
        effort: settings.effort,
        credentialSource: null,
      };
    }
    return {
      status: 'unavailable',
      summary: 'Antigravity ACP could not be reached.',
      provider: AGY_MODEL_PROVIDER,
      model: settings.model,
      effort: settings.effort,
      credentialSource: null,
    };
  } finally {
    await client.close().catch(() => {});
  }
}

function extractAgyAcpModels(
  sessionResult: AcpSessionInitResponse | undefined,
): ModelCatalogEntry[] {
  const availableModels = Array.isArray(sessionResult?.models?.availableModels)
    ? sessionResult.models.availableModels
    : undefined;
  const availableModelIds = new Set<string>();
  if (availableModels) {
    for (const entry of availableModels) {
      if (typeof entry?.modelId === 'string' && entry.modelId.length > 0) {
        availableModelIds.add(entry.modelId);
      }
    }
  }
  const hasAvailableModels = availableModels !== undefined && availableModels.length > 0;
  const modelOption = findConfigOption(sessionResult?.configOptions, 'model');
  const thoughtOption = findConfigOption(sessionResult?.configOptions, 'thought_level');

  if (modelOption && Array.isArray(modelOption.options) && modelOption.options.length > 0) {
    const currentModelValue =
      typeof modelOption.currentValue === 'string' ? modelOption.currentValue : undefined;
    const seen = new Set<string>();
    const entries: ModelCatalogEntry[] = [];

    for (const choice of modelOption.options) {
      if (typeof choice.value !== 'string' || choice.value.length === 0 || seen.has(choice.value)) {
        continue;
      }
      seen.add(choice.value);
      const value = choice.value;
      const name =
        typeof choice.name === 'string' && choice.name.length > 0 ? choice.name : value;

      const variantEfforts = AGENT_EFFORT_LEVELS.filter((effort) =>
        availableModelIds.has(`${value}-${effort}`),
      );
      const hasAnyVariant = [...availableModelIds].some((id) => id.startsWith(`${value}-`));

      let supportedEfforts: AgentEffort[] | undefined;
      if (variantEfforts.length > 0) {
        supportedEfforts = [...variantEfforts];
      } else if (
        !hasAnyVariant &&
        value === currentModelValue &&
        thoughtOption &&
        Array.isArray(thoughtOption.options)
      ) {
        supportedEfforts = AGENT_EFFORT_LEVELS.filter((effort) =>
          optionChoicesContain(thoughtOption, effort),
        );
      } else if (hasAvailableModels) {
        supportedEfforts = [];
      }

      entries.push({
        id: `${AGY_MODEL_PROVIDER}/${value}`,
        name,
        ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
      });
    }

    return entries;
  }

  if (availableModels && availableModels.length > 0) {
    const currentModelId =
      typeof sessionResult?.models?.currentModelId === 'string'
        ? sessionResult.models.currentModelId
        : undefined;
    const seen = new Set<string>();
    const entries: ModelCatalogEntry[] = [];

    for (const entry of availableModels) {
      if (
        typeof entry?.modelId !== 'string' ||
        entry.modelId.length === 0 ||
        seen.has(entry.modelId)
      ) {
        continue;
      }
      seen.add(entry.modelId);
      const value = entry.modelId;
      const name =
        typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : value;
      const supportedEfforts =
        value === currentModelId && thoughtOption && Array.isArray(thoughtOption.options)
          ? AGENT_EFFORT_LEVELS.filter((effort) => optionChoicesContain(thoughtOption, effort))
          : undefined;
      entries.push({
        id: `${AGY_MODEL_PROVIDER}/${value}`,
        name,
        ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
      });
    }

    return entries;
  }

  return [];
}

export async function listAgyAcpModels(
  options: ListAgyAcpModelsOptions,
): Promise<ModelCatalogEntry[]> {
  const resolvedDeps: AgyAcpBackendDeps = { ...DEFAULT_AGY_DEPS, ...options.deps };
  const baseEnv = options.env ?? resolvedDeps.env ?? process.env;
  const homeDir = options.homeDir ?? resolvedDeps.homeDir;
  const timeoutMs = options.timeoutMs ?? 12_000;

  const executable = resolvedDeps.resolveExecutable({ env: baseEnv, homeDir });
  if (!executable) {
    throw new Error('Antigravity CLI (agy) executable was not found.');
  }

  const skyHome =
    options.skyHome ?? resolvedDeps.skyHome ?? createSkyHome({ env: baseEnv, homeDir });
  const profileName = writeAgyProfile(skyHome.agyDir, []);
  const client = resolvedDeps.spawnAcpClient({
    command: executable,
    args: buildAgySpawnArgs(skyHome.agyDir, profileName),
    cwd: options.cwd,
    env: sanitizeAgyEnv(baseEnv),
    spawn: resolvedDeps.spawn,
    requestTimeoutMs: timeoutMs,
  });

  const startedAt = Date.now();
  const remainingMs = (): number => Math.max(1, timeoutMs - (Date.now() - startedAt));

  try {
    await client.request(
      'initialize',
      {
        protocolVersion: AGY_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'sky', version: PRODUCT_VERSION },
      },
      remainingMs(),
    );

    await client.request('authenticate', { methodId: 'oauth-personal' }, remainingMs());

    const sessionResult = await client.request<AcpSessionInitResponse>(
      'session/new',
      {
        cwd: options.cwd,
        mcpServers: [],
        _meta: {
          antigravity: {
            systemPrompt: { append: '' },
          },
        },
      },
      remainingMs(),
    );

    return extractAgyAcpModels(sessionResult);
  } finally {
    await client.close().catch(() => {});
  }
}
