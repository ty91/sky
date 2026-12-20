import { open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

export const MAX_MEMORY_FILE_BYTES = 256 * 1024;
export const MAX_DAILY_EPISODES = 14;
export const MAX_WEEKLY_EPISODES = 8;
export const MAX_MONTHLY_EPISODES = 6;
const MAX_EPISODE_PREVIEW_CHARS = 220;

export class InvalidMemoryPathError extends Error {
  readonly code = 'invalid_path' as const;

  constructor(message = 'Memory file path is outside allowed memory scope.') {
    super(message);
    this.name = 'InvalidMemoryPathError';
  }
}

export type MemoryDocumentStatus = 'available' | 'missing' | 'unreadable' | 'too_large';

export type MemoryDocumentSnapshot = {
  relativePath: string;
  status: MemoryDocumentStatus;
  sizeBytes: number | null;
  modifiedAt: string | null;
  content: string | null;
};

export type MemoryEpisodeSummary = {
  key: string;
  relativePath: string;
  title: string;
  date: string;
  preview: string;
  sizeBytes: number;
  modifiedAt: string;
};

export type WorkspaceMemoryOverview = {
  coreMemory: MemoryDocumentSnapshot;
  workingState: MemoryDocumentSnapshot;
  dailyEpisodes: MemoryEpisodeSummary[];
  weeklyEpisodes: MemoryEpisodeSummary[];
  monthlyEpisodes: MemoryEpisodeSummary[];
};

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const relative = path.relative(rootReal, candidateReal);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function normalizeRequestedPath(requestedPath: string): string {
  if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
    throw new InvalidMemoryPathError();
  }
  if (requestedPath.includes('\0') || requestedPath.includes('\\')) {
    throw new InvalidMemoryPathError();
  }
  if (requestedPath.startsWith('/') || path.isAbsolute(requestedPath)) {
    throw new InvalidMemoryPathError();
  }
  const segments = requestedPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new InvalidMemoryPathError();
  }
  const normalized = path.posix.normalize(requestedPath);
  if (normalized === 'MEMORY.md') {
    return normalized;
  }
  if (normalized.startsWith('memory/') && normalized.length > 'memory/'.length) {
    return normalized;
  }
  throw new InvalidMemoryPathError();
}

async function readBoundedFile(filePath: string): Promise<{
  status: MemoryDocumentStatus;
  sizeBytes: number | null;
  modifiedAt: string | null;
  content: string | null;
}> {
  let file: FileHandle | undefined;
  try {
    file = await open(filePath, 'r');
    const stats = await file.stat();
    if (!stats.isFile()) {
      return {
        status: 'unreadable',
        sizeBytes: stats.size,
        modifiedAt: stats.mtime.toISOString(),
        content: null,
      };
    }
    if (stats.size > MAX_MEMORY_FILE_BYTES) {
      return {
        status: 'too_large',
        sizeBytes: stats.size,
        modifiedAt: stats.mtime.toISOString(),
        content: null,
      };
    }
    const buffer = Buffer.allocUnsafe(MAX_MEMORY_FILE_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    if (bytesRead > MAX_MEMORY_FILE_BYTES) {
      return {
        status: 'too_large',
        sizeBytes: bytesRead,
        modifiedAt: stats.mtime.toISOString(),
        content: null,
      };
    }
    const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
    return {
      status: 'available',
      sizeBytes: stats.size,
      modifiedAt: stats.mtime.toISOString(),
      content,
    };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { status: 'missing', sizeBytes: null, modifiedAt: null, content: null };
    }
    return { status: 'unreadable', sizeBytes: null, modifiedAt: null, content: null };
  } finally {
    await file?.close();
  }
}

function stripFrontmatter(markdown: string): string {
  if (!markdown.startsWith('---')) return markdown;
  const endMatch = /\r?\n---\r?\n/.exec(markdown.slice(3));
  if (!endMatch) return markdown;
  return markdown.slice(3 + endMatch.index + endMatch[0].length);
}

function extractTitleAndPreview(markdown: string, fallbackKey: string): {
  title: string;
  preview: string;
} {
  const body = stripFrontmatter(markdown);
  const lines = body.split(/\r?\n/);
  let title: string | undefined;
  const previewLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === '---') continue;
    if (!title && line.startsWith('# ')) {
      title = line.slice(2).trim();
      continue;
    }
    if (line.startsWith('#')) continue;
    const cleaned = line.replace(/^[-*>]\s+/, '').trim();
    if (cleaned) {
      previewLines.push(cleaned);
    }
    if (previewLines.join(' ').length >= MAX_EPISODE_PREVIEW_CHARS) {
      break;
    }
  }

  const joined = previewLines.join(' ').replace(/\s+/g, ' ').trim();
  const preview =
    joined.length > MAX_EPISODE_PREVIEW_CHARS
      ? `${joined.slice(0, MAX_EPISODE_PREVIEW_CHARS - 1)}…`
      : joined;

  return {
    title: title || fallbackKey,
    preview,
  };
}

