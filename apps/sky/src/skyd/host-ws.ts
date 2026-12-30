import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { AgentBackend } from '../agents/backend/types.js';
import type { SecretName, SettingsPatch } from '../configuration.js';
import type { HostEvent, HostEventBus } from '../conversation/events.js';
import {
  RuntimeDrainingError,
  type ConversationService,
  type MessageDispatchMode,
} from '../conversation/service.js';
import { MainConversationProtectedError, UnknownConversationError } from '../conversation/store.js';
import type {
  ConversationListItem,
  ConversationPatch,
  ConversationSource,
  MemoryPolicy,
  MessageSearchScope,
} from '../conversation/types.js';
import type { PushEnvironment } from '../push/apns.js';
import type { PushPresence } from '../push/notifier.js';
import { ControlError, type DaemonControl } from './control.js';
import type { HostAuthStore } from './host-auth.js';
import {
  HOST_PROTOCOL_VERSION,
  groupAttachmentsByMessageId,
  serializeChatMessage,
  serializeChatMessages,
  serializeHostEvent,
  serializeQueuedMessage,
  serializeQueuedMessages,
  toActiveSegmentSummary,
  toActiveTurnSummary,
  type HostIdentity,
  type PairedDevice,
  type ShellConversationItem,
} from './host-types.js';

const SHELL_EVENT_TYPES = new Set<HostEvent['type']>([
  'conversation_upserted',
  'conversation_deleted',
  'turn_started',
  'turn_completed',
  'turn_interrupted',
  'turn_failed',
  'scheduler_updated',
  'task_updated',
]);

const THREAD_EVENT_TYPES = new Set<HostEvent['type']>([
  'message_created',
  'message_updated',
  'queue_updated',
  'turn_started',
  'text_delta',
  'tool_activity',
  'turn_completed',
  'turn_interrupted',
  'turn_failed',
]);

const MAX_VISIBLE_CONVERSATIONS = 16;

type ClientState = {
  id: string;
  ws: WebSocket;
  device: PairedDevice;
  subscribedShell: boolean;
  subscribedThreads: Set<string>;
  logsAbort: AbortController | null;
  presenceRevision: number;
};

type CommandErrorPayload = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
};

export type HostWebSocketHandlerOptions = {
  hostAuth: HostAuthStore;
  control: DaemonControl;
  eventBus: HostEventBus;
  getHostIdentity: () => HostIdentity;
  getConversationService: () => ConversationService | undefined;
  pushPresence?: PushPresence;
};

export type HostWebSocketHandler = {
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  disconnectDevice(deviceId: string): void;
  close(): Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractBearerHeader(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

function writeUpgradeRejection(
  socket: Duplex,
  statusCode: number,
  statusText: string,
  errorCode: string,
): void {
  const body = JSON.stringify({ error: { code: errorCode } });
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
  );
  socket.destroy();
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(payload));
}

function parseOptionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ControlError('invalid_request', { field: fieldName });
  }
  return value;
}

function parseRequiredString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ControlError('invalid_request', { field: fieldName });
  }
  return value;
}

function parseOptionalNullableString(value: unknown, fieldName: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new ControlError('invalid_request', { field: fieldName });
  }
  return value;
}

function parseOptionalNonNegativeInt(value: unknown, fieldName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ControlError('invalid_request', { field: fieldName });
  }
  return value;
}

function parseOptionalSource(value: unknown): ConversationSource | undefined {
  if (value === undefined) return undefined;
  if (value === 'app' || value === 'slack_dm' || value === 'scheduled') {
    return value;
  }
  throw new ControlError('invalid_request', { field: 'source' });
}

function parseOptionalDispatchMode(value: unknown): MessageDispatchMode | undefined {
  if (value === undefined) return undefined;
  if (value === 'queue' || value === 'steer') {
    return value;
  }
  throw new ControlError('invalid_request', { field: 'mode' });
}

