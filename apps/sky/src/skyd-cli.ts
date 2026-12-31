import { Command, InvalidArgumentError, Option } from 'commander';
import { PRODUCT_VERSION } from './product-version.js';

function waitForShutdownSignal(): Promise<void> {
  return new Promise((resolve) => {
    const handlers = new Map<NodeJS.Signals, () => void>();
    const cleanup = () => {
      for (const [signal, handler] of handlers) {
        process.removeListener(signal, handler);
      }
    };

    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const handler = () => {
        cleanup();
        resolve();
      };
      handlers.set(signal, handler);
      process.once(signal, handler);
    }
  });
}

function parseHostPort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new InvalidArgumentError('Host port must be an integer between 0 and 65535.');
  }
  return port;
}

async function runForeground(
  supervised: boolean,
  hostPort: number | undefined,
): Promise<void> {
  const { startSkyd } = await import('./skyd/app.js');
  const daemon = await startSkyd({
    supervisionMode: supervised ? 'launchd' : 'foreground',
    ...(hostPort === undefined ? {} : { hostApi: { port: hostPort } }),
  });
  try {
    await Promise.race([waitForShutdownSignal(), daemon.finished]);
  } finally {
    await daemon.close();
  }
}

async function runAppUpdate(version: string): Promise<void> {
  const { AppUpdateError, installAppUpdate, resolveAppBundlePath } = await import('./app-update.js');
  const report = (value: Record<string, unknown>) => console.log(JSON.stringify(value));
  try {
    const appPath = resolveAppBundlePath(process.execPath);
    if (!appPath) throw new AppUpdateError('update_unsupported', 'skyd does not run from Sky.app.');
    await installAppUpdate({
      appPath,
      version,
      releaseBaseUrl: process.env.SKY_RELEASE_BASE_URL,
      onPhase: (state) => report({ state }),
    });
    report({ state: 'installed' });
  } catch (error) {
    report({
      state: 'failed',
      error: {
        code: error instanceof AppUpdateError ? error.code : 'install_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    });
    process.exitCode = 1;
  }
}

export async function runSkyd(userArgs: readonly string[]): Promise<void> {
  const program = new Command()
    .name('skyd')
    .description('Sky foreground daemon')
    .version(PRODUCT_VERSION)
    .option('--foreground', 'Run the daemon in the foreground')
    .option('--supervised', 'Run under the installed process supervisor')
    .option('--host-port <port>', 'Bind the host v1 API to a specific port', parseHostPort)
    .addOption(new Option('--install-app-update <version>').hideHelp())
    .action(
      async (options: {
        installAppUpdate?: string;
        foreground?: boolean;
        supervised?: boolean;
        hostPort?: number;
      }) => {
        if (options.installAppUpdate !== undefined) {
          await runAppUpdate(options.installAppUpdate);
          return;
        }
        if (!options.foreground) {
          program.error('skyd must be run explicitly with --foreground');
        }
        await runForeground(options.supervised === true, options.hostPort);
      },
    );

  await program.parseAsync(userArgs, { from: 'user' });
}
