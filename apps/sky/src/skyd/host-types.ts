import type { HostEvent, QueuedMessageRecord } from '../conversation/events.js';
import type { ActiveToolActivity, ActiveTurnState } from '../conversation/service.js';
import type {
  ChatMessageRecord,
  ConversationAttachmentRecord,
  ConversationListItem,
  ConversationSegmentRecord,
} from '../conversation/types.js';

export const HOST_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_HOST_PORT = 4815;

export type DevicePlatform = 'macos' | 'ios' | 'cli' | 'other';

export type HostIdentity = {
  protocolVersion: typeof HOST_PROTOCOL_VERSION;
  hostId: string;
  hostname: string;
  productVersion: string;
  port: number;
  tailscaleIps: string[];
  magicDnsName: string | null;
};

export type PairedDevice = {
  id: string;
  name: string;
  platform: DevicePlatform;
  isLocal: boolean;
  createdAt: number;
  lastSeenAt: number | null;
};

export type PairingCodeGrant = {
  code: string;
  expiresAt: string;
  hostId: string;
  hostname: string;
  port: number;
  endpoints: string[];
};

export type LocalTokenGrant = {
  device: PairedDevice;
  token: string;
  hostId: string;
  hostname: string;
  port: number;
  endpoint: string;
};

export type SerializedChatMessage = ChatMessageRecord & {
  attachments: ConversationAttachmentRecord[];
};

export type SerializedQueuedMessage = {
  id: string;
  conversationId: string;
  commandId?: string;
  text: string;
  attachments: ConversationAttachmentRecord[];
  createdAt: number;
};

export type ActiveTurnSummary = {
  turnId: string;
  assistantMessageId: string;
  startedAt: number;
  tools: ActiveToolActivity[];
};

export type ActiveSegmentSummary = {
  id: string;
  segmentIndex: number;
  turnCount: number;
  lastInputTokens: number;
  lastCacheReadTokens: number;
  lastCacheWriteTokens: number;
  startedAt: number;
  lastTurnAt?: number;
};

export type ShellConversationItem = ConversationListItem & {
  activeTurn?: ActiveTurnSummary;
  activeSegment?: ActiveSegmentSummary;
};

export type SerializedHostEvent =
  | Exclude<
      HostEvent,
      | { type: 'message_created' }
      | { type: 'message_updated' }
      | { type: 'queue_updated' }
      | { type: 'turn_completed' }
      | { type: 'conversation_upserted' }
    >
  | { type: 'conversation_upserted'; conversation: ShellConversationItem }
  | { type: 'message_created'; conversationId: string; message: SerializedChatMessage }
  | { type: 'message_updated'; conversationId: string; message: SerializedChatMessage }
  | { type: 'queue_updated'; conversationId: string; queuedMessages: SerializedQueuedMessage[] }
  | { type: 'turn_completed'; conversationId: string; turnId: string; message: SerializedChatMessage };

export function toActiveTurnSummary(activeTurn: ActiveTurnState | undefined): ActiveTurnSummary | undefined {
  if (!activeTurn) return undefined;
  return {
    turnId: activeTurn.turnId,
    assistantMessageId: activeTurn.assistantMessageId,
    startedAt: activeTurn.startedAt,
    tools: activeTurn.tools.map((tool) => ({ ...tool })),
  };
}

export function toActiveSegmentSummary(
  segment: ConversationSegmentRecord | undefined,
): ActiveSegmentSummary | undefined {
  if (!segment) return undefined;
  return {
    id: segment.id,
    segmentIndex: segment.segmentIndex,
    turnCount: segment.turnCount,
    lastInputTokens: segment.lastInputTokens,
    lastCacheReadTokens: segment.lastCacheReadTokens,
    lastCacheWriteTokens: segment.lastCacheWriteTokens,
    startedAt: segment.createdAt,
    ...(segment.lastTurnAt !== undefined ? { lastTurnAt: segment.lastTurnAt } : {}),
  };
}

