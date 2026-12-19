import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostEventBus } from '../../dist/conversation/events.js';
import { createConversationManager } from '../../dist/conversation/manager.js';
import { createConversationService } from '../../dist/conversation/service.js';
import { openConversationStore } from '../../dist/conversation/store.js';
import { createNativeScheduledDispatcher } from '../../dist/scheduler/native-dispatcher.js';
import { createSkyHome, prepareSkyHome } from '../../dist/sky-home.js';

export function createSchedulerConversationManager({ finalText, error, store = openConversationStore(':memory:') } = {}) {
  const prompts = [];
  const sessions = [];
  const createSession = Object.assign(
    async (config) => {
      sessions.push(config);
      let listener;
      return {
        sessionId: 'scheduled-session',
        async prompt(text) {
          prompts.push(text);
          const failure = typeof error === 'function' ? error(prompts.length) : error;
          if (failure) {
            throw failure;
          }
          listener?.({ type: 'assistant_message', text: finalText });
          listener?.({ type: 'turn_end', text: finalText });
        },
        async abort() {},
        dispose() {},
        subscribe(nextListener) {
          listener = nextListener;
          return () => {
            listener = undefined;
          };
        },
      };
    },
    { backend: 'pi' },
  );

  return {
    manager: createConversationManager({ defaultCwd: '/tmp', createSession, store }),
    prompts,
    sessions,
    store,
  };
}

export function createNativeSchedulerHarness({
  finalText = 'ok',
  error,
  scheduledJobStore,
  agent = { name: 'main', systemPrompt: 'system' },
} = {}) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'sky-native-scheduler-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  const store = openConversationStore(skyHome);
  const { manager, prompts, sessions } = createSchedulerConversationManager({
    finalText,
    error,
    store,
  });
  const eventBus = createHostEventBus();
  const events = [];
  const unsubscribe = eventBus.subscribe((event) => events.push(event));
  const conversationService = createConversationService({
    store,
    conversationManager: manager,
    eventBus,
    skyHome,
    agentConfigFactory: () => agent,
  });
  const dispatcher = createNativeScheduledDispatcher({
    conversationService,
    scheduledJobStore,
    agent,
  });

  return {
    dispatcher,
    conversationService,
    manager,
    store,
    eventBus,
    events,
    prompts,
    sessions,
    async close() {
      unsubscribe();
      await manager.closeAll();
      store.close();
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
