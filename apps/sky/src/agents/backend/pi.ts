import {
  createAgentSession as piCreateAgentSession,
  DefaultResourceLoader as PiDefaultResourceLoader,
  getAgentDir as piGetAgentDir,
  ModelRuntime as PiModelRuntime,
  SessionManager as PiSessionManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import path from 'node:path';
import { z } from 'zod';
import type { AgentConfig } from '../types.js';
import type {
  AgentSession,
  AgentSessionFactory,
  AgentToolSpec,
  AgentTurnUsage,
  CreateAgentSessionOptions,
} from './types.js';

const TOOL_SUMMARY_MAX_LENGTH = 80;
const TOOL_SUMMARY_KEYS = ['command', 'file_path', 'pattern', 'query', 'path', 'url', 'title', 'prompt'] as const;

type PiSession = Awaited<ReturnType<typeof piCreateAgentSession>>['session'];
type PiModelRuntimeInstance = Awaited<ReturnType<typeof PiModelRuntime.create>>;
type PiBackendDeps = {
  createAgentSession: typeof piCreateAgentSession;
  DefaultResourceLoader: typeof PiDefaultResourceLoader;
  getAgentDir: typeof piGetAgentDir;
  ModelRuntime: typeof PiModelRuntime;
  SessionManager: typeof PiSessionManager;
};

type PiContentBlock = {
  type?: unknown;
  text?: unknown;
};

type PiMessage = {
  role?: unknown;
  content?: unknown;
  usage?: unknown;
};

type PiSessionEvent = {
  type: string;
  message?: PiMessage;
  messages?: PiMessage[];
  willRetry?: boolean;
  toolCallId?: unknown;
  toolName?: unknown;
  args?: unknown;
  isError?: unknown;
  assistantMessageEvent?: {
    type: string;
    delta?: unknown;
  };
};

const DEFAULT_PI_BACKEND_DEPS: PiBackendDeps = {
  createAgentSession: piCreateAgentSession,
  DefaultResourceLoader: PiDefaultResourceLoader,
  getAgentDir: piGetAgentDir,
  ModelRuntime: PiModelRuntime,
  SessionManager: PiSessionManager,
};

function summarizeToolArgs(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return undefined;
  }
  const record = args as Record<string, unknown>;
  for (const key of TOOL_SUMMARY_KEYS) {
    const value = record[key];
    if (typeof value === 'string') {
      const collapsed = value.replace(/\s+/g, ' ').trim();
      if (collapsed.length > 0) {
        return collapsed.length > TOOL_SUMMARY_MAX_LENGTH
          ? collapsed.slice(0, TOOL_SUMMARY_MAX_LENGTH)
          : collapsed;
      }
    }
  }
  return undefined;
}

function resolveModel(modelRuntime: PiModelRuntimeInstance, modelName: string) {
  const slash = modelName.indexOf('/');
  if (slash <= 0 || slash === modelName.length - 1) {
    throw new Error(`Invalid Pi model name: ${modelName}`);
  }

  const provider = modelName.slice(0, slash);
  const modelId = modelName.slice(slash + 1);
  const model = modelRuntime.getModel(provider, modelId);
  if (!model) {
    throw new Error(`Pi model not found: ${modelName}`);
  }
  return model;
}

function resolveSystemPrompt(agent: AgentConfig, usesStoredPromptSnapshot: boolean): string {
  if (usesStoredPromptSnapshot) {
    return agent.systemPrompt;
  }
  return agent.systemPromptLoader ? agent.systemPromptLoader() : agent.systemPrompt;
}

function toPiToolNames(tools: string[] | undefined): string[] | undefined {
  if (!tools) {
    return undefined;
  }

  const names = tools.map((tool) => {
    switch (tool) {
      case 'Bash':
        return 'bash';
      case 'Edit':
        return 'edit';
      case 'Find':
      case 'Glob':
        return 'find';
      case 'Grep':
        return 'grep';
      case 'Ls':
        return 'ls';
      case 'Read':
        return 'read';
      case 'Write':
        return 'write';
      default:
        return tool;
    }
  });
  return [...new Set(names)];
}

function extractPiTextDelta(event: PiSessionEvent): string | undefined {
  if (event.type !== 'message_update') {
    return undefined;
  }
  const assistantEvent = event.assistantMessageEvent;
  if (assistantEvent?.type !== 'text_delta' || typeof assistantEvent.delta !== 'string') {
    return undefined;
  }
  return assistantEvent.delta;
}

function extractPiMessageText(message: PiMessage | undefined): string {
  const content = message?.content;
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((block) => {
      const b = block as PiContentBlock;
      return b.type === 'text' && typeof b.text === 'string' ? b.text : '';
    })
    .join('');
}

