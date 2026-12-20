import type { AgentConfig } from '../agents/types.js';
import type { ConversationService } from '../conversation/service.js';
import { buildScheduledJobNotice, type ScheduledJobDispatcher } from './dispatcher.js';
import type { ClaimedScheduledJob, ScheduledJob, ScheduledJobStore } from './types.js';

export type NativeScheduledDispatcherOptions = {
  conversationService: Pick<
    ConversationService,
    | 'eventBus'
    | 'getMainConversation'
    | 'getConversation'
    | 'createConversation'
    | 'runProactiveTurn'
    | 'appendSystemMessage'
  >;
  scheduledJobStore?: Pick<ScheduledJobStore, 'listRuns'>;
  agent?: AgentConfig | ((job: ScheduledJob) => AgentConfig);
};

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
