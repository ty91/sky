import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentConfig } from '../types.js';
import type { ConversationManager } from '../../conversation/manager.js';
import { dreamDailyFilePath } from '../dream/agent.js';
import { nowIsoKst } from '../dream/date.js';
import { workingStateFilePath } from '../memory/agent.js';
import {
  isMonthKey,
  isWeekKey,
  monthWeekKeys,
  previousCompletedMonthKeyKst,
  previousCompletedWeekKeyKst,
  reflectionMonthlyFilePath,
  reflectionWeeklyFilePath,
  weekDateKeys,
} from './period.js';
import { REFLECTION_MONTHLY_SYSTEM_PROMPT } from './prompt-monthly.js';
import { REFLECTION_WEEKLY_SYSTEM_PROMPT } from './prompt-weekly.js';

export const DEFAULT_REFLECTION_MODEL = 'anthropic/claude-opus-4-7';

const REFLECTION_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep'] as const;

export type ReflectionPeriod = 'weekly' | 'monthly';

export type ReflectionAgentOptions = {
  conversationManager: ConversationManager;
  workspace: string;
  period: ReflectionPeriod;
  targetKey?: string;
  model?: string;
  now?: Date;
};

export type ReflectionAgentResult = {
  period: ReflectionPeriod;
  targetKey: string;
  sourceCount: number;
  targetFile: string;
  summary: string;
  checkinMessage?: string;
};

