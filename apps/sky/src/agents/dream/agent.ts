import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentConfig } from '../types.js';
import type { ConversationManager } from '../../conversation/manager.js';
import { openConversationStore } from '../../conversation/store.js';
import type {
  ConversationKind,
  ConversationStore,
  MemoryMessageRecord,
} from '../../conversation/types.js';
import type { SkyHome } from '../../sky-home.js';
import {
  dateKeyKst,
  getYesterdayKey,
  koreanDayOfWeek,
  kstDayRangeUtc,
  nowIsoKst,
} from './date.js';
import { DREAM_DIGEST_SYSTEM_PROMPT } from './prompt-digest.js';
import { DREAM_SYNTHESIZE_SYSTEM_PROMPT } from './prompt-synthesize.js';
import { DREAM_TIDY_SYSTEM_PROMPT } from './prompt-tidy.js';

export const DEFAULT_DREAM_MODEL = 'anthropic/claude-opus-4-7';
export const DEFAULT_DIGEST_CHUNK_MAX_CHARS = 12_000;

const SYNTHESIZE_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep'] as const;
const TIDY_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep'] as const;

export type CanonicalDreamStep = 'digest' | 'synthesize' | 'tidy';
export type DreamStep = CanonicalDreamStep | 'summarize' | 'knowledge';

export type DigestChunk = {
  index: number;
  conversationId: string;
  conversationKind: ConversationKind;
  conversationTitle?: string;
  messages: MemoryMessageRecord[];
  renderedText: string;
  charCount: number;
  startSeq: number;
  endSeq: number;
};

export type DreamAgentOptions = {
  conversationManager: ConversationManager;
  workspace: string;
  store?: ConversationStore;
  skyHome?: SkyHome;
  targetDate?: string;
  onlyStep?: DreamStep;
  model?: string;
  maxChunkChars?: number;
  now?: Date;
};

export type DreamAgentResult = {
  targetDate: string;
  entryCount: number;
  chunkCount: number;
  quietDay: boolean;
  dailyFile: string;
  digest?: { ran: boolean; chunkCount: number; digests: string[]; summary: string };
  synthesize?: { ran: boolean; summary: string };
  tidy?: { ran: boolean; summary: string };
};

export function normalizeDreamStep(step?: DreamStep): CanonicalDreamStep | undefined {
  if (!step) return undefined;
  if (step === 'summarize') return 'digest';
  if (step === 'knowledge') return 'synthesize';
  return step;
}

export function dreamDailyFilePath(workspace: string, targetDate: string): string {
  return path.join(workspace, 'memory', 'episodes', 'daily', `${targetDate}.md`);
}

function formatKstHhMm(timestampMs: number): string {
  return new Date(timestampMs).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(11, 16);
}

function formatMessageForChunk(message: MemoryMessageRecord, maxChars: number): string {
  const hhmm = formatKstHhMm(message.createdAt);
  const scope =
    message.conversationKind === 'main'
      ? 'main'
      : `side:${message.conversationTitle ?? message.conversationId}`;
  const origin = message.origin ? `, origin=${message.origin}` : '';
  const header = `### ${message.role} [${hhmm} KST] (seq=${message.seq}, ${scope}${origin})\n\n`;
  const body = message.content.trim();
  const full = `${header}${body}`;
  if (full.length <= maxChars) return full;
  const available = Math.max(0, maxChars - header.length - 1);
  if (available === 0) return full.slice(0, maxChars);
  return `${header}${body.slice(0, available)}…`;
}

