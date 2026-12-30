import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { openScheduledJobStore } from '../dist/scheduler/store.js';
import { startSkyd } from '../dist/skyd/app.js';
import {
  createHostPairingCode,
  getHostIdentity,
  listHostDevices,
  provisionHostLocalToken,
  revokeHostDevice,
} from '../dist/skyd/control-uds.js';
import { openHostAuthStore } from '../dist/skyd/host-auth.js';
import {
  buildAdvertisedEndpoints,
  detectTailscaleIps,
  detectTailscaleMagicDnsName,
  isTailscaleIpv4,
  resolveHostBindAddresses,
} from '../dist/skyd/tailscale.js';

function httpRequest(port, method, requestPath, options = {}) {
  const isRawBuffer = Buffer.isBuffer(options.body);
  const body =
    options.body === undefined
      ? undefined
      : isRawBuffer
        ? options.body
        : Buffer.from(JSON.stringify(options.body), 'utf8');
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: requestPath,
        headers: {
          ...(body === undefined
            ? {}
            : {
                ...(isRawBuffer ? {} : { 'content-type': 'application/json' }),
                'content-length': body.length,
              }),
          ...options.headers,
        },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        response.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            statusCode: response.statusCode,
            headers: response.headers,
            buffer,
            body: buffer.toString('utf8'),
          });
        });
      },
    );
    request.once('error', reject);
    request.end(body);
  });
}

function createFakeSessionFactory(onPrompt, { onAbort } = {}) {
  return Object.assign(
    async (config) => {
      const listeners = new Set();
      const customTools =
        config.agent.customToolsFactory?.({
          conversationId: config.conversation.id,
          links: config.conversation.links,
        }) ?? [];
      return {
        sessionId: 'host-api-session-1',
        prompt: async (text) => {
          await onPrompt(
            text,
            (event) => {
              for (const listener of listeners) listener(event);
            },
            customTools,
          );
        },
        abort: async () => {
          await onAbort?.();
        },
        dispose: () => {},
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
    { backend: 'claude-agent-sdk' },
  );
}

async function prepareConfiguredHome(homeDir) {
  const skyRoot = path.join(homeDir, '.sky');
  const workspace = path.join(skyRoot, 'workspace');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(path.join(workspace, 'SOUL.md'), '# Host Soul\n', 'utf8');
  await writeFile(
    path.join(skyRoot, 'settings.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      agentBackend: 'claude-agent-sdk',
      model: 'anthropic/claude-opus-4-7',
      effort: 'high',
      workspace,
    })}\n`,
    { mode: 0o600 },
  );
  await writeFile(
    path.join(skyRoot, 'secrets.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      secrets: {
        'claudeAgentSdk.oauthToken': {
          value: 'sk-ant-oat01-host-test-token',
          updatedAt: '2026-08-03T00:00:00.000Z',
        },
      },
    })}\n`,
    { mode: 0o600 },
  );
  return { skyRoot, workspace };
}

