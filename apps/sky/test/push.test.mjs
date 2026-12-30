import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHostEventBus } from '../dist/conversation/events.js';
import { createApnsSender } from '../dist/push/apns.js';
import {
  deletePushCredentials,
  readPushCredentials,
  writePushCredentials,
} from '../dist/push/credentials.js';
import { createMessagePreview, createPushNotifier } from '../dist/push/notifier.js';
import { openHostAuthStore } from '../dist/skyd/host-auth.js';
import { createSkyHome } from '../dist/sky-home.js';

const { privateKey } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const credentials = {
  keyId: 'ABCDE12345',
  teamId: 'TEAM123456',
  topic: 'com.example.sky',
  privateKey,
};
const target = { deviceId: 'phone', token: 'ab'.repeat(32), environment: 'sandbox' };
const notification = {
  id: 'message-1',
  title: 'Sky',
  body: '안녕하세요',
  hostId: 'host-1',
  conversationId: 'main',
  conversationKind: 'main',
};

function message(overrides = {}) {
  return {
    seq: 1,
    id: 'message-1',
    conversationId: 'main',
    role: 'assistant',
    origin: 'assistant',
    status: 'completed',
    content: '안녕하세요',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function completed(overrides = {}) {
  const record = message(overrides);
  return { type: 'turn_completed', conversationId: record.conversationId, turnId: 't', message: record };
}

function created(overrides = {}) {
  const record = message(overrides);
  return { type: 'message_created', conversationId: record.conversationId, message: record };
}

function createHarness(t, options = {}) {
  const eventBus = createHostEventBus();
  const sent = [];
  const logs = [];
  const removed = [];
  const results = [...(options.results ?? [])];
  const notifier = createPushNotifier({
    hostId: 'host-1',
    eventBus,
    sender: {
      async send(sendTarget, value) {
        sent.push({ target: sendTarget, notification: value });
        return results.shift() ?? { kind: 'delivered' };
      },
    },
    readCredentials: () => ('credentials' in options ? options.credentials : credentials),
    listTargets: () => options.targets ?? [target],
    removeToken: (token) => removed.push(token),
    getConversation: (id) =>
      id === 'main'
        ? { kind: 'main', title: 'Main' }
        : id === 'side'
          ? { kind: 'side', title: '여행 계획' }
          : undefined,
    log: (level, text) => logs.push({ level, text }),
    retryDelaysMs: [1, 1],
    presenceLifetimeMs: options.presenceLifetimeMs ?? 60,
  });
  t.after(() => notifier.close());
  return { eventBus, notifier, sent, logs, removed };
}

test('push credentials are validated and stored in a private file', (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'sky-push-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const home = createSkyHome({ rootDir });

  assert.equal(readPushCredentials(home), undefined);
  assert.equal(deletePushCredentials(home), false);
  writePushCredentials(home, credentials);
  assert.deepEqual(readPushCredentials(home), credentials);
  assert.equal(lstatSync(home.pushFile).mode & 0o777, 0o600);

  assert.throws(() => writePushCredentials(home, { ...credentials, keyId: 'short' }), /keyId/);
  assert.throws(() => writePushCredentials(home, { ...credentials, privateKey: 'nope' }), /parsed/);
  assert.deepEqual(readPushCredentials(home), credentials);

  writeFileSync(home.pushFile, '{', { mode: 0o600 });
  assert.throws(() => readPushCredentials(home), /valid JSON/);
  assert.equal(deletePushCredentials(home), true);
  assert.equal(readPushCredentials(home), undefined);
});

test('APNs sender signs requests and classifies responses', async (t) => {
  const requests = [];
  const responses = [];
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      body += chunk;
    });
    stream.on('end', () => {
      requests.push({ headers, body: JSON.parse(body) });
      const [status, reason] = responses.shift() ?? [200];
      stream.respond({ ':status': status });
      stream.end(reason ? JSON.stringify({ reason }) : '');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const environments = [];
  let nowMs = 1_800_000_000_000;
  const sender = createApnsSender({
    now: () => nowMs,
    origin: (environment) => {
      environments.push(environment);
      return `http://127.0.0.1:${server.address().port}`;
    },
  });

  assert.deepEqual(await sender.send(target, notification, credentials), { kind: 'delivered' });
  const [{ headers, body }] = requests;
  assert.equal(environments[0], 'sandbox');
  assert.equal(headers[':path'], `/3/device/${target.token}`);
  assert.equal(headers['apns-topic'], 'com.example.sky');
  assert.equal(headers['apns-push-type'], 'alert');
  assert.equal(headers['apns-collapse-id'], 'message-1');
  assert.equal(headers['apns-expiration'], '1800086400');
  assert.deepEqual(body, {
    aps: {
      alert: { title: 'Sky', body: '안녕하세요' },
      sound: 'default',
      'thread-id': 'main',
    },
    hostId: 'host-1',
    conversationId: 'main',
    conversationKind: 'main',
  });

  const jwt = headers.authorization.replace(/^bearer /, '');
  const [header, claims, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'ES256', kid: 'ABCDE12345' });
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), {
    iss: 'TEAM123456',
    iat: 1_800_000_000,
  });
  assert.equal(
    verify(
      'sha256',
      Buffer.from(`${header}.${claims}`),
      { key: createPublicKey(privateKey), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    ),
    true,
  );

  const cases = [
    [[410, 'Unregistered'], 'invalid_token'],
    [[400, 'BadDeviceToken'], 'invalid_token'],
    [[403, 'InvalidProviderToken'], 'rejected'],
    [[429, 'TooManyRequests'], 'retryable'],
    [[503, 'ServiceUnavailable'], 'retryable'],
  ];
  for (const [response, kind] of cases) {
    responses.push(response);
    assert.deepEqual(await sender.send(target, notification, credentials), {
      kind,
      reason: response[1],
    });
    assert.equal(requests.at(-1).headers.authorization, headers.authorization);
  }

  nowMs += 60_000;
  responses.push([403, 'ExpiredProviderToken']);
  assert.equal((await sender.send(target, notification, credentials)).kind, 'retryable');
  await sender.send(target, notification, credentials);
  assert.notEqual(requests.at(-1).headers.authorization, headers.authorization);
});

