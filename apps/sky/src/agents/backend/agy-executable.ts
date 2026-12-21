import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type ResolveAgyExecutableOptions = {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
};

const STRIPPED_ENV_KEYS = new Set([
  'GEMINI_HOME',
  'SSH_CONNECTION',
  'SSH_CLIENT',
  'SSH_TTY',
]);

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) {
      return false;
    }
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyExecutable(
  options: ResolveAgyExecutableOptions = {},
): string | undefined {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? env.HOME ?? os.homedir();

  const override = env.SKY_AGY_EXECUTABLE?.trim();
  if (override) {
    return isExecutableFile(override) ? override : undefined;
  }

  for (const directory of (env.PATH ?? '').split(path.delimiter)) {
    if (!directory) {
      continue;
    }
    const candidate = path.resolve(directory, 'agy');
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  const fallbackLocations = [
    path.join(homeDir, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    path.join(homeDir, '.antigravity', 'bin', 'agy'),
  ];

  for (const candidate of fallbackLocations) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

export function sanitizeAgyEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (
      key.startsWith('AGY_') ||
      key.startsWith('ANTIGRAVITY_') ||
      STRIPPED_ENV_KEYS.has(key)
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  sanitized.BROWSER = 'false';
  return sanitized;
}
