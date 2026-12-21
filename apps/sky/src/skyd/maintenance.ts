import { resolveAgentSessionFactory } from '../agents/backend/index.js';
import { runDreamAgent, dreamDailyFilePath } from '../agents/dream/agent.js';
import { runMemoryAgent } from '../agents/memory/agent.js';
import { runReflectionAgent } from '../agents/reflection/agent.js';
import { createConversationManager } from '../conversation/manager.js';
import { openConversationStore } from '../conversation/store.js';
import type { ConversationStore } from '../conversation/types.js';
import type { Configuration } from '../configuration.js';
import type { SkyHome } from '../sky-home.js';
import type { JsonlLogger } from './logger.js';
import type { OperationRunner } from './operations.js';
import type { ClaudeQueryDiagnostics } from '../agents/backend/claude-observability.js';
import type { AgentSessionFactory } from '../agents/backend/types.js';

export type MaintenanceOperationRunnerOptions = {
  claudeDiagnostics?: ClaudeQueryDiagnostics;
  createSession?: AgentSessionFactory;
  getConversationStore?: () => ConversationStore | undefined;
};

export function createMaintenanceOperationRunner(
  skyHome: SkyHome,
  logger: JsonlLogger,
  configuration: Configuration,
  options: MaintenanceOperationRunnerOptions = {},
): OperationRunner {
  return async (request, context) => {
    const settings = configuration.resolveRuntime().settings;
    logger.protect([settings.claudeAgentSdk?.oauthToken ?? '']);
    const ownsSessionFactory = options.createSession === undefined;
    const createSession =
      options.createSession ??
      resolveAgentSessionFactory(settings.agentBackend, {
        skyHome,
        claudeCodeOauthToken: settings.claudeAgentSdk?.oauthToken,
        claudeDiagnostics: options.claudeDiagnostics,
      });
    const conversationManager = createConversationManager({
      defaultCwd: settings.workspace,
      createSession,
    });
    let closing: Promise<void> | undefined;
    const closeAll = () => (closing ??= conversationManager.closeAll());
    const abort = () => void closeAll();
    if (context.signal.aborted) abort();
    else context.signal.addEventListener('abort', abort, { once: true });

    let ownedStore: ConversationStore | undefined;
    const resolveStore = (): ConversationStore => {
      const shared = options.getConversationStore?.();
      if (shared) return shared;
      if (!ownedStore) {
        ownedStore = openConversationStore(skyHome);
      }
      return ownedStore;
    };

    try {
      if (context.signal.aborted) {
        throw new Error('Maintenance operation was aborted before it started.');
      }
      if (request.type === 'memory') {
        context.progress('Running L2 working-state update.');
        return await runMemoryAgent({
          conversationManager,
          workspace: settings.workspace,
          store: resolveStore(),
          skyHome,
          model: settings.model,
        });
      }

      if (request.type === 'reflection') {
        context.progress(`Running L4 ${request.period} reflection.`);
        return await runReflectionAgent({
          conversationManager,
          workspace: settings.workspace,
          period: request.period,
          targetKey: request.targetKey,
          model: settings.model,
        });
      }

      context.progress('Running L3 daily dream update.');
      const result = await runDreamAgent({
        conversationManager,
        workspace: settings.workspace,
        store: resolveStore(),
        skyHome,
        targetDate: request.date,
        onlyStep: request.step,
        model: settings.model,
      });
      return {
        ...result,
        dailyFile: dreamDailyFilePath(settings.workspace, result.targetDate),
      };
    } finally {
      try {
        await closing;
        await conversationManager.closeAll();
        if (ownsSessionFactory) {
          await createSession.close?.();
        }
      } finally {
        ownedStore?.close();
        context.signal.removeEventListener('abort', abort);
      }
    }
  };
}
