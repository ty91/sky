import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const skyDirectory = path.join(repositoryRoot, 'apps', 'sky');
const desktop = process.argv.includes('--desktop');
const standaloneRoot = path.join(repositoryRoot, 'dist', desktop ? 'desktop-host' : 'standalone');
const artifactDirectory = path.join(standaloneRoot, desktop ? 'Contents/MacOS' : 'darwin-arm64');
const skyExecutable = path.join(artifactDirectory, 'sky');
const skydExecutable = path.join(artifactDirectory, 'skyd');
const metafilePath = path.join(standaloneRoot, 'darwin-arm64.metafile.json');
const piSmokeEntrypoint = path.join(skyDirectory, 'test', 'standalone-pi-smoke.ts');
const claudeHelperManifestModule = path.join(
  skyDirectory,
  'src',
  'standalone-claude-helper-manifest.ts',
);
const require = createRequire(path.join(skyDirectory, 'package.json'));
const claudeAgentSdkEntry = require.resolve('@anthropic-ai/claude-agent-sdk');
const claudeAgentSdkRequire = createRequire(claudeAgentSdkEntry);
const claudeHelperPath = claudeAgentSdkRequire.resolve(
  '@anthropic-ai/claude-agent-sdk-darwin-arm64/claude',
);
const piEntryPath = fileURLToPath(
  import.meta.resolve('@earendil-works/pi-coding-agent', path.join(skyDirectory, 'package.json')),
);
const piClipboardNativeModule = path.join(path.dirname(piEntryPath), 'utils', 'clipboard-native.js');
const piClipboardAddonPath = require.resolve('@mariozechner/clipboard-darwin-arm64');
const piBunOAuthPath = fileURLToPath(import.meta.resolve('@earendil-works/pi-ai/bun-oauth', piEntryPath));

const piOAuthPlugin = {
  name: 'bundled-pi-oauth',
  setup(build) {
    build.onLoad({ filter: /\/pi-coding-agent\/dist\/index\.js$/ }, async (args) => {
      if (args.path !== piEntryPath) return undefined;
      return {
        contents: [
          `import { registerBunOAuthFlows } from ${JSON.stringify(piBunOAuthPath)};`,
          'registerBunOAuthFlows();',
          await readFile(args.path, 'utf8'),
        ].join('\n'),
        loader: 'js',
      };
    });
  },
};

const nodeSqliteCompatibilityPlugin = {
  name: 'node-sqlite-compatibility',
  setup(build) {
    build.onResolve({ filter: /^node:sqlite$/ }, () => ({
      path: 'node:sqlite',
      namespace: 'node-sqlite-compatibility',
    }));
    build.onLoad(
      { filter: /.*/, namespace: 'node-sqlite-compatibility' },
      () => ({
        contents: "export { Database as DatabaseSync } from 'bun:sqlite';",
        loader: 'js',
      }),
    );
  },
};

const claudeHelperAssetPlugin = {
  name: 'embedded-claude-helper',
  setup(build) {
    build.onLoad({ filter: /standalone-claude-helper-manifest\.ts$/ }, (args) => {
      assert.equal(args.path, claudeHelperManifestModule);
      return {
        contents: desktop ? [
          "import { realpathSync } from 'node:fs';",
          "import path from 'node:path';",
          "export const EMBEDDED_CLAUDE_CODE_EXECUTABLE = path.resolve(path.dirname(realpathSync(process.execPath)), '../Helpers/claude');",
        ].join('\n') : [
          `import helperPath from ${JSON.stringify(claudeHelperPath)} with { type: 'file' };`,
          'export const EMBEDDED_CLAUDE_CODE_EXECUTABLE = helperPath;',
        ].join('\n'),
        loader: 'ts',
      };
    });
  },
};

