import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  createSkyHome,
  prepareSqliteDatabase,
  secureSqliteFiles,
  type SkyHome,
} from '../sky-home.js';
import type {
  DevicePlatform,
  PairedDevice,
  PairingCodeGrant,
} from './host-types.js';

const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1_000;
const LAST_SEEN_UPDATE_INTERVAL_MS = 60_000;
const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_LENGTH = 8;
const TOKEN_BYTES = 32;

export type OpenHostAuthStoreOptions = {
  now?: () => number;
  protect?: (values: readonly string[]) => void;
};

export type CreatePairingCodeInput = {
  hostId: string;
  hostname: string;
  port: number;
  endpoints: string[];
  label?: string;
  ttlMs?: number;
};

export type ExchangePairingCodeInput = {
  code: string;
  deviceName: string;
  platform?: DevicePlatform;
};

export type ProvisionedDevice = {
  device: PairedDevice;
  token: string;
};

export type HostAuthStore = {
  createPairingCode(input: CreatePairingCodeInput): PairingCodeGrant;
  exchangePairingCode(input: ExchangePairingCodeInput): ProvisionedDevice | undefined;
  provisionLocalDevice(name?: string): ProvisionedDevice;
  authenticateBearer(token: string): PairedDevice | undefined;
  listDevices(): PairedDevice[];
  revokeDevice(deviceId: string): boolean;
  close(): void;
};

type DeviceRow = {
  id: string;
  name: string;
  platform: string;
  is_local: number;
  created_at: number;
  last_seen_at: number | null;
};

type PairingRecord = {
  expiresAtMs: number;
  label?: string;
};

function hashToken(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function generateBearerToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

function generatePairingCode(): string {
  const bytes = randomBytes(PAIRING_CODE_LENGTH);
  let code = '';
  for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
    code += PAIRING_CODE_ALPHABET[bytes[index] & 31];
  }
  return code;
}

function normalizePairingCode(raw: string): string {
  return raw.replace(/[\s-]+/g, '').toUpperCase();
}

function normalizePlatform(value: string | undefined): DevicePlatform {
  if (value === 'macos' || value === 'ios' || value === 'cli' || value === 'other') {
    return value;
  }
  return 'other';
}

function deviceFromRow(row: DeviceRow): PairedDevice {
  return {
    id: row.id,
    name: row.name,
    platform: normalizePlatform(row.platform),
    isLocal: row.is_local !== 0,
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
  };
}

