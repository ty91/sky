import { createPrivateKey, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ensurePrivateDirectory, inspectPrivateFile, type SkyHome } from '../sky-home.js';

export const DEFAULT_PUSH_TOPIC = 'com.jakdo.sky.ios';

const credentialsSchema = z.object({
  schemaVersion: z.literal(1),
  keyId: z.string().regex(/^[A-Z0-9]{10}$/),
  teamId: z.string().regex(/^[A-Z0-9]{10}$/),
  topic: z.string().regex(/^[A-Za-z0-9.-]+$/),
  privateKey: z.string().min(1),
});

export type PushCredentials = Omit<z.infer<typeof credentialsSchema>, 'schemaVersion'>;

export class PushCredentialsError extends Error {
  readonly code = 'push_credentials_invalid' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PushCredentialsError';
  }
}

function parseCredentials(value: unknown): PushCredentials {
  const parsed = credentialsSchema.safeParse(value);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join('.') || 'document';
    throw new PushCredentialsError(`Push credentials are not valid (${field}).`);
  }
  const { keyId, teamId, topic, privateKey } = parsed.data;
  let keyType: string | undefined;
  try {
    keyType = createPrivateKey(privateKey).asymmetricKeyType;
  } catch {
    throw new PushCredentialsError('The APNs private key could not be parsed.');
  }
  if (keyType !== 'ec') {
    throw new PushCredentialsError('The APNs private key must be an EC key.');
  }
  return { keyId, teamId, topic, privateKey };
}

export function readPushCredentials(home: SkyHome): PushCredentials | undefined {
  if (!inspectPrivateFile(home.pushFile)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(home.pushFile, 'utf8'));
  } catch {
    throw new PushCredentialsError('Push credentials are not valid JSON.');
  }
  return parseCredentials(raw);
}

export function writePushCredentials(home: SkyHome, credentials: PushCredentials): void {
  const document = { schemaVersion: 1 as const, ...parseCredentials({ schemaVersion: 1, ...credentials }) };
  ensurePrivateDirectory(home.rootDir);
  inspectPrivateFile(home.pushFile);
  const temporary = path.join(home.rootDir, `.push.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, home.pushFile);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function deletePushCredentials(home: SkyHome): boolean {
  if (!inspectPrivateFile(home.pushFile)) return false;
  rmSync(home.pushFile);
  return true;
}