export function chunkMessagesForDigest(
  messages: readonly MemoryMessageRecord[],
  maxChars: number = DEFAULT_DIGEST_CHUNK_MAX_CHARS,
): DigestChunk[] {
  const safeMaxChars = Math.max(256, maxChars);
  const completed = messages.filter(
    (message) => message.status === 'completed' && message.content.trim().length > 0,
  );
  if (completed.length === 0) return [];

  const grouped = new Map<string, MemoryMessageRecord[]>();
  const groupOrder: string[] = [];
  for (const message of completed) {
    let bucket = grouped.get(message.conversationId);
    if (!bucket) {
      bucket = [];
      grouped.set(message.conversationId, bucket);
      groupOrder.push(message.conversationId);
    }
    bucket.push(message);
  }

  const chunks: DigestChunk[] = [];
  const separator = '\n\n';

  for (const conversationId of groupOrder) {
    const groupMessages = grouped.get(conversationId)!;
    const first = groupMessages[0]!;
    let currentMessages: MemoryMessageRecord[] = [];
    let currentParts: string[] = [];
    let currentLength = 0;

    const flush = () => {
      if (currentMessages.length === 0) return;
      const renderedText = currentParts.join(separator);
      chunks.push({
        index: chunks.length + 1,
        conversationId,
        conversationKind: first.conversationKind,
        ...(first.conversationTitle !== undefined
          ? { conversationTitle: first.conversationTitle }
          : {}),
        messages: currentMessages,
        renderedText,
        charCount: renderedText.length,
        startSeq: currentMessages[0]!.seq,
        endSeq: currentMessages[currentMessages.length - 1]!.seq,
      });
      currentMessages = [];
      currentParts = [];
      currentLength = 0;
    };

    for (const message of groupMessages) {
      const formatted = formatMessageForChunk(message, safeMaxChars);
      const addedLength =
        currentParts.length === 0 ? formatted.length : separator.length + formatted.length;
      if (currentParts.length > 0 && currentLength + addedLength > safeMaxChars) {
        flush();
      }
      currentMessages.push(message);
      currentParts.push(formatted);
      currentLength +=
        currentParts.length === 1 ? formatted.length : separator.length + formatted.length;
    }

    flush();
  }

  return chunks;
}

export function buildQuietDayMarkdown(targetDate: string, nowIso: string): string {
  const dayOfWeek = koreanDayOfWeek(targetDate);
  return [
    '---',
    `date: ${targetDate}`,
    `updated: ${nowIso}`,
    'tags: [meta/daily]',
    '---',
    '',
    `# ${targetDate} (${dayOfWeek})`,
    '',
    '> 조용한 하루. 대화 기록이 없습니다.',
    '',
    '---',
    '',
    '## 📝 지식 업데이트 내역',
    '',
    '- (조용한 하루 — 변경 없음)',
    '',
  ].join('\n');
}

function createDigestAgentConfig(workspace: string, model: string): AgentConfig {
  return {
    name: 'dream-digest',
    systemPrompt: DREAM_DIGEST_SYSTEM_PROMPT,
    model,
    tools: [],
    cwd: workspace,
  };
}

function createSynthesizeAgentConfig(workspace: string, model: string): AgentConfig {
  return {
    name: 'dream-synthesize',
    systemPrompt: DREAM_SYNTHESIZE_SYSTEM_PROMPT,
    model,
    tools: [...SYNTHESIZE_TOOLS],
    cwd: workspace,
  };
}

function createTidyAgentConfig(workspace: string, model: string): AgentConfig {
  return {
    name: 'dream-tidy',
    systemPrompt: DREAM_TIDY_SYSTEM_PROMPT,
    model,
    tools: [...TIDY_TOOLS],
    cwd: workspace,
  };
}

function buildDigestUserPrompt(
  targetDate: string,
  chunk: DigestChunk,
  totalChunks: number,
): string {
  const dayOfWeek = koreanDayOfWeek(targetDate);
  const scope =
    chunk.conversationKind === 'main'
      ? 'Main thread'
      : `Side chat (${chunk.conversationTitle ?? chunk.conversationId})`;
  return [
    `# L3 Dream — Step 1 (Map): Chunk Digest (${chunk.index}/${totalChunks})`,
    '',
    `**Target date (KST):** ${targetDate} (${dayOfWeek})`,
    `**Conversation:** ${scope}`,
    `**Message seq range:** ${chunk.startSeq}..${chunk.endSeq} (${chunk.messages.length} messages)`,
    '',
    'Extract highlights, decisions (with 결정 / 전제(근거) / 미확인 공백), progress/open threads, ' +
      'and candidate durable facts (with mandatory `stated_in_seq: <seq>` citations). ' +
      'Return the digest directly in your response without writing files.',
    '',
    '---',
    '',
    chunk.renderedText,
  ].join('\n');
}

