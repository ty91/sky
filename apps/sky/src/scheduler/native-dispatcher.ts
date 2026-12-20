import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentSessionFactory } from '../agents/backend/types.js';
import type { AgentConfig } from '../agents/types.js';
import {
  MAX_MEMORY_CHARS,
  MAX_WORKING_CHARS,
  formatKstTurnClock,
  truncateText,
} from '../conversation/context-envelope.js';
import { createConversationManager } from '../conversation/manager.js';
import type { ConversationService } from '../conversation/service.js';
import { buildScheduledJobNotice, type ScheduledJobDispatcher } from './dispatcher.js';
import type { ClaimedScheduledJob, ScheduledJob, ScheduledJobStore } from './types.js';

export const PROACTIVE_SILENCE_SENTINELS: ReadonlySet<string> = new Set(['NOTHING_NEW', 'SKIP']);

export type IsolatedProactiveWorkerResult =
  | { kind: 'ok'; text: string }
  | { kind: 'interrupted' }
  | { kind: 'error'; error: Error };

export type IsolatedProactiveWorker = (
  job: ClaimedScheduledJob,
  prompt: string,
) => Promise<IsolatedProactiveWorkerResult>;

export type NativeScheduledDispatcherOptions = {
  conversationService: Pick<
    ConversationService,
    | 'eventBus'
    | 'getMainConversation'
    | 'getConversation'
    | 'createConversation'
    | 'runProactiveTurn'
    | 'deliverProactiveMessage'
    | 'appendSystemMessage'
  >;
  scheduledJobStore?: Pick<ScheduledJobStore, 'listRuns'>;
  agent?: AgentConfig | ((job: ScheduledJob) => AgentConfig);
  runIsolatedWorker?: IsolatedProactiveWorker;
  workspace?: string;
  now?: () => number;
};

function readWorkspaceFileTruncated(
  workspace: string | undefined,
  relativePath: string,
  maxChars: number,
): string | undefined {
  if (!workspace) return undefined;
  try {
    const raw = readFileSync(path.join(workspace, relativePath), 'utf8').trim();
    if (!raw) return undefined;
    return truncateText(raw, maxChars);
  } catch {
    return undefined;
  }
}

export function buildIsolatedProactivePrompt(
  job: ScheduledJob,
  options: { workspace?: string; nowMs?: number } = {},
): string {
  const parts: string[] = [];
  const contextSections: string[] = [];

  const memory = readWorkspaceFileTruncated(options.workspace, 'MEMORY.md', MAX_MEMORY_CHARS);
  if (memory) {
    contextSections.push(`[MEMORY.md]\n${memory}`);
  }

  const working =
    readWorkspaceFileTruncated(options.workspace, 'memory/_working.md', MAX_WORKING_CHARS) ??
    readWorkspaceFileTruncated(options.workspace, 'memory/_recent.md', MAX_WORKING_CHARS);
  if (working) {
    contextSections.push(`[memory/_working.md]\n${working}`);
  }

  if (contextSections.length > 0) {
    parts.push(`<proactive-context>\n${contextSections.join('\n\n')}\n</proactive-context>`);
  }

  parts.push(formatKstTurnClock(options.nowMs));
  parts.push(buildScheduledJobNotice(job));
  return parts.join('\n\n');
}

export function createIsolatedProactiveWorker(options: {
  createSession: AgentSessionFactory;
  defaultCwd: string;
  agent: AgentConfig | ((job: ScheduledJob) => AgentConfig);
}): IsolatedProactiveWorker {
  return async (job, prompt) => {
    const ephemeralManager = createConversationManager({
      defaultCwd: options.defaultCwd,
      createSession: options.createSession,
    });
    const workerConversationId = ephemeralManager.create({
      id: `proactive:${job.id}:${job.run.id}`,
    });
    try {
      const resolvedAgent =
        typeof options.agent === 'function' ? options.agent(job) : options.agent;
      const result = await ephemeralManager.runTurn(workerConversationId, resolvedAgent, prompt);
      if (result.kind === 'ok') {
        return { kind: 'ok', text: result.text };
      }
      return result;
    } finally {
      await ephemeralManager.closeAll();
    }
  };
}