function parseOptionalMemoryPolicy(value: unknown): MemoryPolicy | undefined {
  if (value === undefined) return undefined;
  if (value === 'include' || value === 'exclude') {
    return value;
  }
  throw new ControlError('invalid_request', { field: 'memoryPolicy' });
}

function parseOptionalSearchScope(value: unknown): MessageSearchScope | undefined {
  if (value === undefined) return undefined;
  if (value === 'all' || value === 'main' || value === 'side') {
    return value;
  }
  throw new ControlError('invalid_request', { field: 'scope' });
}

function parsePushToken(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{2}){32,100}$/i.test(value)) {
    throw new ControlError('invalid_request', { field: 'token' });
  }
  return value;
}

function parsePushEnvironment(value: unknown): PushEnvironment {
  if (value === 'sandbox' || value === 'production') return value;
  throw new ControlError('invalid_request', { field: 'environment' });
}

function parseVisibleConversations(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_VISIBLE_CONVERSATIONS ||
    value.some((entry) => typeof entry !== 'string' || !entry.trim())
  ) {
    throw new ControlError('invalid_request', { field: 'conversationIds' });
  }
  return value as string[];
}

function toCommandError(error: unknown): CommandErrorPayload {
  if (error instanceof ControlError) {
    return {
      code: error.code,
      message: error.message,
      ...(Object.keys(error.details).length > 0 ? { details: error.details } : {}),
    };
  }
  if (error instanceof UnknownConversationError) {
    return {
      code: 'conversation_not_found',
      message: error.message,
    };
  }
  if (error instanceof MainConversationProtectedError) {
    return {
      code: 'main_conversation_protected',
      message: error.message,
    };
  }
  if (error instanceof RuntimeDrainingError) {
    return {
      code: 'runtime_draining',
      message: error.message,
    };
  }
  if (error instanceof Error) {
    return {
      code: 'internal_error',
      message: error.message,
    };
  }
  return {
    code: 'internal_error',
    message: String(error),
  };
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function stopLogsSubscription(client: ClientState): void {
  if (client.logsAbort) {
    client.logsAbort.abort();
    client.logsAbort = null;
  }
}

export function createHostWebSocketHandler(
  options: HostWebSocketHandlerOptions,
): HostWebSocketHandler {
  const { hostAuth, control, eventBus, getHostIdentity, getConversationService, pushPresence } =
    options;
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Map<WebSocket, ClientState>();
  let closed = false;

  const requireConversationService = (): ConversationService => {
    const service = getConversationService();
    if (!service) {
      throw new ControlError('runtime_unavailable');
    }
    return service;
  };

  const cleanupClient = (ws: WebSocket): void => {
    const client = clients.get(ws);
    if (!client) return;
    stopLogsSubscription(client);
    clients.delete(ws);
    pushPresence?.clear(client.id);
  };

  const disconnectDevice = (deviceId: string): void => {
    for (const [ws, client] of Array.from(clients.entries())) {
      if (client.device.id !== deviceId) continue;
      cleanupClient(ws);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(4001, 'device_revoked');
      }
    }
  };

  const toShellConversationItem = (
    service: ConversationService,
    conversation: ConversationListItem,
  ): ShellConversationItem => {
    const activeTurn = toActiveTurnSummary(service.getActiveTurn(conversation.id));
    const activeSegment = toActiveSegmentSummary(service.getActiveSegment(conversation.id));
    return {
      ...conversation,
      ...(activeTurn ? { activeTurn } : {}),
      ...(activeSegment ? { activeSegment } : {}),
    };
  };

  const unsubscribeEventBus = eventBus.subscribe((event) => {
    if (clients.size === 0) return;
    const service = getConversationService();
    const serialized = serializeHostEvent(event, {
      listAttachmentsForMessage: (messageId) =>
        service ? service.listAttachmentsForMessage(messageId) : [],
      getAttachment: (attachmentId) => service?.getAttachment(attachmentId),
      getActiveTurn: (conversationId) => service?.getActiveTurn(conversationId),
      getActiveSegment: (conversationId) => service?.getActiveSegment(conversationId),
    });

    const isShellEvent = SHELL_EVENT_TYPES.has(event.type);
    const isThreadEvent = THREAD_EVENT_TYPES.has(event.type);
    const threadConversationId =
      isThreadEvent && 'conversationId' in event ? event.conversationId : undefined;

    for (const client of clients.values()) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (isShellEvent && client.subscribedShell) {
        sendJson(client.ws, { type: 'shell_event', event: serialized });
      }
      if (
        threadConversationId !== undefined &&
        client.subscribedThreads.has(threadConversationId)
      ) {
        sendJson(client.ws, {
          type: 'thread_event',
          conversationId: threadConversationId,
          event: serialized,
        });
      }
    }
  });

  const handleSubscribeShell = async (
    client: ClientState,
    frame: Record<string, unknown>,
  ): Promise<void> => {
    client.subscribedShell = true;
    const service = getConversationService();
    const includeArchived = frame.includeArchived === true;
    const conversations: ShellConversationItem[] = service
      ? service
          .listConversations({ includeArchived })
          .map((conversation) => toShellConversationItem(service, conversation))
      : [];
    const mainConversation: ShellConversationItem | null =
      conversations.find((item) => item.kind === 'main') ??
      (service ? toShellConversationItem(service, service.getMainConversation()) : null);
    const sideChats: ShellConversationItem[] = conversations.filter((item) => item.kind === 'side');
    const status = await control.execute({ type: 'status' });
    let scheduledJobs: unknown[] = [];
    try {
      const snapshot = await control.execute({ type: 'scheduler.jobs.list' });
      scheduledJobs = snapshot.jobs;
    } catch (error) {
      if (!(error instanceof ControlError && error.code === 'runtime_unavailable')) {
        throw error;
      }
    }
    sendJson(client.ws, {
      type: 'shell_snapshot',
      latestSeq: service ? service.latestSeq() : 0,
      mainConversation,
      sideChats,
      conversations,
      activeTasks: service ? service.listBackgroundTasks() : [],
      status,
      scheduledJobs,
    });
  };

  const handleSubscribeThread = (client: ClientState, frame: Record<string, unknown>): void => {
    const conversationId = parseRequiredString(frame.conversationId, 'conversationId');
    const afterSeq = parseOptionalNonNegativeInt(frame.afterSeq, 'afterSeq');
    const limit = parseOptionalNonNegativeInt(frame.limit, 'limit');
    const service = requireConversationService();
    if (!service.getConversation(conversationId)) {
      throw new UnknownConversationError(conversationId);
    }
    client.subscribedThreads.add(conversationId);
    const page = service.listMessages(conversationId, {
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    const attachmentsByMessageId = groupAttachmentsByMessageId(
      service.listAttachmentsForConversation(conversationId),
    );
    const messages = serializeChatMessages(page.messages, attachmentsByMessageId);
    const activeTurn = service.getActiveTurn(conversationId) ?? null;
    const queuedMessages = serializeQueuedMessages(
      service.listQueuedMessages(conversationId),
      (attachmentId) => service.getAttachment(attachmentId),
    );
    sendJson(client.ws, {
      type: 'thread_snapshot',
      conversationId,
      messages,
      hasMore: page.hasMore,
      oldestSeq: page.oldestSeq,
      latestSeq: page.latestSeq,
      activeTurn,
      queuedMessages,
    });
  };

  const handleSubscribeLogs = async (
    client: ClientState,
    frame: Record<string, unknown>,
  ): Promise<void> => {
    stopLogsSubscription(client);
    const cursor = parseOptionalString(frame.cursor, 'cursor');
    let expired = false;
    let history;
    try {
      history = await control.execute({ type: 'logs.history', cursor });
    } catch (error) {
      if (cursor !== undefined && error instanceof ControlError && error.code === 'log_cursor_expired') {
        expired = true;
        history = await control.execute({ type: 'logs.history' });
      } else {
        throw error;
      }
    }

    sendJson(client.ws, {
      type: 'logs_snapshot',
      records: history.records,
      nextCursor: history.nextCursor,
      expired,
    });

    if (client.ws.readyState !== WebSocket.OPEN) return;

    const abortController = new AbortController();
    client.logsAbort = abortController;
    const seenCursors = new Set(history.records.map((record) => record.cursor));

    let stream;
    try {
      stream = control.subscribe({
        type: 'logs.stream',
        cursor: history.nextCursor ?? undefined,
        signal: abortController.signal,
      });
    } catch (error) {
      if (error instanceof ControlError && error.code === 'log_cursor_expired') {
        stream = control.subscribe({
          type: 'logs.stream',
          signal: abortController.signal,
        });
      } else {
        throw error;
      }
    }

    void (async () => {
      try {
        for await (const record of stream) {
          if (abortController.signal.aborted || client.ws.readyState !== WebSocket.OPEN) break;
          if (seenCursors.has(record.cursor)) continue;
          sendJson(client.ws, { type: 'log_record', record });
        }
      } catch {
      } finally {
        if (client.logsAbort === abortController) {
          client.logsAbort = null;
        }
      }
    })();
  };

  const executeCommand = async (
    client: ClientState,
    command: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> => {
    switch (command) {
      case 'create_conversation': {
        const service = requireConversationService();
        const title = parseOptionalString(payload.title, 'title');
        const model = parseOptionalString(payload.model, 'model');
        const source = parseOptionalSource(payload.source);
        return service.createConversation({
          ...(title !== undefined ? { title } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(source !== undefined ? { source } : {}),
        });
      }

      case 'create_side_chat': {
        const service = requireConversationService();
        const title = parseOptionalString(payload.title, 'title');
        const model = parseOptionalString(payload.model, 'model');
        const parentMessageId = parseOptionalString(payload.parentMessageId, 'parentMessageId');
        const memoryPolicy = parseOptionalMemoryPolicy(payload.memoryPolicy);
        let pinnedAt: number | undefined;
        if (payload.pinned !== undefined) {
          if (typeof payload.pinned !== 'boolean') {
            throw new ControlError('invalid_request', { field: 'pinned' });
          }
          if (payload.pinned) {
            pinnedAt = Date.now();
          }
        }
        return service.createSideChat({
          ...(title !== undefined ? { title } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(parentMessageId !== undefined ? { parentMessageId } : {}),
          ...(memoryPolicy !== undefined ? { memoryPolicy } : {}),
          ...(pinnedAt !== undefined ? { pinnedAt } : {}),
        });
      }

      case 'promote_side_chat': {
        const service = requireConversationService();
        const conversationId = parseRequiredString(payload.conversationId, 'conversationId');
        const summary = parseOptionalString(payload.summary, 'summary');
        const promoted = service.promoteSideChatToMain(conversationId, summary);
        return {
          mainMessage: serializeChatMessage(
            promoted.mainMessage,
            service.listAttachmentsForMessage(promoted.mainMessage.id),
          ),
          delta: promoted.delta,
        };
      }

      case 'search_messages': {
        const service = requireConversationService();
        const query = parseRequiredString(payload.query, 'query');
        const scope = parseOptionalSearchScope(payload.scope);
        const conversationId = parseOptionalString(payload.conversationId, 'conversationId');
        const limit = parseOptionalNonNegativeInt(payload.limit, 'limit');
        const results = service.searchMessages({
          query,
          ...(scope !== undefined ? { scope } : {}),
          ...(conversationId !== undefined ? { conversationId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return {
          results: results.map((entry) => ({
            ...entry,
            message: serializeChatMessage(
              entry.message,
              service.listAttachmentsForMessage(entry.message.id),
            ),
          })),
        };
      }

      case 'rollover_main_segment': {
        const service = requireConversationService();
        const reason = parseOptionalString(payload.reason, 'reason');
        const rolled = await service.rolloverMainSegment(reason);
        return {
          rolledOver: true,
          ...(rolled.closedSegment ? { closedSegment: rolled.closedSegment } : {}),
        };
      }

      case 'send_message': {
        const service = requireConversationService();
        const conversationId = parseRequiredString(payload.conversationId, 'conversationId');
        const text = typeof payload.text === 'string' ? payload.text : undefined;
        if (text === undefined) {
          throw new ControlError('invalid_request', { field: 'text' });
        }
        const commandId = parseOptionalString(payload.commandId, 'commandId');
        const mode = parseOptionalDispatchMode(payload.mode);
        let attachmentIds: string[] | undefined;
        if (payload.attachmentIds !== undefined) {
          if (
            !Array.isArray(payload.attachmentIds) ||
            payload.attachmentIds.some((entry) => typeof entry !== 'string' || !entry.trim())
          ) {
            throw new ControlError('invalid_request', { field: 'attachmentIds' });
          }
          attachmentIds = payload.attachmentIds as string[];
        }
        if (!text.trim() && (!attachmentIds || attachmentIds.length === 0)) {
          throw new ControlError('invalid_request', { field: 'text' });
        }
        const sent = service.sendMessage({
          conversationId,
          text,
          ...(commandId !== undefined ? { commandId } : {}),
          ...(attachmentIds !== undefined ? { attachmentIds } : {}),
          ...(mode !== undefined ? { mode } : {}),
        });
        if (sent.queued) {
          const queuedMessage = serializeQueuedMessage(sent.queuedMessage, (attachmentId) =>
            service.getAttachment(attachmentId),
          );
          return {
            deduplicated: sent.deduplicated,
            queued: true,
            queuedMessage,
          };
        }
        const userMessage = serializeChatMessage(
          sent.userMessage,
          service.listAttachmentsForMessage(sent.userMessage.id),
        );
        if (sent.deduplicated) {
          return {
            deduplicated: true,
            queued: false,
            userMessage,
            ...(sent.turnId !== undefined ? { turnId: sent.turnId } : {}),
          };
        }
        void sent.done.catch(() => undefined);
        return {
          deduplicated: false,
          queued: false,
          userMessage,
          assistantMessageId: sent.assistantMessageId,
          turnId: sent.turnId,
        };
      }

      case 'update_queued_message': {
        const service = requireConversationService();
        const conversationId = parseRequiredString(payload.conversationId, 'conversationId');
        const queuedMessageId = parseRequiredString(payload.queuedMessageId, 'queuedMessageId');
        const text = typeof payload.text === 'string' ? payload.text : undefined;
        if (text === undefined) {
          throw new ControlError('invalid_request', { field: 'text' });
        }
        let attachmentIds: string[] | undefined;
        if (payload.attachmentIds !== undefined) {
          if (
            !Array.isArray(payload.attachmentIds) ||
            payload.attachmentIds.some((entry) => typeof entry !== 'string' || !entry.trim())
          ) {
            throw new ControlError('invalid_request', { field: 'attachmentIds' });
          }
          attachmentIds = payload.attachmentIds as string[];
        }
        const existing = service
          .listQueuedMessages(conversationId)
          .find((item) => item.id === queuedMessageId);
        if (!existing) {
          throw new ControlError('not_found', { field: 'queuedMessageId' });
        }
        const effectiveAttachmentIds = attachmentIds ?? existing.attachmentIds;
        if (!text.trim() && effectiveAttachmentIds.length === 0) {
          throw new ControlError('invalid_request', { field: 'text' });
        }
        const updated = service.updateQueuedMessage({
          conversationId,
          queuedMessageId,
          text,
          ...(attachmentIds !== undefined ? { attachmentIds } : {}),
        });
        if (!updated) {
          throw new ControlError('not_found', { field: 'queuedMessageId' });
        }
        return {
          queuedMessage: serializeQueuedMessage(updated, (attachmentId) =>
            service.getAttachment(attachmentId),
          ),
        };
      }

      case 'cancel_queued_message': {
        const service = requireConversationService();
        const conversationId = parseRequiredString(payload.conversationId, 'conversationId');
        const queuedMessageId = parseRequiredString(payload.queuedMessageId, 'queuedMessageId');
        const cancelled = service.cancelQueuedMessage(conversationId, queuedMessageId);
        return { cancelled };
      }

      case 'promote_queued_message': {
        const service = requireConversationService();
        const conversationId = parseRequiredString(payload.conversationId, 'conversationId');
        const queuedMessageId = parseRequiredString(payload.queuedMessageId, 'queuedMessageId');
        const promoted = service.promoteQueuedMessage(conversationId, queuedMessageId);
        if (!promoted) {
          throw new ControlError('not_found', { field: 'queuedMessageId' });
        }
        void promoted.done.catch(() => undefined);
        const userMessage = serializeChatMessage(
          promoted.userMessage,
          service.listAttachmentsForMessage(promoted.userMessage.id),
        );
        return {
          userMessage,
          assistantMessageId: promoted.assistantMessageId,
          turnId: promoted.turnId,
        };
      }

      case 'abort_turn': {
        const service = requireConversationService();
        const conversationId = parseRequiredString(payload.conversationId, 'conversationId');
        const aborted = await service.abortTurn(conversationId);
        return { aborted };
      }

      case 'update_conversation': {
        const service = requireConversationService();
        const conversationId = parseRequiredString(payload.conversationId, 'conversationId');
        const patch: ConversationPatch = {};
        const title = parseOptionalNullableString(payload.title, 'title');
        if (title !== undefined) patch.title = title;
        const model = parseOptionalNullableString(payload.model, 'model');
        if (model !== undefined) patch.model = model;
        if (payload.archived !== undefined) {
          if (typeof payload.archived !== 'boolean') {
            throw new ControlError('invalid_request', { field: 'archived' });
          }
          patch.archivedAt = payload.archived ? Date.now() : null;
        }
        if (payload.pinned !== undefined) {
          if (typeof payload.pinned !== 'boolean') {
            throw new ControlError('invalid_request', { field: 'pinned' });
          }
          patch.pinnedAt = payload.pinned ? Date.now() : null;
        }
        const memoryPolicy = parseOptionalMemoryPolicy(payload.memoryPolicy);
        if (memoryPolicy !== undefined) patch.memoryPolicy = memoryPolicy;
        return service.updateConversation(conversationId, patch);
      }

      case 'delete_conversation': {
        const service = requireConversationService();
        const conversationId = parseRequiredString(payload.conversationId, 'conversationId');
        const deleted = await service.deleteConversation(conversationId);
        return { deleted };
      }

      case 'mark_read': {
        const service = requireConversationService();
        const conversationId = parseRequiredString(payload.conversationId, 'conversationId');
        const seq = parseOptionalNonNegativeInt(payload.seq, 'seq');
        if (seq === undefined) {
          throw new ControlError('invalid_request', { field: 'seq' });
        }
        service.markRead(conversationId, seq);
        return { conversationId, seq };
      }

      case 'set_presence': {
        const conversationIds = parseVisibleConversations(payload.conversationIds);
        const revision = parseOptionalNonNegativeInt(payload.revision, 'revision');
        if (revision === undefined) {
          throw new ControlError('invalid_request', { field: 'revision' });
        }
        const accepted = revision > client.presenceRevision;
        if (accepted) {
          client.presenceRevision = revision;
          pushPresence?.update(client.id, conversationIds);
        }
        return { accepted };
      }

      case 'register_push_token': {
        const token = parsePushToken(payload.token);
        const environment = parsePushEnvironment(payload.environment);
        return { registered: hostAuth.setPushToken(client.device.id, token, environment) };
      }

      case 'unregister_push_token':
        return { unregistered: hostAuth.clearPushToken(client.device.id) };

      case 'get_status':
        return control.execute({ type: 'status' });

      case 'get_configuration':
        return control.execute({ type: 'configuration.get' });

      case 'patch_configuration': {
        if (
          typeof payload.expectedRevision !== 'number' ||
          !isRecord(payload.patch)
        ) {
          throw new ControlError('invalid_request');
        }
        return control.execute({
          type: 'configuration.patch',
          body: {
            expectedRevision: payload.expectedRevision,
            patch: payload.patch as SettingsPatch,
          },
        });
      }

      case 'set_secret': {
        const name = parseRequiredString(payload.name, 'name') as SecretName;
        const value = parseOptionalString(payload.value, 'value');
        if (value === undefined) {
          throw new ControlError('invalid_request', { field: 'value' });
        }
        return control.execute({
          type: 'secret.put',
          name,
          body: { value },
        });
      }

      case 'delete_secret': {
        const name = parseRequiredString(payload.name, 'name') as SecretName;
        return control.execute({
          type: 'secret.delete',
          name,
        });
      }

      case 'get_prompts':
        return control.execute({ type: 'workspace.prompts.get' });

      case 'get_memory_overview':
        return control.execute({ type: 'workspace.memory.get' });

      case 'get_memory_file': {
        const relativePath = parseRequiredString(payload.path, 'path');
        return control.execute({ type: 'workspace.memory.file', path: relativePath });
      }

      case 'get_diagnostics':
        return control.execute({ type: 'diagnostics' });

      case 'get_models': {
        const backend = parseOptionalString(payload.backend, 'backend');
        if (payload.refresh !== undefined && typeof payload.refresh !== 'boolean') {
          throw new ControlError('invalid_request', { field: 'refresh' });
        }
        return control.execute({
          type: 'models.list',
          ...(backend !== undefined ? { backend: backend as AgentBackend } : {}),
          ...(payload.refresh !== undefined ? { refresh: payload.refresh } : {}),
        });
      }

      case 'list_scheduled_jobs':
        return control.execute({ type: 'scheduler.jobs.list' });

      case 'cancel_scheduled_job': {
        const jobId = parseRequiredString(payload.jobId, 'jobId');
        const result = await control.execute({ type: 'scheduler.job.cancel', jobId });
        eventBus.publish({ type: 'scheduler_updated' });
        return result;
      }

      case 'list_background_tasks': {
        const service = requireConversationService();
        return { tasks: service.listBackgroundTasks() };
      }

      case 'cancel_background_task': {
        const service = requireConversationService();
        const taskId = parseRequiredString(payload.taskId, 'taskId');
        const cancelled = await service.cancelBackgroundTask(taskId);
        return { taskId, cancelled };
      }

      case 'list_devices':
        return control.execute({ type: 'host.devices.list' });

      case 'revoke_device': {
        const deviceId = parseRequiredString(payload.deviceId, 'deviceId');
        const result = await control.execute({ type: 'host.devices.revoke', deviceId });
        if (result.revoked) {
          disconnectDevice(deviceId);
        }
        return result;
      }

      case 'create_pairing_code': {
        const label = parseOptionalString(payload.label, 'label');
        return control.execute({
          type: 'host.pairing.create',
          ...(label !== undefined ? { label } : {}),
        });
      }

      case 'request_restart':
        return control.execute({ type: 'restart' });

      case 'get_logs': {
        const cursor = parseOptionalString(payload.cursor, 'cursor');
        const limit = parseOptionalNonNegativeInt(payload.limit, 'limit');
        return control.execute({
          type: 'logs.history',
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      }

      default:
        throw new ControlError('unknown_command', { command });
    }
  };

  const handleFrame = async (client: ClientState, raw: RawData): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToString(raw));
    } catch {
      sendJson(client.ws, {
        type: 'error',
        error: { code: 'invalid_frame', message: 'Invalid JSON frame.' },
      });
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      sendJson(client.ws, {
        type: 'error',
        error: { code: 'invalid_frame', message: 'Frame must be an object with a string type.' },
      });
      return;
    }

    switch (parsed.type) {
      case 'ping': {
        const id = typeof parsed.id === 'string' ? parsed.id : undefined;
        sendJson(client.ws, {
          type: 'pong',
          ...(id !== undefined ? { id } : {}),
          serverTime: new Date().toISOString(),
        });
        return;
      }

      case 'subscribe_shell':
        await handleSubscribeShell(client, parsed);
        return;

      case 'subscribe_thread':
        handleSubscribeThread(client, parsed);
        return;

      case 'unsubscribe_thread': {
        const conversationId = parseRequiredString(parsed.conversationId, 'conversationId');
        client.subscribedThreads.delete(conversationId);
        return;
      }

      case 'subscribe_logs':
        await handleSubscribeLogs(client, parsed);
        return;

      case 'unsubscribe_logs':
        stopLogsSubscription(client);
        return;

      case 'command': {
        const requestId = typeof parsed.requestId === 'string' ? parsed.requestId : '';
        const command = typeof parsed.command === 'string' ? parsed.command : '';
        const payload = isRecord(parsed.payload) ? parsed.payload : {};
        if (!requestId || !command) {
          sendJson(client.ws, {
            type: 'command_result',
            requestId,
            ok: false,
            error: {
              code: 'invalid_request',
              message: 'Command frame requires requestId and command.',
            },
          });
          return;
        }
        try {
          const result = await executeCommand(client, command, payload);
          sendJson(client.ws, {
            type: 'command_result',
            requestId,
            ok: true,
            result,
          });
        } catch (error) {
          sendJson(client.ws, {
            type: 'command_result',
            requestId,
            ok: false,
            error: toCommandError(error),
          });
        }
        return;
      }

      default:
        sendJson(client.ws, {
          type: 'error',
          error: { code: 'unknown_frame_type', message: `Unsupported frame type: ${parsed.type}` },
        });
    }
  };

  return {
    handleUpgrade(request, socket, head) {
      if (closed) {
        writeUpgradeRejection(socket, 503, 'Service Unavailable', 'host_unavailable');
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname !== '/v1/ws') {
        writeUpgradeRejection(socket, 404, 'Not Found', 'not_found');
        return;
      }
      const token = extractBearerHeader(request) ?? url.searchParams.get('token')?.trim() ?? '';
      const device = hostAuth.authenticateBearer(token);
      if (!device) {
        writeUpgradeRejection(socket, 401, 'Unauthorized', 'unauthorized');
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        const client: ClientState = {
          id: randomUUID(),
          ws,
          device,
          subscribedShell: false,
          subscribedThreads: new Set(),
          logsAbort: null,
          presenceRevision: 0,
        };
        clients.set(ws, client);
        ws.on('close', () => cleanupClient(ws));
        ws.on('error', () => cleanupClient(ws));
        ws.on('message', (data) => {
          void handleFrame(client, data).catch((error) => {
            sendJson(ws, {
              type: 'error',
              error: toCommandError(error),
            });
          });
        });

        const identity = getHostIdentity();
        const service = getConversationService();
        sendJson(ws, {
          type: 'hello',
          protocolVersion: HOST_PROTOCOL_VERSION,
          hostId: identity.hostId,
          hostname: identity.hostname,
          productVersion: identity.productVersion,
          deviceId: device.id,
          latestSeq: service ? service.latestSeq() : 0,
        });
      });
    },

    disconnectDevice,

    async close() {
      if (closed) return;
      closed = true;
      unsubscribeEventBus();
      for (const [ws, client] of Array.from(clients.entries())) {
        stopLogsSubscription(client);
        clients.delete(ws);
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1001, 'server_closing');
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    },
  };
}
