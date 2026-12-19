import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const iosProject = path.join(root, 'apps/ios/Sky.xcodeproj');
const derivedDataPath = path.join(root, 'dist/ios/DerivedData');
const VALID_SDKS = new Set(['iphonesimulator', 'iphoneos']);

function parseArgs(argv) {
  let debug = false;
  let skipFfi = false;
  let sdk = 'iphonesimulator';

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--debug') {
      debug = true;
    } else if (arg === '--skip-ffi') {
      skipFfi = true;
    } else if (arg === '--sdk') {
      const next = argv[index + 1];
      if (!next) {
        throw new Error('Missing value for --sdk');
      }
      sdk = next;
      index += 1;
    } else if (arg.startsWith('--sdk=')) {
      sdk = arg.slice('--sdk='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!VALID_SDKS.has(sdk)) {
    throw new Error(`Unsupported --sdk value: ${sdk} (expected iphonesimulator or iphoneos)`);
  }

  return { debug, skipFfi, sdk };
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

async function main() {
  assert.equal(process.platform, 'darwin', 'Sky iOS build requires macOS');

  const { debug, skipFfi, sdk } = parseArgs(process.argv.slice(2));
  const configuration = debug ? 'Debug' : 'Release';
  const destination =
    sdk === 'iphonesimulator' ? 'generic/platform=iOS Simulator' : 'generic/platform=iOS';

  if (!skipFfi) {
    const ffiArgs = [path.join(root, 'scripts/build-apple-ffi.mjs')];
    if (debug) {
      ffiArgs.push('--debug');
    }
    runInherit('node', ffiArgs);
  }

  runInherit('xcodebuild', [
    '-project',
    iosProject,
    '-scheme',
    'Sky',
    '-sdk',
    sdk,
    '-destination',
    destination,
    '-configuration',
    configuration,
    '-derivedDataPath',
    derivedDataPath,
    'CODE_SIGNING_ALLOWED=NO',
    'build',
  ]);

  const appPath = path.join(derivedDataPath, 'Build/Products', `${configuration}-${sdk}`, 'Sky.app');
  const binaryPath = path.join(appPath, 'Sky');

  const appStat = await stat(appPath);
  assert.equal(appStat.isDirectory(), true, `Expected bundle directory at ${appPath}`);

  const binaryStat = await stat(binaryPath);
  assert.equal(binaryStat.isFile(), true, `Expected executable binary at ${binaryPath}`);

  const archs = runCapture('/usr/bin/lipo', ['-archs', binaryPath]);
  assert.equal(archs, 'arm64', `Expected arm64 binary at ${binaryPath}, got ${archs}`);

  console.log(`Built and verified ${path.relative(root, appPath)} (${sdk}, ${configuration}, ${archs}).`);
}

await main();
