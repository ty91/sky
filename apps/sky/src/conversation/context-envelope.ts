import { readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  ChatMessageRecord,
  ConversationAttachmentRecord,
  ConversationKind,
  ConversationRecord,
  ConversationStore,
  MainPendingDeltaRecord,
} from './types.js';

export const MAX_MEMORY_CHARS = 6_144;
export const MAX_WORKING_CHARS = 4_096;
export const MAX_HANDOFF_CHARS = 3_500;
export const MAX_RECENT_MESSAGES = 4;
export const MAX_RECENT_MESSAGE_CHARS = 1_200;

const KST_TIMEZONE = 'Asia/Seoul';
const KOREAN_WEEKDAYS: Readonly<Record<string, string>> = {
  Sun: '일',
  Mon: '월',
  Tue: '화',
  Wed: '수',
  Thu: '목',
  Fri: '금',
  Sat: '토',
};

const KST_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: KST_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

type KstParts = {
  year: string;
  month: string;
  day: string;
  weekday: string;
  hour: string;
  minute: string;
};

function getKstParts(timestampMs: number): KstParts {
  const parts = KST_PARTS_FORMATTER.formatToParts(new Date(timestampMs));
  let year = '0000';
  let month = '01';
  let day = '01';
  let weekday = '일';
  let hour = '00';
  let minute = '00';

  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'weekday') weekday = KOREAN_WEEKDAYS[part.value] ?? part.value;
    else if (part.type === 'hour') hour = part.value === '24' ? '00' : part.value;
    else if (part.type === 'minute') minute = part.value;
  }

  return { year, month, day, weekday, hour, minute };
}

export function formatKstDateKey(timestampMs: number = Date.now()): string {
  const { year, month, day } = getKstParts(timestampMs);
  return `${year}-${month}-${day}`;
}

export function formatKstTimestamp(timestampMs: number = Date.now()): string {
  const { year, month, day, hour, minute } = getKstParts(timestampMs);
  return `${year}-${month}-${day} ${hour}:${minute} KST`;
}

export function formatKstTurnClock(nowMs: number = Date.now()): string {
  const { year, month, day, weekday, hour, minute } = getKstParts(nowMs);
  return `[현재 시각: ${year}-${month}-${day} (${weekday}) ${hour}:${minute} KST]`;
}

export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  return `${text.slice(0, maxChars - 1)}…`;
}

