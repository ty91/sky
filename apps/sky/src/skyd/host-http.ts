import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import type { HostEventBus } from '../conversation/events.js';
import type { ConversationService } from '../conversation/service.js';
import { MainConversationProtectedError, UnknownConversationError } from '../conversation/store.js';
import { closeHttpServer, trackHttpSockets, type HttpSocketTracker } from '../http-close.js';
import type { PushPresence } from '../push/notifier.js';
import { ControlError, type DaemonControl } from './control.js';
import type { HostAuthStore } from './host-auth.js';
import {
  DEFAULT_HOST_PORT,
  HOST_PROTOCOL_VERSION,
  groupAttachmentsByMessageId,
  serializeChatMessages,
  type DevicePlatform,
  type HostIdentity,
} from './host-types.js';
import { createHostWebSocketHandler } from './host-ws.js';
import {
  buildAdvertisedEndpoints,
  detectTailscaleIps,
  detectTailscaleMagicDnsName,
  resolveHostBindAddresses,
} from './tailscale.js';

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENT_JSON_BYTES = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 64 * 1024;

class HttpBodyError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(code);
    this.name = 'HttpBodyError';
  }
}

export type StartHostHttpServerOptions = {
  host?: string;
  port?: number;
  hostId: string;
  hostname?: string;
  productVersion: string;
  control: DaemonControl;
  hostAuth: HostAuthStore;
  eventBus: HostEventBus;
  getConversationService: () => ConversationService | undefined;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  detectMagicDnsName?: () => Promise<string | null>;
  onBindWarning?: (host: string, error: unknown) => void;
  pushPresence?: PushPresence;
};

export type HostHttpServer = {
  port: number;
  hosts: string[];
  tailscaleIps: string[];
  magicDnsName: string | null;
  identity(): HostIdentity;
  endpoints(): string[];
  disconnectDevice(deviceId: string): void;
  close(): Promise<void>;
};

function listenServer(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Host HTTP server did not expose a TCP address.'));
        return;
      }
      resolve(address.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function applySecurityHeaders(response: ServerResponse): void {
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('cache-control', 'no-store');
}

function writeJson(response: ServerResponse, statusCode: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

function writeError(
  response: ServerResponse,
  statusCode: number,
  code: string,
  details: Record<string, unknown> = {},
): void {
  writeJson(response, statusCode, { error: { code, ...details } });
}

function methodNotAllowed(response: ServerResponse, allow: string): void {
  response.setHeader('allow', allow);
  writeError(response, 405, 'method_not_allowed');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readRawBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) {
      throw new HttpBodyError(413, 'payload_too_large');
    }
    chunks.push(buffer);
  }
  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

async function readJsonBody(request: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const raw = await readRawBody(request, maxBytes);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw new HttpBodyError(400, 'invalid_request');
  }
}

function extractBearerToken(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

function parseQueryInt(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new HttpBodyError(400, 'invalid_request');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new HttpBodyError(400, 'invalid_request');
  }
  return value;
}

