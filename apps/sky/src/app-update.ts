import { execFile } from 'node:child_process';
import { access, constants, mkdir, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { downloadReleaseAsset, verifyChecksum } from './commands/update.js';

const execFileAsync = promisify(execFile);
const DEFAULT_RELEASE_BASE_URL = 'https://github.com/ty91/sky/releases';
const SIGNING_TEAM_ID = 'RY355N72WN';
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const MAX_CHECKSUM_BYTES = 64 * 1024;
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export type AppUpdatePhase = 'downloading' | 'verifying' | 'installing';

export type AppUpdateErrorCode =
  | 'invalid_version'
  | 'update_not_newer'
  | 'update_unsupported'
  | 'update_in_progress'
  | 'release_unavailable'
  | 'verification_failed'
  | 'app_not_writable'
  | 'install_failed'
  | 'restart_failed';

export class AppUpdateError extends Error {
  constructor(
    readonly code: AppUpdateErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AppUpdateError';
  }
}

export type AppBundleIdentity = {
  identifier: string;
  version: string;
};

export type InstallAppUpdateOptions = {
  appPath: string;
  version: string;
  releaseBaseUrl?: string;
  lockFile?: string;
  onPhase?: (phase: AppUpdatePhase) => void;
  verifyBundle?: (appPath: string, expected: AppBundleIdentity) => Promise<void>;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function comparePrerelease(left: string | undefined, right: string | undefined): number {
  if (left === right) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  const leftParts = left.split('.');
  const rightParts = right.split('.');
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const a = leftParts[index];
    const b = rightParts[index];
    if (a === b) continue;
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) return Math.sign(Number(a) - Number(b));
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

export function compareVersions(left: string, right: string): number {
  const a = VERSION_PATTERN.exec(left);
  const b = VERSION_PATTERN.exec(right);
  if (!a || !b) {
    throw new AppUpdateError('invalid_version', `Invalid Sky version: ${a ? right : left}`);
  }
  for (const index of [1, 2, 3]) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  return comparePrerelease(a[4], b[4]);
}

export function resolveAppBundlePath(executable: string): string | undefined {
  return /^(\/.+\.app)\/Contents\/MacOS\/skyd$/.exec(executable)?.[1];
}

export function resolveReleaseBaseUrl(value: string | undefined): string {
  if (!value) return DEFAULT_RELEASE_BASE_URL;
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The Sky release URL must use HTTP or HTTPS.');
  }
  return url.href.replace(/\/+$/, '');
}

async function readPlistValue(appPath: string, key: string): Promise<string> {
  const { stdout } = await execFileAsync(
    '/usr/bin/plutil',
    ['-extract', key, 'raw', '-o', '-', path.join(appPath, 'Contents/Info.plist')],
    { encoding: 'utf8' },
  );
  return stdout.trim();
}

export async function readAppBundleIdentity(appPath: string): Promise<AppBundleIdentity> {
  const [identifier, version] = await Promise.all([
    readPlistValue(appPath, 'CFBundleIdentifier'),
    readPlistValue(appPath, 'CFBundleShortVersionString'),
  ]);
  return { identifier, version };
}

export async function verifyAppBundle(appPath: string, expected: AppBundleIdentity): Promise<void> {
  if (!/^[0-9A-Za-z.-]+$/.test(expected.identifier)) {
    throw new Error('The installed Sky app has an invalid bundle identifier.');
  }
  const requirement = [
    'anchor apple generic',
    `identifier "${expected.identifier}"`,
    `certificate leaf[subject.OU] = "${SIGNING_TEAM_ID}"`,
  ].join(' and ');
  await execFileAsync('/usr/bin/codesign', [
    '--verify',
    '--deep',
    '--strict',
    `-R=${requirement}`,
    appPath,
  ]);
  const actual = await readAppBundleIdentity(appPath);
  if (actual.identifier !== expected.identifier || actual.version !== expected.version) {
    throw new Error(
      `The downloaded app is ${actual.identifier} ${actual.version} instead of ${expected.identifier} ${expected.version}.`,
    );
  }
  const { stdout } = await execFileAsync(
    path.join(appPath, 'Contents/MacOS/skyd'),
    ['--version'],
    { encoding: 'utf8', timeout: 60_000 },
  );
  if (stdout.trim() !== expected.version) {
    throw new Error(`The downloaded host reported version ${stdout.trim()}.`);
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function acquireLock(lockFile: string): Promise<() => Promise<void>> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockFile, 'wx', 0o600);
      try {
        await handle.writeFile(String(process.pid));
      } finally {
        await handle.close();
      }
      return () => rm(lockFile, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = Number(await readFile(lockFile, 'utf8').catch(() => ''));
      if (!Number.isInteger(owner) || owner <= 0 || processIsAlive(owner)) break;
      await rm(lockFile, { force: true });
    }
  }
  throw new AppUpdateError('update_in_progress', 'Another Sky app update is already running.');
}

