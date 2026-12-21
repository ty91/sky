import type { ConversationLink } from '../../conversation/types.js';
import type { SkyHome } from '../../sky-home.js';
import type { AgentConfig } from '../types.js';
import type { ClaudeQueryDiagnostics } from './claude-observability.js';
import type { ZodRawShape } from 'zod';

export type AgentTurnUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

export type AgentSessionEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'assistant_message'; text: string }
  | { type: 'tool_start'; toolCallId: string; toolName: string; summary?: string }
  | { type: 'tool_end'; toolCallId: string; toolName: string; isError?: boolean }
  | { type: 'turn_end'; text: string; usage?: AgentTurnUsage };

export type AgentSession = {
  readonly sessionId: string;
  readonly resumeRef?: string;
  readonly systemPrompt?: string;
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
};

export type CreateAgentSessionOptions = {
  conversation: { id: string; links: readonly ConversationLink[] };
  agent: AgentConfig;
  cwd: string;
  resume?: { sessionId: string; resumeRef?: string; systemPrompt?: string };
};

export const AGENT_BACKENDS = ['pi', 'claude-agent-sdk', 'agy-acp'] as const;

export type AgentBackend = (typeof AGENT_BACKENDS)[number];

export type BackendRuntimeContext = {
  skyHome?: SkyHome;
  claudeCodeOauthToken?: string;
  claudeDiagnostics?: ClaudeQueryDiagnostics;
  env?: NodeJS.ProcessEnv;
};

export type AgentSessionFactory = ((
  options: CreateAgentSessionOptions,
) => Promise<AgentSession>) & {
  readonly backend: AgentBackend;
  readonly close?: () => Promise<void>;
};

export type AgentToolResult = {
  content: { type: 'text'; text: string }[];
  details?: unknown;
  isError?: boolean;
};

export type AgentToolSpec = {
  name: string;
  label?: string;
  description: string;
  inputSchema: ZodRawShape;
  execute(input: unknown): Promise<AgentToolResult>;
};
