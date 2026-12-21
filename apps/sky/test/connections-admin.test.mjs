import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startSkyd } from './helpers/start-skyd.mjs';
import { deleteSecret, getConfiguration, putSecret } from '../dist/skyd/control-uds.js';

test('agent connection flow keeps secrets write-only and normalizes Claude Agent SDK checks', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-connections-agent-'));
  const skyRoot = path.join(homeDir, '.sky');
  const workspace = path.join(skyRoot, 'workspace');
  const secrets = {
    claude: 'claude-good-secret-6666',
    invalidClaude: 'claude-invalid-secret-7777',
    timeoutClaude: 'claude-timeout-secret-8888',
  };
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(skyRoot, 'settings.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      agentBackend: 'claude-agent-sdk',
      model: 'anthropic/claude-test',
      effort: 'high',
      workspace,
    })}\n`,
    { mode: 0o600 },
  );

  const daemon = await startSkyd({
    homeDir,
    configurationEnv: {},
    connections: {
      timeoutMs: 20,
      now: () => new Date('2026-08-03T01:02:03.000Z'),
      claudeQuery: ({ options }) => ({
        accountInfo: async () => {
          const token = options.env.CLAUDE_CODE_OAUTH_TOKEN;
          if (token === secrets.invalidClaude) throw new Error('authentication failed');
          if (token === secrets.timeoutClaude) {
            return new Promise((_resolve, reject) => {
              options.abortController.signal.addEventListener(
                'abort',
                () => reject(new DOMException('Timed out', 'AbortError')),
                { once: true },
              );
            });
          }
          return {
            email: 'sky@example.com',
            organization: 'Sky',
            subscriptionType: 'max',
            tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN',
            apiProvider: 'firstParty',
          };
        },
        close() {},
      }),
    },
  });

  try {
    const check = async () =>
      (await daemon.control.execute({ type: 'connections.check', target: 'agent' })).checks.agent;

    const initial = await getConfiguration(daemon.paths.socketFile);
    assert.equal(initial.secrets['claudeAgentSdk.oauthToken'].configured, false);
    assert.equal(initial.restartRequired, false);
    assert.equal((await check()).status, 'not_configured');

    const registered = await putSecret(
      daemon.paths.socketFile,
      'claudeAgentSdk.oauthToken',
      secrets.claude,
    );
    assert.equal(registered.complete, true);
    assert.equal(registered.restartRequired, true);
    assert.deepEqual(Object.keys(registered.secrets['claudeAgentSdk.oauthToken']).toSorted(), [
      'configured',
      'displayHint',
      'source',
      'updatedAt',
    ]);
    assert.equal(JSON.stringify(registered).includes(secrets.claude), false);

    const claudeSuccess = await check();
    assert.equal(claudeSuccess.status, 'ok');
    assert.equal(claudeSuccess.details.account.email, 'sky@example.com');

    await putSecret(daemon.paths.socketFile, 'claudeAgentSdk.oauthToken', secrets.invalidClaude);
    const invalidated = await daemon.control.execute({ type: 'connections.get' });
    assert.equal(invalidated.checks.agent, null);
    assert.equal((await check()).status, 'invalid_credential');

    await putSecret(daemon.paths.socketFile, 'claudeAgentSdk.oauthToken', secrets.timeoutClaude);
    assert.equal((await check()).status, 'timeout');

    const deleted = await deleteSecret(daemon.paths.socketFile, 'claudeAgentSdk.oauthToken');
    assert.equal(deleted.secrets['claudeAgentSdk.oauthToken'].configured, false);
    assert.equal((await check()).status, 'not_configured');

    const logs = await readFile(daemon.paths.logFile, 'utf8');
    assert.match(logs, /"scope":"claude-query"/);
    assert.match(logs, /connection_check/);
    assert.match(logs, /query_created/);
    assert.match(logs, /query_completed/);
    for (const value of Object.values(secrets)) {
      assert.equal(logs.includes(value), false, `sensitive value escaped: ${value}`);
    }
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('environment Claude token stays effective after stored replacement and deletion', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-connections-environment-'));
  const skyRoot = path.join(homeDir, '.sky');
  const workspace = path.join(skyRoot, 'workspace');
  const environmentToken = 'environment-claude-secret';
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(skyRoot, 'settings.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      agentBackend: 'claude-agent-sdk',
      model: 'anthropic/claude-test',
      workspace,
    })}\n`,
    { mode: 0o600 },
  );
  const daemon = await startSkyd({
    homeDir,
    configurationEnv: { CLAUDE_CODE_OAUTH_TOKEN: environmentToken },
    connections: {
      claudeAccountInfo: async ({ token }) => {
        assert.equal(token, environmentToken);
        return { email: 'environment@example.com', apiProvider: 'firstParty' };
      },
    },
  });
  try {
    const replaced = (
      await putSecret(daemon.paths.socketFile, 'claudeAgentSdk.oauthToken', 'stored-claude-secret')
    ).secrets['claudeAgentSdk.oauthToken'];
    assert.deepEqual(replaced, {
      configured: true,
      source: 'environment',
      updatedAt: null,
      displayHint: null,
    });

    const checked = await daemon.control.execute({ type: 'connections.check', target: 'agent' });
    assert.equal(checked.checks.agent.status, 'ok');

    const deleted = (
      await deleteSecret(daemon.paths.socketFile, 'claudeAgentSdk.oauthToken')
    ).secrets['claudeAgentSdk.oauthToken'];
    assert.deepEqual(deleted, replaced);
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('agent connection check normalizes agy-acp backend probe results', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-connections-agy-'));
  const skyRoot = path.join(homeDir, '.sky');
  const workspace = path.join(skyRoot, 'workspace');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(skyRoot, 'settings.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      agentBackend: 'agy-acp',
      model: 'antigravity/gemini-4-neon',
      effort: 'high',
      workspace,
    })}\n`,
    { mode: 0o600 },
  );

  let nextResult = {
    status: 'ok',
    summary: 'Antigravity ACP authentication, model, and effort are compatible.',
    provider: 'antigravity',
    model: 'antigravity/gemini-4-neon',
    effort: 'high',
    credentialSource: 'oauth-personal',
  };
  let observedSkyHome;

  const daemon = await startSkyd({
    homeDir,
    configurationEnv: {},
    startRuntime: async () => ({ close: async () => {} }),
    connections: {
      now: () => new Date('2026-08-03T01:02:03.000Z'),
      agyInspect: async (input) => {
        observedSkyHome = input.skyHome;
        return nextResult;
      },
    },
  });

  try {
    const check = async () =>
      (await daemon.control.execute({ type: 'connections.check', target: 'agent' })).checks.agent;

    const okResult = await check();
    assert.equal(okResult.status, 'ok');
    assert.equal(observedSkyHome?.agyDir, path.join(skyRoot, 'agy'));
    assert.deepEqual(okResult.details.backend, {
      name: 'agy-acp',
      provider: 'antigravity',
      model: 'antigravity/gemini-4-neon',
      effort: 'high',
      credentialSource: 'oauth-personal',
    });

    nextResult = {
      status: 'invalid_credential',
      summary: 'Antigravity ACP authentication failed.',
      provider: 'antigravity',
      model: 'antigravity/gemini-4-neon',
      effort: 'high',
      credentialSource: null,
    };
    assert.equal((await check()).status, 'invalid_credential');

    nextResult = {
      status: 'model_not_found',
      summary: 'The selected model is not available in Antigravity ACP.',
      provider: 'antigravity',
      model: 'antigravity/gemini-4-neon',
      effort: 'high',
      credentialSource: 'oauth-personal',
    };
    assert.equal((await check()).status, 'model_not_found');

    nextResult = {
      status: 'effort_unsupported',
      summary: 'The selected Antigravity ACP model does not support the configured effort level.',
      provider: 'antigravity',
      model: 'antigravity/gemini-4-neon',
      effort: 'high',
      credentialSource: 'oauth-personal',
    };
    assert.equal((await check()).status, 'effort_unsupported');
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});