function ensureDevicesTable(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      platform     TEXT NOT NULL CHECK (platform IN ('macos', 'ios', 'cli', 'other')),
      token_hash   TEXT NOT NULL UNIQUE,
      is_local     INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      last_seen_at INTEGER,
      revoked_at   INTEGER
    )
  `);
}

type AuthStatements = {
  insertDevice: StatementSync;
  findByTokenHash: StatementSync;
  updateLastSeen: StatementSync;
  listActiveDevices: StatementSync;
  revokeDevice: StatementSync;
};

export function openHostAuthStore(
  location: string | SkyHome = createSkyHome(),
  options: OpenHostAuthStoreOptions = {},
): HostAuthStore {
  const now = options.now ?? Date.now;
  const dbPath = prepareSqliteDatabase(location);
  const db = new DatabaseSync(dbPath);
  ensureDevicesTable(db);
  if (dbPath !== ':memory:') secureSqliteFiles(dbPath);

  const statements: AuthStatements = {
    insertDevice: db.prepare(`
      INSERT INTO devices (id, name, platform, token_hash, is_local, created_at, last_seen_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    `),
    findByTokenHash: db.prepare(`
      SELECT id, name, platform, is_local, created_at, last_seen_at
      FROM devices
      WHERE token_hash = ? AND revoked_at IS NULL
    `),
    updateLastSeen: db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?'),
    listActiveDevices: db.prepare(`
      SELECT id, name, platform, is_local, created_at, last_seen_at
      FROM devices
      WHERE revoked_at IS NULL
      ORDER BY created_at DESC, id ASC
    `),
    revokeDevice: db.prepare(
      'UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
    ),
  };

  const pairingCodes = new Map<string, PairingRecord>();
  let closed = false;

  const sweepExpiredCodes = (nowMs: number) => {
    for (const [key, record] of pairingCodes) {
      if (record.expiresAtMs <= nowMs) {
        pairingCodes.delete(key);
      }
    }
  };

  const insertProvisionedDevice = (params: {
    name: string;
    platform: DevicePlatform;
    isLocal: boolean;
    nowMs: number;
  }): ProvisionedDevice => {
    const id = randomUUID();
    const token = generateBearerToken();
    const tokenHash = hashToken(token);
    statements.insertDevice.run(
      id,
      params.name,
      params.platform,
      tokenHash,
      params.isLocal ? 1 : 0,
      params.nowMs,
      params.nowMs,
    );
    options.protect?.([token]);
    return {
      device: {
        id,
        name: params.name,
        platform: params.platform,
        isLocal: params.isLocal,
        createdAt: params.nowMs,
        lastSeenAt: params.nowMs,
      },
      token,
    };
  };

  return {
    createPairingCode(input) {
      const nowMs = now();
      sweepExpiredCodes(nowMs);
      const ttlMs = input.ttlMs ?? DEFAULT_PAIRING_TTL_MS;
      let code: string;
      let key: string;
      do {
        code = generatePairingCode();
        key = hashToken(code);
      } while (pairingCodes.has(key));
      const expiresAtMs = nowMs + ttlMs;
      pairingCodes.set(key, {
        expiresAtMs,
        ...(input.label !== undefined ? { label: input.label } : {}),
      });
      options.protect?.([code]);
      return {
        code,
        expiresAt: new Date(expiresAtMs).toISOString(),
        hostId: input.hostId,
        hostname: input.hostname,
        port: input.port,
        endpoints: [...input.endpoints],
      };
    },

    exchangePairingCode(input) {
      const normalized = normalizePairingCode(input.code);
      if (!normalized) return undefined;
      const nowMs = now();
      sweepExpiredCodes(nowMs);
      const key = hashToken(normalized);
      const record = pairingCodes.get(key);
      if (!record) return undefined;
      pairingCodes.delete(key);
      const deviceName = input.deviceName.trim() || record.label?.trim() || 'Sky Device';
      const platform = normalizePlatform(input.platform);
      return insertProvisionedDevice({
        name: deviceName,
        platform,
        isLocal: false,
        nowMs,
      });
    },

    provisionLocalDevice(name) {
      const nowMs = now();
      const deviceName = name?.trim() || 'Local Device';
      const platform: DevicePlatform = process.platform === 'darwin' ? 'macos' : 'cli';
      return insertProvisionedDevice({
        name: deviceName,
        platform,
        isLocal: true,
        nowMs,
      });
    },

    authenticateBearer(token) {
      if (!token) return undefined;
      const row = statements.findByTokenHash.get(hashToken(token)) as DeviceRow | undefined;
      if (!row) return undefined;
      const nowMs = now();
      let lastSeenAt = row.last_seen_at === null ? null : Number(row.last_seen_at);
      if (lastSeenAt === null || nowMs - lastSeenAt >= LAST_SEEN_UPDATE_INTERVAL_MS) {
        statements.updateLastSeen.run(nowMs, row.id);
        lastSeenAt = nowMs;
      }
      return {
        ...deviceFromRow(row),
        lastSeenAt,
      };
    },

    listDevices() {
      return (statements.listActiveDevices.all() as DeviceRow[]).map(deviceFromRow);
    },

    revokeDevice(deviceId) {
      if (!deviceId) return false;
      const result = statements.revokeDevice.run(now(), deviceId);
      return Number(result.changes) > 0;
    },

    close() {
      if (closed) return;
      closed = true;
      pairingCodes.clear();
      db.close();
    },
  };
}
