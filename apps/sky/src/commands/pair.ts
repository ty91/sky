import { Command } from 'commander';
import { createSkyHome } from '../sky-home.js';
import { ControlRequestError, createHostPairingCode } from '../skyd/control-uds.js';
import type { PairingCodeGrant } from '../skyd/host-types.js';

type PairOptions = {
  label?: string;
  json?: boolean;
};

function printHuman(grant: PairingCodeGrant): void {
  console.log(`Pairing code: ${grant.code}`);
  console.log(`Expires at: ${grant.expiresAt}`);
  console.log(`Host ID: ${grant.hostId}`);
  console.log(`Hostname: ${grant.hostname}`);
  console.log(`Port: ${grant.port}`);
  if (grant.endpoints.length > 0) {
    console.log('Endpoints:');
    for (const endpoint of grant.endpoints) {
      console.log(`  - ${endpoint}`);
    }
  } else {
    console.log(`Endpoint: http://127.0.0.1:${grant.port}`);
  }
}

async function runPair(options: PairOptions): Promise<void> {
  const json = options.json === true;
  try {
    const skyHome = createSkyHome();
    const label = options.label?.trim();
    const grant = await createHostPairingCode(
      skyHome.socketFile,
      label ? { label } : undefined,
    );
    if (json) {
      console.log(JSON.stringify(grant, null, 2));
      return;
    }
    printHuman(grant);
  } catch (error) {
    const code = error instanceof ControlRequestError ? error.code : 'daemon_unavailable';
    const message =
      error instanceof ControlRequestError
        ? `Could not create pairing code (${error.code}).`
        : 'Could not request a pairing code. Is skyd running?';
    if (json) {
      console.log(JSON.stringify({ ok: false, error: { code, message } }, null, 2));
    } else {
      console.error(`error: ${message}`);
    }
    process.exitCode = 1;
  }
}

export const pairCommand = new Command('pair')
  .description('Generate a one-time pairing code for a remote Sky client')
  .option('--label <label>', 'Optional label describing the device being paired')
  .option('--json', 'Print stable JSON output')
  .action(runPair);
