import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const targetRoot = path.join(repositoryRoot, 'target');

const TARGET_ENV = {
  'aarch64-apple-darwin': { MACOSX_DEPLOYMENT_TARGET: '13.0' },
  'aarch64-apple-ios': { IPHONEOS_DEPLOYMENT_TARGET: '16.0' },
  'aarch64-apple-ios-sim': { IPHONEOS_DEPLOYMENT_TARGET: '16.0' },
};

function parseArgs(argv) {
  let macosOnly = false;
  let iosOnly = false;
  let debug = false;

  for (const arg of argv) {
    if (arg === '--macos-only') {
      macosOnly = true;
    } else if (arg === '--ios-only') {
      iosOnly = true;
    } else if (arg === '--debug') {
      debug = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (macosOnly && iosOnly) {
    throw new Error('Cannot combine --macos-only and --ios-only');
  }

  return { macosOnly, iosOnly, debug };
}

function run(executable, args, extraEnv = {}) {
  execFileSync(executable, args, {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      CARGO_PROFILE_RELEASE_STRIP: process.env.CARGO_PROFILE_RELEASE_STRIP ?? 'none',
      ...extraEnv,
    },
    stdio: 'inherit',
  });
}

function buildRustCrate(crateName, target, debug) {
  const args = ['build', '--locked', '-p', crateName, '--lib', '--target', target];
  if (!debug) {
    args.push('--release');
  }
  run('cargo', args, TARGET_ENV[target]);
}

function staticLibraryPath(target, debug, libraryName) {
  const profile = debug ? 'debug' : 'release';
  return path.join(targetRoot, target, profile, `lib${libraryName}.a`);
}

function generateSwiftBindings(libraryPath, outDir) {
  run(
    'cargo',
    [
      'run',
      '--locked',
      '-p',
      'sky-ffi',
      '--bin',
      'uniffi-bindgen',
      '--',
      'generate',
      '--library',
      libraryPath,
      '--language',
      'swift',
      '--out-dir',
      outDir,
    ],
    TARGET_ENV['aarch64-apple-darwin'],
  );
}

async function createXcframework({
  libraryName,
  targets,
  debug,
  swiftOutputPath,
  xcframeworkPath,
}) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), `sky-${libraryName}-`));
  try {
    const bindgenDir = path.join(tempRoot, 'bindgen');
    await mkdir(bindgenDir, { recursive: true });

    const firstLibrary = staticLibraryPath(targets[0], debug, libraryName);
    generateSwiftBindings(firstLibrary, bindgenDir);

    const swiftFile = path.join(bindgenDir, `${libraryName}.swift`);
    const headerFile = path.join(bindgenDir, `${libraryName}FFI.h`);
    const modulemapFile = path.join(bindgenDir, `${libraryName}FFI.modulemap`);

    await mkdir(path.dirname(swiftOutputPath), { recursive: true });
    await copyFile(swiftFile, swiftOutputPath);

    const xcframeworkArgs = ['-create-xcframework'];
    for (const target of targets) {
      const sliceHeadersDir = path.join(tempRoot, 'headers', target);
      const moduleHeadersDir = path.join(sliceHeadersDir, `${libraryName}FFI`);
      await mkdir(moduleHeadersDir, { recursive: true });
      await copyFile(headerFile, path.join(moduleHeadersDir, `${libraryName}FFI.h`));
      await copyFile(modulemapFile, path.join(moduleHeadersDir, 'module.modulemap'));

      xcframeworkArgs.push(
        '-library',
        staticLibraryPath(target, debug, libraryName),
        '-headers',
        sliceHeadersDir,
      );
    }

    await rm(xcframeworkPath, { recursive: true, force: true });
    await mkdir(path.dirname(xcframeworkPath), { recursive: true });
    xcframeworkArgs.push('-output', xcframeworkPath);

    run('xcodebuild', xcframeworkArgs);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  const { macosOnly, iosOnly, debug } = parseArgs(process.argv.slice(2));
  const includeMacos = !iosOnly;
  const includeIos = !macosOnly;

  const coreTargets = [];
  if (includeMacos) {
    coreTargets.push('aarch64-apple-darwin');
  }
  if (includeIos) {
    coreTargets.push('aarch64-apple-ios', 'aarch64-apple-ios-sim');
  }

  for (const target of coreTargets) {
    buildRustCrate('sky-ffi', target, debug);
  }

  await createXcframework({
    libraryName: 'sky_ffi',
    targets: coreTargets,
    debug,
    swiftOutputPath: path.join(
      repositoryRoot,
      'apple',
      'SkyCoreFFI',
      'Sources',
      'SkyCoreFFI',
      'sky_ffi.swift',
    ),
    xcframeworkPath: path.join(
      repositoryRoot,
      'apple',
      'SkyCoreFFI',
      'Artifacts',
      'SkyCoreFFI.xcframework',
    ),
  });

  if (includeMacos) {
    buildRustCrate('sky-host-macos', 'aarch64-apple-darwin', debug);

    await createXcframework({
      libraryName: 'sky_host_macos',
      targets: ['aarch64-apple-darwin'],
      debug,
      swiftOutputPath: path.join(
        repositoryRoot,
        'apple',
        'SkyHostMacOSFFI',
        'Sources',
        'SkyHostMacOSFFI',
        'sky_host_macos.swift',
      ),
      xcframeworkPath: path.join(
        repositoryRoot,
        'apple',
        'SkyHostMacOSFFI',
        'Artifacts',
        'SkyHostMacOSFFI.xcframework',
      ),
    });
  }
}

await main();