test('APNs sender reports connection failures as retryable', async () => {
  const sender = createApnsSender({ origin: () => 'http://127.0.0.1:1', timeoutMs: 2_000 });
  assert.equal((await sender.send(target, notification, credentials)).kind, 'retryable');
});

test('message previews drop Markdown syntax and truncate by character', () => {
  assert.equal(
    createMessagePreview('## 요약\n\n**중요**: [문서](https://example.com)의 `code`\n\n```ts\nx\n```'),
    '요약 중요: 문서의 code x',
  );
  assert.equal(createMessagePreview('가'.repeat(161)), `${'가'.repeat(160)}…`);
});

test('notifier sends only finished agent messages', async (t) => {
  const { eventBus, sent } = createHarness(t);
  const ignored = [
    created({ id: 'streaming', status: 'streaming', content: '' }),
    created({ id: 'user', role: 'user', origin: 'user' }),
    created({ id: 'promoted', origin: 'promoted' }),
    completed({ id: 'silent', origin: 'proactive', content: 'NOTHING_NEW' }),
    completed({ id: 'empty', content: '  ' }),
    completed({ id: 'unknown', conversationId: 'missing' }),
    { type: 'message_updated', conversationId: 'main', message: message({ status: 'interrupted' }) },
    {
      type: 'message_updated',
      conversationId: 'main',
      message: message({ status: 'failed', origin: 'proactive' }),
    },
  ];
  for (const event of ignored) eventBus.publish(event);
  await delay(5);
  assert.deepEqual(sent, []);

  eventBus.publish(completed({ id: 'reply', conversationId: 'side' }));
  eventBus.publish(created({ id: 'reminder', origin: 'proactive', content: '회의 10분 전' }));
  eventBus.publish(
    created({ id: 'reminder-failed', role: 'system', origin: 'proactive', content: '실행 실패' }),
  );
  eventBus.publish({
    type: 'message_updated',
    conversationId: 'main',
    message: message({ id: 'failed', status: 'failed', content: '부분' }),
  });
  await delay(5);
  assert.deepEqual(
    sent.map(({ notification: value }) => [value.id, value.title, value.body]),
    [
      ['reply', '여행 계획', '안녕하세요'],
      ['reminder', 'Sky', '회의 10분 전'],
      ['reminder-failed', 'Sky', '실행 실패'],
      ['failed', 'Sky', '응답을 완료하지 못했습니다.'],
    ],
  );
  assert.equal(sent[0].notification.conversationKind, 'side');
  assert.equal(sent[0].notification.hostId, 'host-1');
});