async function listEpisodes(
  workspace: string,
  subpath: 'daily' | 'weekly' | 'monthly',
  keyPattern: RegExp,
  limit: number,
): Promise<MemoryEpisodeSummary[]> {
  const directory = path.join(workspace, 'memory', 'episodes', subpath);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const matched = entries
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.md'))
    .map((entry) => ({
      name: entry.name,
      key: entry.name.slice(0, -3),
    }))
    .filter((entry) => keyPattern.test(entry.key))
    .sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0))
    .slice(0, limit);

  const results: MemoryEpisodeSummary[] = [];
  for (const entry of matched) {
    const relativePath = `memory/episodes/${subpath}/${entry.name}`;
    const fullPath = path.join(directory, entry.name);
    const read = await readBoundedFile(fullPath);
    if (read.status !== 'available' || read.content === null) {
      let fallbackStats;
      try {
        fallbackStats = await stat(fullPath);
      } catch {
        continue;
      }
      if (!fallbackStats.isFile()) continue;
      results.push({
        key: entry.key,
        relativePath,
        title: entry.key,
        date: entry.key,
        preview: '',
        sizeBytes: fallbackStats.size,
        modifiedAt: fallbackStats.mtime.toISOString(),
      });
      continue;
    }
    const { title, preview } = extractTitleAndPreview(read.content, entry.key);
    results.push({
      key: entry.key,
      relativePath,
      title,
      date: entry.key,
      preview,
      sizeBytes: read.sizeBytes ?? Buffer.byteLength(read.content, 'utf8'),
      modifiedAt: read.modifiedAt ?? new Date(0).toISOString(),
    });
  }

  return results;
}

export async function readWorkspaceMemoryFile(
  workspace: string,
  requestedPath: string,
): Promise<MemoryDocumentSnapshot> {
  const normalized = normalizeRequestedPath(requestedPath);

  let workspaceReal: string;
  try {
    workspaceReal = await realpath(workspace);
  } catch {
    return {
      relativePath: normalized,
      status: 'missing',
      sizeBytes: null,
      modifiedAt: null,
      content: null,
    };
  }

  if (normalized === 'MEMORY.md') {
    const candidate = path.join(workspace, 'MEMORY.md');
    let candidateReal: string;
    try {
      candidateReal = await realpath(candidate);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return {
          relativePath: normalized,
          status: 'missing',
          sizeBytes: null,
          modifiedAt: null,
          content: null,
        };
      }
      throw new InvalidMemoryPathError();
    }
    if (!isInsideRoot(workspaceReal, candidateReal)) {
      throw new InvalidMemoryPathError();
    }
    const read = await readBoundedFile(candidateReal);
    return { relativePath: normalized, ...read };
  }

  const memoryRoot = path.join(workspace, 'memory');
  let memoryRootReal: string;
  try {
    memoryRootReal = await realpath(memoryRoot);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return {
        relativePath: normalized,
        status: 'missing',
        sizeBytes: null,
        modifiedAt: null,
        content: null,
      };
    }
    throw new InvalidMemoryPathError();
  }

  const subRelative = normalized.slice('memory/'.length);
  const candidate = path.join(memoryRootReal, subRelative);
  if (!isInsideRoot(memoryRootReal, candidate)) {
    throw new InvalidMemoryPathError();
  }

  let candidateReal: string;
  try {
    candidateReal = await realpath(candidate);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return {
        relativePath: normalized,
        status: 'missing',
        sizeBytes: null,
        modifiedAt: null,
        content: null,
      };
    }
    throw new InvalidMemoryPathError();
  }

  if (!isInsideRoot(memoryRootReal, candidateReal)) {
    throw new InvalidMemoryPathError();
  }

  const read = await readBoundedFile(candidateReal);
  return { relativePath: normalized, ...read };
}

export async function inspectWorkspaceMemory(
  workspace: string,
): Promise<WorkspaceMemoryOverview> {
  const [coreMemory, workingState, dailyEpisodes, weeklyEpisodes, monthlyEpisodes] =
    await Promise.all([
      readWorkspaceMemoryFile(workspace, 'MEMORY.md'),
      readWorkspaceMemoryFile(workspace, 'memory/_working.md'),
      listEpisodes(workspace, 'daily', /^\d{4}-\d{2}-\d{2}$/, MAX_DAILY_EPISODES),
      listEpisodes(workspace, 'weekly', /^\d{4}-W\d{2}$/, MAX_WEEKLY_EPISODES),
      listEpisodes(workspace, 'monthly', /^\d{4}-\d{2}$/, MAX_MONTHLY_EPISODES),
    ]);

  return {
    coreMemory,
    workingState,
    dailyEpisodes,
    weeklyEpisodes,
    monthlyEpisodes,
  };
}
