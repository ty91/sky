import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const skyEntrypoint = path.join(appRoot, 'dist', 'index.js');
const fakeLaunchctl = fileURLToPath(new URL('../../../test/helpers/fake-launchctl.mjs', import.meta.url));
const fakeSkyd = fileURLToPath(new URL('../../../test/helpers/fake-skyd.mjs', import.meta.url));

async function setup() {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-launch-agent-'));
  const binDir = path.join(homeDir, 'bin');
  const stateFile = path.join(homeDir, 'launchctl-state.json');
  const readyFile = path.join(homeDir, 'fake-skyd-ready');
  await mkdir(binDir, { recursive: true });
  await writeFile(
    path.join(binDir, 'launchctl'),
    '#!/bin/sh\nexec "$SKY_TEST_NODE" "$SKY_TEST_FAKE_LAUNCHCTL" "$@"\n',
  );
  await chmod(path.join(binDir, 'launchctl'), 0o755);
  await symlink(process.execPath, path.join(binDir, 'skyd'));

  const env = {
    ...process.env,
    HOME: homeDir,
    PATH: [binDir, process.env.PATH ?? ''].join(path.delimiter),
    SKY_TEST_NODE: process.execPath,
    SKY_TEST_FAKE_LAUNCHCTL: fakeLaunchctl,
    SKY_FAKE_LAUNCHCTL_STATE: stateFile,
    SKY_FAKE_DAEMON: fakeSkyd,
    SKY_FAKE_DAEMON_READY_FILE: readyFile,
  };
  return {
    homeDir,
    binDir,
    stateFile,
    readyFile,
    plistFile: path.join(
      homeDir,
      'Library',
      'LaunchAgents',
      'com.ty91.skyd.plist',
    ),
    env,
  };
}

async function runCli(args, env) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [skyEntrypoint, ...args], {
      encoding: 'utf8',
      env,
      maxBuffer: 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    };
  }
}

async function readState(stateFile) {
  return JSON.parse(await readFile(stateFile, 'utf8'));
}

async function stopFakeDaemon(stateFile) {
  try {
    const { pid } = await readState(stateFile);
    if (pid) process.kill(pid, 'SIGTERM');
  } catch {
    // A test may fail before fake launchd creates its state file.
  }
}

async function cleanup(context) {
  await stopFakeDaemon(context.stateFile);
  await rm(context.homeDir, { recursive: true, force: true });
}

async function parsePlist(plistFile) {
  const { stdout } = await execFileAsync(
    'plutil',
    ['-convert', 'json', '-o', '-', plistFile],
    { encoding: 'utf8' },
  );
  return JSON.parse(stdout);
}

test('service install reports a runtime-neutral error when skyd is not on PATH', async () => {
  const context = await setup();
  try {
    await unlink(path.join(context.binDir, 'skyd'));
    const result = await runCli(['service', 'install', '--json'], {
      ...context.env,
      PATH: context.binDir,
    });
    assert.equal(result.code, 1, result.stderr || result.stdout);
    const output = JSON.parse(result.stdout);
    assert.equal(output.error.code, 'skyd_wrapper_not_found');
    assert.match(output.error.message, /skyd executable/);
    assert.match(output.error.message, /\.local\/bin/);
    assert.match(output.error.message, /raw\.githubusercontent\.com\/ty91\/sky\/main\/install\.sh/);
    assert.doesNotMatch(output.error.message, /package|wrapper/i);
  } finally {
    await cleanup(context);
  }
});

function previousPlist(oldWrapper, nodeDir) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.ty91.skyd</string>
  <key>ProgramArguments</key><array><string>${oldWrapper}</string><string>--foreground</string></array>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${nodeDir}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
