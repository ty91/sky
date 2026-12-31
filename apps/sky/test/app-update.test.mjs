import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  AppUpdateError,
  compareVersions,
  installAppUpdate,
  readAppBundleIdentity,
  resolveAppBundlePath,
  resolveReleaseBaseUrl,
  verifyAppBundle,
} from '../dist/app-update.js';
import { openConversationStore } from '../dist/conversation/store.js';
import { startSkyd } from '../dist/skyd/app.js';
import { createAppUpdater } from '../dist/skyd/app-updater.js';
import { provisionHostLocalToken } from '../dist/skyd/control-uds.js';

const execFileAsync = promisify(execFile);
const darwinOnly = { skip: process.platform !== 'darwin' };

async function createBundle(directory, version, identifier = 'com.jakdo.sky') {
  const appPath = path.join(directory, 'Sky.app');
  await mkdir(path.join(appPath, 'Contents/MacOS'), { recursive: true });
  await writeFile(
    path.join(appPath, 'Contents/Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${identifier}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`,
  );
  await writeFile(path.join(appPath, 'Contents/marker'), version);
  return appPath;
}

async function createFixture(t, { corruptChecksum = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sky-app-update-test-'));
  const applications = path.join(root, 'Applications With Spaces');
  const appPath = await createBundle(applications, '1.0.0');
  const release = await createBundle(path.join(root, 'release'), '1.1.0');
  const archive = path.join(root, 'Sky.zip');
  await execFileAsync('/usr/bin/ditto', ['-c', '-k', '--keepParent', release, archive]);
  const data = await readFile(archive);
  const digest = createHash('sha256').update(corruptChecksum ? 'other' : data).digest('hex');
  const name = 'Sky-1.1.0-darwin-arm64.zip';
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    if (request.url === `/releases/download/v1.1.0/${name}`) response.end(data);
    else if (request.url === `/releases/download/v1.1.0/${name}.sha256`) {
      response.end(`${digest}  ${name}\n`);
    } else response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  return {
    applications,
    appPath,
    requests,
    options: {
      appPath,
      version: '1.1.0',
      releaseBaseUrl: `http://127.0.0.1:${server.address().port}/releases`,
      lockFile: path.join(root, 'update.lock'),
      verifyBundle: async () => {},
    },
  };
}

function rejectsWith(code) {
  return (error) => error instanceof AppUpdateError && error.code === code;
}

test('app versions follow release ordering', () => {
  assert.equal(compareVersions('0.2.17', '0.2.16'), 1);
  assert.equal(compareVersions('0.2.9', '0.2.10'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.2'), 1);
  assert.equal(compareVersions('1.0.0-rc.10', '1.0.0-rc.2'), 1);
  assert.throws(() => compareVersions('../1.0.0', '1.0.0'), rejectsWith('invalid_version'));
});

test('only the bundled host resolves an app path', () => {
  assert.equal(
    resolveAppBundlePath('/Applications/Sky.app/Contents/MacOS/skyd'),
    '/Applications/Sky.app',
  );
  assert.equal(resolveAppBundlePath('/Users/me/.local/bin/sky'), undefined);
  assert.throws(() => resolveReleaseBaseUrl('file:///tmp'));
});

test('an update replaces the whole app and removes its staging files', darwinOnly, async (t) => {
  const fixture = await createFixture(t);
  const phases = [];
  let verified;
  const result = await installAppUpdate({
    ...fixture.options,
    onPhase: (phase) => phases.push(phase),
    verifyBundle: async (_appPath, expected) => {
      verified = expected;
    },
  });
  assert.deepEqual(result, { changed: true, previousVersion: '1.0.0', version: '1.1.0' });
  assert.deepEqual(phases, ['downloading', 'verifying', 'installing']);
  assert.deepEqual(verified, { identifier: 'com.jakdo.sky', version: '1.1.0' });
  assert.equal((await readAppBundleIdentity(fixture.appPath)).version, '1.1.0');
  assert.equal(await readFile(path.join(fixture.appPath, 'Contents/marker'), 'utf8'), '1.1.0');
  assert.deepEqual(await readdir(fixture.applications), ['Sky.app']);

  const requestCount = fixture.requests.length;
  assert.equal((await installAppUpdate(fixture.options)).changed, false);
  assert.equal(fixture.requests.length, requestCount);
});

test('failed updates keep the installed app', darwinOnly, async (t) => {
  const corrupted = await createFixture(t, { corruptChecksum: true });
  await assert.rejects(installAppUpdate(corrupted.options), rejectsWith('verification_failed'));

  const fixture = await createFixture(t);
  await assert.rejects(
    installAppUpdate({
      ...fixture.options,
      verifyBundle: async () => {
        throw new Error('bad signature');
      },
    }),
    rejectsWith('verification_failed'),
  );
  await assert.rejects(
    installAppUpdate({ ...fixture.options, version: '1.2.0' }),
    rejectsWith('release_unavailable'),
  );
  await assert.rejects(
    installAppUpdate({ ...fixture.options, version: '0.9.0' }),
    rejectsWith('update_not_newer'),
  );
  await assert.rejects(
    installAppUpdate({
      ...fixture.options,
      verifyBundle: (appPath) => rm(appPath, { recursive: true }),
    }),
    rejectsWith('install_failed'),
  );
  for (const { appPath, applications } of [corrupted, fixture]) {
    assert.equal((await readAppBundleIdentity(appPath)).version, '1.0.0');
    assert.deepEqual(await readdir(applications), ['Sky.app']);
  }
});

test('concurrent updates are rejected and stale locks are replaced', darwinOnly, async (t) => {
  const fixture = await createFixture(t);
  await writeFile(fixture.options.lockFile, String(process.pid));
  await assert.rejects(installAppUpdate(fixture.options), rejectsWith('update_in_progress'));
  await writeFile(fixture.options.lockFile, '999999999');
  assert.equal((await installAppUpdate(fixture.options)).changed, true);
});

test('unsigned apps fail signature verification', darwinOnly, async (t) => {
  const fixture = await createFixture(t);
  await assert.rejects(
    verifyAppBundle(fixture.appPath, { identifier: 'com.jakdo.sky', version: '1.0.0' }),
  );
});

function updaterFixture(overrides = {}) {
  const calls = { install: [], restart: 0 };
  let finish;
  const updater = createAppUpdater({
    appPath: '/Applications/Sky.app',
    currentVersion: '1.0.0',
    activeWorkCount: () => 2,
    requestRestart: () => {
      calls.restart += 1;
      return { ok: true };
    },
    log: () => {},
    install: (options) => {
      calls.install.push(options);
      return new Promise((resolve, reject) => {
        finish = { resolve, reject, phase: options.onPhase };
      });
    },
    ...overrides,
  });
  return { updater, calls, finish: () => finish };
}

test('the host reports update progress and restarts after installation', async () => {
  const { updater, calls, finish } = updaterFixture();
  assert.equal(updater.status().state, 'idle');
  assert.equal(updater.status().activeWorkCount, 2);
  assert.equal(updater.start('1.1.0').state, 'downloading');
  assert.equal(updater.start('1.1.0').state, 'downloading');
  assert.throws(() => updater.start('1.2.0'), rejectsWith('update_in_progress'));
  finish().phase('verifying');
  assert.equal(updater.status().state, 'verifying');
  finish().resolve({ changed: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updater.status().state, 'restarting');
  assert.equal(calls.install.length, 1);
  assert.equal(calls.restart, 1);
});

test('the host keeps failures and allows a retry', async () => {
  const { updater, finish } = updaterFixture();
  updater.start('1.1.0');
  finish().reject(new AppUpdateError('release_unavailable', 'offline'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updater.status().state, 'failed');
  assert.deepEqual(updater.status().error, { code: 'release_unavailable', message: 'offline' });
  assert.equal(updater.start('1.1.0').error, null);
  assert.throws(() => updaterFixture().updater.start('1.0.0'), rejectsWith('update_not_newer'));
  const unsupported = updaterFixture({ appPath: undefined }).updater;
  assert.equal(unsupported.status().supported, false);
  assert.throws(() => unsupported.start('1.1.0'), rejectsWith('update_unsupported'));
});

test('paired devices start an app update over the host API and the host drains for restart', async (t) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-app-update-host-'));
  let finishInstall;
  const installs = [];
  const daemon = await startSkyd({
    homeDir,
    productVersion: '1.0.0',
    supervisionMode: 'launchd',
    hostApi: { host: '127.0.0.1', port: 0, detectMagicDnsName: async () => null },
    appUpdate: {
      appPath: '/Applications/Sky.app',
      install: (options) => {
        installs.push(options);
        return new Promise((resolve) => {
          finishInstall = resolve;
        });
      },
    },
  });
  t.after(async () => {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  });
  const { token } = await provisionHostLocalToken(daemon.paths.socketFile);
  const url = `http://127.0.0.1:${daemon.hostApi.port}/v1/update`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const post = (body) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });

  assert.equal((await fetch(url)).status, 401);
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ version: '../1.1.0' })).status, 400);
  assert.equal((await post({ version: '1.0.0' })).status, 409);
  assert.equal(installs.length, 0);

  const accepted = await post({ version: '1.1.0' });
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), {
    supported: true,
    currentVersion: '1.0.0',
    state: 'downloading',
    targetVersion: '1.1.0',
    error: null,
    activeWorkCount: 0,
  });
  assert.equal((await (await fetch(url, { headers })).json()).state, 'downloading');
  assert.equal(installs[0].version, '1.1.0');
  finishInstall({ changed: true });
  await daemon.finished;
  await assert.rejects(fetch(url, { headers }));
});

test('schema migration keeps a backup of the previous database', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sky-schema-backup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'sky.db');
  openConversationStore(file).close();
  assert.deepEqual((await readdir(directory)).filter((name) => name.endsWith('.backup')), []);

  const database = new DatabaseSync(file);
  database.exec("UPDATE schema_meta SET value = '7' WHERE name = 'conversation_schema_version'");
  database.exec("CREATE TABLE preserved (value TEXT); INSERT INTO preserved VALUES ('keep')");
  database.close();
  openConversationStore(file).close();

  const backup = path.join(directory, 'sky.db.schema-7.backup');
  assert.equal((await stat(backup)).mode & 0o777, 0o600);
  const restored = new DatabaseSync(backup, { readOnly: true });
  try {
    assert.equal(restored.prepare('SELECT value FROM preserved').get().value, 'keep');
    assert.equal(restored.prepare('SELECT value FROM schema_meta').get().value, '7');
  } finally {
    restored.close();
  }
});
