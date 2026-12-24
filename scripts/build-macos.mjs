import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCodeInventory, inventoryCode } from './release-macos.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const macosPackage = path.join(root, 'apps/macos');
const macosResources = path.join(macosPackage, 'Resources');
const hostRoot = path.join(root, 'dist/desktop-host/Contents');
const targetTriple = 'aarch64-apple-darwin';

function parseArgs(argv) {
  let debug = false;
  let skipHost = false;
  let noSign = false;
  let dev = false;

  for (const arg of argv) {
    if (arg === '--debug') {
      debug = true;
    } else if (arg === '--skip-host') {
      skipHost = true;
    } else if (arg === '--no-sign') {
      noSign = true;
    } else if (arg === '--dev') {
      dev = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { debug: debug || dev, skipHost, noSign, dev };
}

function runInherit(command, args, extraEnv = {}) {
  execFileSync(command, args, {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
  });
}

function runCapture(command, args, extraEnv = {}) {
  return execFileSync(command, args, {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function verifyBinaryTarget(binaryPath) {
  assert.equal(runCapture('/usr/bin/lipo', ['-archs', binaryPath]), 'arm64');
  assert.match(runCapture('/usr/bin/otool', ['-l', binaryPath]), /\bminos 13\.0\b/);
}

async function main() {
  assert.equal(process.platform, 'darwin', 'Sky macOS build requires macOS');
  assert.equal(process.arch, 'arm64', 'Sky macOS build requires Apple Silicon');

  const { debug, skipHost, noSign, dev } = parseArgs(process.argv.slice(2));
  const appName = dev ? 'Sky Dev' : 'Sky';
  const appPath = path.join(root, dev ? 'dist/macos-dev' : 'dist/macos', `${appName}.app`);
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

  if (!dev && !skipHost) {
    runInherit('pnpm', ['build:standalone', '--desktop']);
  }

  const swiftArgs = [
    'build',
    '--package-path',
    macosPackage,
    '-c',
    debug ? 'debug' : 'release',
    '--arch',
    'arm64',
    '-Xswiftc',
    '-target',
    '-Xswiftc',
    'arm64-apple-macosx13.0',
  ];
  const swiftEnv = { MACOSX_DEPLOYMENT_TARGET: '13.0' };
  runInherit('swift', swiftArgs, swiftEnv);
  const binPath = runCapture('swift', [...swiftArgs, '--show-bin-path'], swiftEnv);
  const builtBinary = path.join(binPath, 'Sky');
  verifyBinaryTarget(builtBinary);

  const hostBinary = path.join(hostRoot, 'MacOS/skyd');
  const claudeHelper = path.join(hostRoot, 'Helpers/claude');
  const clipboardAddon = path.join(hostRoot, 'Frameworks/clipboard.darwin-arm64.node');
  if (!dev) {
    assert.equal(runCapture(hostBinary, ['--version']), manifest.version);
  }

  const revision = runCapture('git', ['rev-parse', '--short=12', 'HEAD']);
  const dirty = runCapture('git', ['status', '--porcelain']) !== '';

  await rm(appPath, { recursive: true, force: true });
  const contents = path.join(appPath, 'Contents');
  const macosDir = path.join(contents, 'MacOS');
  const helpersDir = path.join(contents, 'Helpers');
  const frameworksDir = path.join(contents, 'Frameworks');
  const launchAgentsDir = path.join(contents, 'Library/LaunchAgents');
  const resourcesDir = path.join(contents, 'Resources');

  await mkdir(macosDir, { recursive: true });
  await mkdir(resourcesDir, { recursive: true });

  const infoPlist = {
    CFBundleIdentifier: dev ? 'com.jakdo.sky.dev' : 'com.jakdo.sky',
    CFBundleName: appName,
    CFBundleDisplayName: appName,
    CFBundleExecutable: 'Sky',
    CFBundleIconFile: 'icon',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: manifest.version,
    CFBundleVersion: manifest.version,
    LSMinimumSystemVersion: '13.0',
    NSHighResolutionCapable: true,
    NSAppTransportSecurity: {
      NSAllowsArbitraryLoads: true,
    },
    NSLocalNetworkUsageDescription: 'Allow Sky to connect to your Sky host over Tailscale or your local network.',
  };
  const infoPlistPath = path.join(contents, 'Info.plist');
  await writeFile(infoPlistPath, `${JSON.stringify(infoPlist, null, 2)}\n`);
  runCapture('/usr/bin/plutil', ['-convert', 'xml1', infoPlistPath]);

  const bundledSky = path.join(macosDir, 'Sky');
  const bundledSkyd = path.join(macosDir, 'skyd');
  const bundledClaude = path.join(helpersDir, 'claude');
  const bundledClipboard = path.join(frameworksDir, 'clipboard.darwin-arm64.node');

  await copyFile(builtBinary, bundledSky);
  await chmod(bundledSky, 0o755);

  if (!dev) {
    await mkdir(helpersDir, { recursive: true });
    await mkdir(frameworksDir, { recursive: true });
    await mkdir(launchAgentsDir, { recursive: true });

    await copyFile(hostBinary, bundledSkyd);
    await chmod(bundledSkyd, 0o755);
    assert.equal(runCapture(bundledSkyd, ['--version']), manifest.version);

    await copyFile(claudeHelper, bundledClaude);
    await chmod(bundledClaude, 0o755);

    await copyFile(clipboardAddon, bundledClipboard);

    await copyFile(
      path.join(macosResources, 'launch-agents/com.jakdo.sky.skyd.plist'),
      path.join(launchAgentsDir, 'com.jakdo.sky.skyd.plist'),
    );
  }
  await copyFile(
    path.join(macosResources, dev ? 'icon-dev.icns' : 'icon.icns'),
    path.join(resourcesDir, 'icon.icns'),
  );
  await writeFile(
    path.join(resourcesDir, 'build-info.json'),
    `${JSON.stringify({
      version: manifest.version,
      target: targetTriple,
      revision: `${revision}${dirty ? '-dirty' : ''}`,
    }, null, 2)}\n`,
  );

  verifyBinaryTarget(bundledSky);
  if (!dev) {
    verifyBinaryTarget(bundledSkyd);
  }

  if (!noSign) {
    runInherit('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appPath]);
  }

  const inventory = await inventoryCode(appPath);
  if (dev) {
    assert.deepEqual(inventory, ['Contents/MacOS/Sky']);
  } else {
    assertCodeInventory(inventory);
  }
  console.log(`Built and verified ${path.relative(root, appPath)}.`);
}

await main();