const piClipboardNativePlugin = {
  name: 'embedded-pi-clipboard',
  setup(build) {
    build.onLoad({ filter: /clipboard-native\.js$/ }, (args) => {
      if (args.path !== piClipboardNativeModule) return undefined;
      return {
        contents: [
          ...(desktop ? [
            "import { realpathSync } from 'node:fs';",
            "import path from 'node:path';",
            "import { createRequire } from 'node:module';",
            "const clipboard = createRequire(import.meta.url)(path.resolve(path.dirname(realpathSync(process.execPath)), '../Frameworks/clipboard.darwin-arm64.node'));",
          ] : [`const clipboard = require(${JSON.stringify(piClipboardAddonPath)});`]),
          'export function loadClipboardNative() { return clipboard; }',
          'export { clipboard };',
        ].join('\n'),
        loader: 'js',
      };
    });
  },
};

function verifyClaudeHelperBuild(metafile) {
  const helperInputs = Object.keys(metafile.inputs).filter(
    (input) =>
      /claude-agent-sdk-(?:darwin|linux|win32)-/.test(input) &&
      (input.endsWith('/claude') || input.endsWith('/claude.exe')),
  );
  assert.deepEqual(
    helperInputs,
    desktop ? [] : [path.relative(repositoryRoot, claudeHelperPath)],
    'standalone must embed exactly the darwin-arm64 Claude helper',
  );
}

function verifyPiClipboardBuild(metafile) {
  const clipboardAddonInputs = Object.keys(metafile.inputs).filter((input) =>
    /(?:^|\/)clipboard\.[^/]+\.node$/.test(input),
  );
  assert.deepEqual(
    clipboardAddonInputs,
    desktop ? [] : [path.relative(repositoryRoot, piClipboardAddonPath)],
    'standalone must embed exactly the darwin-arm64 Pi clipboard addon',
  );
}