function buildSynthesizeUserPrompt(
  targetDate: string,
  nowIso: string,
  dailyPath: string,
  workspace: string,
  digests: readonly { chunk: DigestChunk; text: string }[],
): string {
  const dayOfWeek = koreanDayOfWeek(targetDate);
  const parts = [
    '# L3 Dream — Step 2 (Reduce): Daily Synthesis & Knowledge Curation',
    '',
    `**Target date (KST):** ${targetDate} (${dayOfWeek})`,
    `**Run time (KST):** ${nowIso}`,
    `**Workspace root:** \`${workspace}\``,
    `**Daily file (ABSOLUTE path — pass to Write verbatim):** \`${dailyPath}\``,
    '',
    `Below are ${digests.length} chunk digest(s) extracted from SQLite for ${targetDate}. ` +
      'Write the daily episode file with all required sections (`## 🎯 하이라이트`, `## 💡 결정과 전제`, ' +
      '`## 🚀 진행`, `## ❓ 미해결`, `## 🔍 관찰 / 성찰`, and `## 📝 지식 업데이트 내역`), ' +
      'and update long-term knowledge pages (`memory/people/`, `projects/`, `context/`, `knowledge/`, `index.md`) ' +
      'only when supported by explicit `stated_in_seq` evidence.',
    '',
    '---',
    '',
  ];

  for (const item of digests) {
    const scope =
      item.chunk.conversationKind === 'main'
        ? 'Main'
        : `Side (${item.chunk.conversationTitle ?? item.chunk.conversationId})`;
    parts.push(
      `## Chunk ${item.chunk.index} — ${scope} (seq ${item.chunk.startSeq}..${item.chunk.endSeq})`,
    );
    parts.push('');
    parts.push(item.text);
    parts.push('');
  }

  return parts.join('\n');
}

function buildTidyUserPrompt(
  targetDate: string,
  nowIso: string,
  dailyPath: string,
  coreMemoryPath: string,
): string {
  return [
    '# L3 Dream — Step 3 (Tidy): Contradiction Check & Core Memory Distillation',
    '',
    `**Target date (KST):** ${targetDate}`,
    `**Run time (KST):** ${nowIso}`,
    `**Core memory file (ABSOLUTE path — ONLY writable target):** \`${coreMemoryPath}\``,
    `**Today's daily file (ABSOLUTE path — read-only):** \`${dailyPath}\``,
    '',
    'Read both `MEMORY.md` and today\'s daily file (including its audit trail). ' +
      'Check for contradictions or drift (record dated notes instead of silently deleting history) ' +
      'and keep `MEMORY.md` strictly within <= 6,144 bytes (~150 lines).',
  ].join('\n');
}

async function runDigestStep(
  options: DreamAgentOptions,
  targetDate: string,
  chunks: readonly DigestChunk[],
  model: string,
): Promise<{ digests: Array<{ chunk: DigestChunk; text: string }>; summary: string }> {
  const results: Array<{ chunk: DigestChunk; text: string }> = [];
  const agentConfig = createDigestAgentConfig(options.workspace, model);

  for (const chunk of chunks) {
    const key = options.conversationManager.create({ id: `dream:digest:${chunk.index}` });
    try {
      const userText = buildDigestUserPrompt(targetDate, chunk, chunks.length);
      const turn = await options.conversationManager.runTurn(key, agentConfig, userText);
      if (turn.kind === 'interrupted') {
        throw new Error(`dream-digest chunk ${chunk.index} was unexpectedly interrupted`);
      }
      if (turn.kind === 'error') {
        throw new Error(`dream-digest chunk ${chunk.index} failed: ${turn.error.message}`);
      }
      results.push({ chunk, text: turn.text.trim() });
    } finally {
      await options.conversationManager.close(key);
    }
  }

  return {
    digests: results,
    summary: `Digested ${chunks.length} chunk(s) for ${targetDate}.`,
  };
}

async function runSynthesizeStep(
  options: DreamAgentOptions,
  targetDate: string,
  nowIso: string,
  dailyPath: string,
  digests: readonly { chunk: DigestChunk; text: string }[],
  model: string,
): Promise<string> {
  mkdirSync(path.dirname(dailyPath), { recursive: true });
  if (existsSync(dailyPath)) {
    unlinkSync(dailyPath);
  }

  const key = options.conversationManager.create({ id: 'dream:synthesize' });
  try {
    const userText = buildSynthesizeUserPrompt(
      targetDate,
      nowIso,
      dailyPath,
      options.workspace,
      digests,
    );
    const turn = await options.conversationManager.runTurn(
      key,
      createSynthesizeAgentConfig(options.workspace, model),
      userText,
    );
    if (turn.kind === 'interrupted') {
      throw new Error('dream-synthesize was unexpectedly interrupted');
    }
    if (turn.kind === 'error') {
      throw new Error(`dream-synthesize failed: ${turn.error.message}`);
    }
    return turn.text.trim();
  } finally {
    await options.conversationManager.close(key);
  }
}