async function waitForRuntimeReady(daemon, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (daemon.status().runtime.state === 'ready') return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for runtime ready; state=${daemon.status().runtime.state}`);
}

function connectWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const queue = [];
    const waiters = [];
    let closedEvent = null;
    const closeWaiters = [];

    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8'));
      const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(frame));
      if (waiterIndex !== -1) {
        const [waiter] = waiters.splice(waiterIndex, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
        return;
      }
      queue.push(frame);
    });

    ws.on('close', (code, reason) => {
      closedEvent = { code, reason: reason.toString('utf8') };
      while (closeWaiters.length > 0) {
        closeWaiters.shift()(closedEvent);
      }
    });

    ws.once('open', () => {
      const nextFrame = (predicate = () => true, timeoutMs = 5_000) => {
        const queuedIndex = queue.findIndex(predicate);
        if (queuedIndex !== -1) {
          return Promise.resolve(queue.splice(queuedIndex, 1)[0]);
        }
        return new Promise((resolveFrame, rejectFrame) => {
          const timer = setTimeout(() => {
            const index = waiters.indexOf(entry);
            if (index !== -1) waiters.splice(index, 1);
            rejectFrame(new Error('Timed out waiting for WebSocket frame.'));
          }, timeoutMs);
          const entry = { predicate, resolve: resolveFrame, timer };
          waiters.push(entry);
        });
      };

      const waitForClose = (timeoutMs = 5_000) => {
        if (closedEvent) return Promise.resolve(closedEvent);
        return new Promise((resolveClose, rejectClose) => {
          const timer = setTimeout(() => rejectClose(new Error('Timed out waiting for WS close.')), timeoutMs);
          closeWaiters.push((event) => {
            clearTimeout(timer);
            resolveClose(event);
          });
        });
      };

      const sendCommand = async (requestId, command, payload = {}) => {
        ws.send(JSON.stringify({ type: 'command', requestId, command, payload }));
        return nextFrame((frame) => frame.type === 'command_result' && frame.requestId === requestId);
      };

      resolve({ ws, nextFrame, waitForClose, sendCommand, queue });
    });

    ws.once('unexpected-response', (_req, response) => {
      reject(Object.assign(new Error(`Unexpected status ${response.statusCode}`), { statusCode: response.statusCode }));
    });
    ws.once('error', reject);
  });
}

test('tailscale detection identifies CGNAT IPs, MagicDNS, advertised endpoints, and never binds 0.0.0.0', async () => {
  assert.equal(isTailscaleIpv4('100.64.0.1'), true);
  assert.equal(isTailscaleIpv4('100.127.255.254'), true);
  assert.equal(isTailscaleIpv4('100.100.50.25'), true);
  assert.equal(isTailscaleIpv4('100.63.255.255'), false);
  assert.equal(isTailscaleIpv4('100.128.0.1'), false);
  assert.equal(isTailscaleIpv4('192.168.1.10'), false);
  assert.equal(isTailscaleIpv4('127.0.0.1'), false);
  assert.equal(isTailscaleIpv4('100.064.0.1'), false);
  assert.equal(isTailscaleIpv4('fd7a:115c:a1e0::1'), false);

  const fakeInterfaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.1.22', family: 'IPv4', internal: false }],
    utun4: [
      { address: '100.98.12.4', family: 'IPv4', internal: false },
      { address: '100.64.1.2', family: 'IPv4', internal: false },
      { address: '100.64.1.2', family: 'IPv4', internal: false },
      { address: 'fd7a:115c:a1e0::2', family: 'IPv6', internal: false },
    ],
    utun5: [{ address: '100.70.0.1', family: 'IPv4', internal: true }],
  };

  assert.deepEqual(detectTailscaleIps(fakeInterfaces), ['100.64.1.2', '100.98.12.4']);

  const resolved = resolveHostBindAddresses({ interfaces: fakeInterfaces });
  assert.deepEqual(resolved, ['127.0.0.1', '100.64.1.2', '100.98.12.4']);
  assert.equal(resolved.includes('0.0.0.0'), false);

  assert.deepEqual(
    resolveHostBindAddresses({ explicitHost: '127.0.0.1', interfaces: fakeInterfaces }),
    ['127.0.0.1'],
  );

  const runningDns = await detectTailscaleMagicDnsName({
    execFile: async () => ({
      stdout: JSON.stringify({
        BackendState: 'Running',
        Self: { DNSName: 'mini.tail1234.ts.net.' },
      }),
    }),
  });
  assert.equal(runningDns, 'mini.tail1234.ts.net');

  const stoppedDns = await detectTailscaleMagicDnsName({
    execFile: async () => ({
      stdout: JSON.stringify({
        BackendState: 'Stopped',
        Self: { DNSName: 'mini.tail1234.ts.net.' },
      }),
    }),
  });
  assert.equal(stoppedDns, null);

  const missingCliDns = await detectTailscaleMagicDnsName({
    execFile: async () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(missingCliDns, null);

  assert.deepEqual(
    buildAdvertisedEndpoints({
      port: 4815,
      tailscaleIps: ['100.64.1.2'],
      magicDnsName: 'mini.tail1234.ts.net',
    }),
    ['http://100.64.1.2:4815', 'https://mini.tail1234.ts.net'],
  );
});

test('host auth store persists devices, enforces pairing code expiry/single-use, and updates lastSeenAt', () => {
  let currentMs = 1_700_000_000_000;
  const protectedSecrets = [];
  const store = openHostAuthStore(':memory:', {
    now: () => currentMs,
    protect: (values) => protectedSecrets.push(...values),
  });

  try {
    const grant = store.createPairingCode({
      hostId: 'host-1',
      hostname: 'mini',
      port: 4815,
      endpoints: ['http://100.64.1.2:4815'],
      label: 'iPhone',
      ttlMs: 60_000,
    });
    assert.match(grant.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    assert.ok(protectedSecrets.includes(grant.code));

    const formattedCode = `${grant.code.slice(0, 4)}-${grant.code.slice(4).toLowerCase()} `;
    const paired = store.exchangePairingCode({
      code: formattedCode,
      deviceName: 'Taeyoung iPhone',
      platform: 'ios',
    });
    assert.ok(paired);
    assert.equal(paired.device.name, 'Taeyoung iPhone');
    assert.equal(paired.device.platform, 'ios');
    assert.equal(paired.device.isLocal, false);
    assert.ok(protectedSecrets.includes(paired.token));

    const replay = store.exchangePairingCode({
      code: grant.code,
      deviceName: 'Replay Device',
    });
    assert.equal(replay, undefined);

    const expiring = store.createPairingCode({
      hostId: 'host-1',
      hostname: 'mini',
      port: 4815,
      endpoints: [],
      ttlMs: 1_000,
    });
    currentMs += 1_000;
    assert.equal(
      store.exchangePairingCode({ code: expiring.code, deviceName: 'Late Device' }),
      undefined,
    );

    const initialAuth = store.authenticateBearer(paired.token);
    assert.equal(initialAuth?.lastSeenAt, 1_700_000_000_000);

    currentMs += 65_000;
    const refreshedAuth = store.authenticateBearer(paired.token);
    assert.equal(refreshedAuth?.lastSeenAt, currentMs);

    const local = store.provisionLocalDevice('Mac mini Local');
    assert.equal(local.device.isLocal, true);
    assert.equal(store.listDevices().length, 2);

    assert.equal(store.revokeDevice(paired.device.id), true);
    assert.equal(store.revokeDevice(paired.device.id), false);
    assert.equal(store.authenticateBearer(paired.token), undefined);
    assert.equal(store.listDevices().length, 1);
  } finally {
    store.close();
  }
});

test('host HTTP identity, UDS pairing/local-token, attachments, and persistent hostId work end-to-end', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-host-http-'));
  await prepareConfiguredHome(homeDir);

  const fakeInterfaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    utun4: [{ address: '100.77.88.99', family: 'IPv4', internal: false }],
  };

  let firstHostId;
  const daemon1 = await startSkyd({
    homeDir,
    productVersion: 'host-test-1',
    hostApi: {
      host: '127.0.0.1',
      port: 0,
      interfaces: fakeInterfaces,
      detectMagicDnsName: async () => 'mini.tailnet.ts.net',
    },
    runtimeDependencies: {
      createSession: createFakeSessionFactory(async (_text, emit) => {
        emit({ type: 'text_delta', delta: 'ok' });
        emit({ type: 'assistant_message', text: 'ok' });
        emit({ type: 'turn_end', text: 'ok' });
      }),
    },
  });

  try {
    await waitForRuntimeReady(daemon1);
    const port = daemon1.hostApi.port;
    assert.ok(port > 0);

    const identityRes = await httpRequest(port, 'GET', '/v1/identity');
    assert.equal(identityRes.statusCode, 200);
    const identity = JSON.parse(identityRes.body);
    assert.equal(identity.protocolVersion, 1);
    assert.equal(identity.productVersion, 'host-test-1');
    assert.equal(identity.port, port);
    assert.deepEqual(identity.tailscaleIps, ['100.77.88.99']);
    assert.equal(identity.magicDnsName, 'mini.tailnet.ts.net');
    assert.ok(identity.hostId.length > 0);
    firstHostId = identity.hostId;

    const udsIdentity = await getHostIdentity(daemon1.paths.socketFile);
    assert.deepEqual(udsIdentity, identity);

    const unauthStatus = await httpRequest(port, 'GET', '/v1/status');
    assert.equal(unauthStatus.statusCode, 401);
    assert.deepEqual(JSON.parse(unauthStatus.body), { error: { code: 'unauthorized' } });

    const pairingGrant = await createHostPairingCode(daemon1.paths.socketFile, { label: 'iPad' });
    assert.equal(pairingGrant.hostId, firstHostId);
    assert.deepEqual(pairingGrant.endpoints, [
      `http://100.77.88.99:${port}`,
      'https://mini.tailnet.ts.net',
    ]);

    const pairedRes = await httpRequest(port, 'POST', '/v1/pair', {
      body: {
        code: `${pairingGrant.code.slice(0, 4)}-${pairingGrant.code.slice(4)}`,
        deviceName: 'My MacBook',
        platform: 'macos',
      },
    });
    assert.equal(pairedRes.statusCode, 201, pairedRes.body);
    const paired = JSON.parse(pairedRes.body);
    assert.equal(paired.hostId, firstHostId);
    assert.equal(paired.device.name, 'My MacBook');
    assert.equal(paired.device.platform, 'macos');
    assert.ok(paired.token.length > 20);

    const replayRes = await httpRequest(port, 'POST', '/v1/pair', {
      body: { code: pairingGrant.code, deviceName: 'Replay' },
    });
    assert.equal(replayRes.statusCode, 401);
    assert.deepEqual(JSON.parse(replayRes.body), { error: { code: 'pairing_code_invalid' } });

    const statusRes = await httpRequest(port, 'GET', '/v1/status', {
      headers: { authorization: `Bearer ${paired.token}` },
    });
    assert.equal(statusRes.statusCode, 200, statusRes.body);
    assert.equal(JSON.parse(statusRes.body).productVersion, 'host-test-1');

    const localGrant = await provisionHostLocalToken(daemon1.paths.socketFile, {
      name: 'Mac mini CLI',
    });
    assert.equal(localGrant.device.isLocal, true);
    assert.equal(localGrant.endpoint, `http://127.0.0.1:${port}`);
    const localStatusRes = await httpRequest(port, 'GET', '/v1/status', {
      headers: { authorization: `Bearer ${localGrant.token}` },
    });
    assert.equal(localStatusRes.statusCode, 200);

    const devicesBefore = await listHostDevices(daemon1.paths.socketFile);
    assert.equal(devicesBefore.devices.length, 2);

    const convWs = await connectWs(`ws://127.0.0.1:${port}/v1/ws`, {
      authorization: `Bearer ${paired.token}`,
    });
    const hello = await convWs.nextFrame((frame) => frame.type === 'hello');
    assert.equal(hello.hostId, firstHostId);
    const created = await convWs.sendCommand('req-create', 'create_conversation', {
      title: 'Attachment Test',
    });
    assert.equal(created.ok, true);
    const conversationId = created.result.id;

    const jsonUpload = await httpRequest(port, 'POST', '/v1/attachments', {
      headers: { authorization: `Bearer ${paired.token}` },
      body: {
        conversationId,
        filename: 'hello.txt',
        mimeType: 'text/plain',
        dataBase64: Buffer.from('hello json attachment').toString('base64'),
      },
    });
    assert.equal(jsonUpload.statusCode, 201, jsonUpload.body);
    const jsonAttachment = JSON.parse(jsonUpload.body);
    assert.equal(jsonAttachment.filename, 'hello.txt');
    assert.equal(jsonAttachment.mimeType, 'text/plain');

    const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const binUpload = await httpRequest(port, 'POST', '/v1/attachments', {
      headers: {
        authorization: `Bearer ${paired.token}`,
        'content-type': 'image/png',
        'x-sky-conversation-id': conversationId,
        'x-sky-filename': 'pixel.png',
      },
      body: binBytes,
    });
    assert.equal(binUpload.statusCode, 201, binUpload.body);
    const binAttachment = JSON.parse(binUpload.body);
    assert.equal(binAttachment.filename, 'pixel.png');
    assert.equal(binAttachment.mimeType, 'image/png');

    const downloaded = await httpRequest(port, 'GET', `/v1/attachments/${binAttachment.id}`, {
      headers: { authorization: `Bearer ${paired.token}` },
    });
    assert.equal(downloaded.statusCode, 200);
    assert.equal(downloaded.headers['content-type'], 'image/png');
    assert.match(downloaded.headers['content-disposition'], /pixel\.png/);
    assert.deepEqual(downloaded.buffer, binBytes);

    convWs.ws.send(JSON.stringify({ type: 'subscribe_thread', conversationId }));
    const initialSnap = await convWs.nextFrame((frame) => frame.type === 'thread_snapshot');
    assert.equal(initialSnap.messages.length, 0);

    const sendRes = await convWs.sendCommand('req-send', 'send_message', {
      conversationId,
      text: 'Please inspect attachments',
      attachmentIds: [jsonAttachment.id, binAttachment.id],
    });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.result.userMessage.attachments.length, 2);

    await convWs.nextFrame(
      (frame) => frame.type === 'thread_event' && frame.event.type === 'turn_completed',
    );

    const messagesRes = await httpRequest(
      port,
      'GET',
      `/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
      { headers: { authorization: `Bearer ${paired.token}` } },
    );
    assert.equal(messagesRes.statusCode, 200, messagesRes.body);
    const messagesPage = JSON.parse(messagesRes.body);
    assert.equal(messagesPage.messages.length, 2);
    assert.deepEqual(
      messagesPage.messages[0].attachments.map((item) => item.id),
      [jsonAttachment.id, binAttachment.id],
    );

    convWs.ws.send(JSON.stringify({ type: 'subscribe_thread', conversationId }));
    const snapAfter = await convWs.nextFrame((frame) => frame.type === 'thread_snapshot');
    assert.equal(snapAfter.messages[0].attachments.length, 2);

    const logsContent = await readFile(daemon1.paths.logFile, 'utf8');
    assert.doesNotMatch(logsContent, new RegExp(pairingGrant.code));
    assert.doesNotMatch(logsContent, new RegExp(paired.token));
    assert.doesNotMatch(logsContent, new RegExp(localGrant.token));

    const revoked = await revokeHostDevice(daemon1.paths.socketFile, localGrant.device.id);
    assert.equal(revoked.revoked, true);
    const revokedStatus = await httpRequest(port, 'GET', '/v1/status', {
      headers: { authorization: `Bearer ${localGrant.token}` },
    });
    assert.equal(revokedStatus.statusCode, 401);

    convWs.ws.close();
  } finally {
    await daemon1.close();
  }

  const daemon2 = await startSkyd({
    homeDir,
    hostApi: { host: '127.0.0.1', port: 0, detectMagicDnsName: async () => null },
  });
  try {
    const id2 = JSON.parse((await httpRequest(daemon2.hostApi.port, 'GET', '/v1/identity')).body);
    assert.equal(id2.hostId, firstHostId);
  } finally {
    await daemon2.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('host WebSocket supports 2-tier subscriptions, streaming, idempotency, abort, admin commands, logs, and device revocation', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-host-ws-'));
  await prepareConfiguredHome(homeDir);

  let turnCount = 0;
  let holdSlowTurn = false;
  let releaseSlowTurn;

  const daemon = await startSkyd({
    homeDir,
    productVersion: 'ws-test-1',
    supervisionMode: 'launchd',
    hostApi: {
      host: '127.0.0.1',
      port: 0,
      detectMagicDnsName: async () => null,
    },
    modelCatalog: {
      listClaudeModels: async () => [
        {
          id: 'anthropic/claude-opus-5-5',
          name: 'Claude Opus 5.5',
          supportedEfforts: ['medium', 'high', 'xhigh'],
        },
      ],
      listPiModels: async () => [
        {
          id: 'openai/gpt-5',
          name: 'GPT-5',
          supportedEfforts: ['medium', 'high', 'xhigh'],
        },
      ],
    },
    runtimeDependencies: {
      createSession: createFakeSessionFactory(
        async (text, emit) => {
          turnCount += 1;
          if (holdSlowTurn) {
            emit({ type: 'text_delta', delta: 'working...' });
            await new Promise((resolve) => {
              releaseSlowTurn = resolve;
            });
            return;
          }
          emit({
            type: 'tool_start',
            toolCallId: `tool-${turnCount}`,
            toolName: 'Bash',
            summary: 'echo hi',
          });
          emit({
            type: 'tool_end',
            toolCallId: `tool-${turnCount}`,
            toolName: 'Bash',
          });
          emit({ type: 'text_delta', delta: 'Hello ' });
          emit({ type: 'text_delta', delta: text });
          emit({ type: 'assistant_message', text: `Hello ${text}` });
          emit({ type: 'turn_end', text: `Hello ${text}` });
        },
        {
          onAbort: async () => {
            releaseSlowTurn?.();
          },
        },
      ),
    },
  });

  try {
    await waitForRuntimeReady(daemon);
    const port = daemon.hostApi.port;

    const jobStore = openScheduledJobStore(daemon.paths);
    jobStore.create({
      id: 'ws-sched-1',
      title: 'Morning Briefing',
      kind: 'once',
      nextRunAt: Date.now() + 60 * 60 * 1_000,
      timezone: 'Asia/Seoul',
      targetChannel: 'app',
      threadStrategy: 'new-root',
      deliveryMode: 'agent',
      prompt: 'Give morning briefing',
      createdAt: Date.now(),
    });
    jobStore.close();

    await assert.rejects(
      () => connectWs(`ws://127.0.0.1:${port}/v1/ws`),
      (error) => error.statusCode === 401,
    );
    await assert.rejects(
      () => connectWs(`ws://127.0.0.1:${port}/v1/ws?token=invalid-token`),
      (error) => error.statusCode === 401,
    );

    const localA = await provisionHostLocalToken(daemon.paths.socketFile, { name: 'Client A' });
    const localB = await provisionHostLocalToken(daemon.paths.socketFile, { name: 'Client B' });

    const clientA = await connectWs(`ws://127.0.0.1:${port}/v1/ws`, {
      authorization: `Bearer ${localA.token}`,
    });
    const clientB = await connectWs(
      `ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(localB.token)}`,
    );

    const helloA = await clientA.nextFrame((frame) => frame.type === 'hello');
    assert.equal(helloA.protocolVersion, 1);
    assert.equal(helloA.deviceId, localA.device.id);
    const helloB = await clientB.nextFrame((frame) => frame.type === 'hello');
    assert.equal(helloB.deviceId, localB.device.id);

    clientA.ws.send(JSON.stringify({ type: 'ping', id: 'p-1' }));
    const pong = await clientA.nextFrame((frame) => frame.type === 'pong');
    assert.equal(pong.id, 'p-1');
    assert.ok(!Number.isNaN(Date.parse(pong.serverTime)));

    clientA.ws.send(JSON.stringify({ type: 'subscribe_shell' }));
    const shellSnap = await clientA.nextFrame((frame) => frame.type === 'shell_snapshot');
    assert.equal(shellSnap.status.productVersion, 'ws-test-1');
    assert.equal(shellSnap.scheduledJobs.length, 1);
    assert.equal(shellSnap.scheduledJobs[0].id, 'ws-sched-1');

    const created = await clientA.sendCommand('c-1', 'create_conversation', {
      title: 'WS Thread',
    });
    assert.equal(created.ok, true);
    const conversationId = created.result.id;

    const upsertedEvent = await clientA.nextFrame(
      (frame) =>
        frame.type === 'shell_event' &&
        frame.event.type === 'conversation_upserted' &&
        frame.event.conversation.id === conversationId,
    );
    assert.equal(upsertedEvent.event.conversation.title, 'WS Thread');

    clientA.ws.send(JSON.stringify({ type: 'subscribe_thread', conversationId }));
    const threadSnap = await clientA.nextFrame((frame) => frame.type === 'thread_snapshot');
    assert.equal(threadSnap.conversationId, conversationId);
    assert.equal(threadSnap.messages.length, 0);
    assert.equal(threadSnap.activeTurn, null);

    const sent1 = await clientA.sendCommand('m-1', 'send_message', {
      conversationId,
      text: 'World',
      commandId: 'idem-1',
    });
    assert.equal(sent1.ok, true);
    assert.equal(sent1.result.deduplicated, false);

    const sentDup = await clientA.sendCommand('m-2', 'send_message', {
      conversationId,
      text: 'World',
      commandId: 'idem-1',
    });
    assert.equal(sentDup.ok, true);
    assert.equal(sentDup.result.deduplicated, true);
    assert.equal(sentDup.result.userMessage.id, sent1.result.userMessage.id);

    const toolRunning = await clientA.nextFrame(
      (frame) =>
        frame.type === 'thread_event' &&
        frame.event.type === 'tool_activity' &&
        frame.event.status === 'running',
    );
    assert.equal(toolRunning.event.toolName, 'Bash');

    const delta1 = await clientA.nextFrame(
      (frame) => frame.type === 'thread_event' && frame.event.type === 'text_delta',
    );
    assert.equal(delta1.event.delta, 'Hello ');

    const completed = await clientA.nextFrame(
      (frame) => frame.type === 'thread_event' && frame.event.type === 'turn_completed',
    );
    assert.match(
      completed.event.message.content,
      /^Hello \[현재 시각: \d{4}-\d{2}-\d{2} \([일월화수목금토]\) \d{2}:\d{2} KST\]\n\nWorld$/,
    );
    assert.equal(turnCount, 1);

    const readRes = await clientA.sendCommand('mr-1', 'mark_read', {
      conversationId,
      seq: completed.event.message.seq,
    });
    assert.equal(readRes.ok, true);

    const updated = await clientA.sendCommand('u-1', 'update_conversation', {
      conversationId,
      title: 'Renamed Thread',
      model: 'anthropic/claude-sonnet-4-6',
      archived: true,
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.result.title, 'Renamed Thread');
    assert.equal(updated.result.model, 'anthropic/claude-sonnet-4-6');
    assert.ok(typeof updated.result.archivedAt === 'number');

    const unarchived = await clientA.sendCommand('u-2', 'update_conversation', {
      conversationId,
      archived: false,
    });
    assert.equal(unarchived.ok, true);
    assert.equal(unarchived.result.archivedAt, undefined);

    clientA.ws.send(JSON.stringify({ type: 'unsubscribe_thread', conversationId }));
    clientA.queue.length = 0;

    await clientA.sendCommand('m-3', 'send_message', {
      conversationId,
      text: 'After Unsubscribe',
    });
    await clientA.nextFrame(
      (frame) => frame.type === 'shell_event' && frame.event.type === 'turn_completed',
    );
    assert.equal(
      clientA.queue.some((frame) => frame.type === 'thread_event'),
      false,
    );

    clientA.ws.send(JSON.stringify({ type: 'subscribe_thread', conversationId }));
    await clientA.nextFrame((frame) => frame.type === 'thread_snapshot');

    holdSlowTurn = true;
    await clientA.sendCommand('m-4', 'send_message', {
      conversationId,
      text: 'Slow turn',
    });
    await clientA.nextFrame(
      (frame) =>
        frame.type === 'thread_event' &&
        frame.event.type === 'text_delta' &&
        frame.event.delta === 'working...',
    );
    const aborted = await clientA.sendCommand('ab-1', 'abort_turn', { conversationId });
    assert.equal(aborted.ok, true);
    assert.equal(aborted.result.aborted, true);
    await clientA.nextFrame(
      (frame) => frame.type === 'thread_event' && frame.event.type === 'turn_interrupted',
    );
    holdSlowTurn = false;

    const deleted = await clientA.sendCommand('d-1', 'delete_conversation', { conversationId });
    assert.equal(deleted.ok, true);
    assert.equal(deleted.result.deleted, true);

    const cfg = await clientA.sendCommand('cfg-1', 'get_configuration');
    assert.equal(cfg.ok, true);
    assert.equal(cfg.result.revision, 1);

    const patchedCfg = await clientA.sendCommand('cfg-2', 'patch_configuration', {
      expectedRevision: 1,
      patch: { effort: 'medium' },
    });
    assert.equal(patchedCfg.ok, true);
    assert.equal(patchedCfg.result.settings.effort, 'medium');

    const setSecret = await clientA.sendCommand('sec-1', 'set_secret', {
      name: 'claudeAgentSdk.oauthToken',
      value: 'sk-ant-oat01-updated-secret',
    });
    assert.equal(setSecret.ok, true);
    assert.equal(setSecret.result.secrets['claudeAgentSdk.oauthToken'].configured, true);

    const delSecret = await clientA.sendCommand('sec-2', 'delete_secret', {
      name: 'claudeAgentSdk.oauthToken',
    });
    assert.equal(delSecret.ok, true);
    assert.equal(delSecret.result.secrets['claudeAgentSdk.oauthToken'].configured, false);

    const restoreSecret = await clientA.sendCommand('sec-3', 'set_secret', {
      name: 'claudeAgentSdk.oauthToken',
      value: 'sk-ant-oat01-restored-secret',
    });
    assert.equal(restoreSecret.ok, true);

    const prompts = await clientA.sendCommand('pr-1', 'get_prompts');
    assert.equal(prompts.ok, true);
    assert.equal(prompts.result.prompts[0].status, 'available');

    const diag = await clientA.sendCommand('dg-1', 'get_diagnostics');
    assert.equal(diag.ok, true);
    assert.ok(Array.isArray(diag.result.checks));

    const modelsDefault = await clientA.sendCommand('md-1', 'get_models');
    assert.equal(modelsDefault.ok, true);
    assert.equal(modelsDefault.result.backend, 'claude-agent-sdk');
    assert.equal(modelsDefault.result.source, 'live');
    assert.deepEqual(modelsDefault.result.models, [
      {
        id: 'anthropic/claude-opus-5-5',
        name: 'Claude Opus 5.5',
        supportedEfforts: ['medium', 'high', 'xhigh'],
      },
    ]);
    assert.ok(!Number.isNaN(Date.parse(modelsDefault.result.fetchedAt)));

    const modelsPi = await clientA.sendCommand('md-2', 'get_models', {
      backend: 'pi',
      refresh: true,
    });
    assert.equal(modelsPi.ok, true);
    assert.equal(modelsPi.result.backend, 'pi');
    assert.equal(modelsPi.result.source, 'live');
    assert.deepEqual(modelsPi.result.models, [
      {
        id: 'openai/gpt-5',
        name: 'GPT-5',
        supportedEfforts: ['medium', 'high', 'xhigh'],
      },
    ]);

    const modelsInvalidBackend = await clientA.sendCommand('md-3', 'get_models', {
      backend: 'not-a-backend',
    });
    assert.equal(modelsInvalidBackend.ok, false);
    assert.equal(modelsInvalidBackend.error.code, 'invalid_value');

    const modelsInvalidRefresh = await clientA.sendCommand('md-4', 'get_models', {
      refresh: 'yes',
    });
    assert.equal(modelsInvalidRefresh.ok, false);
    assert.equal(modelsInvalidRefresh.error.code, 'invalid_request');

    const jobs = await clientA.sendCommand('jb-1', 'list_scheduled_jobs');
    assert.equal(jobs.ok, true);
    assert.equal(jobs.result.jobs.length, 1);

    const cancelJob = await clientA.sendCommand('jb-2', 'cancel_scheduled_job', {
      jobId: 'ws-sched-1',
    });
    assert.equal(cancelJob.ok, true);
    assert.equal(cancelJob.result.cancelled, true);

    clientA.ws.send(JSON.stringify({ type: 'subscribe_logs', cursor: 'nonexistent-cursor' }));
    const logsSnap = await clientA.nextFrame((frame) => frame.type === 'logs_snapshot');
    assert.equal(logsSnap.expired, true);
    assert.ok(logsSnap.records.length > 0);
    clientA.ws.send(JSON.stringify({ type: 'unsubscribe_logs' }));

    const logsCmd = await clientA.sendCommand('lg-1', 'get_logs', { limit: 10 });
    assert.equal(logsCmd.ok, true);
    assert.ok(logsCmd.result.records.length > 0);

    clientA.ws.send(JSON.stringify({ type: 'subscribe_logs', cursor: logsCmd.result.nextCursor }));
    const liveSnap = await clientA.nextFrame((frame) => frame.type === 'logs_snapshot');
    assert.equal(liveSnap.expired, false);

    const devicesCmd = await clientA.sendCommand('dv-1', 'list_devices');
    assert.equal(devicesCmd.ok, true);
    assert.equal(devicesCmd.result.devices.length, 2);

    const pairCmd = await clientA.sendCommand('pc-1', 'create_pairing_code', { label: 'New iPhone' });
    assert.equal(pairCmd.ok, true);
    assert.match(pairCmd.result.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);

    const clientBClosedPromise = clientB.waitForClose();
    const revokeCmd = await clientA.sendCommand('rv-1', 'revoke_device', {
      deviceId: localB.device.id,
    });
    assert.equal(revokeCmd.ok, true);
    assert.equal(revokeCmd.result.revoked, true);

    const closeEvent = await clientBClosedPromise;
    assert.equal(closeEvent.code, 4001);
    assert.equal(closeEvent.reason, 'device_revoked');

    await assert.rejects(
      () => connectWs(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(localB.token)}`),
      (error) => error.statusCode === 401,
    );

    const restartCmd = await clientA.sendCommand('rs-1', 'request_restart');
    assert.equal(restartCmd.ok, true);
    assert.equal(restartCmd.result.accepted, true);
    await daemon.finished;

    clientA.ws.close();
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('host API keeps 127.0.0.1 alive when a secondary Tailscale IP fails to bind', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-host-bind-fallback-'));
  const daemon = await startSkyd({
    homeDir,
    hostApi: {
      port: 0,
      interfaces: {
        lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
        utun9: [{ address: '100.127.254.253', family: 'IPv4', internal: false }],
      },
      detectMagicDnsName: async () => null,
    },
  });
  try {
    assert.ok(daemon.hostApi);
    assert.deepEqual(daemon.hostApi.hosts, ['127.0.0.1']);
    const identityRes = await httpRequest(daemon.hostApi.port, 'GET', '/v1/identity');
    assert.equal(identityRes.statusCode, 200);
    const identity = JSON.parse(identityRes.body);
    assert.deepEqual(identity.tailscaleIps, ['100.127.254.253']);
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('startSkyd enables hostApi by default and exposes status.host', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-host-default-'));
  const previousPort = process.env.SKY_HOST_PORT;
  process.env.SKY_HOST_PORT = '0';
  let daemon;
  try {
    daemon = await startSkyd({ homeDir });
    const daemonStatus = daemon.status();
    assert.ok(daemonStatus.host);
    assert.equal(daemonStatus.host.state, 'listening');
    assert.ok(daemonStatus.host.port > 0);
    assert.ok(daemonStatus.host.hosts.includes('127.0.0.1'));
    assert.equal(daemonStatus.host.error, null);
    assert.equal('slack' in daemonStatus, false);
    assert.equal('admin' in daemonStatus, false);

    const identityRes = await httpRequest(daemonStatus.host.port, 'GET', '/v1/identity');
    assert.equal(identityRes.statusCode, 200);
    assert.equal(JSON.parse(identityRes.body).hostId, daemonStatus.host.hostId);
  } finally {
    if (previousPort === undefined) delete process.env.SKY_HOST_PORT;
    else process.env.SKY_HOST_PORT = previousPort;
    await daemon?.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('sky pair CLI prints pairing code in JSON and human modes and exchanges cleanly', async () => {
  const execFileAsync = promisify(execFile);
  const appRoot = fileURLToPath(new URL('..', import.meta.url));
  const skyEntrypoint = path.join(appRoot, 'dist', 'index.js');
  const runSkyCli = async (args, env) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [skyEntrypoint, ...args], {
        encoding: 'utf8',
        env,
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      return {
        code: typeof error.code === 'number' ? error.code : 1,
        stdout: error.stdout ?? '',
        stderr: error.stderr ?? '',
      };
    }
  };

  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-pair-cli-'));
  const env = { ...process.env, HOME: homeDir };
  delete env.SKY_HOME;

  try {
    const offline = await runSkyCli(['pair', '--json'], env);
    assert.equal(offline.code, 1);
    assert.equal(JSON.parse(offline.stdout).error.code, 'daemon_unavailable');

    const daemon = await startSkyd({
      homeDir,
      hostApi: {
        host: '127.0.0.1',
        port: 0,
        interfaces: {
          lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
          utun4: [{ address: '100.77.88.99', family: 'IPv4', internal: false }],
        },
        detectMagicDnsName: async () => 'mini.tailnet.ts.net',
      },
    });
    try {
      const jsonResult = await runSkyCli(['pair', '--label', 'iPhone', '--json'], env);
      assert.equal(jsonResult.code, 0, jsonResult.stderr || jsonResult.stdout);
      const grant = JSON.parse(jsonResult.stdout);
      assert.match(grant.code, /^[A-Z0-9]{8}$/);
      assert.equal(grant.hostId, daemon.status().host.hostId);
      assert.equal(grant.port, daemon.hostApi.port);
      assert.ok(grant.endpoints.includes('https://mini.tailnet.ts.net'));

      const exchanged = await httpRequest(daemon.hostApi.port, 'POST', '/v1/pair', {
        body: { code: grant.code, deviceName: 'My iPhone', platform: 'ios' },
      });
      assert.equal(exchanged.statusCode, 201, exchanged.body);
      assert.equal(JSON.parse(exchanged.body).device.name, 'My iPhone');

      const humanResult = await runSkyCli(['pair'], env);
      assert.equal(humanResult.code, 0, humanResult.stderr || humanResult.stdout);
      assert.match(humanResult.stdout, /^Pairing code: [A-Z0-9]{8}$/m);
      assert.match(humanResult.stdout, /Host ID:/);
      assert.match(humanResult.stdout, /https:\/\/mini\.tailnet\.ts\.net/);
    } finally {
      await daemon.close();
    }
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('Host WebSocket supports queue, edit, cancel, promote, and steer commands with queue_updated and thread_snapshot', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-host-queue-'));
  await prepareConfiguredHome(homeDir);

  const seenPrompts = [];
  let releaseCurrent;
  const daemon = await startSkyd({
    homeDir,
    hostApi: { host: '127.0.0.1', port: 0, detectMagicDnsName: async () => null },
    runtimeDependencies: {
      createSession: createFakeSessionFactory(
        async (text, emit) => {
          seenPrompts.push(text);
          emit({ type: 'text_delta', delta: `echo:${text}` });
          await new Promise((resolve) => {
            releaseCurrent = resolve;
          });
          emit({ type: 'assistant_message', text: `echo:${text}` });
          emit({ type: 'turn_end', text: `echo:${text}` });
        },
        {
          onAbort: async () => {
            releaseCurrent?.();
          },
        },
      ),
    },
  });

  try {
    await waitForRuntimeReady(daemon);
    const localGrant = await provisionHostLocalToken(daemon.paths.socketFile, {
      name: 'Queue Mac',
    });
    const wsUrl = `ws://127.0.0.1:${daemon.hostApi.port}/v1/ws`;
    const clientA = await connectWs(wsUrl, { authorization: `Bearer ${localGrant.token}` });
    await clientA.nextFrame((frame) => frame.type === 'hello');

    const created = await clientA.sendCommand('c-1', 'create_conversation', { title: 'Queue test' });
    assert.equal(created.ok, true);
    const convId = created.result.id;

    clientA.ws.send(JSON.stringify({ type: 'subscribe_thread', conversationId: convId }));
    const initialSnap = await clientA.nextFrame((frame) => frame.type === 'thread_snapshot');
    assert.deepEqual(initialSnap.queuedMessages, []);

    const firstRes = await clientA.sendCommand('m-1', 'send_message', {
      conversationId: convId,
      text: 'first-turn',
    });
    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.result.queued, false);
    while (seenPrompts.length < 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const q1Res = await clientA.sendCommand('m-2', 'send_message', {
      conversationId: convId,
      text: 'queued-one',
      mode: 'queue',
    });
    assert.equal(q1Res.ok, true);
    assert.equal(q1Res.result.queued, true);
    const q1Id = q1Res.result.queuedMessage.id;

    const qEvent = await clientA.nextFrame(
      (frame) => frame.type === 'thread_event' && frame.event.type === 'queue_updated',
    );
    assert.equal(qEvent.event.queuedMessages.length, 1);
    assert.equal(qEvent.event.queuedMessages[0].text, 'queued-one');

    const updateRes = await clientA.sendCommand('u-1', 'update_queued_message', {
      conversationId: convId,
      queuedMessageId: q1Id,
      text: 'queued-one-edited',
    });
    assert.equal(updateRes.ok, true);
    assert.equal(updateRes.result.queuedMessage.text, 'queued-one-edited');

    const clientB = await connectWs(wsUrl, { authorization: `Bearer ${localGrant.token}` });
    await clientB.nextFrame((frame) => frame.type === 'hello');
    clientB.ws.send(JSON.stringify({ type: 'subscribe_thread', conversationId: convId }));
    const snapB = await clientB.nextFrame((frame) => frame.type === 'thread_snapshot');
    assert.equal(snapB.queuedMessages.length, 1);
    assert.equal(snapB.queuedMessages[0].text, 'queued-one-edited');

    const q2Res = await clientA.sendCommand('m-3', 'send_message', {
      conversationId: convId,
      text: 'queued-two',
      mode: 'queue',
    });
    assert.equal(q2Res.ok, true);
    const q2Id = q2Res.result.queuedMessage.id;

    const cancelRes = await clientA.sendCommand('x-1', 'cancel_queued_message', {
      conversationId: convId,
      queuedMessageId: q2Id,
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.result.cancelled, true);

    const promoteRes = await clientA.sendCommand('p-1', 'promote_queued_message', {
      conversationId: convId,
      queuedMessageId: q1Id,
    });
    assert.equal(promoteRes.ok, true);
    assert.equal(promoteRes.result.userMessage.content, 'queued-one-edited');

    while (seenPrompts.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const steerRes = await clientA.sendCommand('s-1', 'send_message', {
      conversationId: convId,
      text: 'steered-message',
      mode: 'steer',
    });
    assert.equal(steerRes.ok, true);
    assert.equal(steerRes.result.queued, false);

    while (seenPrompts.length < 3) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    releaseCurrent?.();
    await clientA.nextFrame(
      (frame) =>
        frame.type === 'thread_event' &&
        frame.event.type === 'turn_completed' &&
        frame.event.turnId === steerRes.result.turnId,
    );
    assert.deepEqual(
      seenPrompts.map((prompt) => prompt.split('\n\n').at(-1)),
      ['first-turn', 'queued-one-edited', 'steered-message'],
    );

    clientA.ws.close();
    clientB.ws.close();
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('Host WebSocket registers push tokens and suppresses notifications while a conversation is visible', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-host-push-'));
  const { skyRoot } = await prepareConfiguredHome(homeDir);
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  await writeFile(
    path.join(skyRoot, 'push.json'),
    JSON.stringify({
      schemaVersion: 1,
      keyId: 'ABCDE12345',
      teamId: 'TEAM123456',
      topic: 'com.example.sky',
      privateKey,
    }),
    { mode: 0o600 },
  );
  const sent = [];
  const waiters = [];
  const daemon = await startSkyd({
    homeDir,
    hostApi: { host: '127.0.0.1', port: 0, interfaces: {}, detectMagicDnsName: async () => null },
    pushSender: {
      async send(target, notification) {
        sent.push({ target, notification });
        waiters.splice(0).forEach((resolve) => resolve());
        return { kind: 'delivered' };
      },
    },
    runtimeDependencies: {
      createSession: createFakeSessionFactory(async (prompt, emit) => {
        const text = `reply:${prompt.match(/seen|away|dropped-connection/)[0]}`;
        emit({ type: 'text_delta', delta: text });
        emit({ type: 'assistant_message', text });
        emit({ type: 'turn_end', text });
      }),
    },
  });

  try {
    await waitForRuntimeReady(daemon);
    const grant = await provisionHostLocalToken(daemon.paths.socketFile, { name: 'iPhone' });
    const client = await connectWs(`ws://127.0.0.1:${daemon.hostApi.port}/v1/ws`, {
      authorization: `Bearer ${grant.token}`,
    });
    await client.sendCommand('shell', 'get_status');
    client.ws.send(JSON.stringify({ type: 'subscribe_shell' }));
    const shell = await client.nextFrame((frame) => frame.type === 'shell_snapshot');
    const conversationId = shell.mainConversation.id;
    const token = 'ab'.repeat(32);

    for (const payload of [
      { token: 'not-hex', environment: 'sandbox' },
      { token, environment: 'staging' },
    ]) {
      const rejected = await client.sendCommand('bad-token', 'register_push_token', payload);
      assert.equal(rejected.error.code, 'invalid_request');
    }
    const registered = await client.sendCommand('register', 'register_push_token', {
      token,
      environment: 'sandbox',
    });
    assert.deepEqual(registered.result, { registered: true });

    const runTurn = async (text) => {
      const result = await client.sendCommand(`send-${text}`, 'send_message', { conversationId, text });
      assert.equal(result.ok, true);
      await client.nextFrame(
        (frame) =>
          frame.type === 'shell_event' &&
          frame.event.type === 'turn_completed' &&
          frame.event.message.content === `reply:${text}`,
      );
    };

    const visible = await client.sendCommand('visible', 'set_presence', {
      conversationIds: [conversationId],
      revision: 2,
    });
    assert.deepEqual(visible.result, { accepted: true });
    const stale = await client.sendCommand('stale', 'set_presence', {
      conversationIds: [],
      revision: 1,
    });
    assert.deepEqual(stale.result, { accepted: false });
    await runTurn('seen');
    await client.sendCommand('hidden', 'set_presence', { conversationIds: [], revision: 3 });
    assert.deepEqual(sent, []);

    await runTurn('away');
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].target, {
      deviceId: grant.device.id,
      token,
      environment: 'sandbox',
    });
    assert.equal(sent[0].notification.body, 'reply:away');
    assert.equal(sent[0].notification.hostId, grant.hostId);
    assert.equal(sent[0].notification.conversationId, conversationId);

    await client.sendCommand('visible-again', 'set_presence', {
      conversationIds: [conversationId],
      revision: 4,
    });
    await runTurn('dropped-connection');
    assert.equal(sent.length, 1);
    const delivered = new Promise((resolve) => waiters.push(resolve));
    client.ws.terminate();
    await delivered;
    assert.equal(sent[1].notification.body, 'reply:dropped-connection');

    const reconnected = await connectWs(`ws://127.0.0.1:${daemon.hostApi.port}/v1/ws`, {
      authorization: `Bearer ${grant.token}`,
    });
    const unregistered = await reconnected.sendCommand('unregister', 'unregister_push_token');
    assert.deepEqual(unregistered.result, { unregistered: true });
    reconnected.ws.close();
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});