function sanitizeHeaderFilename(filename: string): string {
  return filename.replace(/[\r\n"\\]/g, '_');
}

function buildContentDisposition(filename: string): string {
  const asciiFallback = sanitizeHeaderFilename(filename).replace(/[^\x20-\x7e]/g, '_') || 'attachment';
  const encoded = encodeURIComponent(filename);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function normalizeMimeType(raw: string | undefined): string {
  if (!raw) return 'application/octet-stream';
  const base = raw.split(';', 1)[0]?.trim();
  return base || 'application/octet-stream';
}

function parsePlatform(value: unknown): DevicePlatform | undefined {
  if (value === 'macos' || value === 'ios' || value === 'cli' || value === 'other') {
    return value;
  }
  return undefined;
}

export async function startHostHttpServer(
  options: StartHostHttpServerOptions,
): Promise<HostHttpServer> {
  const requestedPort = options.port ?? DEFAULT_HOST_PORT;
  const hostname = options.hostname ?? os.hostname();
  const tailscaleIps = detectTailscaleIps(options.interfaces);
  const magicDnsName = await (options.detectMagicDnsName
    ? options.detectMagicDnsName()
    : detectTailscaleMagicDnsName());
  const bindAddresses = resolveHostBindAddresses({
    explicitHost: options.host,
    interfaces: options.interfaces,
  });

  let actualPort = requestedPort;
  const identity = (): HostIdentity => ({
    protocolVersion: HOST_PROTOCOL_VERSION,
    hostId: options.hostId,
    hostname,
    productVersion: options.productVersion,
    port: actualPort,
    tailscaleIps: [...tailscaleIps],
    magicDnsName,
  });

  const hostWs = createHostWebSocketHandler({
    hostAuth: options.hostAuth,
    control: options.control,
    eventBus: options.eventBus,
    getHostIdentity: identity,
    getConversationService: options.getConversationService,
    pushPresence: options.pushPresence,
  });

  const handleRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    applySecurityHeaders(response);
    const url = new URL(request.url ?? '/', 'http://localhost');

    if (url.pathname === '/v1/identity') {
      if (request.method !== 'GET') return methodNotAllowed(response, 'GET');
      writeJson(response, 200, identity());
      return;
    }

    if (url.pathname === '/v1/pair') {
      if (request.method !== 'POST') return methodNotAllowed(response, 'POST');
      const body = await readJsonBody(request);
      const code = isRecord(body) && typeof body.code === 'string' ? body.code : '';
      const deviceName =
        isRecord(body) && typeof body.deviceName === 'string' ? body.deviceName : '';
      const platform = isRecord(body) ? parsePlatform(body.platform) : undefined;
      const provisioned = code
        ? options.hostAuth.exchangePairingCode({
            code,
            deviceName,
            ...(platform !== undefined ? { platform } : {}),
          })
        : undefined;
      if (!provisioned) {
        writeError(response, 401, 'pairing_code_invalid');
        return;
      }
      const currentIdentity = identity();
      writeJson(response, 201, {
        device: provisioned.device,
        token: provisioned.token,
        hostId: currentIdentity.hostId,
        hostname: currentIdentity.hostname,
      });
      return;
    }

    const token = extractBearerToken(request);
    const device = token ? options.hostAuth.authenticateBearer(token) : undefined;
    if (!device) {
      writeError(response, 401, 'unauthorized');
      return;
    }

    if (url.pathname === '/v1/status') {
      if (request.method !== 'GET') return methodNotAllowed(response, 'GET');
      writeJson(response, 200, await options.control.execute({ type: 'status' }));
      return;
    }

    if (url.pathname === '/v1/update') {
      if (request.method === 'GET') {
        writeJson(response, 200, await options.control.execute({ type: 'app.update.status' }));
        return;
      }
      if (request.method !== 'POST') return methodNotAllowed(response, 'GET, POST');
      const body = await readJsonBody(request);
      if (!isRecord(body) || typeof body.version !== 'string') {
        writeError(response, 400, 'invalid_request');
        return;
      }
      writeJson(
        response,
        202,
        await options.control.execute({ type: 'app.update.start', version: body.version }),
      );
      return;
    }

    const messagesMatch = url.pathname.match(/^\/v1\/conversations\/([^/]+)\/messages$/);
    if (messagesMatch) {
      if (request.method !== 'GET') return methodNotAllowed(response, 'GET');
      let conversationId: string;
      try {
        conversationId = decodeURIComponent(messagesMatch[1]);
      } catch {
        writeError(response, 400, 'invalid_request');
        return;
      }
      const service = options.getConversationService();
      if (!service) {
        writeError(response, 503, 'runtime_unavailable');
        return;
      }
      if (!service.getConversation(conversationId)) {
        writeError(response, 404, 'conversation_not_found');
        return;
      }
      const beforeSeq = parseQueryInt(url.searchParams.get('beforeSeq'));
      const afterSeq = parseQueryInt(url.searchParams.get('afterSeq'));
      const limit = parseQueryInt(url.searchParams.get('limit'));
      const page = service.listMessages(conversationId, {
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      const attachmentsByMessageId = groupAttachmentsByMessageId(
        service.listAttachmentsForConversation(conversationId),
      );
      const messages = serializeChatMessages(page.messages, attachmentsByMessageId);
      writeJson(response, 200, {
        conversationId,
        messages,
        hasMore: page.hasMore,
        oldestSeq: page.oldestSeq,
        latestSeq: page.latestSeq,
      });
      return;
    }

    if (url.pathname === '/v1/attachments') {
      if (request.method !== 'POST') return methodNotAllowed(response, 'POST');
      const service = options.getConversationService();
      if (!service) {
        writeError(response, 503, 'runtime_unavailable');
        return;
      }
      const rawContentType = typeof request.headers['content-type'] === 'string'
        ? request.headers['content-type']
        : '';
      const isJson = rawContentType.toLowerCase().startsWith('application/json');

      let conversationId: string;
      let filename: string;
      let mimeType: string;
      let data: Buffer;

      if (isJson) {
        const body = await readJsonBody(request, MAX_ATTACHMENT_JSON_BYTES);
        if (
          !isRecord(body) ||
          typeof body.conversationId !== 'string' ||
          !body.conversationId.trim() ||
          typeof body.filename !== 'string' ||
          !body.filename.trim() ||
          typeof body.dataBase64 !== 'string'
        ) {
          writeError(response, 400, 'invalid_request');
          return;
        }
        conversationId = body.conversationId;
        filename = body.filename;
        mimeType = normalizeMimeType(typeof body.mimeType === 'string' ? body.mimeType : undefined);
        data = Buffer.from(body.dataBase64, 'base64');
        if (data.length > MAX_ATTACHMENT_BYTES) {
          writeError(response, 413, 'payload_too_large');
          return;
        }
      } else {
        const rawConversationId = request.headers['x-sky-conversation-id'];
        const rawFilename = request.headers['x-sky-filename'];
        if (
          typeof rawConversationId !== 'string' ||
          !rawConversationId.trim() ||
          typeof rawFilename !== 'string' ||
          !rawFilename.trim()
        ) {
          writeError(response, 400, 'invalid_request');
          return;
        }
        conversationId = rawConversationId.trim();
        filename = rawFilename.trim();
        mimeType = normalizeMimeType(rawContentType);
        data = await readRawBody(request, MAX_ATTACHMENT_BYTES);
      }

      const record = service.saveAttachment({
        conversationId,
        filename,
        mimeType,
        data,
      });
      writeJson(response, 201, record);
      return;
    }

    const attachmentMatch = url.pathname.match(/^\/v1\/attachments\/([^/]+)$/);
    if (attachmentMatch) {
      if (request.method !== 'GET') return methodNotAllowed(response, 'GET');
      let attachmentId: string;
      try {
        attachmentId = decodeURIComponent(attachmentMatch[1]);
      } catch {
        writeError(response, 400, 'invalid_request');
        return;
      }
      const service = options.getConversationService();
      if (!service) {
        writeError(response, 503, 'runtime_unavailable');
        return;
      }
      const found = service.readAttachmentData(attachmentId);
      if (!found) {
        writeError(response, 404, 'attachment_not_found');
        return;
      }
      response.writeHead(200, {
        'content-type': found.attachment.mimeType,
        'content-length': found.data.length,
        'content-disposition': buildContentDisposition(found.attachment.filename),
      });
      response.end(found.data);
      return;
    }

    writeError(response, 404, 'not_found');
  };

  const createServer = (): { server: http.Server; tracker: HttpSocketTracker } => {
    const server = http.createServer((request, response) => {
      void handleRequest(request, response).catch((error) => {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        applySecurityHeaders(response);
        if (error instanceof HttpBodyError) {
          writeError(response, error.statusCode, error.code);
          return;
        }
        if (error instanceof ControlError) {
          writeError(response, error.statusCode, error.code, error.details);
          return;
        }
        if (error instanceof UnknownConversationError) {
          writeError(response, 404, 'conversation_not_found');
          return;
        }
        if (error instanceof MainConversationProtectedError) {
          writeError(response, 409, 'main_conversation_protected');
          return;
        }
        writeError(response, 500, 'internal_error');
      });
    });
    const tracker = trackHttpSockets(server);
    server.on('upgrade', (request, socket, head) => {
      tracker.track(socket);
      hostWs.handleUpgrade(request, socket, head);
    });
    return { server, tracker };
  };

  const servers: Array<{ server: http.Server; tracker: HttpSocketTracker }> = [];
  const boundHosts: string[] = [];

  const primaryHost = bindAddresses[0] ?? '127.0.0.1';
  const primaryEntry = createServer();
  try {
    actualPort = await listenServer(primaryEntry.server, requestedPort, primaryHost);
    servers.push(primaryEntry);
    boundHosts.push(primaryHost);
  } catch (error) {
    await hostWs.close();
    throw error;
  }

  for (const secondaryHost of bindAddresses.slice(1)) {
    const secondaryEntry = createServer();
    try {
      await listenServer(secondaryEntry.server, actualPort, secondaryHost);
      servers.push(secondaryEntry);
      boundHosts.push(secondaryHost);
    } catch (error) {
      options.onBindWarning?.(secondaryHost, error);
      secondaryEntry.server.close();
    }
  }

  let closed = false;
  return {
    port: actualPort,
    hosts: [...boundHosts],
    tailscaleIps: [...tailscaleIps],
    magicDnsName,
    identity,
    endpoints() {
      return buildAdvertisedEndpoints({
        port: actualPort,
        tailscaleIps,
        magicDnsName,
      });
    },
    disconnectDevice(deviceId) {
      hostWs.disconnectDevice(deviceId);
    },
    async close() {
      if (closed) return;
      closed = true;
      await hostWs.close();
      await Promise.all(
        servers.map(({ server, tracker }) => closeHttpServer(server, tracker.sockets)),
      );
    },
  };
}