async function runTidyStep(
  options: DreamAgentOptions,
  targetDate: string,
  nowIso: string,
  dailyPath: string,
  model: string,
): Promise<string> {
  const coreMemoryPath = path.join(options.workspace, 'MEMORY.md');
  const key = options.conversationManager.create({ id: 'dream:tidy' });
  try {
    const userText = buildTidyUserPrompt(targetDate, nowIso, dailyPath, coreMemoryPath);
    const turn = await options.conversationManager.runTurn(
      key,
      createTidyAgentConfig(options.workspace, model),
      userText,
    );
    if (turn.kind === 'interrupted') {
      throw new Error('dream-tidy was unexpectedly interrupted');
    }
    if (turn.kind === 'error') {
      throw new Error(`dream-tidy failed: ${turn.error.message}`);
    }
    return turn.text.trim();
  } finally {
    await options.conversationManager.close(key);
  }
}

export async function runDreamAgent(options: DreamAgentOptions): Promise<DreamAgentResult> {
  const now = options.now ?? new Date();
  const targetDate = options.targetDate ?? getYesterdayKey(now);
  const { startUtc, endUtc } = kstDayRangeUtc(targetDate);
  const nowIso = nowIsoKst(now);
  const model = options.model ?? DEFAULT_DREAM_MODEL;
  const dailyFile = dreamDailyFilePath(options.workspace, targetDate);
  const canonicalOnlyStep = normalizeDreamStep(options.onlyStep);

  let ownedStore: ConversationStore | undefined;
  let store = options.store;
  if (!store) {
    ownedStore = openConversationStore(options.skyHome);
    store = ownedStore;
  }

  try {
    const messages = store.listMessagesForMemory({
      startTime: startUtc.getTime(),
      endTime: endUtc.getTime(),
    });
    const chunks = chunkMessagesForDigest(messages, options.maxChunkChars);
    const quietDay = messages.length === 0;

    const today = dateKeyKst(now);
    console.log(
      `[dream] target=${targetDate} (now KST=${today}) entries=${messages.length} chunks=${chunks.length}`,
    );

    const result: DreamAgentResult = {
      targetDate,
      entryCount: messages.length,
      chunkCount: chunks.length,
      quietDay,
      dailyFile,
    };

    const shouldRunDigest = !canonicalOnlyStep || canonicalOnlyStep === 'digest';
    const shouldRunSynthesize = !canonicalOnlyStep || canonicalOnlyStep === 'synthesize';
    const shouldRunTidy = !canonicalOnlyStep || canonicalOnlyStep === 'tidy';

    let digestEntries: Array<{ chunk: DigestChunk; text: string }> = [];

    if (shouldRunDigest) {
      if (quietDay) {
        result.digest = {
          ran: false,
          chunkCount: 0,
          digests: [],
          summary: 'Quiet day — no messages to digest.',
        };
      } else {
        const digestOutput = await runDigestStep(options, targetDate, chunks, model);
        digestEntries = digestOutput.digests;
        result.digest = {
          ran: true,
          chunkCount: chunks.length,
          digests: digestOutput.digests.map((item) => item.text),
          summary: digestOutput.summary,
        };
      }
    }

    if (shouldRunSynthesize) {
      if (quietDay) {
        mkdirSync(path.dirname(dailyFile), { recursive: true });
        writeFileSync(dailyFile, buildQuietDayMarkdown(targetDate, nowIso), 'utf8');
        result.synthesize = {
          ran: true,
          summary: `Wrote quiet-day daily episode file (${targetDate}).`,
        };
      } else {
        const synthInput =
          digestEntries.length > 0
            ? digestEntries
            : chunks.map((chunk) => ({ chunk, text: chunk.renderedText }));
        const summary = await runSynthesizeStep(
          options,
          targetDate,
          nowIso,
          dailyFile,
          synthInput,
          model,
        );
        result.synthesize = { ran: true, summary };
      }
    }

    if (shouldRunTidy) {
      if (quietDay && canonicalOnlyStep !== 'tidy') {
        result.tidy = {
          ran: false,
          summary: 'Skipped tidy on quiet day.',
        };
      } else {
        const summary = await runTidyStep(options, targetDate, nowIso, dailyFile, model);
        result.tidy = { ran: true, summary };
      }
    }

    return result;
  } finally {
    ownedStore?.close();
  }
}