export function groupAttachmentsByMessageId(
  attachments: readonly ConversationAttachmentRecord[],
): Map<string, ConversationAttachmentRecord[]> {
  const byMessageId = new Map<string, ConversationAttachmentRecord[]>();
  for (const attachment of attachments) {
    if (!attachment.messageId) continue;
    const list = byMessageId.get(attachment.messageId);
    if (list) list.push(attachment);
    else byMessageId.set(attachment.messageId, [attachment]);
  }
  return byMessageId;
}

export function serializeChatMessage(
  message: ChatMessageRecord,
  attachments: readonly ConversationAttachmentRecord[],
): SerializedChatMessage {
  return {
    ...message,
    attachments: [...attachments],
  };
}

export function serializeChatMessages(
  messages: readonly ChatMessageRecord[],
  attachmentsByMessageId: ReadonlyMap<string, readonly ConversationAttachmentRecord[]>,
): SerializedChatMessage[] {
  return messages.map((message) =>
    serializeChatMessage(message, attachmentsByMessageId.get(message.id) ?? []),
  );
}

export function serializeQueuedMessage(
  queued: QueuedMessageRecord,
  getAttachment: (id: string) => ConversationAttachmentRecord | undefined,
): SerializedQueuedMessage {
  const attachments: ConversationAttachmentRecord[] = [];
  for (const attachmentId of queued.attachmentIds) {
    const record = getAttachment(attachmentId);
    if (record && record.conversationId === queued.conversationId) {
      attachments.push(record);
    }
  }
  return {
    id: queued.id,
    conversationId: queued.conversationId,
    ...(queued.commandId !== undefined ? { commandId: queued.commandId } : {}),
    text: queued.text,
    attachments,
    createdAt: queued.createdAt,
  };
}

export function serializeQueuedMessages(
  queuedMessages: readonly QueuedMessageRecord[],
  getAttachment: (id: string) => ConversationAttachmentRecord | undefined,
): SerializedQueuedMessage[] {
  return queuedMessages.map((entry) => serializeQueuedMessage(entry, getAttachment));
}

export function serializeHostEvent(
  event: HostEvent,
  helpers: {
    listAttachmentsForMessage(messageId: string): ConversationAttachmentRecord[];
    getAttachment(attachmentId: string): ConversationAttachmentRecord | undefined;
    getActiveTurn(conversationId: string): ActiveTurnState | undefined;
    getActiveSegment?(conversationId: string): ConversationSegmentRecord | undefined;
  },
): SerializedHostEvent {
  switch (event.type) {
    case 'conversation_upserted': {
      const activeTurn = toActiveTurnSummary(helpers.getActiveTurn(event.conversation.id));
      const activeSegment = toActiveSegmentSummary(
        helpers.getActiveSegment?.(event.conversation.id),
      );
      return {
        type: 'conversation_upserted',
        conversation: {
          ...event.conversation,
          ...(activeTurn ? { activeTurn } : {}),
          ...(activeSegment ? { activeSegment } : {}),
        },
      };
    }
    case 'message_created':
      return {
        type: 'message_created',
        conversationId: event.conversationId,
        message: serializeChatMessage(
          event.message,
          helpers.listAttachmentsForMessage(event.message.id),
        ),
      };
    case 'message_updated':
      return {
        type: 'message_updated',
        conversationId: event.conversationId,
        message: serializeChatMessage(
          event.message,
          helpers.listAttachmentsForMessage(event.message.id),
        ),
      };
    case 'queue_updated':
      return {
        type: 'queue_updated',
        conversationId: event.conversationId,
        queuedMessages: serializeQueuedMessages(event.queuedMessages, helpers.getAttachment),
      };
    case 'turn_completed':
      return {
        type: 'turn_completed',
        conversationId: event.conversationId,
        turnId: event.turnId,
        message: serializeChatMessage(
          event.message,
          helpers.listAttachmentsForMessage(event.message.id),
        ),
      };
    default:
      return event;
  }
}