</dict>
</plist>
`;
}

test('CLI manages a persistent LaunchAgent without restarting an unchanged plist', { timeout: 60_000 }, async () => {
  const context = await setup();
  const settingsFile = path.join(context.homeDir, '.sky', 'settings.json');
  try {
    await mkdir(path.dirname(settingsFile), { recursive: true });
    await writeFile(settingsFile, '{"preserved":true}\n');

    const installed = await runCli(['service', 'install', '--json'], context.env);
    assert.equal(installed.code, 0, installed.stderr || installed.stdout);
    const installedJson = JSON.parse(installed.stdout);
    assert.equal(installedJson.ok, true);
    assert.equal(installedJson.changed, true);
    assert.equal(installedJson.status.control.status.runtime.state, 'ready');
    assert.equal(installedJson.status.launchd.autostart, true);

    const plist = await parsePlist(context.plistFile);
    assert.deepEqual(Object.keys(plist).toSorted(), [
      'EnvironmentVariables',
      'ExitTimeOut',
      'KeepAlive',
      'Label',
      'ProcessType',
      'ProgramArguments',
      'StandardErrorPath',
      'StandardOutPath',
      'Umask',
    ]);
    assert.equal(plist.Label, 'com.ty91.skyd');
    assert.deepEqual(plist.ProgramArguments, [
      path.join(context.binDir, 'skyd'),
      '--foreground',
      '--supervised',
    ]);
    assert.equal(plist.KeepAlive, true);
    assert.equal(plist.ProcessType, 'Standard');
    assert.equal(plist.Umask, 0o77);
    assert.equal(plist.ExitTimeOut, 30);
    assert.equal(
      plist.StandardOutPath,
      path.join(context.homeDir, '.sky', 'logs', 'launchd.stdout.log'),
    );
    assert.equal(
      plist.StandardErrorPath,
      path.join(context.homeDir, '.sky', 'logs', 'launchd.stderr.log'),
    );
    assert.deepEqual(Object.keys(plist.EnvironmentVariables).toSorted(), ['HOME', 'PATH']);
    assert.equal(plist.EnvironmentVariables.HOME, context.homeDir);
    assert.doesNotMatch(JSON.stringify(plist), /SLACK|CLAUDE|TOKEN|RunAtLoad|ThrottleInterval/i);

    const firstState = await readState(context.stateFile);
    const reconciled = await runCli(['service', 'install', '--json'], context.env);
    assert.equal(reconciled.code, 0, reconciled.stderr || reconciled.stdout);
    assert.equal(JSON.parse(reconciled.stdout).changed, false);
    const secondState = await readState(context.stateFile);
    assert.equal(secondState.bootstrapCount, firstState.bootstrapCount);
    assert.equal(secondState.pid, firstState.pid);

    const status = await runCli(['status', '--json'], context.env);
    assert.equal(status.code, 0, status.stderr || status.stdout);
    assert.equal(JSON.parse(status.stdout).status.launchd.pid, firstState.pid);

    const serviceStatus = await runCli(['service', 'status', '--json'], context.env);
    assert.equal(serviceStatus.code, 0, serviceStatus.stderr || serviceStatus.stdout);
    assert.equal(JSON.parse(serviceStatus.stdout).status.launchd.pid, firstState.pid);

    const restarted = await runCli(['restart', '--json'], context.env);
    assert.equal(restarted.code, 0, restarted.stderr || restarted.stdout);
    const restartedState = await readState(context.stateFile);
    assert.notEqual(restartedState.pid, firstState.pid);
    assert.equal(restartedState.kickstartCount, 0);
    assert.notEqual(
      JSON.parse(restarted.stdout).status.control.status.instanceId,
      installedJson.status.control.status.instanceId,
    );

    const stopped = await runCli(['stop', '--json'], context.env);
    assert.equal(stopped.code, 0, stopped.stderr || stopped.stdout);
    assert.equal((await readState(context.stateFile)).loaded, false);
    assert.equal((await stat(context.plistFile)).isFile(), true);

    const restartWhileStopped = await runCli(['restart', '--json'], context.env);
    assert.equal(restartWhileStopped.code, 1);
    assert.equal(JSON.parse(restartWhileStopped.stdout).error.code, 'service_not_loaded');
    assert.equal((await readState(context.stateFile)).bootstrapCount, 1);

    const started = await runCli(['start', '--json'], context.env);
    assert.equal(started.code, 0, started.stderr || started.stdout);
    assert.equal((await readState(context.stateFile)).bootstrapCount, 2);

    const runningState = await readState(context.stateFile);
    process.kill(runningState.pid, 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const unresponsive = await runCli(['restart', '--json'], context.env);
    assert.equal(unresponsive.code, 1);
    assert.equal(JSON.parse(unresponsive.stdout).error.code, 'daemon_unresponsive');
    assert.equal((await readState(context.stateFile)).kickstartCount, 0);

    const forced = await runCli(['restart', '--force', '--json'], context.env);
    assert.equal(forced.code, 0, forced.stderr || forced.stdout);
    assert.equal((await readState(context.stateFile)).kickstartCount, 1);

    const uninstalled = await runCli(['service', 'uninstall', '--json'], context.env);
    assert.equal(uninstalled.code, 0, uninstalled.stderr || uninstalled.stdout);
    assert.equal(JSON.parse(uninstalled.stdout).status.launchd.autostart, false);
    await assert.rejects(stat(context.plistFile), { code: 'ENOENT' });
    assert.equal(await readFile(settingsFile, 'utf8'), '{"preserved":true}\n');
  } finally {
    await cleanup(context);
  }
});

test('service install records an absolute SKY_HOME override for launchd', { timeout: 60_000 }, async () => {
  const context = await setup();
  const customRoot = path.join(context.homeDir, 'custom-sky-home');
  const env = { ...context.env, SKY_HOME: customRoot };
  try {
    const installed = await runCli(['service', 'install', '--json'], env);
    assert.equal(installed.code, 0, installed.stderr || installed.stdout);

    const plist = await parsePlist(context.plistFile);
    assert.equal(plist.StandardOutPath, path.join(customRoot, 'logs', 'launchd.stdout.log'));
    assert.equal(plist.StandardErrorPath, path.join(customRoot, 'logs', 'launchd.stderr.log'));
    assert.equal(plist.EnvironmentVariables.SKY_HOME, customRoot);
  } finally {
    await cleanup(context);
  }
});

test('service install preserves only the explicit Claude diagnostics opt-in', { timeout: 60_000 }, async () => {
  const context = await setup();
  try {
    const installed = await runCli(['service', 'install', '--json'], {
      ...context.env,
      SKY_CLAUDE_DIAGNOSTICS: '1',
    });
    assert.equal(installed.code, 0, installed.stderr || installed.stdout);

    const plist = await parsePlist(context.plistFile);
    assert.equal(plist.EnvironmentVariables.SKY_CLAUDE_DIAGNOSTICS, '1');
    assert.doesNotMatch(JSON.stringify(plist), /CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY/);
  } finally {
    await cleanup(context);
  }
});

test('unhealthy startup states are reported as completed but non-zero', { timeout: 30_000 }, async (t) => {
  for (const runtimeState of ['needs_configuration', 'degraded']) {
    await t.test(runtimeState, async () => {
      const context = await setup();
      try {
        const result = await runCli(['service', 'install', '--json'], {
          ...context.env,
          SKY_FAKE_RUNTIME_STATE: runtimeState,
        });
        assert.equal(result.code, 1);
        const output = JSON.parse(result.stdout);
        assert.equal(output.ok, false);
        assert.equal(output.status.control.status.runtime.state, runtimeState);
        assert.equal(output.rollback.attempted, false);
      } finally {
        await cleanup(context);
      }
    });
  }
});

test('the plist records only the skyd directory and standard system paths', { timeout: 30_000 }, async () => {
  const context = await setup();
  const nodeDir = path.join(context.homeDir, 'stable-node-bin');
  try {
    await mkdir(nodeDir, { recursive: true });
    await symlink(process.execPath, path.join(nodeDir, 'node'));

    const installed = await runCli(['service', 'install', '--json'], {
      ...context.env,
      PATH: [nodeDir, context.binDir, context.env.PATH].join(path.delimiter),
    });
    assert.equal(installed.code, 0, installed.stderr || installed.stdout);

    const plist = await parsePlist(context.plistFile);
    assert.deepEqual(plist.EnvironmentVariables.PATH.split(path.delimiter), [
      context.binDir,
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ]);
    assert.equal(plist.EnvironmentVariables.PATH.split(path.delimiter).includes(nodeDir), false);
  } finally {
    await cleanup(context);
  }
});

test('service install reconciles a previous LaunchAgent that recorded a node directory', { timeout: 30_000 }, async () => {
  const context = await setup();
  const nodeDir = path.join(context.homeDir, 'node@24', 'bin');
  const oldPlist = previousPlist('/opt/sky/old-skyd', nodeDir);
  try {
    await mkdir(path.dirname(context.plistFile), { recursive: true });
    await writeFile(context.plistFile, oldPlist);
    await execFileAsync(path.join(context.binDir, 'launchctl'), [
      'bootstrap',
      'gui/501',
      context.plistFile,
    ], { env: context.env });

    const result = await runCli(['service', 'install', '--json'], context.env);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout).changed, true);
    const plist = await parsePlist(context.plistFile);
    assert.deepEqual(plist.EnvironmentVariables.PATH.split(path.delimiter), [
      context.binDir,
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ]);
    assert.equal(plist.EnvironmentVariables.PATH.split(path.delimiter).includes(nodeDir), false);
    assert.equal((await readState(context.stateFile)).bootstrapCount, 2);
  } finally {
    await cleanup(context);
  }
});

test('a failed node PATH reconcile restores and reboots the previous LaunchAgent', { timeout: 30_000 }, async () => {
  const context = await setup();
  const oldWrapper = '/opt/sky/old-skyd';
  const oldPlist = previousPlist(oldWrapper, path.join(context.homeDir, 'node@24', 'bin'));
  try {
    await mkdir(path.dirname(context.plistFile), { recursive: true });
    await writeFile(context.plistFile, oldPlist);
    await execFileAsync(path.join(context.binDir, 'launchctl'), [
      'bootstrap',
      'gui/501',
      context.plistFile,
    ], { env: context.env });

    const result = await runCli(['service', 'install', '--json'], {
      ...context.env,
      SKY_FAKE_FAIL_BOOTSTRAP_MATCH: path.join(context.binDir, 'skyd'),
    });
    assert.equal(result.code, 1);
    const output = JSON.parse(result.stdout);
    assert.equal(output.error.code, 'reconcile_failed');
    assert.deepEqual(output.rollback, {
      attempted: true,
      succeeded: true,
      message: 'The previous LaunchAgent was restored.',
    });
    assert.equal(await readFile(context.plistFile, 'utf8'), oldPlist);
    const state = await readState(context.stateFile);
    assert.equal(state.loaded, true);
    assert.equal(state.bootstrapCount, 2);
  } finally {
    await cleanup(context);
  }
});

test('restart distinguishes an unmanaged foreground daemon', { timeout: 30_000 }, async () => {
  const context = await setup();
  const foreground = spawn(process.execPath, [fakeSkyd], {
    env: context.env,
    stdio: 'ignore',
  });
  try {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      try {
        await readFile(context.readyFile, 'utf8');
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    const result = await runCli(['restart', '--json'], context.env);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stdout).error.code, 'foreground_daemon');
  } finally {
    foreground.kill('SIGTERM');
    await once(foreground, 'exit');
    await cleanup(context);
  }
});

test('CLI lifecycle commands cannot take over an app-managed host', async () => {
  const context = await setup();
  const state = {
    loaded: true,
    pid: null,
    plistFile: '(submitted by smd.339)',
    managedBy: 'com.apple.xpc.ServiceManagement',
    bootstrapCount: 0,
    bootoutCount: 0,
    kickstartCount: 0,
  };
  try {
    await writeFile(context.stateFile, JSON.stringify(state));
    for (const args of [['service', 'install'], ['service', 'uninstall'], ['start'], ['stop'], ['restart'], ['restart', '--force']]) {
      const result = await runCli([...args, '--json'], context.env);
      assert.equal(result.code, 1, result.stdout || result.stderr);
      assert.equal(JSON.parse(result.stdout).error.code, 'app_managed_service');
      assert.deepEqual(await readState(context.stateFile), state);
    }
    await assert.rejects(stat(context.plistFile), { code: 'ENOENT' });
  } finally {
    await cleanup(context);
  }
});

test('test services use an isolated label and port, and other labels are rejected', async () => {
  const context = await setup();
  const label = 'com.ty91.skyd.test-isolated';
  const env = { ...context.env, SKY_TEST_SERVICE_LABEL: label };
  const plistFile = path.join(path.dirname(context.plistFile), `${label}.plist`);
  try {
    for (const invalid of ['', 'com.ty91.skyd', 'com.example.other', `${label}/../x`]) {
      const rejected = await runCli(['service', 'install', '--json'], {
        ...env,
        SKY_TEST_SERVICE_LABEL: invalid,
      });
      assert.equal(rejected.code, 1);
      assert.equal(JSON.parse(rejected.stdout).error.code, 'invalid_service_label');
    }

    const installed = await runCli(['service', 'install', '--json'], env);
    assert.equal(installed.code, 0, installed.stderr || installed.stdout);
    assert.equal(JSON.parse(installed.stdout).status.launchd.label, label);
    const plist = await parsePlist(plistFile);
    assert.equal(plist.Label, label);
    assert.equal(plist.EnvironmentVariables.SKY_HOST_PORT, '0');
    await assert.rejects(access(context.plistFile));

    const removed = await runCli(['service', 'uninstall', '--json'], env);
    assert.equal(removed.code, 0, removed.stderr || removed.stdout);
    await assert.rejects(access(plistFile));
  } finally {
    await cleanup(context);
  }
});
