import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentSdk } from './helpers/agent-sdk.mjs';
import { createConfiguration } from '../dist/configuration.js';
import { openConversationStore } from '../dist/conversation/store.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { startSkyd } from './helpers/start-skyd.mjs';
import { getDaemonStatus } from '../dist/skyd/control-uds.js';

async function eventually(assertion) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (attempt === 200) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

function reminder(id, nextRunAt, overrides = {}) {
  return {
    id,
    title: id,
    kind: 'once',
    nextRunAt,
    timezone: 'Asia/Seoul',
    targetChannel: 'app',
    threadStrategy: 'new-root',
    deliveryMode: 'agent',
    prompt: id,
    createdAt: nextRunAt - 1000,
    ...overrides,
  };
}

test('a daemon fails interrupted reminders, runs overdue one-shot reminders, and skips missed cron occurrences', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-scheduler-recovery-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  const configuration = createConfiguration(skyHome, { env: {} });
  configuration.patch(0, { agentBackend: 'claude-agent-sdk', model: 'anthropic/test' });
  configuration.setSecret('claudeAgentSdk.oauthToken', 'test-oauth');
  const store = openScheduledJobStore(skyHome);
  let now = Date.parse('2026-09-09T00:10:00Z');
  store.create(reminder('interrupted', now - 3_600_001));
  store.claim('interrupted', now - 3_600_001);
  store.create(reminder('once', now - 60_000));
  store.create(reminder('cron', now - 60_000, { kind: 'cron', cronExpr: '* * * * *' }));
  let tick;
  const prompts = [];
  const options = {
    skyHome,
    configurationEnv: {},
    runtimeDependencies: {
      createSession: createAgentSdk({ prompts }),
      scheduler: {
        now: () => now,
        setInterval: (callback) => {
          tick = callback;
          return 1;
        },
        clearInterval() {},
      },
    },
  };
  const daemon = await startSkyd(options);
  try {
    await eventually(async () =>
      assert.equal((await getDaemonStatus(skyHome.socketFile)).runtime.state, 'ready'),
    );
    tick();
    await eventually(() => assert.equal(store.get('once').status, 'done'));
    assert.equal(store.get('interrupted').status, 'failed');
    assert.match(store.get('interrupted').lastError, /not retried/);
    assert.equal(store.get('interrupted').runCount, 1);
    assert.equal(store.get('once').runCount, 1);
    assert.equal(store.get('cron').runCount, 0);
    assert.equal(store.get('cron').nextRunAt, Date.parse('2026-09-09T00:11:00Z'));

    const onceRun = store.listRuns('once')[0];
    const conversationStore = openConversationStore(skyHome);
    try {
      const conversation = conversationStore.get(onceRun.conversationId);
      assert.equal(conversation?.source, 'scheduled');
      const messages = conversationStore.listMessages(onceRun.conversationId).messages;
      assert.equal(messages.some((message) => message.role === 'assistant'), true);
    } finally {
      conversationStore.close();
    }

    now = Date.parse('2026-09-09T00:11:00Z');
    tick();
    await eventually(() => assert.equal(store.get('cron').runCount, 1));
    await eventually(() => assert.equal(store.get('cron').status, 'pending'));
    assert.equal(prompts.length, 2);
  } finally {
    await daemon.close();
    store.close();
    await rm(rootDir, { recursive: true, force: true });
  }
});
