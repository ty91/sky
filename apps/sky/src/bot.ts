import { readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveAgentSessionFactory } from './agents/backend/index.js';
import { createMainAgentConfig } from './agents/main.js';
import { runMemoryAgent } from './agents/memory/agent.js';
import {
  ATTACH_FILES_TOOL_NAME,
  createAttachFilesToolSpec,
} from './agents/tools/attach-files.js';
import {
  LIST_TASKS_TOOL_NAME,
  SPAWN_TASK_TOOL_NAME,
  createBackgroundTaskToolSpecs,
} from './agents/tools/background-task.js';
import {
  LIST_CONVERSATIONS_TOOL_NAME,
  LIST_SEGMENTS_TOOL_NAME,
  READ_HISTORY_WINDOW_TOOL_NAME,
  SEARCH_HISTORY_TOOL_NAME,
  createHistoryToolSpecs,
} from './agents/tools/history.js';
import {
  CANCEL_SCHEDULED_TOOL_NAME,
  LIST_SCHEDULED_TOOL_NAME,
  SCHEDULE_REMINDER_TOOL_NAME,
  createScheduledToolSpecs,
} from './agents/tools/schedule.js';
import { createHostEventBus, type HostEventBus } from './conversation/events.js';
import { createConversationManager, type ConversationManager } from './conversation/manager.js';
import {
  createConversationService,
  type ConversationService,
} from './conversation/service.js';
import type { SegmentRolloverContext, SegmentSteward } from './conversation/steward.js';
import { openConversationStore } from './conversation/store.js';
import {
  createBackgroundTaskRunner,
  type BackgroundTaskRunner,
} from './conversation/task-runner.js';
import type { RuntimeController } from './runtime/controller.js';
import { createRuntimeAdmin, type RuntimeAdmin } from './runtime/admin.js';
import {
  createScheduledJobScheduler,
  type ScheduledJobScheduler,
  type ScheduledJobSchedulerOptions,
} from './scheduler/loop.js';
import {
  createIsolatedProactiveWorker,
  createNativeScheduledDispatcher,
} from './scheduler/native-dispatcher.js';
import { openScheduledJobStore } from './scheduler/store.js';
import type { ScheduledJobStore } from './scheduler/types.js';
import type { AgentSessionFactory } from './agents/backend/types.js';
import type {
  ConversationRecord,
  ConversationStore,
  ConversationTurnOptions,
  ConversationTurnResult,
  CreateConversationOptions,
  MemoryMessageRecord,
} from './conversation/types.js';
import type { Settings } from './settings.js';
import { createSkyHome, type SkyHome } from './sky-home.js';
import type { ClaudeQueryDiagnostics } from './agents/backend/claude-observability.js';

export type BotRuntime = {
  admin: RuntimeAdmin;
  conversationService: ConversationService;
  conversationStore: ConversationStore;
  segmentSteward: SegmentSteward;
  backgroundTaskRunner: BackgroundTaskRunner;
  eventBus: HostEventBus;
  createConversation(options?: CreateConversationOptions): string;
  getConversation(id: string): ConversationRecord | undefined;
  runTurn(conversationId: string, text: string, options?: ConversationTurnOptions): Promise<ConversationTurnResult>;
  close(): Promise<void>;
};

export type BotRuntimeOptions = {
  claudeDiagnostics?: ClaudeQueryDiagnostics;
  createSession?: AgentSessionFactory;
  eventBus?: HostEventBus;
  onBeforeSegmentRollover?: (context: SegmentRolloverContext) => Promise<string | undefined>;
  scheduler?: Pick<ScheduledJobSchedulerOptions, 'now' | 'setInterval' | 'clearInterval'>;
};

