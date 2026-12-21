import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { z } from 'zod';
import { spawnAcpClient } from '../dist/agents/backend/acp/client.js';
import {
  createAgyAcpSessionFactory,
  inspectAgyAcpBackend,
  resolveAgyModel,
  writeAgyProfile,
} from '../dist/agents/backend/agy-acp.js';
import { resolveAgyExecutable, sanitizeAgyEnv } from '../dist/agents/backend/agy-executable.js';
import {
  createAgyWorkspaceSearchToolSpecs,
  startSkyMcpHttpServer,
} from '../dist/agents/backend/sky-mcp-http.js';
import { createSkyHome } from '../dist/sky-home.js';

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
  child.exitWith = (code) => {
    if (exitCode !== null || signalCode !== null) {
      return;
    }
    exitCode = code;
    child.emit('exit', code, null);
  };
  child.sendJson = (payload) => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };
  return child;
}

async function postJson(url, headers, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : undefined,
  };
}

test('resolveAgyExecutable checks SKY_AGY_EXECUTABLE, PATH, and standard fallback directories', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'sky-agy-exec-'));
  try {
    const overrideBin = path.join(tempDir, 'override-agy');
    const pathBinDir = path.join(tempDir, 'path-bin');
    const pathBin = path.join(pathBinDir, 'agy');
    const localBinDir = path.join(tempDir, '.local', 'bin');
    const localBin = path.join(localBinDir, 'agy');
    const nonExecBin = path.join(tempDir, 'non-exec');

    await mkdir(pathBinDir, { recursive: true });
    await mkdir(localBinDir, { recursive: true });
    await writeFile(overrideBin, '#!/bin/sh\n', { mode: 0o700 });
    await chmod(overrideBin, 0o700);
    await writeFile(pathBin, '#!/bin/sh\n', { mode: 0o700 });
    await chmod(pathBin, 0o700);
    await writeFile(localBin, '#!/bin/sh\n', { mode: 0o700 });
    await chmod(localBin, 0o700);
    await writeFile(nonExecBin, '#!/bin/sh\n', { mode: 0o600 });
    await chmod(nonExecBin, 0o600);

    assert.equal(
      resolveAgyExecutable({
        env: { SKY_AGY_EXECUTABLE: overrideBin, PATH: pathBinDir },
        homeDir: tempDir,
      }),
      overrideBin,
    );

    assert.equal(
      resolveAgyExecutable({
        env: { SKY_AGY_EXECUTABLE: nonExecBin, PATH: pathBinDir },
        homeDir: tempDir,
      }),
      undefined,
    );

    assert.equal(
      resolveAgyExecutable({
        env: { PATH: pathBinDir },
        homeDir: tempDir,
      }),
      pathBin,
    );

    assert.equal(
      resolveAgyExecutable({
        env: { PATH: '' },
        homeDir: tempDir,
      }),
      localBin,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('sanitizeAgyEnv strips Antigravity, Gemini home, and SSH vars and forces BROWSER=false', () => {
  const sanitized = sanitizeAgyEnv({
    PATH: '/usr/bin:/bin',
    HOME: '/Users/test',
    AGY_TOKEN: 'secret',
    ANTIGRAVITY_SESSION: 'nested',
    GEMINI_HOME: '/tmp/override',
    SSH_CONNECTION: '1.2.3.4 1234 5.6.7.8 22',
    SSH_CLIENT: '1.2.3.4 1234 22',
    SSH_TTY: '/dev/ttys001',
    BROWSER: 'open',
    KEEP_ME: 'yes',
  });

  assert.deepEqual(sanitized, {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/test',
    BROWSER: 'false',
    KEEP_ME: 'yes',
  });
});

test('SkyMcpHttpServer enforces bearer auth, handles server/discover, strips toolSummary, and executes tools', async () => {
  const server = await startSkyMcpHttpServer();
  const receivedInputs = [];

  try {
    const registration = server.registerSession([
      {
        name: 'echo_tool',
        description: 'Echo a message',
        inputSchema: {
          message: z.string(),
        },
        async execute(input) {
          receivedInputs.push(input);
          return {
            content: [{ type: 'text', text: `echo:${input.message}` }],
          };
        },
      },
    ]);

    const missingPath = await postJson(
      `http://127.0.0.1:${server.port}/mcp/${'a'.repeat(32)}`,
      { authorization: registration.authHeader },
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    );
    assert.equal(missingPath.status, 404);

    const unauthorized = await postJson(
      registration.url,
      { authorization: 'Bearer wrong-token' },
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    );
    assert.equal(unauthorized.status, 401);

    const getResponse = await fetch(registration.url, {
      method: 'GET',
      headers: { authorization: registration.authHeader },
    });
    assert.equal(getResponse.status, 405);

    const discover = await postJson(
      registration.url,
      {
        authorization: registration.authHeader,
        'mcp-protocol-version': '2026-07-28',
      },
      { jsonrpc: '2.0', id: 7, method: 'server/discover', params: {} },
    );
    assert.equal(discover.status, 200);
    assert.deepEqual(discover.body, {
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32601, message: 'Method not found' },
    });

    const init = await postJson(
      registration.url,
      { authorization: registration.authHeader },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      },
    );
    assert.equal(init.status, 200);
    assert.equal(init.body.result.serverInfo.name, 'sky');

    const listed = await postJson(
      registration.url,
      { authorization: registration.authHeader },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(
      listed.body.result.tools.map((tool) => tool.name),
      ['echo_tool'],
    );

    const called = await postJson(
      registration.url,
      { authorization: registration.authHeader },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'echo_tool',
          arguments: {
            message: 'hello',
            toolSummary: 'Should be stripped',
          },
        },
      },
    );
    assert.equal(called.status, 200);
    assert.deepEqual(called.body.result.content, [{ type: 'text', text: 'echo:hello' }]);
    assert.deepEqual(receivedInputs, [{ message: 'hello' }]);

    registration.unregister();
    const afterUnregister = await postJson(
      registration.url,
      { authorization: registration.authHeader },
      { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
    );
    assert.equal(afterUnregister.status, 404);
  } finally {
    await server.close();
  }
});