test('notifier drops a notification once a viewer confirms presence', async (t) => {
  const { eventBus, notifier, sent } = createHarness(t);
  notifier.presence.update('phone', ['main']);
  eventBus.publish(completed());
  notifier.presence.update('phone', []);
  await delay(90);
  assert.equal(sent.length, 0);

  eventBus.publish(completed({ id: 'after-lock' }));
  await delay(5);
  assert.equal(sent.length, 1);

  notifier.presence.update('phone', ['side']);
  eventBus.publish(completed({ id: 'other-conversation' }));
  await delay(5);
  assert.equal(sent.length, 2);
});

test('notifier delivers held notifications when a viewer disappears', async (t) => {
  const { eventBus, notifier, sent } = createHarness(t);
  notifier.presence.update('phone', ['main']);
  eventBus.publish(completed({ id: 'expired' }));
  await delay(20);
  assert.equal(sent.length, 0);
  await delay(80);
  assert.deepEqual(sent.map((entry) => entry.notification.id), ['expired']);

  notifier.presence.update('phone', ['main']);
  notifier.presence.update('mac', ['main']);
  eventBus.publish(completed({ id: 'disconnected' }));
  notifier.presence.clear('phone');
  await delay(5);
  assert.equal(sent.length, 1);
  notifier.presence.clear('mac');
  await delay(5);
  assert.deepEqual(sent.map((entry) => entry.notification.id), ['expired', 'disconnected']);
});

test('notifier retries transient failures and removes unusable tokens', async (t) => {
  const retried = createHarness(t, {
    results: [{ kind: 'retryable', reason: 'ServiceUnavailable' }, { kind: 'delivered' }],
  });
  retried.eventBus.publish(completed());
  await delay(30);
  assert.equal(retried.sent.length, 2);
  assert.deepEqual(retried.logs, []);

  const invalid = createHarness(t, { results: [{ kind: 'invalid_token', reason: 'Unregistered' }] });
  invalid.eventBus.publish(completed());
  await delay(10);
  assert.deepEqual(invalid.removed, [target.token]);
  assert.equal(invalid.sent.length, 1);

  const exhausted = createHarness(t, {
    results: Array.from({ length: 5 }, () => ({ kind: 'retryable', reason: 'ECONNRESET' })),
  });
  exhausted.eventBus.publish(completed());
  await delay(40);
  assert.equal(exhausted.sent.length, 3);
  assert.equal(exhausted.logs[0].level, 'error');
  assert.equal(exhausted.logs[0].text.includes(target.token), false);

  const unconfigured = createHarness(t, { credentials: undefined });
  unconfigured.eventBus.publish(completed({ id: 'a' }));
  unconfigured.eventBus.publish(completed({ id: 'b' }));
  await delay(5);
  assert.equal(unconfigured.sent.length, 0);
  assert.equal(unconfigured.logs.length, 1);
});

test('device store migrates existing databases and scopes push tokens to active devices', (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'sky-push-db-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'sky.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE devices (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE, is_local INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER
    );
    INSERT INTO devices VALUES ('old', 'Old iPhone', 'ios', 'hash', 0, 1, 1, NULL);
  `);
  legacy.close();

  const store = openHostAuthStore(file);
  t.after(() => store.close());
  assert.deepEqual(store.listPushTargets(), []);
  assert.equal(store.setPushToken('old', 'AB'.repeat(32), 'sandbox'), true);
  assert.deepEqual(store.listPushTargets(), [{ ...target, deviceId: 'old' }]);

  const { device } = store.provisionLocalDevice('New iPhone');
  assert.equal(store.setPushToken(device.id, target.token, 'production'), true);
  assert.deepEqual(store.listPushTargets(), [
    { deviceId: device.id, token: target.token, environment: 'production' },
  ]);
  assert.equal(store.setPushToken('missing', 'cd'.repeat(32), 'sandbox'), false);

  store.revokeDevice(device.id);
  assert.deepEqual(store.listPushTargets(), []);
  assert.equal(store.setPushToken(device.id, target.token, 'sandbox'), false);
  store.setPushToken('old', target.token, 'sandbox');
  assert.equal(store.clearPushToken('old'), true);
  assert.equal(store.clearPushToken('old'), false);
});
