import { randomBytes, timingSafeEqual } from 'node:crypto';
import { open, readdir, stat } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { PRODUCT_VERSION } from '../../product-version.js';
import type { AgentToolResult, AgentToolSpec } from './types.js';

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_GLOB_RESULTS = 200;
const MAX_GLOB_VISITED = 10_000;
const MAX_GREP_RESULTS_DEFAULT = 100;
const MAX_GREP_RESULTS_LIMIT = 200;
const MAX_GREP_VISITED_FILES = 5_000;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
const MAX_GREP_LINE_LENGTH = 500;
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);

type RegisteredMcpSession = {
  secret: string;
  tools: readonly AgentToolSpec[];
  toolsByName: ReadonlyMap<string, AgentToolSpec>;
};

export type SkyMcpSessionRegistration = {
  url: string;
  authHeader: string;
  unregister(): void;
};

export type SkyMcpHttpServer = {
  readonly port: number;
  registerSession(tools: readonly AgentToolSpec[]): SkyMcpSessionRegistration;
  close(): Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

function verifyBearerToken(headerValue: string | undefined, expectedSecret: string): boolean {
  if (!headerValue) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  if (!match) {
    return false;
  }
  const candidate = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedSecret, 'utf8');
  if (candidate.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(candidate, expected);
}

function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    request.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_REQUEST_BYTES) {
        reject(new Error('Request body too large.'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.once('error', reject);
    request.once('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text) as unknown);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function stripToolSummaryIfUnregistered(
  args: unknown,
  spec: AgentToolSpec,
): unknown {
  if (!isRecord(args) || !Object.hasOwn(args, 'toolSummary') || Object.hasOwn(spec.inputSchema, 'toolSummary')) {
    return args;
  }
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key !== 'toolSummary') {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

function sanitizeIncomingToolCallBody(
  body: unknown,
  toolsByName: ReadonlyMap<string, AgentToolSpec>,
): unknown {
  if (!isRecord(body) || body.method !== 'tools/call' || !isRecord(body.params)) {
    return body;
  }
  const toolName = typeof body.params.name === 'string' ? body.params.name : undefined;
  const spec = toolName ? toolsByName.get(toolName) : undefined;
  if (!spec || !isRecord(body.params.arguments)) {
    return body;
  }
  return {
    ...body,
    params: {
      ...body.params,
      arguments: stripToolSummaryIfUnregistered(body.params.arguments, spec),
    },
  };
}

function toCallToolResult(result: AgentToolResult): CallToolResult {
  return {
    content: result.content,
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
  };
}

function buildMcpServerForSession(session: RegisteredMcpSession): McpServer {
  const mcpServer = new McpServer({
    name: 'sky',
    version: PRODUCT_VERSION,
  });

  for (const spec of session.tools) {
    mcpServer.registerTool(
      spec.name,
      {
        description: spec.description,
        inputSchema: spec.inputSchema,
      },
      async (args) => {
        const cleanedArgs = stripToolSummaryIfUnregistered(args, spec);
        return toCallToolResult(await spec.execute(cleanedArgs));
      },
    );
  }

  return mcpServer;
}

export async function startSkyMcpHttpServer(): Promise<SkyMcpHttpServer> {
  const sessions = new Map<string, RegisteredMcpSession>();

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const match = /^\/mcp\/([a-f0-9]{32})$/.exec(url.pathname);
      const sessionToken = match?.[1];
      const session = sessionToken ? sessions.get(sessionToken) : undefined;
      if (!session) {
        sendJson(response, 404, { error: 'not_found' });
        return;
      }

      if (!verifyBearerToken(request.headers.authorization, session.secret)) {
        sendJson(response, 401, { error: 'unauthorized' });
        return;
      }

      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST');
        sendJson(response, 405, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Method not allowed.' },
        });
        return;
      }

      let body: unknown;
      try {
        body = await readJsonBody(request);
      } catch {
        sendJson(response, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }

      if (isRecord(body) && body.method === 'server/discover') {
        sendJson(response, 200, {
          jsonrpc: '2.0',
          id: body.id ?? null,
          error: { code: -32601, message: 'Method not found' },
        });
        return;
      }

      const sanitizedBody = sanitizeIncomingToolCallBody(body, session.toolsByName);
      const mcpServer = buildMcpServerForSession(session);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(request, response, sanitizedBody);
      } finally {
        await transport.close().catch(() => {});
        await mcpServer.close().catch(() => {});
      }
    } catch {
      if (!response.headersSent) {
        sendJson(response, 500, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: 'Internal server error' },
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const port = address.port;
  let closePromise: Promise<void> | undefined;

  return {
    port,
    registerSession(tools) {
      const sessionToken = randomBytes(16).toString('hex');
      const secret = randomBytes(32).toString('hex');
      const toolsByName = new Map(tools.map((spec) => [spec.name, spec]));
      sessions.set(sessionToken, { secret, tools, toolsByName });
      return {
        url: `http://127.0.0.1:${port}/mcp/${sessionToken}`,
        authHeader: `Bearer ${secret}`,
        unregister() {
          sessions.delete(sessionToken);
        },
      };
    },
    close() {
      closePromise ??= new Promise<void>((resolve, reject) => {
        sessions.clear();
        server.closeAllConnections?.();
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      return closePromise;
    },
  };
}

function escapeRegExpChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(rawPattern: string): RegExp {
  const normalized = rawPattern.replaceAll('\\', '/').replace(/^\.\//, '');
  let regex = '^';
  let index = 0;

  while (index < normalized.length) {
    const ch = normalized[index]!;
    if (ch === '*') {
      if (normalized[index + 1] === '*') {
        if (normalized[index + 2] === '/') {
          regex += '(?:.*/)?';
          index += 3;
          continue;
        }
        regex += '.*';
        index += 2;
        continue;
      }
      regex += '[^/]*';
      index += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      index += 1;
      continue;
    }
    if (ch === '{') {
      const closeIndex = normalized.indexOf('}', index + 1);
      if (closeIndex !== -1) {
        const alternatives = normalized
          .slice(index + 1, closeIndex)
          .split(',')
          .map((part) => part.split('').map(escapeRegExpChar).join(''));
        regex += `(?:${alternatives.join('|')})`;
        index = closeIndex + 1;
        continue;
      }
    }
    regex += escapeRegExpChar(ch);
    index += 1;
  }

  regex += '$';
  return new RegExp(regex);
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  return path.relative(rootDir, targetPath).split(path.sep).join('/');
}

function matchesGlobPattern(relativePath: string, pattern: string, matcher: RegExp): boolean {
  if (matcher.test(relativePath)) {
    return true;
  }
  if (!pattern.includes('/')) {
    return matcher.test(path.posix.basename(relativePath));
  }
  return false;
}

async function walkWorkspaceFiles(
  rootDir: string,
  maxVisited: number,
  onFile: (absolutePath: string, relativePath: string) => Promise<boolean> | boolean,
): Promise<void> {
  const queue: string[] = [rootDir];
  let visited = 0;

  while (queue.length > 0 && visited < maxVisited) {
    const currentDir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const sortedEntries = [...entries].sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of sortedEntries) {
      if (visited >= maxVisited) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) {
          continue;
        }
        queue.push(path.join(currentDir, entry.name));
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      visited += 1;
      const absolutePath = path.join(currentDir, entry.name);
      const relativePath = toPosixRelative(rootDir, absolutePath);
      const shouldContinue = await onFile(absolutePath, relativePath);
      if (!shouldContinue) {
        return;
      }
    }
  }
}

async function readTextFileBounded(filePath: string): Promise<string | undefined> {
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch {
    return undefined;
  }
  if (!fileStat.isFile() || fileStat.size > MAX_GREP_FILE_BYTES) {
    return undefined;
  }
  let handle;
  try {
    handle = await open(filePath, 'r');
    const buffer = await handle.readFile();
    if (buffer.includes(0)) {
      return undefined;
    }
    return buffer.toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function createGlobToolSpec(cwd: string): AgentToolSpec {
  const inputSchema = {
    pattern: z.string().min(1),
    path: z.string().optional(),
  };

  return {
    name: 'Glob',
    label: 'Glob',
    description: 'Find files matching a glob pattern in the workspace.',
    inputSchema,
    async execute(rawInput) {
      const parsed = z.object(inputSchema).parse(rawInput);
      const rootDir = parsed.path ? path.resolve(cwd, parsed.path) : path.resolve(cwd);
      let rootStat;
      try {
        rootStat = await stat(rootDir);
      } catch {
        return {
          content: [{ type: 'text', text: `Path not found: ${rootDir}` }],
          isError: true,
        };
      }
      if (!rootStat.isDirectory()) {
        return {
          content: [{ type: 'text', text: `Path is not a directory: ${rootDir}` }],
          isError: true,
        };
      }

      const matcher = globToRegExp(parsed.pattern);
      const matches: string[] = [];
      let truncated = false;

      await walkWorkspaceFiles(rootDir, MAX_GLOB_VISITED, (_absolutePath, relativePath) => {
        if (matcher.test(relativePath)) {
          if (matches.length >= MAX_GLOB_RESULTS) {
            truncated = true;
            return false;
          }
          matches.push(relativePath);
        }
        return true;
      });

      if (matches.length === 0) {
        return { content: [{ type: 'text', text: 'No files matched.' }] };
      }

      const suffix = truncated ? `\n(truncated at ${MAX_GLOB_RESULTS} matches)` : '';
      return {
        content: [{ type: 'text', text: `${matches.join('\n')}${suffix}` }],
      };
    },
  };
}

function createGrepToolSpec(cwd: string): AgentToolSpec {
  const inputSchema = {
    pattern: z.string().min(1),
    path: z.string().optional(),
    glob: z.string().optional(),
    ignoreCase: z.boolean().optional(),
    maxResults: z.number().int().positive().max(MAX_GREP_RESULTS_LIMIT).optional(),
  };

  return {
    name: 'Grep',
    label: 'Grep',
    description: 'Search file contents for lines matching a regular expression pattern.',
    inputSchema,
    async execute(rawInput) {
      const parsed = z.object(inputSchema).parse(rawInput);
      let regex: RegExp;
      try {
        regex = new RegExp(parsed.pattern, parsed.ignoreCase ? 'i' : '');
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }

      const targetPath = parsed.path ? path.resolve(cwd, parsed.path) : path.resolve(cwd);
      let targetStat;
      try {
        targetStat = await stat(targetPath);
      } catch {
        return {
          content: [{ type: 'text', text: `Path not found: ${targetPath}` }],
          isError: true,
        };
      }

      const maxResults = Math.min(
        parsed.maxResults ?? MAX_GREP_RESULTS_DEFAULT,
        MAX_GREP_RESULTS_LIMIT,
      );
      const globMatcher = parsed.glob ? globToRegExp(parsed.glob) : undefined;
      const matches: string[] = [];
      let truncated = false;

      const searchFile = async (absolutePath: string, displayPath: string): Promise<boolean> => {
        const text = await readTextFileBounded(absolutePath);
        if (text === undefined) {
          return true;
        }
        const lines = text.split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index]!;
          if (regex.test(line)) {
            if (matches.length >= maxResults) {
              truncated = true;
              return false;
            }
            const clipped =
              line.length > MAX_GREP_LINE_LENGTH
                ? `${line.slice(0, MAX_GREP_LINE_LENGTH)}...`
                : line;
            matches.push(`${displayPath}:${index + 1}:${clipped}`);
          }
        }
        return true;
      };

      if (targetStat.isFile()) {
        await searchFile(targetPath, path.basename(targetPath));
      } else if (targetStat.isDirectory()) {
        await walkWorkspaceFiles(targetPath, MAX_GREP_VISITED_FILES, async (absolutePath, relativePath) => {
          if (
            parsed.glob &&
            globMatcher &&
            !matchesGlobPattern(relativePath, parsed.glob, globMatcher)
          ) {
            return true;
          }
          return searchFile(absolutePath, relativePath);
        });
      } else {
        return {
          content: [{ type: 'text', text: `Unsupported path type: ${targetPath}` }],
          isError: true,
        };
      }

      if (matches.length === 0) {
        return { content: [{ type: 'text', text: 'No matches found.' }] };
      }

      const suffix = truncated ? `\n(truncated at ${maxResults} matches)` : '';
      return {
        content: [{ type: 'text', text: `${matches.join('\n')}${suffix}` }],
      };
    },
  };
}

export function createAgyWorkspaceSearchToolSpecs(
  cwd: string,
  requested: { glob: boolean; grep: boolean },
): AgentToolSpec[] {
  const specs: AgentToolSpec[] = [];
  if (requested.glob) {
    specs.push(createGlobToolSpec(cwd));
  }
  if (requested.grep) {
    specs.push(createGrepToolSpec(cwd));
  }
  return specs;
}