function resolveFailureConversationId(
  job: ScheduledJob,
  options: NativeScheduledDispatcherOptions,
): string {
  if (job.threadStrategy !== 'new-root') {
    return options.conversationService.getMainConversation().id;
  }

  const claimed = job as Partial<ClaimedScheduledJob>;
  const claimedConversationId =
    claimed.run && typeof claimed.run.conversationId === 'string'
      ? claimed.run.conversationId
      : undefined;

  const runs = options.scheduledJobStore?.listRuns(job.id);
  const latestRunConversationId =
    claimedConversationId ?? runs?.[runs.length - 1]?.conversationId;

  if (latestRunConversationId) {
    if (!options.conversationService.getConversation(latestRunConversationId)) {
      options.conversationService.createConversation({
        id: latestRunConversationId,
        title: job.title,
        source: 'scheduled',
      });
    }
    return latestRunConversationId;
  }

  return options.conversationService.createConversation({
    title: job.title,
    source: 'scheduled',
  }).id;
}

export function createNativeScheduledDispatcher(
  options: NativeScheduledDispatcherOptions,
): ScheduledJobDispatcher {
  const { conversationService } = options;

  return {
    isAvailable: () => true,

    async dispatch(job) {
      if (job.threadStrategy !== 'new-root') {
        if (job.deliveryMode === 'direct') {
          conversationService.deliverProactiveMessage({
            text: job.prompt,
            deltaKind: 'proactive_delivered',
            sourceId: job.id,
            deltaSummary: `[예약 리마인더 "${job.title}"] ${job.prompt}`,
          });
          conversationService.eventBus.publish({ type: 'scheduler_updated' });
          return;
        }

        if (options.runIsolatedWorker) {
          const prompt = buildIsolatedProactivePrompt(job, {
            workspace: options.workspace,
            nowMs: options.now?.(),
          });
          const outcome = await options.runIsolatedWorker(job, prompt);
          conversationService.eventBus.publish({ type: 'scheduler_updated' });

          if (outcome.kind === 'interrupted') {
            throw new Error(`Scheduled reminder ${job.id} agent turn was interrupted.`);
          }
          if (outcome.kind === 'error') {
            throw outcome.error;
          }

          const finalText = outcome.text.trim();
          if (!finalText || PROACTIVE_SILENCE_SENTINELS.has(finalText)) {
            return;
          }

          conversationService.deliverProactiveMessage({
            text: finalText,
            deltaKind: 'proactive_delivered',
            sourceId: job.id,
            deltaSummary: `[프로액티브 "${job.title}"] ${finalText.slice(0, 600)}`,
          });
          return;
        }
      }

      const resolvedAgent =
        typeof options.agent === 'function' ? options.agent(job) : options.agent;
      const targetConversationId =
        job.threadStrategy === 'new-root'
          ? job.run.conversationId
          : conversationService.getMainConversation().id;
      const outcome = await conversationService.runProactiveTurn({
        conversationId: targetConversationId,
        prompt: buildScheduledJobNotice(job),
        title: job.title,
        source: 'scheduled',
        origin: 'proactive',
        ...(resolvedAgent ? { agent: resolvedAgent } : {}),
      });
      conversationService.eventBus.publish({ type: 'scheduler_updated' });

      if (outcome.result.kind === 'interrupted') {
        throw new Error(`Scheduled reminder ${job.id} agent turn was interrupted.`);
      }
      if (outcome.result.kind === 'error') {
        throw outcome.result.error;
      }
    },

    async notifyFailure(job, error, attempts) {
      const conversationId = resolveFailureConversationId(job, options);
      conversationService.appendSystemMessage(
        conversationId,
        `리마인더 "${job.title}" 실행이 ${attempts}회 실패했습니다: ${error.message}`,
        'proactive',
      );
      conversationService.eventBus.publish({ type: 'scheduler_updated' });
    },
  };
}
