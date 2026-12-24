import { execFileSync, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const skyDirectory = path.join(root, 'apps/sky');
const productionPort = 4815;
const cliCommands = new Set([
  'doctor',
  'dream',
  'import-slack-dm',
  'init',
  'logs',
  'memory',
  'operation',
  'pair',
  'reflect',
  'status',
]);

function canonicalPath(value) {
  const missing = [];
  let current = path.resolve(value);
  while (true) {
    try {
      return path.join(realpathSync(current), ...missing);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing.unshift(path.basename(current));
      current = path.dirname(current);
    }
  }
}

function contains(parent, child) {
  const relative = path.relative(parent.toLowerCase(), child.toLowerCase());
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

export function resolveDevEnvironment({ env = process.env, homeDir = os.homedir() } = {}) {
  const requestedHome = env.SKY_DEV_HOME || path.join(homeDir, '.sky-dev');
  if (!path.isAbsolute(requestedHome)) {
    throw new Error('SKY_DEV_HOME must be an absolute path.');
  }
  const skyHome = canonicalPath(requestedHome);
  const productionHome = canonicalPath(path.join(homeDir, '.sky'));
  if (contains(productionHome, skyHome) || contains(skyHome, productionHome)) {
    throw new Error(`Development must not use the production Sky home: ${skyHome}`);
  }

  const requestedPort = env.SKY_DEV_PORT || '4816';
  const port = Number(requestedPort);
  if (!/^\d+$/.test(requestedPort) || port < 1 || port > 65_535) {
    throw new Error('SKY_DEV_PORT must be an integer between 1 and 65535.');
  }
  if (port === productionPort) {
    throw new Error(`Development must not use the production port ${productionPort}.`);
  }
  return { skyHome, port };
}

export function resolveCliArguments(args) {
  const [command, ...rest] = args;
  if (command === undefined || command === '--help' || command === '--version') {
    return command === undefined ? ['--help'] : [command];
  }
  if (!cliCommands.has(command)) {
    throw new Error(`"${command}" is not available for the development host. Use: ${[...cliCommands].join(', ')}`);
  }
  if (command === 'init' && !rest.includes('--no-restart')) {
    return [command, '--no-restart', ...rest];
  }
  return [command, ...rest];
}

async function runSource(entry, args, development) {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join('src', entry), ...args], {
    cwd: skyDirectory,
    env: {
      ...process.env,
      SKY_HOME: development.skyHome,
      SKY_HOST_PORT: String(development.port),
    },
    stdio: 'inherit',
  });
  const ignoreInterrupt = () => {};
  const forwardTermination = () => child.kill('SIGTERM');
  process.on('SIGINT', ignoreInterrupt);
  process.on('SIGTERM', forwardTermination);
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    process.off('SIGINT', ignoreInterrupt);
    process.off('SIGTERM', forwardTermination);
  }
}

function developmentAppPids(executable) {
  const processes = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,comm='], { encoding: 'utf8' });
  return processes.split('\n').flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    return match && match[2] === executable ? [Number(match[1])] : [];
  });
}

async function runApp() {
  execFileSync(process.execPath, [path.join(root, 'scripts/build-macos.mjs'), '--dev'], {
    cwd: root,
    stdio: 'inherit',
  });
  const app = path.join(root, 'dist/macos-dev/Sky Dev.app');
  const executable = path.join(app, 'Contents/MacOS/Sky');
  for (const pid of developmentAppPids(executable)) {
    process.kill(pid, 'SIGTERM');
  }
  const deadline = Date.now() + 5_000;
  while (developmentAppPids(executable).length > 0) {
    if (Date.now() > deadline) throw new Error('The previous Sky Dev app did not exit.');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  execFileSync('/usr/bin/open', [app], { stdio: 'inherit' });
}

async function main([mode, ...args]) {
  if (mode === 'host') {
    if (args.length > 0) throw new Error(`Unknown argument: ${args[0]}`);
    const development = resolveDevEnvironment();
    console.log(`Sky Dev: ${development.skyHome} · http://127.0.0.1:${development.port}`);
    await runSource('skyd.ts', ['--foreground', '--host-port', String(development.port)], development);
  } else if (mode === 'cli') {
    await runSource('index.ts', resolveCliArguments(args), resolveDevEnvironment());
  } else if (mode === 'app') {
    if (args.length > 0) throw new Error(`Unknown argument: ${args[0]}`);
    await runApp();
  } else {
    throw new Error('Usage: node scripts/dev.mjs <host|cli|app>');
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
