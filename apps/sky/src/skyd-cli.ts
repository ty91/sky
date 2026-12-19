import { Command, InvalidArgumentError } from 'commander';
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

export async function runSkyd(userArgs: readonly string[]): Promise<void> {
  const program = new Command()
    .name('skyd')
    .description('Sky foreground daemon')
    .version(PRODUCT_VERSION)
    .option('--foreground', 'Run the daemon in the foreground')
    .option('--supervised', 'Run under the installed process supervisor')
    .option('--host-port <port>', 'Bind the host v1 API to a specific port', parseHostPort)
    .action(
      async (options: {
        foreground?: boolean;
        supervised?: boolean;
        hostPort?: number;
      }) => {
        if (!options.foreground) {
          program.error('skyd must be run explicitly with --foreground');
        }
        await runForeground(options.supervised === true, options.hostPort);
      },
    );

  await program.parseAsync(userArgs, { from: 'user' });
}
