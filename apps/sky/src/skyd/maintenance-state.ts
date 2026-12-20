import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isMonthKey, isWeekKey } from '../agents/reflection/period.js';
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  inspectPrivateFile,
  type SkyHome,
} from '../sky-home.js';

type ReflectionWatermark = {
  lastSuccessfulTargetKey: string | null;
};

type MaintenanceStateDocument = {
  schemaVersion: 1;
  dream: {
    lastSuccessfulTargetDate: string | null;
  };
  weeklyReflection?: ReflectionWatermark;
  monthlyReflection?: ReflectionWatermark;
};

export type MaintenanceStateStore = {
  loadOrBootstrap(workspace: string, latestDueDate: string): string | null;
  recordDreamSuccess(targetDate: string): void;
  loadOrBootstrapWeeklyReflection(workspace: string, latestDueWeek: string): string | null;
  recordWeeklyReflectionSuccess(targetKey: string): void;
  loadOrBootstrapMonthlyReflection(workspace: string, latestDueMonth: string): string | null;
  recordMonthlyReflectionSuccess(targetKey: string): void;
};

export class MaintenanceStateError extends Error {
  constructor(
    readonly code: 'maintenance_state_invalid' | 'maintenance_state_unsafe',
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'MaintenanceStateError';
  }
}

function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parseReflectionWatermark(
  value: unknown,
  validator: (candidate: unknown) => candidate is string,
): ReflectionWatermark {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new MaintenanceStateError('maintenance_state_invalid', 'Maintenance state is invalid.');
  }
  const section = value as Record<string, unknown>;
  const targetKey = section.lastSuccessfulTargetKey;
  if (
    (targetKey !== null && !validator(targetKey)) ||
    Object.keys(section).some((key) => key !== 'lastSuccessfulTargetKey') ||
    !Object.hasOwn(section, 'lastSuccessfulTargetKey')
  ) {
    throw new MaintenanceStateError('maintenance_state_invalid', 'Maintenance state is invalid.');
  }
  return { lastSuccessfulTargetKey: targetKey };
}

function parseDocument(value: unknown): MaintenanceStateDocument {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new MaintenanceStateError('maintenance_state_invalid', 'Maintenance state is invalid.');
  }
  const candidate = value as Record<string, unknown>;
  const allowedTopKeys = new Set([
    'schemaVersion',
    'dream',
    'weeklyReflection',
    'monthlyReflection',
  ]);
  if (
    candidate.schemaVersion !== 1 ||
    candidate.dream === null ||
    typeof candidate.dream !== 'object' ||
    Array.isArray(candidate.dream) ||
    Object.keys(candidate).some((key) => !allowedTopKeys.has(key))
  ) {
    throw new MaintenanceStateError('maintenance_state_invalid', 'Maintenance state is invalid.');
  }
  const dream = candidate.dream as Record<string, unknown>;
  const targetDate = dream.lastSuccessfulTargetDate;
  if (
    (targetDate !== null && !isDateKey(targetDate)) ||
    Object.keys(dream).some((key) => key !== 'lastSuccessfulTargetDate') ||
    !Object.hasOwn(dream, 'lastSuccessfulTargetDate')
  ) {
    throw new MaintenanceStateError('maintenance_state_invalid', 'Maintenance state is invalid.');
  }

  const document: MaintenanceStateDocument = {
    schemaVersion: 1,
    dream: { lastSuccessfulTargetDate: targetDate },
  };
  if (candidate.weeklyReflection !== undefined) {
    document.weeklyReflection = parseReflectionWatermark(candidate.weeklyReflection, isWeekKey);
  }
  if (candidate.monthlyReflection !== undefined) {
    document.monthlyReflection = parseReflectionWatermark(candidate.monthlyReflection, isMonthKey);
  }
  return document;
}

function translateUnsafe(error: unknown): never {
  if (error instanceof MaintenanceStateError) throw error;
  throw new MaintenanceStateError(
    'maintenance_state_unsafe',
    'Maintenance state could not be accessed safely.',
    error,
  );
}

function readDocument(file: string): MaintenanceStateDocument | undefined {
  try {
    if (!inspectPrivateFile(file)) return undefined;
  } catch (error) {
    translateUnsafe(error);
  }
  try {
    return parseDocument(JSON.parse(readFileSync(file, 'utf8')) as unknown);
  } catch (error) {
    if (error instanceof MaintenanceStateError) throw error;
    throw new MaintenanceStateError(
      'maintenance_state_invalid',
      'Maintenance state is invalid.',
      error,
    );
  }
}