function run(executable, args, env = process.env) {
  return execFileSync(executable, args, {
    cwd: artifactDirectory,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function verifyToolchain() {
  const mise = await readFile(path.join(repositoryRoot, 'mise.toml'), 'utf8');
  const pinnedVersion = mise.match(/^bun\s*=\s*"([^"]+)"$/m)?.[1];
  assert.ok(pinnedVersion, 'mise.toml must pin a Bun version');
  assert.equal(
    Bun.version,
    pinnedVersion,
    `standalone build requires Bun ${pinnedVersion}, got ${Bun.version}`,
  );
  assert.equal(process.platform, 'darwin', 'standalone verification requires macOS');
  assert.equal(process.arch, 'arm64', 'standalone verification requires Apple Silicon');
}

async function verifyArtifact(version) {
  const entries = await readdir(artifactDirectory, { withFileTypes: true });
  assert.deepEqual(
    entries.filter((entry) => entry.isFile()).map((entry) => entry.name).toSorted(),
    ['sky'],
    'artifact must contain exactly one physical file',
  );
  assert.deepEqual(
    entries.filter((entry) => entry.isSymbolicLink()).map((entry) => entry.name).toSorted(),
    ['skyd'],
    'artifact must contain only the skyd symlink in addition to sky',
  );
  assert.equal(entries.length, 2, 'artifact must not contain unexpected entries');

  const skyStat = await lstat(skyExecutable);
  assert.equal(skyStat.mode & 0o777, 0o755, 'sky must have executable mode 0755');
  assert.equal(await readlink(skydExecutable), 'sky', 'skyd must point to sky by relative path');

  const fileDescription = run('/usr/bin/file', ['-b', skyExecutable]).trim();
  assert.match(fileDescription, /^Mach-O 64-bit executable arm64\b/);
  assert.equal(run('/usr/bin/lipo', ['-archs', skyExecutable]).trim(), 'arm64');

  const claudeTempDirectory = await mkdtemp(path.join(os.tmpdir(), 'sky-claude-lazy-'));
  try {
    const env = { ...process.env, CLAUDE_CODE_TMPDIR: claudeTempDirectory };
    assert.equal(run(skyExecutable, ['--version'], env).trim(), version);
    assert.match(run(skyExecutable, ['--help'], env), /^Usage: sky \[options\] \[command\]/m);
    assert.equal(run(skydExecutable, ['--version'], env).trim(), version);
    assert.match(run(skydExecutable, ['--help'], env), /^Usage: skyd \[options\]/m);
    assert.deepEqual(
      await readdir(claudeTempDirectory),
      [],
      'version and help must not extract the embedded Claude helper',
    );
  } finally {
    await rm(claudeTempDirectory, { recursive: true, force: true });
  }
}

async function verifyStandalonePi() {
  const isolatedRoot = await mkdtemp(path.join(os.tmpdir(), 'sky-standalone-pi-'));
  const smokeExecutable = path.join(isolatedRoot, desktop ? 'Contents/MacOS/pi-smoke' : 'pi-smoke');
  try {
    if (desktop) await copyDesktopCode(path.join(isolatedRoot, 'Contents'));
    await mkdir(path.dirname(smokeExecutable), { recursive: true });
    const build = await Bun.build({
      entrypoints: [piSmokeEntrypoint],
      compile: {
        target: 'bun-darwin-arm64',
        outfile: smokeExecutable,
        autoloadDotenv: false,
        autoloadBunfig: false,
      },
      metafile: true,
      plugins: [nodeSqliteCompatibilityPlugin, piClipboardNativePlugin, piOAuthPlugin],
    });
    assert.equal(build.success, true, 'standalone Pi smoke build failed');
    assert.equal(build.outputs.length, 1, 'standalone Pi smoke must emit one executable');
    assert.ok(build.metafile, 'standalone Pi smoke must return a metafile');
    verifyPiClipboardBuild(build.metafile);

    const output = execFileSync(smokeExecutable, [], {
      cwd: isolatedRoot,
      env: {
        ...process.env,
        HOME: isolatedRoot,
        PATH: '/usr/bin:/bin',
        XDG_CACHE_HOME: path.join(isolatedRoot, 'cache'),
        XDG_CONFIG_HOME: path.join(isolatedRoot, 'config'),
        XDG_DATA_HOME: path.join(isolatedRoot, 'data'),
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(output.trim(), 'STANDALONE_PI_TURN=ok');
  } finally {
    await rm(isolatedRoot, { recursive: true, force: true });
  }
}

async function copyDesktopCode(contents) {
  await mkdir(path.join(contents, 'Helpers'), { recursive: true });
  await mkdir(path.join(contents, 'Frameworks'), { recursive: true });
  await copyFile(claudeHelperPath, path.join(contents, 'Helpers/claude'));
  await copyFile(piClipboardAddonPath, path.join(contents, 'Frameworks/clipboard.darwin-arm64.node'));
}

async function main() {
  await verifyToolchain();

  const manifest = JSON.parse(
    await readFile(path.join(repositoryRoot, 'package.json'), 'utf8'),
  );

  await rm(standaloneRoot, { recursive: true, force: true });
  await mkdir(artifactDirectory, { recursive: true });
  if (desktop) await copyDesktopCode(path.join(standaloneRoot, 'Contents'));

  const build = await Bun.build({
    entrypoints: [path.join(skyDirectory, 'src', 'standalone.ts')],
    compile: {
      target: 'bun-darwin-arm64',
      outfile: skyExecutable,
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
    define: {
      SKY_BUILD_VERSION: JSON.stringify(manifest.version),
      SKY_RUNTIME: JSON.stringify('standalone'),
    },
    metafile: true,
    plugins: [
      nodeSqliteCompatibilityPlugin,
      claudeHelperAssetPlugin,
      piClipboardNativePlugin,
      piOAuthPlugin,
    ],
  });

  assert.equal(build.success, true, 'Bun standalone build failed');
  assert.equal(build.outputs.length, 1, 'Bun build must emit exactly one executable');
  assert.ok(build.metafile, 'Bun build must return a metafile');
  verifyClaudeHelperBuild(build.metafile);
  verifyPiClipboardBuild(build.metafile);
  await writeFile(metafilePath, `${JSON.stringify(build.metafile, null, 2)}\n`);
  await symlink('sky', skydExecutable);

  await verifyArtifact(manifest.version);
  await verifyStandalonePi();
  console.log(`Built and verified ${path.relative(repositoryRoot, artifactDirectory)}.`);
  console.log(`Metafile: ${path.relative(repositoryRoot, metafilePath)}`);
}

await main();
