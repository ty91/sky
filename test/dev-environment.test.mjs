import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveCliArguments, resolveDevEnvironment } from '../scripts/dev.mjs';

function withHome(run) {
  const homeDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sky-dev-environment-')));
  try {
    mkdirSync(path.join(homeDir, '.sky'));
    run(homeDir);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

test('development ignores inherited production settings', () => {
  withHome((homeDir) => {
    const env = { SKY_HOME: path.join(homeDir, '.sky'), SKY_HOST_PORT: '4815' };
    assert.deepEqual(resolveDevEnvironment({ env, homeDir }), {
      skyHome: path.join(homeDir, '.sky-dev'),
      port: 4816,
    });
  });
});

test('development accepts a separate home and port', () => {
  withHome((homeDir) => {
    const skyHome = path.join(homeDir, 'sky-feature');
    assert.deepEqual(
      resolveDevEnvironment({ env: { SKY_DEV_HOME: skyHome, SKY_DEV_PORT: '4900' }, homeDir }),
      { skyHome, port: 4900 },
    );
  });
});

test('development rejects every path to the production home', () => {
  withHome((homeDir) => {
    const link = path.join(homeDir, 'linked');
    symlinkSync(path.join(homeDir, '.sky'), link);
    for (const skyHome of [
      path.join(homeDir, '.sky'),
      path.join(homeDir, '.SKY'),
      path.join(homeDir, '.sky', 'nested'),
      homeDir,
      link,
    ]) {
      assert.throws(
        () => resolveDevEnvironment({ env: { SKY_DEV_HOME: skyHome }, homeDir }),
        /production Sky home/,
      );
    }
    assert.throws(
      () => resolveDevEnvironment({ env: { SKY_DEV_HOME: 'relative' }, homeDir }),
      /absolute path/,
    );
  });
});

test('development rejects the production port and invalid ports', () => {
  withHome((homeDir) => {
    assert.throws(
      () => resolveDevEnvironment({ env: { SKY_DEV_PORT: '4815' }, homeDir }),
      /production port/,
    );
    for (const port of ['0', '65536', 'abc', '-1']) {
      assert.throws(() => resolveDevEnvironment({ env: { SKY_DEV_PORT: port }, homeDir }), /integer/);
    }
  });
});

test('development CLI blocks service lifecycle commands', () => {
  for (const command of ['start', 'stop', 'restart', 'service', 'update']) {
    assert.throws(() => resolveCliArguments([command]), /not available/);
  }
  assert.deepEqual(resolveCliArguments(['pair', '--label', 'Air']), ['pair', '--label', 'Air']);
  assert.deepEqual(resolveCliArguments(['init', '--json']), ['init', '--no-restart', '--json']);
  assert.deepEqual(resolveCliArguments([]), ['--help']);
});