async function replaceBundle(appPath: string, replacement: string, previous: string): Promise<void> {
  await rename(appPath, previous);
  try {
    await rename(replacement, appPath);
  } catch (error) {
    try {
      await rename(previous, appPath);
    } catch (rollbackError) {
      throw new AppUpdateError(
        'install_failed',
        `Could not install the update or restore the previous app: ${errorMessage(rollbackError)}`,
        error,
      );
    }
    throw error;
  }
}

export async function installAppUpdate(
  options: InstallAppUpdateOptions,
): Promise<{ changed: boolean; previousVersion: string; version: string }> {
  const { appPath, version } = options;
  const releaseBaseUrl = resolveReleaseBaseUrl(options.releaseBaseUrl);
  const verifyBundle = options.verifyBundle ?? verifyAppBundle;
  const lockFile = options.lockFile ?? path.join(os.tmpdir(), 'sky-app-update.lock');

  if (!VERSION_PATTERN.test(version)) {
    throw new AppUpdateError('invalid_version', `Invalid Sky version: ${version}`);
  }
  const releaseLock = await acquireLock(lockFile);
  let staging: string | undefined;
  let keepStaging = false;
  try {
    const installed = await readAppBundleIdentity(appPath);
    const order = compareVersions(version, installed.version);
    if (order === 0) return { changed: false, previousVersion: installed.version, version };
    if (order < 0) {
      throw new AppUpdateError(
        'update_not_newer',
        `Sky ${installed.version} is newer than ${version}.`,
      );
    }

    const directory = path.dirname(appPath);
    try {
      await access(directory, constants.W_OK);
      staging = await mkdtemp(path.join(directory, '.sky-app-update-'));
    } catch (error) {
      throw new AppUpdateError(
        'app_not_writable',
        `Could not write to ${directory}: ${errorMessage(error)}`,
        error,
      );
    }

    const archiveName = `Sky-${version}-darwin-arm64.zip`;
    const checksumName = `${archiveName}.sha256`;
    const archivePath = path.join(staging, archiveName);
    const checksumPath = path.join(staging, checksumName);
    const downloadUrl = `${releaseBaseUrl}/download/v${version}`;
    options.onPhase?.('downloading');
    try {
      await downloadReleaseAsset(
        { name: checksumName, browser_download_url: `${downloadUrl}/${checksumName}` },
        checksumPath,
        MAX_CHECKSUM_BYTES,
      );
      await downloadReleaseAsset(
        { name: archiveName, browser_download_url: `${downloadUrl}/${archiveName}` },
        archivePath,
        MAX_ARCHIVE_BYTES,
      );
    } catch (error) {
      throw new AppUpdateError('release_unavailable', errorMessage(error), error);
    }

    options.onPhase?.('verifying');
    const extracted = path.join(staging, 'extracted');
    const replacement = path.join(extracted, 'Sky.app');
    try {
      await verifyChecksum(archivePath, checksumPath, archiveName);
      await mkdir(extracted);
      await execFileAsync('/usr/bin/ditto', ['-x', '-k', archivePath, extracted]);
      await verifyBundle(replacement, { identifier: installed.identifier, version });
    } catch (error) {
      throw new AppUpdateError('verification_failed', errorMessage(error), error);
    }

    options.onPhase?.('installing');
    const previous = path.join(staging, 'previous');
    try {
      await replaceBundle(appPath, replacement, previous);
    } catch (error) {
      if (error instanceof AppUpdateError) {
        keepStaging = true;
        throw error;
      }
      throw new AppUpdateError('install_failed', errorMessage(error), error);
    }
    return { changed: true, previousVersion: installed.version, version };
  } catch (error) {
    if (error instanceof AppUpdateError) throw error;
    throw new AppUpdateError('install_failed', errorMessage(error), error);
  } finally {
    if (staging && !keepStaging) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
    await releaseLock();
  }
}
