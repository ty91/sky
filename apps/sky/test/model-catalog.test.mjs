import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { listAgyAcpModels } from '../dist/agents/backend/agy-acp.js';
import { createConfiguration } from '../dist/configuration.js';
import { createModelCatalog } from '../dist/model-catalog.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';
import {
  deleteSecret,
  getModels,
  putSecret,
  ControlRequestError,
} from '../dist/skyd/control-uds.js';
import { startSkyd } from './helpers/start-skyd.mjs';

function createFakeChildProcess(onStdinLine) {
  const child = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exitCode = null;
  let signalCode = null;
  let buffer = '';

  stdin.setEncoding('utf8');
  stdin.on('data', (chunk) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) {
        onStdinLine(JSON.parse(line), child);
      }
      newlineIndex = buffer.indexOf('\n');
    }
  });

  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  Object.defineProperty(child, 'exitCode', { get: () => exitCode });
  Object.defineProperty(child, 'signalCode', { get: () => signalCode });
  child.kill = (signal = 'SIGTERM') => {
    if (exitCode !== null || signalCode !== null) {
      return true;
    }
    signalCode = signal;
    child.emit('exit', null, signal);
    return true;
  };
  child.sendJson = (payload) => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };
  return child;
}

async function prepareTestConfiguration(homeDir, settings = {}, secrets = undefined) {
  const skyHome = createSkyHome({ homeDir });
  prepareSkyHome(skyHome);
  const workspace = path.join(skyHome.rootDir, 'workspace');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(
    skyHome.settingsFile,
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      agentBackend: 'claude-agent-sdk',
      model: 'anthropic/claude-opus-4-7',
      effort: 'high',
      workspace,
      ...settings,
    })}\n`,
    { mode: 0o600 },
  );
  if (secrets) {
    await writeFile(
      skyHome.secretsFile,
      `${JSON.stringify({ schemaVersion: 1, secrets })}\n`,
      { mode: 0o600 },
    );
  }
  const configuration = createConfiguration(skyHome, { env: {} });
  return { skyHome, workspace, configuration };
}

test('listAgyAcpModels prefixes antigravity/ and infers supportedEfforts from availableModels and thought_level', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-agy-models-'));
  const workspace = path.join(rootDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  const skyHome = createSkyHome({ rootDir: path.join(rootDir, '.sky') });

  const requests = [];
  let spawnArgs = [];
  let killed = false;

  try {
    const models = await listAgyAcpModels({
      skyHome,
      cwd: workspace,
      deps: {
        resolveExecutable: () => '/usr/local/bin/agy',
        spawn: (_command, args) => {
          spawnArgs = [...args];
          const child = createFakeChildProcess((message) => {
            requests.push(message);
            if (message.method === 'initialize') {
              child.sendJson({
                jsonrpc: '2.0',
                id: message.id,
                result: { protocolVersion: 1 },
              });
              return;
            }
            if (message.method === 'authenticate') {
              child.sendJson({
                jsonrpc: '2.0',
                id: message.id,
                result: {},
              });
              return;
            }
            if (message.method === 'session/new') {
              child.sendJson({
                jsonrpc: '2.0',
                id: message.id,
                result: {
                  sessionId: 'agy-catalog-1',
                  models: {
                    currentModelId: 'gemini-3-pro',
                    availableModels: [
                      { modelId: 'gemini-4-neon-medium', name: 'Neon Medium' },
                      { modelId: 'gemini-4-neon-high', name: 'Neon High' },
                      { modelId: 'gemini-4-neon-xhigh', name: 'Neon XHigh' },
                      { modelId: 'gemini-4-carbon-medium', name: 'Carbon Medium' },
                      { modelId: 'gemini-4-carbon-high', name: 'Carbon High' },
                      { modelId: 'gemini-3-pro', name: 'Gemini 3 Pro' },
                      { modelId: 'gemini-3-flash', name: 'Gemini 3 Flash' },
                    ],
                  },
                  configOptions: [
                    {
                      id: 'model',
                      category: 'model',
                      type: 'select',
                      currentValue: 'gemini-3-pro',
                      options: [
                        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
                        { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
                        { value: 'gemini-3-flash', name: '' },
                      ],
                    },
                    {
                      id: 'thought_level',
                      category: 'thought_level',
                      type: 'select',
                      currentValue: 'high',
                      options: [
                        { value: 'low', name: 'Low' },
                        { value: 'medium', name: 'Medium' },
                        { value: 'high', name: 'High' },
                      ],
                    },
                  ],
                },
              });
            }
          });
          const originalKill = child.kill;
          child.kill = (signal) => {
            killed = true;
            return originalKill(signal);
          };
          return child;
        },
      },
    });

    assert.deepEqual(models, [
      {
        id: 'antigravity/gemini-4-neon',
        name: 'Gemini 4 Neon',
        supportedEfforts: ['medium', 'high', 'xhigh'],
      },
      {
        id: 'antigravity/gemini-4-carbon',
        name: 'Gemini 4 Carbon',
        supportedEfforts: ['medium', 'high'],
      },
      {
        id: 'antigravity/gemini-3-pro',
        name: 'Gemini 3 Pro',
        supportedEfforts: ['medium', 'high'],
      },
      {
        id: 'antigravity/gemini-3-flash',
        name: 'gemini-3-flash',
        supportedEfforts: [],
      },
    ]);

    assert.equal(killed, true);
    assert.deepEqual(
      requests.map((entry) => entry.method),
      ['initialize', 'authenticate', 'session/new'],
    );
    assert.deepEqual(requests[1].params, { methodId: 'oauth-personal' });
    assert.deepEqual(requests[2].params, {
      cwd: workspace,
      mcpServers: [],
      _meta: {
        antigravity: {
          systemPrompt: { append: '' },
        },
      },
    });

    const agentIndex = spawnArgs.indexOf('--agent');
    assert.ok(agentIndex >= 0);
    const profileName = spawnArgs[agentIndex + 1];
    const profilePath = path.join(skyHome.agyDir, 'config', 'agents', `${profileName}.md`);
    const profileContent = await readFile(profilePath, 'utf8');
    assert.match(profileContent, /tools: \[\]/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('listAgyAcpModels falls back to models.availableModels when configOptions has no model option', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-agy-models-fallback-'));
  const workspace = path.join(rootDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  const skyHome = createSkyHome({ rootDir: path.join(rootDir, '.sky') });

  try {
    const models = await listAgyAcpModels({
      skyHome,
      cwd: workspace,
      deps: {
        resolveExecutable: () => '/usr/local/bin/agy',
        spawn: () => {
          const child = createFakeChildProcess((message) => {
            if (message.method === 'initialize') {
              child.sendJson({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } });
            } else if (message.method === 'authenticate') {
              child.sendJson({ jsonrpc: '2.0', id: message.id, result: {} });
            } else if (message.method === 'session/new') {
              child.sendJson({
                jsonrpc: '2.0',
                id: message.id,
                result: {
                  sessionId: 'agy-catalog-2',
                  models: {
                    currentModelId: 'gemini-4-neon',
                    availableModels: [
                      { modelId: 'gemini-4-neon', name: 'Neon' },
                      { modelId: 'gemini-4-neon', name: 'Duplicate Neon' },
                      { modelId: 'claude-opus-5-5' },
                    ],
                  },
                },
              });
            }
          });
          return child;
        },
      },
    });

    assert.deepEqual(models, [
      { id: 'antigravity/gemini-4-neon', name: 'Neon' },
      { id: 'antigravity/claude-opus-5-5', name: 'claude-opus-5-5' },
    ]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('createModelCatalog caches, deduplicates in-flight requests, supports refresh and invalidate, and falls back on errors', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-catalog-cache-'));
  try {
    const { configuration, skyHome } = await prepareTestConfiguration(homeDir, {
      agentBackend: 'agy-acp',
      model: 'antigravity/gemini-4-neon',
    });

    let currentMs = Date.parse('2026-08-03T10:00:00.000Z');
    let agyCalls = 0;
    let markFirstFetchStarted;
    const firstFetchStarted = new Promise((resolve) => {
      markFirstFetchStarted = resolve;
    });
    let releaseFirstFetch;
    const firstFetchReleased = new Promise((resolve) => {
      releaseFirstFetch = resolve;
    });
    let shouldFailAgy = false;

    const catalog = createModelCatalog(configuration, {
      skyHome,
      homeDir,
      cacheTtlMs: 60_000,
      now: () => new Date(currentMs),
      listAgyModels: async () => {
        agyCalls += 1;
        const callIndex = agyCalls;
        if (callIndex === 1) {
          markFirstFetchStarted();
          await firstFetchReleased;
        }
        if (shouldFailAgy) {
          throw new Error('agy unavailable');
        }
        return [
          {
            id: `antigravity/model-v${callIndex}`,
            name: `Model v${callIndex}`,
            supportedEfforts: ['medium', 'high'],
          },
        ];
      },
    });

    const firstPromise = catalog.list();
    const secondPromise = catalog.list({ backend: 'agy-acp' });
    await firstFetchStarted;
    releaseFirstFetch();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    assert.equal(agyCalls, 1);
    assert.equal(first.backend, 'agy-acp');
    assert.equal(first.source, 'live');
    assert.equal(first.fetchedAt, '2026-08-03T10:00:00.000Z');
    assert.deepEqual(first.models, second.models);
    assert.equal(first.models[0].id, 'antigravity/model-v1');

    first.models[0].name = 'mutated';
    const cached = await catalog.list({ backend: 'agy-acp' });
    assert.equal(agyCalls, 1);
    assert.equal(cached.models[0].name, 'Model v1');

    currentMs += 10_000;
    const refreshed = await catalog.list({ backend: 'agy-acp', refresh: true });
    assert.equal(agyCalls, 2);
    assert.equal(refreshed.models[0].id, 'antigravity/model-v2');
    assert.equal(refreshed.fetchedAt, '2026-08-03T10:00:10.000Z');

    catalog.invalidate('agy-acp');
    currentMs += 5_000;
    const afterInvalidate = await catalog.list({ backend: 'agy-acp' });
    assert.equal(agyCalls, 3);
    assert.equal(afterInvalidate.models[0].id, 'antigravity/model-v3');

    currentMs += 60_001;
    shouldFailAgy = true;
    const fallback = await catalog.list({ backend: 'agy-acp' });
    assert.equal(agyCalls, 4);
    assert.equal(fallback.source, 'fallback');
    assert.equal(fallback.backend, 'agy-acp');
    assert.deepEqual(
      fallback.models.map((entry) => entry.id),
      [
        'antigravity/gemini-4-neon',
        'antigravity/gemini-4-carbon',
        'antigravity/gemini-helium',
        'antigravity/claude-opus-5-5',
        'antigravity/claude-sonnet-5-5',
      ],
    );
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('createModelCatalog maps live Claude Agent SDK models and falls back when token is missing or times out', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-catalog-claude-'));
  try {
    const { configuration, skyHome } = await prepareTestConfiguration(homeDir);

    let closedCount = 0;
    let shouldHang = false;
    const catalog = createModelCatalog(configuration, {
      skyHome,
      homeDir,
      claudeTimeoutMs: 30,
      claudeQuery: ({ options }) => ({
        supportedModels: async () => {
          assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-live-token');
          assert.equal(options.persistSession, false);
          if (shouldHang) {
            return new Promise(() => {});
          }
          return [
            {
              value: 'opus',
              resolvedModel: 'claude-opus-5-5',
              displayName: 'Claude Opus 5.5',
              description: 'Opus',
              supportsEffort: true,
              supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            },
            {
              value: 'opus-dup',
              resolvedModel: 'claude-opus-5-5',
              displayName: 'Duplicate Opus',
              description: 'Dup',
              supportedEffortLevels: ['medium'],
            },
            {
              value: 'claude-haiku-4-5',
              displayName: 'Claude Haiku 4.5',
              description: 'Haiku',
              supportsEffort: false,
            },
            {
              value: 'claude-sonnet-4-5',
              displayName: 'Claude Sonnet 4.5',
              description: 'Sonnet',
            },
          ];
        },
        close() {
          closedCount += 1;
        },
      }),
    });

    const missingToken = await catalog.list({ backend: 'claude-agent-sdk' });
    assert.equal(missingToken.source, 'fallback');
    assert.equal(missingToken.backend, 'claude-agent-sdk');
    assert.deepEqual(
      missingToken.models.map((entry) => entry.id),
      [
        'anthropic/claude-opus-5-5',
        'anthropic/claude-sonnet-5-5',
        'anthropic/claude-opus-4-7',
        'anthropic/claude-sonnet-4-5',
      ],
    );

    configuration.setSecret('claudeAgentSdk.oauthToken', 'sk-ant-oat01-live-token');
    catalog.invalidate('claude-agent-sdk');

    const live = await catalog.list({ backend: 'claude-agent-sdk' });
    assert.equal(live.source, 'live');
    assert.equal(closedCount, 1);
    assert.deepEqual(live.models, [
      {
        id: 'anthropic/claude-opus-5-5',
        name: 'Claude Opus 5.5',
        supportedEfforts: ['medium', 'high', 'xhigh'],
      },
      {
        id: 'anthropic/claude-haiku-4-5',
        name: 'Claude Haiku 4.5',
        supportedEfforts: [],
      },
      {
        id: 'anthropic/claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
      },
    ]);

    shouldHang = true;
    const timedOut = await catalog.list({ backend: 'claude-agent-sdk', refresh: true });
    assert.equal(timedOut.source, 'fallback');
    assert.equal(closedCount, 2);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('createModelCatalog lists live Pi models read-only without creating auth.json', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-catalog-pi-'));
  try {
    const { configuration, skyHome } = await prepareTestConfiguration(homeDir, {
      agentBackend: 'pi',
      model: 'openai/gpt-5',
    });

    const agentDir = path.join(homeDir, '.pi', 'agent');
    await mkdir(agentDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(agentDir, 'auth.json'),
      JSON.stringify({
        'custom-local': { type: 'api_key', key: 'local-key' },
      }),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          'custom-local': {
            baseUrl: 'http://127.0.0.1:9999/v1',
            api: 'openai-completions',
            apiKey: 'local-key',
            models: [
              { id: 'reasoner-1', name: 'Reasoner One', reasoning: true },
              { id: 'fast-1', name: 'Fast One', reasoning: false },
            ],
          },
        },
      }),
      { mode: 0o600 },
    );

    const catalog = createModelCatalog(configuration, { skyHome, homeDir });
    const result = await catalog.list({ backend: 'pi' });
    assert.equal(result.source, 'live');
    assert.equal(result.backend, 'pi');

    const reasoner = result.models.find((entry) => entry.id === 'custom-local/reasoner-1');
    const fast = result.models.find((entry) => entry.id === 'custom-local/fast-1');
    assert.deepEqual(reasoner, {
      id: 'custom-local/reasoner-1',
      name: 'Reasoner One',
      supportedEfforts: ['medium', 'high', 'xhigh'],
    });
    assert.deepEqual(fast, {
      id: 'custom-local/fast-1',
      name: 'Fast One',
      supportedEfforts: [],
    });
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('UDS /models endpoint returns catalog, respects refresh, validates backend, and invalidates on secret changes', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-uds-models-'));
  await prepareTestConfiguration(homeDir, {
    agentBackend: 'claude-agent-sdk',
    model: 'anthropic/claude-opus-4-7',
  });

  let claudeFetches = 0;
  const daemon = await startSkyd({
    homeDir,
    configurationEnv: {},
    modelCatalog: {
      listClaudeModels: async ({ token }) => {
        claudeFetches += 1;
        return [
          {
            id: `anthropic/claude-live-${claudeFetches}`,
            name: `Live ${token.slice(-4)}`,
            supportedEfforts: ['medium', 'high'],
          },
        ];
      },
      listPiModels: async () => [
        {
          id: 'openai/gpt-5',
          name: 'GPT-5 Live',
          supportedEfforts: ['medium', 'high', 'xhigh'],
        },
      ],
    },
  });

  try {
    const initial = await getModels(daemon.paths.socketFile);
    assert.equal(initial.backend, 'claude-agent-sdk');
    assert.equal(initial.source, 'fallback');
    assert.equal(claudeFetches, 0);

    await putSecret(
      daemon.paths.socketFile,
      'claudeAgentSdk.oauthToken',
      'sk-ant-oat01-token-1111',
    );
    const afterSecret = await getModels(daemon.paths.socketFile);
    assert.equal(afterSecret.source, 'live');
    assert.equal(afterSecret.models[0].id, 'anthropic/claude-live-1');
    assert.equal(claudeFetches, 1);

    const refreshed = await getModels(daemon.paths.socketFile, { refresh: true });
    assert.equal(refreshed.models[0].id, 'anthropic/claude-live-2');
    assert.equal(claudeFetches, 2);

    const piModels = await getModels(daemon.paths.socketFile, { backend: 'pi' });
    assert.equal(piModels.backend, 'pi');
    assert.equal(piModels.source, 'live');
    assert.equal(piModels.models[0].id, 'openai/gpt-5');

    await deleteSecret(daemon.paths.socketFile, 'claudeAgentSdk.oauthToken');
    const afterDelete = await getModels(daemon.paths.socketFile);
    assert.equal(afterDelete.source, 'fallback');

    await assert.rejects(
      () => getModels(daemon.paths.socketFile, { backend: 'unknown-backend' }),
      (error) =>
        error instanceof ControlRequestError &&
        error.statusCode === 400 &&
        error.code === 'invalid_value',
    );
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});