function writeDocument(file: string, document: MaintenanceStateDocument): void {
  const directory = path.dirname(file);
  try {
    ensurePrivateDirectory(directory);
    inspectPrivateFile(file);
  } catch (error) {
    translateUnsafe(error);
  }

  const temporary = path.join(directory, `.${path.basename(file)}.${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    writeFileSync(descriptor, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, file);
    ensurePrivateFile(file);
    const directoryDescriptor = openSync(directory, constants.O_RDONLY);
    try {
      fsyncSync(directoryDescriptor);
    } finally {
      closeSync(directoryDescriptor);
    }
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
    translateUnsafe(error);
  }
}

function latestEpisodeKey(
  workspace: string,
  subdir: 'daily' | 'weekly' | 'monthly',
  validator: (value: unknown) => value is string,
  latestDueKey: string,
): string | null {
  const directory = path.join(workspace, 'memory', 'episodes', subdir);
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => {
        if (!entry.isFile() || !entry.name.endsWith('.md')) return false;
        const key = entry.name.slice(0, -3);
        return validator(key) && key <= latestDueKey;
      })
      .map((entry) => entry.name.slice(0, -3))
      .reduce<string | null>(
        (latest, key) => (latest === null || key > latest ? key : latest),
        null,
      );
  } catch {
    return null;
  }
}

export function createMaintenanceStateStore(home: SkyHome): MaintenanceStateStore {
  return {
    loadOrBootstrap(workspace, latestDueDate) {
      if (!isDateKey(latestDueDate)) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'The latest due dream date is invalid.',
        );
      }
      const existing = readDocument(home.maintenanceStateFile);
      if (
        existing?.dream.lastSuccessfulTargetDate !== null &&
        existing?.dream.lastSuccessfulTargetDate !== undefined &&
        existing.dream.lastSuccessfulTargetDate > latestDueDate
      ) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'The dream maintenance watermark is later than the latest due date.',
        );
      }
      if (existing) return existing.dream.lastSuccessfulTargetDate;
      const lastSuccessfulTargetDate = latestEpisodeKey(
        workspace,
        'daily',
        isDateKey,
        latestDueDate,
      );
      writeDocument(home.maintenanceStateFile, {
        schemaVersion: 1,
        dream: { lastSuccessfulTargetDate },
      });
      return lastSuccessfulTargetDate;
    },

    recordDreamSuccess(targetDate) {
      if (!isDateKey(targetDate)) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'The successful dream target date is invalid.',
        );
      }
      const document = readDocument(home.maintenanceStateFile);
      if (!document) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'Maintenance state must be initialized before recording dream success.',
        );
      }
      if (
        document.dream.lastSuccessfulTargetDate !== null &&
        document.dream.lastSuccessfulTargetDate > targetDate
      ) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'Dream success cannot move the maintenance watermark backward.',
        );
      }
      if (document.dream.lastSuccessfulTargetDate === targetDate) return;
      writeDocument(home.maintenanceStateFile, {
        ...document,
        dream: { lastSuccessfulTargetDate: targetDate },
      });
    },

    loadOrBootstrapWeeklyReflection(workspace, latestDueWeek) {
      if (!isWeekKey(latestDueWeek)) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'The latest due weekly reflection key is invalid.',
        );
      }
      const existing = readDocument(home.maintenanceStateFile);
      const current = existing?.weeklyReflection?.lastSuccessfulTargetKey;
      if (current !== null && current !== undefined && current > latestDueWeek) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'The weekly reflection watermark is later than the latest due week.',
        );
      }
      if (existing?.weeklyReflection) return existing.weeklyReflection.lastSuccessfulTargetKey;
      const bootstrapped = latestEpisodeKey(workspace, 'weekly', isWeekKey, latestDueWeek);
      const base: MaintenanceStateDocument = existing ?? {
        schemaVersion: 1,
        dream: { lastSuccessfulTargetDate: null },
      };
      writeDocument(home.maintenanceStateFile, {
        ...base,
        weeklyReflection: { lastSuccessfulTargetKey: bootstrapped },
      });
      return bootstrapped;
    },

    recordWeeklyReflectionSuccess(targetKey) {
      if (!isWeekKey(targetKey)) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'The successful weekly reflection key is invalid.',
        );
      }
      const document = readDocument(home.maintenanceStateFile);
      if (!document || !document.weeklyReflection) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'Maintenance state must be initialized before recording weekly reflection success.',
        );
      }
      const current = document.weeklyReflection.lastSuccessfulTargetKey;
      if (current !== null && current > targetKey) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'Weekly reflection success cannot move the maintenance watermark backward.',
        );
      }
      if (current === targetKey) return;
      writeDocument(home.maintenanceStateFile, {
        ...document,
        weeklyReflection: { lastSuccessfulTargetKey: targetKey },
      });
    },

    loadOrBootstrapMonthlyReflection(workspace, latestDueMonth) {
      if (!isMonthKey(latestDueMonth)) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'The latest due monthly reflection key is invalid.',
        );
      }
      const existing = readDocument(home.maintenanceStateFile);
      const current = existing?.monthlyReflection?.lastSuccessfulTargetKey;
      if (current !== null && current !== undefined && current > latestDueMonth) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'The monthly reflection watermark is later than the latest due month.',
        );
      }
      if (existing?.monthlyReflection) return existing.monthlyReflection.lastSuccessfulTargetKey;
      const bootstrapped = latestEpisodeKey(workspace, 'monthly', isMonthKey, latestDueMonth);
      const base: MaintenanceStateDocument = existing ?? {
        schemaVersion: 1,
        dream: { lastSuccessfulTargetDate: null },
      };
      writeDocument(home.maintenanceStateFile, {
        ...base,
        monthlyReflection: { lastSuccessfulTargetKey: bootstrapped },
      });
      return bootstrapped;
    },

    recordMonthlyReflectionSuccess(targetKey) {
      if (!isMonthKey(targetKey)) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'The successful monthly reflection key is invalid.',
        );
      }
      const document = readDocument(home.maintenanceStateFile);
      if (!document || !document.monthlyReflection) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'Maintenance state must be initialized before recording monthly reflection success.',
        );
      }
      const current = document.monthlyReflection.lastSuccessfulTargetKey;
      if (current !== null && current > targetKey) {
        throw new MaintenanceStateError(
          'maintenance_state_invalid',
          'Monthly reflection success cannot move the maintenance watermark backward.',
        );
      }
      if (current === targetKey) return;
      writeDocument(home.maintenanceStateFile, {
        ...document,
        monthlyReflection: { lastSuccessfulTargetKey: targetKey },
      });
    },
  };
}
