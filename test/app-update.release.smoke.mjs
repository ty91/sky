import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const enabled = process.env.SKY_RELEASE_SMOKE === '1';
const version = process.env.SKY_RELEASE_VERSION;
const updater =
  process.env.SKY_APP_UPDATE_HOST ?? path.join(root, 'dist/standalone/darwin-arm64/sky');

function run(executable, args) {
  return execFileSync(executable, args, { encoding: 'utf8', timeout: 600_000 }).trim();
}

test('the bundled host updates Sky.app to the published release', { skip: !enabled, timeout: 900_000 }, async () => {
  assert.ok(version, 'SKY_RELEASE_VERSION is required');
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'sky-app-release-'));
  try {
    const app = path.join(temporary, 'Sky.app');
    const host = path.join(app, 'Contents/MacOS/skyd');
    const infoPlist = path.join(app, 'Contents/Info.plist');
    await mkdir(path.dirname(host), { recursive: true });
    await copyFile(updater, host);
    await writeFile(
      infoPlist,
      JSON.stringify({ CFBundleIdentifier: 'com.jakdo.sky', CFBundleShortVersionString: '0.0.0' }),
    );
    run('/usr/bin/plutil', ['-convert', 'xml1', infoPlist]);

    const reports = run(host, ['--install-app-update', version])
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      reports.map((report) => report.state),
      ['downloading', 'verifying', 'installing', 'installed'],
    );
    assert.equal(run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', infoPlist]), version);
    assert.equal(run(host, ['--version']), version);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
    run('/usr/bin/xcrun', ['stapler', 'validate', app]);
    run('/usr/sbin/spctl', ['--assess', '--type', 'execute', app]);
    assert.deepEqual(await readdir(temporary), ['Sky.app']);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