test('createAgyWorkspaceSearchToolSpecs provides bounded Glob and Grep skipping .git and node_modules', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'sky-agy-search-'));
  try {
    await mkdir(path.join(workspace, 'notes'), { recursive: true });
    await mkdir(path.join(workspace, '.git'), { recursive: true });
    await mkdir(path.join(workspace, 'node_modules', 'pkg'), { recursive: true });

    await writeFile(path.join(workspace, 'README.md'), 'Hello Sky\nSecond Line\n');
    await writeFile(path.join(workspace, 'notes', 'daily.md'), 'remember SKY target\n');
    await writeFile(path.join(workspace, '.git', 'HEAD'), 'ref: refs/heads/sky\n');
    await writeFile(path.join(workspace, 'node_modules', 'pkg', 'index.md'), 'sky dependency\n');
    await writeFile(path.join(workspace, 'binary.dat'), Buffer.from([0x73, 0x6b, 0x79, 0x00, 0x01]));

    const specs = createAgyWorkspaceSearchToolSpecs(workspace, { glob: true, grep: true });
    const globTool = specs.find((spec) => spec.name === 'Glob');
    const grepTool = specs.find((spec) => spec.name === 'Grep');
    assert.ok(globTool);
    assert.ok(grepTool);

    const globResult = await globTool.execute({ pattern: '**/*.md' });
    assert.equal(globResult.isError, undefined);
    assert.deepEqual(globResult.content[0].text.split('\n'), ['README.md', 'notes/daily.md']);

    const grepResult = await grepTool.execute({
      pattern: 'sky',
      ignoreCase: true,
      glob: '*.md',
    });
    assert.equal(grepResult.isError, undefined);
    assert.deepEqual(grepResult.content[0].text.split('\n'), [
      'README.md:1:Hello Sky',
      'notes/daily.md:1:remember SKY target',
    ]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('spawnAcpClient filters stdout noise, bounds stderr, and handles headless server requests', async () => {
  const receivedFromClient = [];
  let fakeChild;

  const client = spawnAcpClient({
    command: 'fake-agy',
    args: ['acp'],
    spawn: () => {
      fakeChild = createFakeChildProcess((message) => {
        receivedFromClient.push(message);
        if (message.method === 'ping') {
          fakeChild.stdout.write('non-json startup banner\n');
          fakeChild.sendJson({ jsonrpc: '2.0', id: message.id, result: { pong: true } });
        }
      });
      return fakeChild;
    },
  });

  const notifications = [];
  client.onNotification((method, params) => notifications.push({ method, params }));

  try {
    const ping = await client.request('ping');
    assert.deepEqual(ping, { pong: true });

    fakeChild.stderr.write('x'.repeat(6000));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(Buffer.byteLength(client.stderrOutput, 'utf8') <= 4096);

    fakeChild.sendJson({
      jsonrpc: '2.0',
      id: 100,
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: 'tool-1' },
        options: [
          { optionId: 'reject_once', kind: 'reject_once' },
          { optionId: 'allow_once', kind: 'allow_once' },
        ],
      },
    });
    fakeChild.sendJson({
      jsonrpc: '2.0',
      id: 101,
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: 'interaction_42' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      },
    });
    fakeChild.sendJson({
      jsonrpc: '2.0',
      id: 102,
      method: 'elicitation/create',
      params: {},
    });
    fakeChild.sendJson({
      jsonrpc: '2.0',
      id: 103,
      method: 'unknown/server_method',
      params: {},
    });
    fakeChild.sendJson({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk' } },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    const response100 = receivedFromClient.find((entry) => entry.id === 100);
    const response101 = receivedFromClient.find((entry) => entry.id === 101);
    const response102 = receivedFromClient.find((entry) => entry.id === 102);
    const response103 = receivedFromClient.find((entry) => entry.id === 103);

    assert.deepEqual(response100.result, {
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });
    assert.deepEqual(response101.result, {
      outcome: { outcome: 'cancelled' },
    });
    assert.deepEqual(response102.result, { action: 'cancel' });
    assert.equal(response103.error.code, -32601);
    assert.equal(notifications.length, 1);

    client.notify('session/cancel', { sessionId: 's1' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      receivedFromClient.some((entry) => entry.method === 'session/cancel'),
      true,
    );

    await assert.rejects(
      () => client.request('never_replies', {}, 20),
      (error) => error.name === 'TimeoutError',
    );
  } finally {
    await client.close();
  }
});

test('writeAgyProfile creates a private deterministic profile and resolveAgyModel validates provider', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-agy-profile-'));
  const home = createSkyHome({ rootDir });
  try {
    assert.equal(resolveAgyModel('antigravity/gemini-4-neon'), 'gemini-4-neon');
    assert.throws(() => resolveAgyModel('anthropic/claude-opus-4-7'), /Unsupported Antigravity ACP/);
    assert.throws(() => resolveAgyModel('invalid'), /Invalid Antigravity ACP/);

    const nameA = writeAgyProfile(home.agyDir, ['write_file', 'read_file']);
    const nameB = writeAgyProfile(home.agyDir, ['read_file', 'write_file', 'read_file']);
    assert.equal(nameA, nameB);

    const profilePath = path.join(home.agyDir, 'config', 'agents', `${nameA}.md`);
    const stats = await lstat(profilePath);
    assert.equal(stats.mode & 0o777, 0o600);

    const content = await readFile(profilePath, 'utf8');
    assert.match(content, /^---/);
    assert.match(content, new RegExp(`name: ${nameA}`));
    assert.match(content, /excludeDefaultComponents: true/);
    assert.match(content, /inheritCustomizations: false/);
    assert.match(content, /inheritMcp: false/);
    assert.match(content, /tools:\n {2}- read_file\n {2}- write_file/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('AgyAcpSession maps tools, sets model/effort, unwraps call_mcp_tool, emits usage, and resumes after crash', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-agy-session-'));
  const workspace = path.join(rootDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  const skyHome = createSkyHome({ rootDir: path.join(rootDir, '.sky') });

  const spawns = [];
  let currentChild;
  let promptCallCount = 0;

  const factory = createAgyAcpSessionFactory({
    skyHome,
    resolveExecutable: () => '/usr/local/bin/agy',
    spawn: (command, args, options) => {
      const record = { command, args: [...args], env: options.env, requests: [] };
      spawns.push(record);
      const child = createFakeChildProcess((message) => {
        record.requests.push(message);
        if (message.method === 'initialize') {
          child.sendJson({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                _meta: { antigravity: { systemPrompt: { append: true } } },
              },
            },
          });
          return;
        }
        if (message.method === 'authenticate') {
          child.sendJson({
            jsonrpc: '2.0',
            id: message.id,
            result: { _meta: { antigravity: { tier: 'ultra' } } },
          });
          return;
        }
        if (message.method === 'session/new' || message.method === 'session/resume') {
          const sessionId =
            message.method === 'session/resume' ? message.params.sessionId : 'agy-live-1';
          child.sendJson({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              sessionId,
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'gemini-3-flash',
                  options: [
                    { value: 'gemini-3-flash', name: 'Flash' },
                    { value: 'gemini-4-neon', name: 'Neon' },
                  ],
                },
                {
                  id: 'thought_level',
                  category: 'thought_level',
                  type: 'select',
                  currentValue: 'medium',
                  options: [
                    { value: 'low', name: 'Low' },
                    { value: 'medium', name: 'Medium' },
                  ],
                },
              ],
            },
          });
          return;
        }
        if (message.method === 'session/set_config_option') {
          if (message.params.configId === 'model') {
            child.sendJson({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                configOptions: [
                  {
                    id: 'model',
                    category: 'model',
                    type: 'select',
                    currentValue: message.params.value,
                    options: [
                      { value: 'gemini-3-flash', name: 'Flash' },
                      { value: 'gemini-4-neon', name: 'Neon' },
                    ],
                  },
                  {
                    id: 'thought_level',
                    category: 'thought_level',
                    type: 'select',
                    currentValue: 'medium',
                    options: [
                      { value: 'low', name: 'Low' },
                      { value: 'medium', name: 'Medium' },
                      { value: 'high', name: 'High' },
                      { value: 'xhigh', name: 'XHigh' },
                    ],
                  },
                ],
              },
            });
            return;
          }
          child.sendJson({ jsonrpc: '2.0', id: message.id, result: {} });
          return;
        }
        if (message.method === 'session/prompt') {
          promptCallCount += 1;
          const sid = message.params.sessionId;
          if (promptCallCount === 1) {
            child.sendJson({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Checking ' },
                },
              },
            });
            child.sendJson({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'call-1',
                  name: 'call_mcp_tool',
                  args: {
                    ServerName: 'sky',
                    ToolName: 'my_custom_tool',
                    Arguments: { query: 'status check' },
                  },
                },
              },
            });
            child.sendJson({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'call-1',
                  status: 'completed',
                },
              },
            });
            child.sendJson({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Done!' },
                },
              },
            });
            child.sendJson({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'usage_update',
                  used: 999,
                  _meta: {
                    antigravity: {
                      turnUsage: {
                        inputTokens: 100,
                        outputTokens: 25,
                        cachedReadTokens: 40,
                        cachedWriteTokens: 10,
                      },
                    },
                  },
                },
              },
            });
            child.sendJson({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                stopReason: 'end_turn',
                usage: {
                  inputTokens: 120,
                  outputTokens: 30,
                  cachedReadTokens: 50,
                  cachedWriteTokens: 12,
                },
              },
            });
            return;
          }

          child.sendJson({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Resumed reply' },
              },
            },
          });
          child.sendJson({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'usage_update',
                used: 77,
              },
            },
          });
          child.sendJson({
            jsonrpc: '2.0',
            id: message.id,
            result: { stopReason: 'end_turn' },
          });
        }
      });
      currentChild = child;
      return child;
    },
  });

  try {
    const session = await factory({
      conversation: { id: 'conv-1', links: [] },
      cwd: workspace,
      agent: {
        name: 'main',
        systemPrompt: 'Custom Sky prompt',
        model: 'antigravity/gemini-4-neon',
        effort: 'xhigh',
        tools: ['Bash', 'Read', 'Glob', 'Grep', 'my_custom_tool'],
        customToolsFactory: () => [
          {
            name: 'my_custom_tool',
            description: 'Custom tool',
            inputSchema: { query: z.string() },
            async execute() {
              return { content: [{ type: 'text', text: 'ok' }] };
            },
          },
        ],
      },
    });

    const events = [];
    session.subscribe((event) => events.push(event));

    await session.prompt('First turn');
    assert.equal(session.sessionId, 'agy-live-1');
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].env.BROWSER, 'false');

    const profileIndex = spawns[0].args.indexOf('--agent');
    assert.ok(profileIndex !== -1);
    const profileName = spawns[0].args[profileIndex + 1];
    const profileContent = await readFile(
      path.join(skyHome.agyDir, 'config', 'agents', `${profileName}.md`),
      'utf8',
    );
    assert.match(profileContent, /read_file/);
    assert.match(profileContent, /run_command/);

    const sessionNewReq = spawns[0].requests.find((req) => req.method === 'session/new');
    assert.equal(sessionNewReq.params['_meta'].antigravity.systemPrompt.append, 'Custom Sky prompt');
    assert.equal(sessionNewReq.params.mcpServers.length, 1);
    assert.equal(sessionNewReq.params.mcpServers[0].name, 'sky');

    const configSetReqs = spawns[0].requests.filter(
      (req) => req.method === 'session/set_config_option',
    );
    assert.deepEqual(
      configSetReqs.map((req) => ({ configId: req.params.configId, value: req.params.value })),
      [
        { configId: 'model', value: 'gemini-4-neon' },
        { configId: 'thought_level', value: 'xhigh' },
      ],
    );

    assert.deepEqual(events, [
      { type: 'text_delta', delta: 'Checking ' },
      { type: 'assistant_message', text: 'Checking ' },
      {
        type: 'tool_start',
        toolCallId: 'call-1',
        toolName: 'my_custom_tool',
        summary: 'status check',
      },
      {
        type: 'tool_end',
        toolCallId: 'call-1',
        toolName: 'my_custom_tool',
      },
      { type: 'text_delta', delta: 'Done!' },
      { type: 'assistant_message', text: 'Done!' },
      {
        type: 'turn_end',
        text: 'Done!',
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          cacheReadTokens: 50,
          cacheWriteTokens: 12,
        },
      },
    ]);

    events.length = 0;
    currentChild.exitWith(1);
    await new Promise((resolve) => setTimeout(resolve, 10));

    await session.prompt('Second turn after crash');
    assert.equal(spawns.length, 2);
    const resumeReq = spawns[1].requests.find((req) => req.method === 'session/resume');
    assert.equal(resumeReq.params.sessionId, 'agy-live-1');
    assert.equal(resumeReq.params['_meta'].antigravity.systemPrompt.append, 'Custom Sky prompt');
    assert.deepEqual(events.at(-1), {
      type: 'turn_end',
      text: 'Resumed reply',
      usage: { inputTokens: 77 },
    });

    session.dispose();
  } finally {
    await factory.close?.();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('AgyAcpSession falls back to session/set_model for combined model IDs and passes empty mcpServers when 0 tools', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-agy-set-model-'));
  const skyHome = createSkyHome({ rootDir: path.join(rootDir, '.sky') });
  const requests = [];

  const factory = createAgyAcpSessionFactory({
    skyHome,
    resolveExecutable: () => '/usr/local/bin/agy',
    spawn: () => {
      const child = createFakeChildProcess((message) => {
        requests.push(message);
        if (message.method === 'initialize') {
          child.sendJson({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
            },
          });
          return;
        }
        if (message.method === 'authenticate') {
          child.sendJson({ jsonrpc: '2.0', id: message.id, result: {} });
          return;
        }
        if (message.method === 'session/new') {
          child.sendJson({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              sessionId: 'agy-combined-1',
              models: {
                currentModelId: 'gemini-3-flash',
                availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Neon High' }],
              },
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'gemini-3-flash',
                  options: [{ value: 'gemini-3-flash', name: 'Flash' }],
                },
              ],
            },
          });
          return;
        }
        if (message.method === 'session/set_model') {
          child.sendJson({ jsonrpc: '2.0', id: message.id, result: {} });
          return;
        }
        if (message.method === 'session/prompt') {
          child.sendJson({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
        }
      });
      return child;
    },
  });

  try {
    const session = await factory({
      conversation: { id: 'conv-combined', links: [] },
      cwd: rootDir,
      agent: {
        name: 'minimal',
        systemPrompt: 'Minimal prompt',
        model: 'antigravity/gemini-4-neon-high',
        tools: [],
      },
    });
    await session.prompt('hi');

    const newReq = requests.find((req) => req.method === 'session/new');
    assert.deepEqual(newReq.params.mcpServers, []);

    const setModelReq = requests.find((req) => req.method === 'session/set_model');
    assert.deepEqual(setModelReq.params, {
      sessionId: 'agy-combined-1',
      modelId: 'gemini-4-neon-high',
    });
  } finally {
    await factory.close?.();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('inspectAgyAcpBackend classifies configuration, executable, auth, model, effort, timeout, and ok states', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'sky-agy-inspect-'));
  const skyHome = createSkyHome({ rootDir: path.join(rootDir, '.sky') });

  try {
    const invalidConfig = await inspectAgyAcpBackend({
      settings: {
        agentBackend: 'agy-acp',
        model: 'anthropic/claude-opus-4-7',
        effort: null,
        workspace: rootDir,
      },
      skyHome,
    });
    assert.equal(invalidConfig.status, 'invalid_configuration');

    const missingExe = await inspectAgyAcpBackend({
      settings: {
        agentBackend: 'agy-acp',
        model: 'antigravity/gemini-4-neon',
        effort: null,
        workspace: rootDir,
      },
      skyHome,
      deps: { resolveExecutable: () => undefined },
    });
    assert.equal(missingExe.status, 'unavailable');

    const makeSpawn = (mode) => () => {
      const child = createFakeChildProcess((message) => {
        if (message.method === 'initialize') {
          if (mode === 'timeout') {
            return;
          }
          child.sendJson({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                _meta: {
                  antigravity: {
                    systemPrompt: { append: mode !== 'no_append' },
                  },
                },
              },
            },
          });
          return;
        }
        if (message.method === 'authenticate') {
          if (mode === 'auth_fail') {
            child.sendJson({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32000, message: 'OAuth login required' },
            });
            return;
          }
          child.sendJson({
            jsonrpc: '2.0',
            id: message.id,
            result: { _meta: { antigravity: { tier: 'pro' } } },
          });
          return;
        }
        if (message.method === 'session/new') {
          child.sendJson({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              sessionId: 'probe-1',
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'gemini-4-neon',
                  options: [{ value: 'gemini-4-neon', name: 'Neon' }],
                },
                {
                  id: 'thought_level',
                  category: 'thought_level',
                  type: 'select',
                  currentValue: 'high',
                  options: [
                    { value: 'medium', name: 'Medium' },
                    { value: 'high', name: 'High' },
                  ],
                },
              ],
            },
          });
        }
      });
      return child;
    };

    const noAppend = await inspectAgyAcpBackend({
      settings: {
        agentBackend: 'agy-acp',
        model: 'antigravity/gemini-4-neon',
        effort: null,
        workspace: rootDir,
      },
      skyHome,
      deps: { resolveExecutable: () => '/usr/local/bin/agy', spawn: makeSpawn('no_append') },
    });
    assert.equal(noAppend.status, 'unavailable');

    const authFail = await inspectAgyAcpBackend({
      settings: {
        agentBackend: 'agy-acp',
        model: 'antigravity/gemini-4-neon',
        effort: null,
        workspace: rootDir,
      },
      skyHome,
      deps: { resolveExecutable: () => '/usr/local/bin/agy', spawn: makeSpawn('auth_fail') },
    });
    assert.equal(authFail.status, 'invalid_credential');

    const modelMissing = await inspectAgyAcpBackend({
      settings: {
        agentBackend: 'agy-acp',
        model: 'antigravity/missing-model',
        effort: null,
        workspace: rootDir,
      },
      skyHome,
      deps: { resolveExecutable: () => '/usr/local/bin/agy', spawn: makeSpawn('ok') },
    });
    assert.equal(modelMissing.status, 'model_not_found');

    const effortUnsupported = await inspectAgyAcpBackend({
      settings: {
        agentBackend: 'agy-acp',
        model: 'antigravity/gemini-4-neon',
        effort: 'xhigh',
        workspace: rootDir,
      },
      skyHome,
      deps: { resolveExecutable: () => '/usr/local/bin/agy', spawn: makeSpawn('ok') },
    });
    assert.equal(effortUnsupported.status, 'effort_unsupported');

    const timedOut = await inspectAgyAcpBackend({
      settings: {
        agentBackend: 'agy-acp',
        model: 'antigravity/gemini-4-neon',
        effort: null,
        workspace: rootDir,
      },
      skyHome,
      timeoutMs: 30,
      deps: { resolveExecutable: () => '/usr/local/bin/agy', spawn: makeSpawn('timeout') },
    });
    assert.equal(timedOut.status, 'timeout');

    const ok = await inspectAgyAcpBackend({
      settings: {
        agentBackend: 'agy-acp',
        model: 'antigravity/gemini-4-neon',
        effort: 'high',
        workspace: rootDir,
      },
      skyHome,
      deps: { resolveExecutable: () => '/usr/local/bin/agy', spawn: makeSpawn('ok') },
    });
    assert.equal(ok.status, 'ok');
    assert.equal(ok.credentialSource, 'oauth-personal');
    assert.equal(ok.tier, 'pro');
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
