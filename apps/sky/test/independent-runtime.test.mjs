import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentSdk } from './helpers/agent-sdk.mjs';
import { createConfiguration } from '../dist/configuration.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';
import { startSkyd } from './helpers/start-skyd.mjs';
import { getConfiguration, getDaemonStatus } from '../dist/skyd/control-uds.js';

async function waitFor(socketFile, predicate) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const status = await getDaemonStatus(socketFile);
    if (predicate(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('Daemon did not reach the expected state.');
}

test('a standalone daemon accepts internal conversations and persists sessions', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-independent-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  const configuration = createConfiguration(skyHome, { env: {} });
  configuration.patch(0, { agentBackend: 'claude-agent-sdk', model: 'anthropic/test' });
  configuration.setSecret('claudeAgentSdk.oauthToken', 'test-oauth');
  const daemon = await startSkyd({
    skyHome,
    configurationEnv: {},
    runtimeDependencies: { createSession: createAgentSdk() },
  });
  try {
    const status = await waitFor(skyHome.socketFile, ({ runtime }) => runtime.state !== 'starting');
    assert.equal(status.runtime.state, 'ready');
    assert.equal((await getConfiguration(skyHome.socketFile)).complete, true);
    const conversationId = daemon.createConversation();
    assert.deepEqual(daemon.getConversation(conversationId)?.links, []);
    assert.equal((await daemon.runTurn('never-created', 'hello')).kind, 'error');
    const first = await daemon.runTurn(conversationId, 'hello');
    assert.equal(first.kind, 'ok');
    assert.equal(first.text, '1:');
    const second = await daemon.runTurn(conversationId, 'continue');
    assert.equal(second.text, '2:');
    assert.equal(second.handle.sessionId, first.handle.sessionId);
    const sessions = await daemon.control.execute({ type: 'sessions.list' });
    assert.equal(sessions.sessions[0].backendSessionId, first.handle.sessionId);
    assert.equal(sessions.sessions[0].conversationId, conversationId);
    assert.equal(sessions.sessions[0].threadKey, null);
  } finally {
    await daemon.close();
    assert.equal((await daemon.runTurn('local', 'after close')).kind, 'interrupted');
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('draining refuses new turns while allowing an active internal turn to finish', { timeout: 3000 }, async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-drain-independent-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  const configuration = createConfiguration(skyHome, { env: {} });
  configuration.patch(0, { agentBackend: 'claude-agent-sdk', model: 'anthropic/test' });
  configuration.setSecret('claudeAgentSdk.oauthToken', 'test-oauth');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const promptStarted = new Promise((resolve) => { started = resolve; });
  const daemon = await startSkyd({
    skyHome,
    configurationEnv: {},
    runtimeDependencies: { createSession: createAgentSdk({ beforePrompt: async () => { started(); await gate; } }) },
  });
  try {
    await waitFor(skyHome.socketFile, ({ runtime }) => runtime.state === 'ready');
    const turn = daemon.runTurn(daemon.createConversation(), 'finish before stop');
    await promptStarted;
    const closing = daemon.close();
    const draining = await getDaemonStatus(skyHome.socketFile);
    assert.equal(draining.runtime.state, 'draining');
    assert.equal(draining.activeWorkCount, 1);
    assert.equal((await daemon.runTurn('another', 'refused')).kind, 'interrupted');
    release();
    assert.equal((await turn).kind, 'ok');
    await closing;
  } finally {
    release();
    await daemon.close();
    await rm(rootDir, { recursive: true, force: true });
  }
});