function safeRead(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

export function loadSystemPrompt(workspace: string): string {
  const promptFiles = ['SOUL.md', 'AGENTS.md', 'USER.md'] as const;
  const loaded: string[] = [];
  const missing: string[] = [];
  const promptParts: string[] = [];

  for (const file of promptFiles) {
    const content = safeRead(path.join(workspace, file));
    if (content) {
      loaded.push(file);
      promptParts.push(content);
    } else {
      missing.push(file);
    }
  }

  console.log(`[startup] prompt files loaded: ${loaded.join(', ') || '(none)'}`);
  if (missing.length > 0) {
    console.log(`[startup] prompt files missing: ${missing.join(', ')}`);
  }

  const combinedPrompt = promptParts.join('\n\n');
  console.log(`[startup] system prompt length: ${combinedPrompt.length} chars`);
  return combinedPrompt;
}

export async function startBotRuntime(
  settings: Settings,
  runtimeController: RuntimeController,
  skyHome: SkyHome = createSkyHome(),
  sharedScheduledJobStore?: ScheduledJobStore,
  runtimeOptions: BotRuntimeOptions = {},
): Promise<BotRuntime> {
  const loadPrompt = () => loadSystemPrompt(settings.workspace);
  const initialPrompt = loadPrompt();
  console.log(`[startup] model: ${settings.model}`);
  console.log(`[startup] agent backend: ${settings.agentBackend}`);
  console.log(`[startup] workspace: ${settings.workspace}`);
  const ownsSessionFactory = runtimeOptions.createSession === undefined;
  const createSession =
    runtimeOptions.createSession ??
    resolveAgentSessionFactory(settings.agentBackend, {
      skyHome,
      claudeCodeOauthToken: settings.claudeAgentSdk?.oauthToken,
      claudeDiagnostics: runtimeOptions.claudeDiagnostics,
    });

  const scheduledJobStore = sharedScheduledJobStore ?? openScheduledJobStore(skyHome);
  let scheduledJobScheduler: ScheduledJobScheduler | undefined;

  const agentOptions = {
    systemPrompt: initialPrompt,
    systemPromptLoader: loadPrompt,
    model: settings.model,
    effort: settings.effort,
  };
  const mainAgent = createMainAgentConfig(agentOptions);

  const conversationStore = openConversationStore(skyHome);

  const conversationManager: ConversationManager = createConversationManager({
    defaultCwd: settings.workspace,
    store: conversationStore,
    createSession,
  });

  const onBeforeSegmentRollover =
    runtimeOptions.onBeforeSegmentRollover ??
    (async (context: SegmentRolloverContext): Promise<string | undefined> => {
      const conversation = conversationStore.get(context.conversationId);
      if (conversation?.memoryPolicy === 'exclude') {
        return undefined;
      }
      const memoryMessages: MemoryMessageRecord[] = context.messages
        .filter((message) => message.status === 'completed' && message.content.trim().length > 0)
        .map((message) => ({
          ...message,
          conversationKind: conversation?.kind ?? 'main',
          ...(conversation?.title !== undefined ? { conversationTitle: conversation.title } : {}),
        }));
      if (memoryMessages.length === 0) {
        return undefined;
      }
      const ephemeralManager = createConversationManager({
        defaultCwd: settings.workspace,
        createSession,
      });
      try {
        const result = await runMemoryAgent({
          conversationManager: ephemeralManager,
          workspace: settings.workspace,
          store: conversationStore,
          messages: memoryMessages,
          reason: `segment_rollover:${context.reason}`,
          model: settings.model,
        });
        return result.handoffSummary;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`[segment-steward] L2 handoff failed, falling back: ${reason}`);
        return undefined;
      } finally {
        await ephemeralManager.closeAll();
      }
    });

  const eventBus = runtimeOptions.eventBus ?? createHostEventBus();
  let backgroundTaskRunner: BackgroundTaskRunner | undefined;

  const createWorkerAgentConfig = () =>
    createMainAgentConfig({
      ...agentOptions,
      customToolNames: [
        LIST_CONVERSATIONS_TOOL_NAME,
        LIST_SEGMENTS_TOOL_NAME,
        SEARCH_HISTORY_TOOL_NAME,
        READ_HISTORY_WINDOW_TOOL_NAME,
      ],
      customToolsFactory: () =>
        createHistoryToolSpecs({
          store: conversationStore,
          skyHome,
        }),
    });

  const conversationService = createConversationService({
    store: conversationStore,
    conversationManager,
    eventBus,
    runtimeController,
    skyHome,
    workspace: settings.workspace,
    backendName: createSession.backend,
    onBeforeSegmentRollover,
    getTaskRunner: () => backgroundTaskRunner,
    agentConfigFactory: ({
      conversationId: turnConversationId,
      getActiveTurnId,
      saveTurnAttachment,
    }) => {
      const conversationModel = conversationStore.get(turnConversationId)?.model;
      return createMainAgentConfig({
        ...agentOptions,
        ...(conversationModel ? { model: conversationModel } : {}),
        customToolNames: [
          ATTACH_FILES_TOOL_NAME,
          SCHEDULE_REMINDER_TOOL_NAME,
          LIST_SCHEDULED_TOOL_NAME,
          CANCEL_SCHEDULED_TOOL_NAME,
          LIST_CONVERSATIONS_TOOL_NAME,
          LIST_SEGMENTS_TOOL_NAME,
          SEARCH_HISTORY_TOOL_NAME,
          READ_HISTORY_WINDOW_TOOL_NAME,
          SPAWN_TASK_TOOL_NAME,
          LIST_TASKS_TOOL_NAME,
        ],
        customToolsFactory: ({ conversationId }) => [
          createAttachFilesToolSpec({
            conversationId,
            saveAttachment: (input) =>
              saveTurnAttachment({
                filename: input.filename,
                mimeType: input.mimeType,
                data: input.data,
              }),
          }),
          ...createScheduledToolSpecs({
            store: scheduledJobStore,
            channelId: 'app',
          }),
          ...createHistoryToolSpecs({
            store: conversationStore,
            skyHome,
            getCurrentTurnId: getActiveTurnId,
          }),
          ...createBackgroundTaskToolSpecs({
            getTaskRunner: () => backgroundTaskRunner,
            sourceConversationId: conversationId,
            skyHome,
          }),
        ],
      });
    },
  });

  backgroundTaskRunner = createBackgroundTaskRunner({
    createSession,
    defaultCwd: settings.workspace,
    workspace: settings.workspace,
    skyHome,
    conversationService,
    eventBus,
    runtimeController,
    agentConfigFactory: createWorkerAgentConfig,
  });

  const dispatcher = createNativeScheduledDispatcher({
    conversationService,
    scheduledJobStore,
    agent: mainAgent,
    workspace: settings.workspace,
    runIsolatedWorker: createIsolatedProactiveWorker({
      createSession,
      defaultCwd: settings.workspace,
      agent: createWorkerAgentConfig,
    }),
  });
  scheduledJobScheduler = createScheduledJobScheduler({
    store: scheduledJobStore,
    dispatcher,
    runtimeController,
    ...runtimeOptions.scheduler,
  });
  await scheduledJobScheduler.start();

  let closePromise: Promise<void> | undefined;
  return {
    admin: createRuntimeAdmin(conversationManager, scheduledJobStore),
    conversationService,
    conversationStore,
    segmentSteward: conversationService.segmentSteward,
    backgroundTaskRunner,
    eventBus,
    createConversation(options) {
      return conversationManager.create(options);
    },
    getConversation(id) {
      return conversationManager.get(id);
    },
    async runTurn(conversationId, text, options) {
      const lease = runtimeController.lease('agent_turn');
      if (!lease) return { kind: 'interrupted' };
      try {
        return await conversationManager.runTurn(conversationId, mainAgent, text, options);
      } finally {
        lease.release();
      }
    },
    close() {
      closePromise ??= (async () => {
        const schedulerStopped = scheduledJobScheduler?.stop();
        try {
          await backgroundTaskRunner?.closeAll();
          await conversationManager.closeAll();
          await schedulerStopped;
          if (ownsSessionFactory) {
            await createSession.close?.();
          }
        } finally {
          conversationStore.close();
          if (!sharedScheduledJobStore) scheduledJobStore.close();
        }
      })();
      return closePromise;
    },
  };
}