function tryReadWorkspaceFile(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function readTruncatedWorkspaceFile(
  workspace: string | undefined,
  relativePath: string,
  maxChars: number,
): string | undefined {
  if (!workspace) return undefined;
  const raw = tryReadWorkspaceFile(path.join(workspace, relativePath));
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return truncateText(trimmed, maxChars);
}

function formatMessageLine(message: ChatMessageRecord, suffix = ''): string {
  const timestamp = formatKstTimestamp(message.createdAt);
  const content = truncateText(message.content.trim(), MAX_RECENT_MESSAGE_CHARS);
  return `[${timestamp}] ${message.role}${suffix}: ${content}`;
}

function selectRecentCompletedMessages(
  store: ConversationStore,
  conversationId: string,
  beforeSeq?: number,
  excludeMessageIds?: ReadonlySet<string>,
): ChatMessageRecord[] {
  const page = store.listMessages(conversationId, {
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    limit: 32,
  });
  return page.messages
    .filter(
      (message) =>
        (message.role === 'user' || message.role === 'assistant') &&
        message.status === 'completed' &&
        !excludeMessageIds?.has(message.id) &&
        message.content.trim().length > 0,
    )
    .slice(-MAX_RECENT_MESSAGES);
}

function findPreviousHandoffSummary(
  store: ConversationStore,
  conversationId: string,
): string | undefined {
  const segments = store.listSegments(conversationId);
  for (const segment of segments) {
    if (segment.status === 'active') continue;
    const summary = segment.handoffSummary?.trim();
    if (summary) {
      return truncateText(summary, MAX_HANDOFF_CHARS);
    }
  }
  return undefined;
}

export type SegmentBootEnvelopeParams = {
  conversation: ConversationRecord;
  workspace?: string;
  store: ConversationStore;
  beforeSeq?: number;
  excludeMessageIds?: ReadonlySet<string>;
};

export function buildSegmentBootEnvelope(params: SegmentBootEnvelopeParams): string {
  const { conversation, workspace, store, beforeSeq, excludeMessageIds } = params;
  const memory = readTruncatedWorkspaceFile(workspace, 'MEMORY.md', MAX_MEMORY_CHARS);

  if (conversation.kind === 'main') {
    const sections: string[] = [];

    if (memory) {
      sections.push(`[MEMORY.md]\n${memory}`);
    }

    const working = readTruncatedWorkspaceFile(workspace, 'memory/_working.md', MAX_WORKING_CHARS);
    if (working !== undefined) {
      if (working) {
        sections.push(`[memory/_working.md]\n${working}`);
      }
    } else {
      const recent = readTruncatedWorkspaceFile(workspace, 'memory/_recent.md', MAX_WORKING_CHARS);
      if (recent) {
        sections.push(`[memory/_recent.md]\n${recent}`);
      }
    }

    const handoff = findPreviousHandoffSummary(store, conversation.id);
    if (handoff) {
      sections.push(`[Previous Segment Handoff]\n${handoff}`);
    }

    const recentMessages = selectRecentCompletedMessages(
      store,
      conversation.id,
      beforeSeq,
      excludeMessageIds,
    );
    if (recentMessages.length > 0) {
      sections.push(
        `[Recent Messages]\n${recentMessages.map((msg) => formatMessageLine(msg)).join('\n')}`,
      );
    }

    if (sections.length === 0) {
      return '';
    }

    return `<segment-boot>\n${sections.join('\n\n')}\n</segment-boot>`;
  }

  const sections: string[] = [];
  if (memory) {
    sections.push(`[MEMORY.md]\n${memory}`);
  }

  if (conversation.parentMessageId) {
    const parent = store.getMessageById(conversation.parentMessageId);
    if (parent) {
      const contextWindow = store.getMessageWindow(parent.conversationId, parent.seq, 1, 1);
      if (contextWindow.length > 0) {
        const formatted = contextWindow
          .map((message) =>
            formatMessageLine(message, message.id === parent.id ? ' (parent)' : ''),
          )
          .join('\n');
        sections.push(`[Parent Thread Context]\n${formatted}`);
      }
    }
  }

  if (sections.length === 0) {
    return '';
  }

  return `<side-chat-boot>\n${sections.join('\n\n')}\n</side-chat-boot>`;
}

export type TurnDeltaEnvelopeParams = {
  kind: ConversationKind;
  nowMs?: number;
  pendingDeltas?: readonly MainPendingDeltaRecord[];
};

export function buildTurnDeltaEnvelope(params: TurnDeltaEnvelopeParams): string {
  const parts = [formatKstTurnClock(params.nowMs)];
  if (params.kind === 'main' && params.pendingDeltas && params.pendingDeltas.length > 0) {
    const lines = params.pendingDeltas.map(
      (delta) => `- [${delta.kind}] ${delta.summary.trim()}`,
    );
    parts.push(`<context-delta>\n${lines.join('\n')}\n</context-delta>`);
  }
  return parts.join('\n');
}

function formatAttachedFiles(attachments: readonly ConversationAttachmentRecord[]): string {
  if (attachments.length === 0) return '';
  const lines = attachments.map(
    (attachment) => `- ${attachment.filename} (${attachment.mimeType}): ${attachment.storagePath}`,
  );
  return `[Attached files]\n${lines.join('\n')}`;
}

export type AssembleAgentPromptParams = {
  conversation: ConversationRecord;
  userText: string;
  isFirstTurnInSegment: boolean;
  store: ConversationStore;
  workspace?: string;
  nowMs?: number;
  pendingDeltas?: readonly MainPendingDeltaRecord[];
  attachments?: readonly ConversationAttachmentRecord[];
  beforeSeq?: number;
  excludeMessageIds?: ReadonlySet<string>;
};

export function assembleAgentPrompt(params: AssembleAgentPromptParams): string {
  const parts: string[] = [];

  if (params.isFirstTurnInSegment) {
    const boot = buildSegmentBootEnvelope({
      conversation: params.conversation,
      workspace: params.workspace,
      store: params.store,
      beforeSeq: params.beforeSeq,
      excludeMessageIds: params.excludeMessageIds,
    });
    if (boot) {
      parts.push(boot);
    }
  }

  const delta = buildTurnDeltaEnvelope({
    kind: params.conversation.kind,
    nowMs: params.nowMs,
    pendingDeltas: params.pendingDeltas,
  });
  if (delta) {
    parts.push(delta);
  }

  if (params.attachments && params.attachments.length > 0) {
    parts.push(formatAttachedFiles(params.attachments));
  }

  parts.push(params.userText);
  return parts.join('\n\n');
}
