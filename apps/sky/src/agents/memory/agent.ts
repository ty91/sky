import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentConfig } from '../types.js';
import type { ConversationManager } from '../../conversation/manager.js';
import { openConversationStore } from '../../conversation/store.js';
import type { ConversationStore, MemoryMessageRecord } from '../../conversation/types.js';
import type { SkyHome } from '../../sky-home.js';
import { nowIsoKst } from '../dream/date.js';
import { MEMORY_AGENT_SYSTEM_PROMPT } from './prompt.js';

export const DEFAULT_MEMORY_MODEL = 'anthropic/claude-opus-4-7';
export const L2_MEMORY_CURSOR_META_KEY = 'l2_memory_cursor_seq';

const MEMORY_AGENT_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep'] as const;
const SKIP_SENTINEL = 'SKIP';

export type MemoryAgentOptions = {
  conversationManager: ConversationManager;
  workspace: string;
  store?: ConversationStore;
  skyHome?: SkyHome;
  messages?: readonly MemoryMessageRecord[];
  reason?: string;
  model?: string;
  now?: Date;
};

export type MemoryAgentResult = {
  processed: number;
  skipped: boolean;
  summary: string;
  handoffSummary?: string;
  workingFile: string;
};

export function workingStateFilePath(workspace: string): string {
  return path.join(workspace, 'memory', '_working.md');
}

export function parseMemoryCursorSeq(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function hasPendingMemoryMessages(store: ConversationStore): boolean {
  const cursorSeq = parseMemoryCursorSeq(store.getMeta(L2_MEMORY_CURSOR_META_KEY));
  return store.listMessagesForMemory({ afterSeq: cursorSeq, limit: 1 }).length > 0;
}

export function extractActiveHandoff(markdown: string): string | undefined {
  const lines = markdown.split(/\r?\n/);
  let capturing = false;
  const collected: string[] = [];

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (capturing) break;
      if (/^##\s+(?:🧵\s*)?Active Handoff\b/i.test(line)) {
        capturing = true;
      }
      continue;
    }
    if (capturing) {
      collected.push(line);
    }
  }

  const trimmed = collected.join('\n').trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readActiveHandoffFromFile(filePath: string): string | undefined {
  try {
    const content = readFileSync(filePath, 'utf8');
    return extractActiveHandoff(content);
  } catch {
    return undefined;
  }
}

function formatKstTimestamp(timestampMs: number): string {
  return new Date(timestampMs).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 16);
}

function renderMessage(message: MemoryMessageRecord): string {
  const timestamp = formatKstTimestamp(message.createdAt);
  const scope =
    message.conversationKind === 'main'
      ? 'main'
      : `side:${message.conversationTitle ?? message.conversationId}`;
  const originPart = message.origin ? `, origin=${message.origin}` : '';
  return [
    `### ${message.role} [${timestamp} KST] (seq=${message.seq}, ${scope}${originPart})`,
    '',
    message.content.trim(),
  ].join('\n');
}

function buildUserPrompt(
  messages: readonly MemoryMessageRecord[],
  workingFile: string,
  now: Date,
  reason?: string,
): string {
  const kstNow = now.toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' });
  const parts = [
    '# L2 Working State Update',
    '',
    `**Current time (Asia/Seoul):** ${kstNow} KST (${nowIsoKst(now)})`,
    `**Target file (ABSOLUTE path — use verbatim):** \`${workingFile}\``,
    ...(reason ? [`**Trigger reason:** ${reason}`] : []),
    '',
    'Below are new completed memory-eligible messages from SQLite (`sky.db`) ordered by `seq`. ' +
      'Update `memory/_working.md` via full replacement within <= 4,096 bytes using the 3 required sections ' +
      '(`## 🔥 Open Loops`, `## 🧵 Active Handoff`, `## 💡 Decision Ledger`). ' +
      'If there is no meaningful update, output `SKIP`.',
    '',
    '---',
    '',
  ];

  for (const message of messages) {
    parts.push(renderMessage(message));
    parts.push('');
  }

  return parts.join('\n');
}

function createMemoryAgentConfig(workspace: string, model: string): AgentConfig {
  return {
    name: 'memory',
    systemPrompt: MEMORY_AGENT_SYSTEM_PROMPT,
    model,
    tools: [...MEMORY_AGENT_TOOLS],
    cwd: workspace,
  };
}

export async function runMemoryAgent(options: MemoryAgentOptions): Promise<MemoryAgentResult> {
  const now = options.now ?? new Date();
  const workingFile = workingStateFilePath(options.workspace);
  const model = options.model ?? DEFAULT_MEMORY_MODEL;

  let ownedStore: ConversationStore | undefined;
  let store = options.store;
  if (!store && !options.messages) {
    ownedStore = openConversationStore(options.skyHome);
    store = ownedStore;
  }

  try {
    const previousCursorSeq = store
      ? parseMemoryCursorSeq(store.getMeta(L2_MEMORY_CURSOR_META_KEY))
      : 0;

    const messages: readonly MemoryMessageRecord[] = options.messages
      ? options.messages.filter(
          (message) => message.status === 'completed' && message.content.trim().length > 0,
        )
      : store!.listMessagesForMemory({ afterSeq: previousCursorSeq });

    if (messages.length === 0) {
      return {
        processed: 0,
        skipped: true,
        summary: 'No new memory-eligible messages.',
        workingFile,
      };
    }

    mkdirSync(path.dirname(workingFile), { recursive: true });

    const maxSeq = messages.reduce(
      (highest, message) => (message.seq > highest ? message.seq : highest),
      previousCursorSeq,
    );

    const userText = buildUserPrompt(messages, workingFile, now, options.reason);
    const key = options.conversationManager.create({ id: 'memory:run' });
    const memoryAgent = createMemoryAgentConfig(options.workspace, model);
    let finalText = '';

    try {
      const result = await options.conversationManager.runTurn(key, memoryAgent, userText);
      if (result.kind === 'interrupted') {
        throw new Error('Memory agent session was unexpectedly interrupted');
      }
      if (result.kind === 'error') {
        throw new Error(`Memory agent failed: ${result.error.message}`);
      }

      finalText = result.text;
    } finally {
      await options.conversationManager.close(key);
    }

    if (store && maxSeq > previousCursorSeq) {
      store.setMeta(L2_MEMORY_CURSOR_META_KEY, String(maxSeq));
    }

    const isSkip = finalText.trim() === SKIP_SENTINEL;
    const fileHandoff = readActiveHandoffFromFile(workingFile);

    if (isSkip) {
      return {
        processed: messages.length,
        skipped: true,
        summary: 'SKIP (no meaningful update)',
        ...(fileHandoff ? { handoffSummary: fileHandoff } : {}),
        workingFile,
      };
    }

    const handoffSummary =
      fileHandoff ?? extractActiveHandoff(finalText) ?? (finalText.trim() || undefined);

    return {
      processed: messages.length,
      skipped: false,
      summary: finalText.trim() || '(No summary produced)',
      ...(handoffSummary ? { handoffSummary } : {}),
      workingFile,
    };
  } finally {
    ownedStore?.close();
  }
}
