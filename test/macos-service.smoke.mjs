import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = process.env.SKY_MACOS_APP ?? path.join(root, 'dist/macos/Sky.app');

function udsRequest(socketPath, method, requestPath, bodyValue) {
  const body = bodyValue === undefined ? undefined : JSON.stringify(bodyValue);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path: requestPath,
        method,
        timeout: 2_000,
        headers: body === undefined
          ? { accept: 'application/json' }
          : {
              accept: 'application/json',
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            },
      },
      (response) => {
        let responseBody = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (responseBody += chunk));
        response.on('end', () => {
          try {
            resolve({ statusCode: response.statusCode, body: JSON.parse(responseBody) });
          } catch (error) {
            reject(error);
          }
        });
        response.on('error', reject);
      },
    );
    request.on('timeout', () => request.destroy(new Error('control request timed out')));
    request.on('error', reject);
    request.end(body);
  });
}

async function waitForHost(child, socketPath, stderr) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, stderr());
    assert.equal(child.signalCode, null, stderr());
    try {
      const response = await udsRequest(socketPath, 'GET', '/status');
      if (response.statusCode === 200 && response.body.host?.state === 'listening') {
        return response.body;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`bundled host did not start: ${lastError}\n${stderr()}`);
}

test('Sky.app satisfies SMAppService bundle contract and preserves host data across restarts', { timeout: 120_000 }, async () => {
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, 'arm64');

  const temporary = await mkdtemp(path.join(os.tmpdir(), 'sky-service-'));
  const installed = path.join(temporary, 'Applications With Spaces/Sky.app');
  const skyHome = path.join(temporary, 'sky-home');
  const home = path.join(temporary, 'home');
  const run = (executable, args, options = {}) => execFileSync(executable, args, {
    encoding: 'utf8',
    timeout: 60_000,
    ...options,
  });

  let child;
  try {
    await cp(bundle, installed, { recursive: true });
    const contents = path.join(installed, 'Contents');
    const infoPlistPath = path.join(contents, 'Info.plist');
    const plistFile = path.join(contents, 'Library/LaunchAgents/com.jakdo.sky.skyd.plist');
    const skyBinary = path.join(contents, 'MacOS/Sky');
    const skydBinary = path.join(contents, 'MacOS/skyd');

    const infoPlist = JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', infoPlistPath]));
    assert.equal(infoPlist.CFBundleIdentifier, 'com.jakdo.sky');
    assert.equal(infoPlist.CFBundleExecutable, 'Sky');
    assert.equal(infoPlist.LSMinimumSystemVersion, '13.0');

    const linkedLibraries = run('/usr/bin/otool', ['-L', skyBinary]);
    assert.match(linkedLibraries, /ServiceManagement\.framework/);

    const plist = JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistFile]));
    assert.equal(plist.Label, 'com.ty91.skyd');
    assert.equal(plist.BundleProgram, 'Contents/MacOS/skyd');
    assert.deepEqual(plist.ProgramArguments, ['skyd', '--foreground', '--supervised']);
    assert.deepEqual(plist.AssociatedBundleIdentifiers, ['com.jakdo.sky']);
    assert.equal(plist.ExitTimeOut, 30);
    assert.equal(plist.KeepAlive, true);
    assert.equal(plist.RunAtLoad, true);

    const bundleId = `com.jakdo.sky.test-${randomUUID().toLowerCase()}`;
    plist.Label = `${bundleId}.skyd`;
    plist.AssociatedBundleIdentifiers = [bundleId];
    plist.EnvironmentVariables.SKY_HOME = skyHome;
    plist.EnvironmentVariables.HOME = home;
    plist.EnvironmentVariables.PI_CODING_AGENT_DIR = path.join(temporary, 'pi');
    plist.ProgramArguments.push('--host-port', '0');

    run('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', bundleId, infoPlistPath]);
    await writeFile(plistFile, JSON.stringify(plist));
    run('/usr/bin/plutil', ['-convert', 'xml1', plistFile]);

    if (process.env.SKY_DESKTOP_SIGNER) {
      run(process.env.SKY_DESKTOP_SIGNER, [installed]);
    } else {
      run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', installed]);
    }
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', installed]);

    await mkdir(skyHome, { recursive: true });
    await mkdir(home, { recursive: true });
    const settings = `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      agentBackend: 'pi',
      model: 'anthropic/claude-sonnet-4-6',
      workspace: path.join(skyHome, 'workspace'),
    })}\n`;
    await writeFile(path.join(skyHome, 'settings.json'), settings);

    const databaseFile = path.join(skyHome, 'sky.db');
    const database = new DatabaseSync(databaseFile);
    database.exec("CREATE TABLE preserved_data (value TEXT); INSERT INTO preserved_data VALUES ('keep me');");
    database.close();

    const env = {
      HOME: home,
      SKY_HOME: skyHome,
      PATH: '/usr/bin:/bin',
      PI_CODING_AGENT_DIR: path.join(temporary, 'pi'),
      XDG_CACHE_HOME: path.join(temporary, 'cache'),
      XDG_CONFIG_HOME: path.join(temporary, 'config'),
      XDG_DATA_HOME: path.join(temporary, 'data'),
    };
    child = spawn(skydBinary, ['--foreground', '--host-port', '0'], {
      cwd: temporary,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));

    const socketPath = path.join(skyHome, 'run/skyd.sock');
    const statusDocument = await waitForHost(child, socketPath, () => stderr);
    assert.equal(statusDocument.host.state, 'listening');
    assert.ok(statusDocument.host.port > 0);

    const localToken = await udsRequest(socketPath, 'POST', '/host/local-token', { name: 'Mac mini' });
    assert.equal(localToken.statusCode, 201);
    assert.equal(typeof localToken.body.token, 'string');

    const pairingCode = await udsRequest(socketPath, 'POST', '/host/pairing-codes', { label: 'iPhone' });
    assert.equal(pairingCode.statusCode, 201);
    assert.equal(typeof pairingCode.body.code, 'string');

    const devices = await udsRequest(socketPath, 'GET', '/host/devices');
    assert.equal(devices.statusCode, 200);
    assert.equal(Array.isArray(devices.body.devices), true);
    assert.equal(devices.body.devices.length, 1);

    const ws = new WebSocket(
      `ws://127.0.0.1:${statusDocument.host.port}/v1/ws?token=${encodeURIComponent(localToken.body.token)}`,
    );
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for websocket hello')), 5_000);
      ws.addEventListener('message', (event) => {
        const frame = JSON.parse(String(event.data));
        if (frame.type === 'hello') {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('websocket connection failed'));
      });
    });

    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    const [code, signal] = await Promise.race([
      exit,
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error(`host hung during shutdown with active websocket\n${stderr}`)), 10_000),
      ),
    ]);
    ws.close();
    assert.equal(code, 0, `host shutdown signal: ${signal}\n${stderr}`);
    assert.equal(existsSync(socketPath), false, 'control socket should be removed on clean shutdown');
    child = undefined;

    assert.equal(await readFile(path.join(skyHome, 'settings.json'), 'utf8'), settings);
    const verifyDb = new DatabaseSync(databaseFile, { readOnly: true });
    try {
      assert.equal(verifyDb.prepare('SELECT value FROM preserved_data').get().value, 'keep me');
      assert.equal(
        verifyDb.prepare("SELECT name FROM sqlite_master WHERE name = 'conversations'").get().name,
        'conversations',
      );
    } finally {
      verifyDb.close();
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    await rm(temporary, { recursive: true, force: true });
  }
});