function extractPiAssistantMessageText(event: PiSessionEvent): string | undefined {
  if (event.type !== 'message_end' || event.message?.role !== 'assistant') {
    return undefined;
  }
  const text = extractPiMessageText(event.message);
  return text.length > 0 ? text : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractPiMessageUsage(message: PiMessage | undefined): AgentTurnUsage | undefined {
  const rawUsage = message?.usage;
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
    return undefined;
  }

  const record = rawUsage as Record<string, unknown>;
  const inputTokens = readFiniteNumber(record.input);
  const outputTokens = readFiniteNumber(record.output);
  const cacheReadTokens = readFiniteNumber(record.cacheRead);
  const cacheWriteTokens = readFiniteNumber(record.cacheWrite);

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

function extractPiTurnEnd(
  event: PiSessionEvent,
): { text: string; usage?: AgentTurnUsage } | undefined {
  if (event.type !== 'agent_end' || event.willRetry) {
    return undefined;
  }
  const messages = event.messages;
  if (!Array.isArray(messages)) {
    return { text: '' };
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant') {
      const usage = extractPiMessageUsage(messages[i]);
      return {
        text: extractPiMessageText(messages[i]),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
  }
  return { text: '' };
}

export function toPiToolDefinition(spec: AgentToolSpec): ToolDefinition {
  return {
    name: spec.name,
    label: spec.label ?? spec.name,
    description: spec.description,
    parameters: z.toJSONSchema(z.object(spec.inputSchema)) as unknown as ToolDefinition['parameters'],
    executionMode: 'sequential',
    async execute(_toolCallId, params) {
      const result = await spec.execute(params);
      if (result.isError) {
        throw new Error(result.content.map((item) => item.text).join('\n'));
      }
      return {
        content: result.content,
        details: result.details,
      };
    },
  };
}

function toAgentSession(session: PiSession): AgentSession {
  return {
    sessionId: session.sessionId,
    ...(session.sessionFile ? { resumeRef: session.sessionFile } : {}),
    prompt: (text) => session.prompt(text),
    abort: () => session.abort(),
    dispose: () => session.dispose(),
    subscribe: (listener) =>
      session.subscribe((rawEvent) => {
        const event = rawEvent as PiSessionEvent;
        const delta = extractPiTextDelta(event);
        if (delta !== undefined) {
          listener({ type: 'text_delta', delta });
          return;
        }
        if (
          event.type === 'tool_execution_start' &&
          typeof event.toolCallId === 'string' &&
          typeof event.toolName === 'string'
        ) {
          const summary = summarizeToolArgs(event.args);
          listener({
            type: 'tool_start',
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ...(summary !== undefined ? { summary } : {}),
          });
          return;
        }
        if (
          event.type === 'tool_execution_end' &&
          typeof event.toolCallId === 'string' &&
          typeof event.toolName === 'string'
        ) {
          listener({
            type: 'tool_end',
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ...(event.isError === true ? { isError: true } : {}),
          });
          return;
        }
        const assistantText = extractPiAssistantMessageText(event);
        if (assistantText !== undefined) {
          listener({ type: 'assistant_message', text: assistantText });
          return;
        }
        const turnEnd = extractPiTurnEnd(event);
        if (turnEnd !== undefined) {
          listener({
            type: 'turn_end',
            text: turnEnd.text,
            ...(turnEnd.usage !== undefined ? { usage: turnEnd.usage } : {}),
          });
        }
      }),
  };
}

export function createPiSessionFactoryWithDeps(
  deps: PiBackendDeps = DEFAULT_PI_BACKEND_DEPS,
): AgentSessionFactory {
  return Object.assign(
    async ({ conversation, agent, cwd, resume }: CreateAgentSessionOptions): Promise<AgentSession> => {
      const agentDir = deps.getAgentDir();
      const modelRuntime = await deps.ModelRuntime.create({
        authPath: path.join(agentDir, 'auth.json'),
        modelsPath: path.join(agentDir, 'models.json'),
      });
      const model = agent.model ? resolveModel(modelRuntime, agent.model) : undefined;
      const resourceLoader = new deps.DefaultResourceLoader({
        cwd,
        agentDir,
        systemPrompt: resolveSystemPrompt(agent, Boolean(resume?.resumeRef)),
        noContextFiles: true,
      });
      await resourceLoader.reload();
      const customTools = agent.customToolsFactory?.({
        conversationId: conversation.id,
        links: conversation.links,
      }).map(toPiToolDefinition);
      const { session } = await deps.createAgentSession({
        cwd,
        agentDir,
        modelRuntime,
        ...(model ? { model } : {}),
        ...(agent.effort ? { thinkingLevel: agent.effort } : {}),
        ...(agent.tools ? { tools: toPiToolNames(agent.tools) } : {}),
        ...(customTools ? { customTools } : {}),
        resourceLoader,
        sessionManager: resume?.resumeRef
          ? deps.SessionManager.open(resume.resumeRef, undefined, cwd)
          : deps.SessionManager.create(cwd),
      });
      return toAgentSession(session);
    },
    { backend: 'pi' as const },
  );
}

export const createPiSessionFactory: AgentSessionFactory = createPiSessionFactoryWithDeps();
