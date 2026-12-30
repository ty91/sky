import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { createApnsSender } from '../push/apns.js';
import {
  DEFAULT_PUSH_TOPIC,
  deletePushCredentials,
  readPushCredentials,
  writePushCredentials,
} from '../push/credentials.js';
import { getHostIdentity } from '../skyd/control-uds.js';
import { openHostAuthStore } from '../skyd/host-auth.js';
import { createSkyHome, inspectPrivateFile } from '../sky-home.js';

type ConfigureOptions = {
  keyFile: string;
  keyId: string;
  teamId: string;
  topic: string;
};

function reportError(error: unknown): void {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

function listRegisteredDevices() {
  const skyHome = createSkyHome();
  if (!inspectPrivateFile(skyHome.databaseFile)) return [];
  const store = openHostAuthStore(skyHome);
  try {
    const names = new Map(store.listDevices().map((device) => [device.id, device.name]));
    return store.listPushTargets().map((target) => ({
      target,
      name: names.get(target.deviceId) ?? target.deviceId,
    }));
  } finally {
    store.close();
  }
}

function runConfigure(options: ConfigureOptions): void {
  try {
    writePushCredentials(createSkyHome(), {
      keyId: options.keyId,
      teamId: options.teamId,
      topic: options.topic,
      privateKey: readFileSync(options.keyFile === '-' ? 0 : options.keyFile, 'utf8'),
    });
    console.log(`Push notifications configured for ${options.topic}.`);
  } catch (error) {
    reportError(error);
  }
}

function runStatus(options: { json?: boolean }): void {
  try {
    const credentials = readPushCredentials(createSkyHome());
    const devices = listRegisteredDevices().map(({ name, target }) => ({
      id: target.deviceId,
      name,
      environment: target.environment,
    }));
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            configured: credentials !== undefined,
            keyId: credentials?.keyId ?? null,
            teamId: credentials?.teamId ?? null,
            topic: credentials?.topic ?? null,
            devices,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(
      credentials
        ? `APNs: configured (key ${credentials.keyId}, team ${credentials.teamId}, topic ${credentials.topic})`
        : 'APNs: not configured',
    );
    console.log(`Registered devices: ${devices.length}`);
    for (const device of devices) console.log(`  - ${device.name} (${device.environment})`);
  } catch (error) {
    reportError(error);
  }
}

async function runTest(): Promise<void> {
  try {
    const skyHome = createSkyHome();
    const credentials = readPushCredentials(skyHome);
    if (!credentials) throw new Error('APNs credentials are not configured.');
    const devices = listRegisteredDevices();
    if (devices.length === 0) throw new Error('No device has registered for push notifications.');
    const { hostId } = await getHostIdentity(skyHome.socketFile);
    const sender = createApnsSender();
    for (const { name, target } of devices) {
      const result = await sender.send(
        target,
        {
          id: randomUUID(),
          title: 'Sky',
          body: '푸시 알림 테스트입니다.',
          hostId,
          conversationId: 'push-test',
          conversationKind: 'main',
        },
        credentials,
      );
      if (result.kind === 'delivered') {
        console.log(`${name}: accepted by APNs`);
      } else {
        console.error(`${name}: ${result.reason}`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    reportError(error);
  }
}

function runRemove(): void {
  try {
    console.log(
      deletePushCredentials(createSkyHome())
        ? 'APNs credentials removed.'
        : 'APNs credentials are not configured.',
    );
  } catch (error) {
    reportError(error);
  }
}

export const pushCommand = new Command('push').description('Manage push notifications for the iOS app');

pushCommand
  .command('configure')
  .description('Store the APNs signing key used to send notifications')
  .requiredOption('--key-file <path>', 'APNs .p8 key file, or - to read from standard input')
  .requiredOption('--key-id <id>', 'APNs key ID')
  .requiredOption('--team-id <id>', 'Apple Developer team ID')
  .option('--topic <bundle-id>', 'iOS app bundle ID', DEFAULT_PUSH_TOPIC)
  .action(runConfigure);

pushCommand
  .command('status')
  .description('Show push configuration and registered devices')
  .option('--json', 'Print stable JSON output')
  .action(runStatus);

pushCommand
  .command('test')
  .description('Send a test notification to every registered device')
  .action(runTest);

pushCommand
  .command('remove')
  .description('Remove the stored APNs signing key')
  .action(runRemove);
