import {
  AppUpdateError,
  compareVersions,
  installAppUpdate,
  type AppUpdateErrorCode,
  type AppUpdatePhase,
} from '../app-update.js';
import type { RestartRequestResult } from '../runtime/controller.js';

export type AppUpdateState = 'idle' | AppUpdatePhase | 'restarting' | 'failed';

export type AppUpdateStatus = {
  supported: boolean;
  currentVersion: string;
  state: AppUpdateState;
  targetVersion: string | null;
  error: { code: AppUpdateErrorCode; message: string } | null;
  activeWorkCount: number;
};

export type AppUpdater = {
  status(): AppUpdateStatus;
  start(version: string): AppUpdateStatus;
};

export type AppUpdaterOptions = {
  appPath: string | undefined;
  currentVersion: string;
  releaseBaseUrl?: string;
  activeWorkCount: () => number;
  requestRestart: () => RestartRequestResult;
  log: (level: 'info' | 'error', message: string) => void;
  install?: typeof installAppUpdate;
};

export function createAppUpdater(options: AppUpdaterOptions): AppUpdater {
  const install = options.install ?? installAppUpdate;
  let state: AppUpdateState = 'idle';
  let targetVersion: string | null = null;
  let error: AppUpdateStatus['error'] = null;

  const status = (): AppUpdateStatus => ({
    supported: options.appPath !== undefined,
    currentVersion: options.currentVersion,
    state,
    targetVersion,
    error: error && { ...error },
    activeWorkCount: options.activeWorkCount(),
  });

  const run = async (appPath: string, version: string) => {
    try {
      await install({
        appPath,
        version,
        ...(options.releaseBaseUrl === undefined ? {} : { releaseBaseUrl: options.releaseBaseUrl }),
        onPhase: (phase) => {
          state = phase;
        },
      });
      state = 'restarting';
      options.log('info', `Installed Sky ${version}; restarting.`);
      const restart = options.requestRestart();
      if (!restart.ok && restart.code !== 'restart_in_progress') {
        throw new AppUpdateError('restart_failed', restart.message);
      }
    } catch (cause) {
      const failure =
        cause instanceof AppUpdateError
          ? cause
          : new AppUpdateError('install_failed', cause instanceof Error ? cause.message : String(cause));
      state = 'failed';
      error = { code: failure.code, message: failure.message };
      options.log('error', `Sky ${version} update failed (${failure.code}): ${failure.message}`);
    }
  };

  return {
    status,
    start(version) {
      if (options.appPath === undefined) {
        throw new AppUpdateError('update_unsupported', 'This host does not run from Sky.app.');
      }
      if (state !== 'idle' && state !== 'failed') {
        if (version === targetVersion) return status();
        throw new AppUpdateError('update_in_progress', 'Another Sky app update is already running.');
      }
      if (compareVersions(version, options.currentVersion) <= 0) {
        throw new AppUpdateError(
          'update_not_newer',
          `Sky ${options.currentVersion} is not older than ${version}.`,
        );
      }
      state = 'downloading';
      targetVersion = version;
      error = null;
      options.log('info', `Updating Sky from ${options.currentVersion} to ${version}.`);
      void run(options.appPath, version);
      return status();
    },
  };
}
