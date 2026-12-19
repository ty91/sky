import { constants as fsConstants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ConversationAttachmentRecord } from '../../conversation/types.js';
import type { AgentToolSpec } from '../backend/types.js';

export const ATTACH_FILES_TOOL_NAME = 'attach_files';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.log': 'text/plain',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
};

export type AttachFilesInput = {
  paths?: unknown;
};

export type AttachFilesSaveHandler = (input: {
  conversationId: string;
  filename: string;
  mimeType: string;
  data: Buffer;
}) => ConversationAttachmentRecord | Promise<ConversationAttachmentRecord>;

export type AttachFilesDependencies = {
  conversationId: string;
  saveAttachment: AttachFilesSaveHandler;
  onAttached?: (attachments: ConversationAttachmentRecord[]) => void | Promise<void>;
};

export type AttachFilesToolDetails = {
  conversationId: string;
  attachedCount: number;
  attachedPaths: string[];
  attachments: ConversationAttachmentRecord[];
};

export type AttachFilesToolResult = {
  content: { type: 'text'; text: string }[];
  details: AttachFilesToolDetails;
};

const ATTACH_FILES_INPUT_SCHEMA = {
  paths: z.array(z.string()).min(1).describe('Local filesystem paths to attach to the reply.'),
};

function inferMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

async function validateLocalFiles(rawPaths: unknown): Promise<string[]> {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new Error('paths must include at least one file.');
  }

  const failures: Array<{ path: string; reason: string }> = [];
  const deduped: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of rawPaths) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      failures.push({ path: String(rawPath), reason: 'path must be a non-empty string' });
      continue;
    }

    const filePath = rawPath.trim();
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    deduped.push(filePath);
  }

  for (const filePath of deduped) {
    try {
      const fileStat = await stat(filePath);
      if (!fileStat.isFile()) {
        failures.push({ path: filePath, reason: 'path is not a regular file' });
        continue;
      }
      await access(filePath, fsConstants.R_OK);
    } catch (error) {
      failures.push({
        path: filePath,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (failures.length > 0) {
    const summary = failures.map((failure) => `${failure.path}: ${failure.reason}`).join('; ');
    throw new Error(`File validation failed: ${summary}`);
  }

  if (deduped.length === 0) {
    throw new Error('paths must include at least one file.');
  }

  return deduped;
}

export async function runAttachFilesTool(
  deps: AttachFilesDependencies,
  input: AttachFilesInput,
): Promise<AttachFilesToolResult> {
  if (!deps.conversationId.trim()) {
    throw new Error('File attachment is unavailable: missing conversationId.');
  }

  const paths = await validateLocalFiles(input.paths);
  const attachments: ConversationAttachmentRecord[] = [];

  for (const filePath of paths) {
    const data = await readFile(filePath);
    const filename = path.basename(filePath) || 'attachment';
    const mimeType = inferMimeType(filePath);
    const saved = await deps.saveAttachment({
      conversationId: deps.conversationId,
      filename,
      mimeType,
      data,
    });
    attachments.push(saved);
  }

  await deps.onAttached?.(attachments);

  return {
    content: [
      {
        type: 'text',
        text: `Attached ${attachments.length} file(s): ${attachments.map((item) => item.filename).join(', ')}`,
      },
    ],
    details: {
      conversationId: deps.conversationId,
      attachedCount: attachments.length,
      attachedPaths: paths,
      attachments,
    },
  };
}

export function createAttachFilesToolSpec(deps: AttachFilesDependencies): AgentToolSpec {
  return {
    name: ATTACH_FILES_TOOL_NAME,
    label: 'Attach files',
    description: [
      'Attach local files to the current assistant reply.',
      'Use only when the user explicitly asks you to attach or share local files.',
      'Provide local filesystem paths only.',
    ].join('\n'),
    inputSchema: ATTACH_FILES_INPUT_SCHEMA,
    async execute(input) {
      return runAttachFilesTool(deps, input as AttachFilesInput);
    },
  };
}