export function extractWeeklyCheckin(text: string): string | undefined {
  const match = /<weekly-checkin>([\s\S]*?)<\/weekly-checkin>/i.exec(text);
  if (!match) return undefined;
  const trimmed = match[1]!.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function safeReadText(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function buildWeeklyUserPrompt(
  workspace: string,
  weekKey: string,
  targetFile: string,
  nowIso: string,
): { prompt: string; sourceCount: number } {
  const dateKeys = weekDateKeys(weekKey);
  const rangeLabel = `${dateKeys[0]} - ${dateKeys[dateKeys.length - 1]}`;
  const workingPath = workingStateFilePath(workspace);
  const indexPath = path.join(workspace, 'memory', 'index.md');

  const parts = [
    '# L4 Weekly Reflection & Vault Gardening',
    '',
    `**Target week (ISO, KST):** ${weekKey} (${rangeLabel})`,
    `**Run time (KST):** ${nowIso}`,
    `**Workspace root:** \`${workspace}\``,
    `**Target file (ABSOLUTE path — pass to Write verbatim):** \`${targetFile}\``,
    `**Working state file (read-only):** \`${workingPath}\``,
    `**Vault index file:** \`${indexPath}\``,
    '',
    'Synthesize the daily episodes below, inspect `memory/_working.md` for 14+ day stale Open Loops, ' +
      'perform vault gardening on `memory/index.md` and knowledge pages as needed, and write the weekly reflection.',
    '',
    '---',
    '',
  ];

  let sourceCount = 0;
  for (const dateKey of dateKeys) {
    const dailyPath = dreamDailyFilePath(workspace, dateKey);
    const content = safeReadText(dailyPath);
    if (content !== undefined) {
      sourceCount += 1;
      parts.push(`## Daily Episode: ${dateKey} (\`${dailyPath}\`)`);
      parts.push('');
      parts.push(content.trim());
      parts.push('');
    } else {
      parts.push(`## Daily Episode: ${dateKey} (missing)`);
      parts.push('');
    }
  }

  const workingContent = safeReadText(workingPath);
  if (workingContent !== undefined) {
    parts.push(`## Current Working State (\`${workingPath}\`)`);
    parts.push('');
    parts.push(workingContent.trim());
    parts.push('');
  }

  const indexContent = safeReadText(indexPath);
  if (indexContent !== undefined) {
    parts.push(`## Current Vault Index (\`${indexPath}\`)`);
    parts.push('');
    parts.push(indexContent.trim());
    parts.push('');
  }

  return { prompt: parts.join('\n'), sourceCount };
}

function buildMonthlyUserPrompt(
  workspace: string,
  monthKey: string,
  targetFile: string,
  nowIso: string,
): { prompt: string; sourceCount: number } {
  const weekKeys = monthWeekKeys(monthKey);
  const coreMemoryPath = path.join(workspace, 'MEMORY.md');
  const indexPath = path.join(workspace, 'memory', 'index.md');

  const parts = [
    '# L4 Monthly Reflection',
    '',
    `**Target month (KST):** ${monthKey}`,
    `**Run time (KST):** ${nowIso}`,
    `**Workspace root:** \`${workspace}\``,
    `**Target file (ABSOLUTE path — pass to Write verbatim):** \`${targetFile}\``,
    `**Core memory file:** \`${coreMemoryPath}\``,
    `**Vault index file:** \`${indexPath}\``,
    '',
    'Synthesize the weekly episodes below alongside `MEMORY.md` to capture the monthly arc, ' +
      'goal alignment/drift, decision review, and long-term adjustments.',
    '',
    '---',
    '',
  ];

  let sourceCount = 0;
  for (const weekKey of weekKeys) {
    const weeklyPath = reflectionWeeklyFilePath(workspace, weekKey);
    const content = safeReadText(weeklyPath);
    if (content !== undefined) {
      sourceCount += 1;
      parts.push(`## Weekly Episode: ${weekKey} (\`${weeklyPath}\`)`);
      parts.push('');
      parts.push(content.trim());
      parts.push('');
    } else {
      parts.push(`## Weekly Episode: ${weekKey} (missing)`);
      parts.push('');
    }
  }

  const coreMemory = safeReadText(coreMemoryPath);
  if (coreMemory !== undefined) {
    parts.push(`## Current MEMORY.md (\`${coreMemoryPath}\`)`);
    parts.push('');
    parts.push(coreMemory.trim());
    parts.push('');
  }

  return { prompt: parts.join('\n'), sourceCount };
}

function createReflectionAgentConfig(
  workspace: string,
  period: ReflectionPeriod,
  model: string,
): AgentConfig {
  return {
    name: `reflection-${period}`,
    systemPrompt:
      period === 'weekly' ? REFLECTION_WEEKLY_SYSTEM_PROMPT : REFLECTION_MONTHLY_SYSTEM_PROMPT,
    model,
    tools: [...REFLECTION_TOOLS],
    cwd: workspace,
  };
}

export async function runReflectionAgent(
  options: ReflectionAgentOptions,
): Promise<ReflectionAgentResult> {
  const now = options.now ?? new Date();
  const nowIso = nowIsoKst(now);
  const model = options.model ?? DEFAULT_REFLECTION_MODEL;

  const targetKey =
    options.targetKey ??
    (options.period === 'weekly'
      ? previousCompletedWeekKeyKst(now)
      : previousCompletedMonthKeyKst(now));

  if (options.period === 'weekly' && !isWeekKey(targetKey)) {
    throw new Error(`Invalid weekly targetKey (expected YYYY-Www): ${targetKey}`);
  }
  if (options.period === 'monthly' && !isMonthKey(targetKey)) {
    throw new Error(`Invalid monthly targetKey (expected YYYY-MM): ${targetKey}`);
  }

  const targetFile =
    options.period === 'weekly'
      ? reflectionWeeklyFilePath(options.workspace, targetKey)
      : reflectionMonthlyFilePath(options.workspace, targetKey);

  mkdirSync(path.dirname(targetFile), { recursive: true });

  const { prompt, sourceCount } =
    options.period === 'weekly'
      ? buildWeeklyUserPrompt(options.workspace, targetKey, targetFile, nowIso)
      : buildMonthlyUserPrompt(options.workspace, targetKey, targetFile, nowIso);

  const key = options.conversationManager.create({ id: `reflection:${options.period}:${targetKey}` });
  let finalText = '';
  try {
    const turn = await options.conversationManager.runTurn(
      key,
      createReflectionAgentConfig(options.workspace, options.period, model),
      prompt,
    );
    if (turn.kind === 'interrupted') {
      throw new Error(`reflection-${options.period} was unexpectedly interrupted`);
    }
    if (turn.kind === 'error') {
      throw new Error(`reflection-${options.period} failed: ${turn.error.message}`);
    }
    finalText = turn.text.trim();
  } finally {
    await options.conversationManager.close(key);
  }

  const checkinMessage = options.period === 'weekly' ? extractWeeklyCheckin(finalText) : undefined;

  return {
    period: options.period,
    targetKey,
    sourceCount,
    targetFile,
    summary: finalText || '(No summary produced)',
    ...(checkinMessage ? { checkinMessage } : {}),
  };
}
