import { z } from 'zod';
import { formatKstTimestamp, truncateText } from '../../conversation/context-envelope.js';
import type {
  ChatMessageRecord,
  ChatMessageStatus,
  ConversationAttachmentRecord,
  ConversationKind,
  ConversationRecord,
  ConversationStore,
  MessageSearchMatchMode,
  MessageSearchResult,
  MessageSearchRoleFilter,
  MessageSearchScope,
  MessageSearchSort,
} from '../../conversation/types.js';
import type { SkyHome } from '../../sky-home.js';
import type { AgentToolSpec } from '../backend/types.js';
import { gateToolOutput } from './output-gate.js';

export const LIST_CONVERSATIONS_TOOL_NAME = 'list_conversations';
export const LIST_SEGMENTS_TOOL_NAME = 'list_segments';
export const SEARCH_HISTORY_TOOL_NAME = 'search_history';
export const READ_HISTORY_WINDOW_TOOL_NAME = 'read_history_window';

const DEFAULT_CONVERSATION_LIMIT = 20;
const MAX_CONVERSATION_LIMIT = 50;
const DEFAULT_SEGMENT_LIMIT = 15;
const MAX_SEGMENT_LIMIT = 50;
const DEFAULT_SEGMENT_SUMMARY_CHARS = 600;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_ADAPTIVE_DEDUPE_WINDOW = 4;
const MAX_DEDUPE_WINDOW = 20;
const DEFAULT_AUX_MATCH_LIMIT = 5;
const DEFAULT_WINDOW_BEFORE = 5;
const DEFAULT_WINDOW_AFTER = 5;
const DEFAULT_RANGE_LIMIT = 15;
const MAX_WINDOW_TOTAL = 30;
const DEFAULT_MAX_CHARS_PER_MESSAGE = 1_500;
const MIN_CHARS_PER_MESSAGE = 200;
const MAX_CHARS_PER_MESSAGE = 20_000;
const SEARCHABLE_STATUSES: ChatMessageStatus[] = ['completed', 'interrupted'];

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME_REGEX = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
const EXPLICIT_TZ_REGEX = /(?:Z|[+-]\d{2}:\d{2})$/i;

export type HistoryToolDependencies = {
  store: ConversationStore;
  skyHome?: SkyHome;
  maxOutputChars?: number;
  getCurrentTurnId?: () => string | undefined;
};

type ListConversationsInput = {
  kind?: 'all' | ConversationKind;
  titleQuery?: string;
  from?: string;
  to?: string;
  includeArchived?: boolean;
  limit?: number;
};

type ListSegmentsInput = {
  conversationId?: string;
  from?: string;
  to?: string;
  limit?: number;
};

type SearchHistoryInput = {
  query: string;
  scope?: MessageSearchScope;
  conversationId?: string;
  from?: string;
  to?: string;
  role?: MessageSearchRoleFilter;
  includeArchived?: boolean;
  sort?: MessageSearchSort;
  beforeSeq?: number;
  dedupeWindow?: number;
  limit?: number;
};

type ReadHistoryWindowInput = {
  conversationId: string;
  aroundSeq?: number;
  before?: number;
  after?: number;
  from?: string;
  to?: string;
  beforeSeq?: number;
  afterSeq?: number;
  limit?: number;
  maxCharsPerMessage?: number;
  full?: boolean;
};

type DeduplicatedMatch = {
  entry: MessageSearchResult;
  nearbyMatches: number;
};

const LIST_CONVERSATIONS_INPUT_SCHEMA = {
  kind: z
    .enum(['all', 'main', 'side'])
    .optional()
    .describe('Filter by conversation kind: all, main, or side. Defaults to all.'),
  titleQuery: z
    .string()
    .min(1)
    .optional()
    .describe('Optional case-insensitive substring query against conversation titles.'),
  from: z
    .string()
    .min(1)
    .optional()
    .describe('Optional lower bound on last activity time (KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601).'),
  to: z
    .string()
    .min(1)
    .optional()
    .describe('Optional upper bound on last activity time (KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601).'),
  includeArchived: z
    .boolean()
    .optional()
    .describe('Include archived side chats. Defaults to true.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_CONVERSATION_LIMIT)
    .optional()
    .describe('Maximum number of conversations to return (1-50, default 20).'),
};

const LIST_SEGMENTS_INPUT_SCHEMA = {
  conversationId: z
    .string()
    .min(1)
    .optional()
    .describe('Conversation ID or "main". Defaults to the main conversation.'),
  from: z
    .string()
    .min(1)
    .optional()
    .describe('Optional start date/time filter (KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601).'),
  to: z
    .string()
    .min(1)
    .optional()
    .describe('Optional end date/time filter (KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SEGMENT_LIMIT)
    .optional()
    .describe('Maximum number of segments to return (1-50, default 15).'),
};

const SEARCH_HISTORY_INPUT_SCHEMA = {
  query: z.string().min(1).describe('Search query string (supports Korean and English).'),
  scope: z
    .enum(['all', 'main', 'side'])
    .optional()
    .describe('Conversation scope to search: all, main, or side. Defaults to all.'),
  conversationId: z
    .string()
    .min(1)
    .optional()
    .describe('Optional conversation ID (or "main") to restrict results to a single conversation.'),
  from: z
    .string()
    .min(1)
    .optional()
    .describe('Optional start date/time filter (KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601).'),
  to: z
    .string()
    .min(1)
    .optional()
    .describe('Optional end date/time filter (KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601).'),
  role: z
    .enum(['all', 'user', 'assistant', 'system'])
    .optional()
    .describe('Optional speaker role filter. Defaults to all.'),
  includeArchived: z
    .boolean()
    .optional()
    .describe('Include archived side chats. Defaults to true.'),
  sort: z
    .enum(['recent', 'relevance'])
    .optional()
    .describe('Result ordering: recent (newest first) or relevance. Defaults to recent.'),
  beforeSeq: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Pagination cursor to fetch matches older than this sequence number.'),
  dedupeWindow: z
    .number()
    .int()
    .min(0)
    .max(MAX_DEDUPE_WINDOW)
    .optional()
    .describe('Collapse hits within N messages in the same conversation (0 disables; omitted collapses only when hits exceed limit).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SEARCH_LIMIT)
    .optional()
    .describe('Maximum number of matching messages to return (1-50, default 10).'),
};

const READ_HISTORY_WINDOW_INPUT_SCHEMA = {
  conversationId: z
    .string()
    .min(1)
    .describe('Conversation ID (or "main") to read messages from.'),
  aroundSeq: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Target message sequence number to center the context window around.'),
  before: z
    .number()
    .int()
    .min(0)
    .max(MAX_WINDOW_TOTAL - 1)
    .optional()
    .describe('Number of messages to include before aroundSeq (default 5 when aroundSeq is set).'),
  after: z
    .number()
    .int()
    .min(0)
    .max(MAX_WINDOW_TOTAL - 1)
    .optional()
    .describe('Number of messages to include after aroundSeq (default 5 when aroundSeq is set).'),
  from: z
    .string()
    .min(1)
    .optional()
    .describe('Start date/time filter when reading without aroundSeq (KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601).'),
  to: z
    .string()
    .min(1)
    .optional()
    .describe('End date/time filter when reading without aroundSeq (KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601).'),
  beforeSeq: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Read messages strictly before this sequence number (for paging backward).'),
  afterSeq: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Read messages strictly after this sequence number (for paging forward).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_WINDOW_TOTAL)
    .optional()
    .describe('Maximum messages to read when aroundSeq is omitted (1-30, default 15).'),
  maxCharsPerMessage: z
    .number()
    .int()
    .min(MIN_CHARS_PER_MESSAGE)
    .max(MAX_CHARS_PER_MESSAGE)
    .optional()
    .describe('Per-message character cap to prevent one long message from crowding out neighbors (default 1500 unless full is true).'),
  full: z
    .boolean()
    .optional()
    .describe('When true, disable per-message truncation (overall tool output gate still applies).'),
};

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export function parseHistoryTimeBound(
  raw: string,
  bound: 'start' | 'end',
): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const dateOnly = DATE_ONLY_REGEX.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    const suffix = bound === 'start' ? 'T00:00:00.000+09:00' : 'T23:59:59.999+09:00';
    const parsed = Date.parse(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}${suffix}`);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  if (EXPLICIT_TZ_REGEX.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  const localDt = LOCAL_DATETIME_REGEX.exec(trimmed);
  if (localDt) {
    const year = Number(localDt[1]);
    const month = Number(localDt[2]);
    const day = Number(localDt[3]);
    const hour = Number(localDt[4]);
    const minute = Number(localDt[5]);
    const second = localDt[6] !== undefined ? Number(localDt[6]) : bound === 'end' ? 59 : 0;
    const ms =
      localDt[7] !== undefined
        ? Number(localDt[7].padEnd(3, '0'))
        : bound === 'end' && localDt[6] === undefined
          ? 999
          : 0;
    if (
      !isValidCalendarDate(year, month, day) ||
      hour > 23 ||
      minute > 59 ||
      second > 59 ||
      ms > 999
    ) {
      return undefined;
    }
    const iso = `${localDt[1]}-${localDt[2]}-${localDt[3]}T${localDt[4]}:${localDt[5]}:${String(second).padStart(2, '0')}.${String(ms).padStart(3, '0')}+09:00`;
    const parsed = Date.parse(iso);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  return undefined;
}

function parseTimeRange(
  from?: string,
  to?: string,
): { startTime?: number; endTime?: number; error?: string } {
  let startTime: number | undefined;
  let endTime: number | undefined;

  if (from !== undefined) {
    startTime = parseHistoryTimeBound(from, 'start');
    if (startTime === undefined) {
      return {
        error: `Invalid \`from\` timestamp: "${from}". Use KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601 with timezone.`,
      };
    }
  }

  if (to !== undefined) {
    endTime = parseHistoryTimeBound(to, 'end');
    if (endTime === undefined) {
      return {
        error: `Invalid \`to\` timestamp: "${to}". Use KST YYYY-MM-DD, YYYY-MM-DD HH:MM, or ISO8601 with timezone.`,
      };
    }
  }

  if (startTime !== undefined && endTime !== undefined && startTime > endTime) {
    return {
      error: '`from` must be earlier than or equal to `to`.',
    };
  }

  return {
    ...(startTime !== undefined ? { startTime } : {}),
    ...(endTime !== undefined ? { endTime } : {}),
  };
}

function resolveConversation(
  store: ConversationStore,
  conversationId: string,
): ConversationRecord | undefined {
  const direct = store.get(conversationId);
  if (direct) return direct;
  if (conversationId.trim().toLowerCase() === 'main') {
    return store.getMainConversation();
  }
  return undefined;
}

function deduplicateMatches(
  results: MessageSearchResult[],
  windowSize: number,
  limit: number,
): { kept: DeduplicatedMatch[]; hasMore: boolean } {
  if (windowSize <= 0) {
    return {
      kept: results.slice(0, limit).map((entry) => ({ entry, nearbyMatches: 0 })),
      hasMore: results.length > limit,
    };
  }

  const kept: DeduplicatedMatch[] = [];
  let hasMore = false;

  for (const entry of results) {
    const existing = kept.find(
      (candidate) =>
        candidate.entry.conversationId === entry.conversationId &&
        Math.abs(candidate.entry.message.seq - entry.message.seq) <= windowSize,
    );
    if (existing) {
      existing.nearbyMatches += 1;
      continue;
    }
    if (kept.length >= limit) {
      hasMore = true;
      break;
    }
    kept.push({ entry, nearbyMatches: 0 });
  }

  return { kept, hasMore };
}

function formatMessageAnnotations(message: ChatMessageRecord): string {
  const tags: string[] = [];
  if (message.origin && message.origin !== 'user' && message.origin !== 'assistant') {
    tags.push(message.origin);
  }
  if (message.status !== 'completed') {
    tags.push(message.status);
  }
  return tags.length > 0 ? ` (${tags.join(', ')})` : '';
}

function formatAttachmentLine(attachments: ConversationAttachmentRecord[]): string {
  if (attachments.length === 0) return '';
  const items = attachments.map(
    (att) => `${att.filename} (${att.mimeType}, ${att.storagePath})`,
  );
  return `\n[Attachments: ${items.join('; ')}]`;
}

export function createHistoryToolSpecs(deps: HistoryToolDependencies): AgentToolSpec[] {
  return [
    {
      name: LIST_CONVERSATIONS_TOOL_NAME,
      label: 'List conversations',
      description: [
        'List the main conversation and side chats (including archived chats by default) with titles, last activity time in KST, message counts, latest seq, memory policy, and previews.',
        'Use this to discover conversation IDs when you do not know exact message keywords or want to browse recent/archived side chats.',
      ].join(' '),
      inputSchema: LIST_CONVERSATIONS_INPUT_SCHEMA,
      async execute(rawInput) {
        const input = rawInput as ListConversationsInput;
        const range = parseTimeRange(input.from, input.to);
        if (range.error) {
          return {
            content: [{ type: 'text', text: range.error }],
            isError: true,
          };
        }

        const requestedLimit =
          typeof input.limit === 'number' && Number.isFinite(input.limit)
            ? Math.floor(input.limit)
            : DEFAULT_CONVERSATION_LIMIT;
        const limit = Math.min(MAX_CONVERSATION_LIMIT, Math.max(1, requestedLimit));
        const includeArchived = input.includeArchived ?? true;
        const kind = input.kind && input.kind !== 'all' ? input.kind : undefined;
        const titleQuery =
          typeof input.titleQuery === 'string' && input.titleQuery.trim().length > 0
            ? input.titleQuery.trim()
            : undefined;

        const items = deps.store.listConversations({
          includeArchived,
          ...(kind !== undefined ? { kind } : {}),
          ...(titleQuery !== undefined ? { titleQuery } : {}),
          ...(range.startTime !== undefined ? { updatedAfter: range.startTime } : {}),
          ...(range.endTime !== undefined ? { updatedBefore: range.endTime } : {}),
          limit,
        });

        const formatted = items.map((item) => {
          const lastActivityAt = item.lastMessageAt ?? item.updatedAt;
          return {
            conversationId: item.id,
            kind: item.kind,
            ...(item.title !== undefined ? { title: item.title } : {}),
            source: item.source,
            memoryPolicy: item.memoryPolicy,
            archived: item.archivedAt !== undefined,
            ...(item.archivedAt !== undefined
              ? { archivedAtKst: formatKstTimestamp(item.archivedAt) }
              : {}),
            ...(item.parentMessageId !== undefined
              ? { parentMessageId: item.parentMessageId }
              : {}),
            messageCount: item.messageCount,
            latestSeq: item.latestSeq,
            lastActivityKst: formatKstTimestamp(lastActivityAt),
            ...(item.lastMessageRole !== undefined
              ? { lastMessageRole: item.lastMessageRole }
              : {}),
            ...(item.lastMessagePreview !== undefined
              ? { lastMessagePreview: item.lastMessagePreview }
              : {}),
          };
        });

        const rawText =
          formatted.length === 0
            ? 'No matching conversations found.'
            : formatted
                .map((item) => {
                  const titlePart = item.title ?? '(untitled)';
                  const flags = [
                    item.kind,
                    `memory:${item.memoryPolicy}`,
                    ...(item.archived ? ['archived'] : []),
                  ].join(' | ');
                  const previewPart = item.lastMessagePreview
                    ? ` | last(${item.lastMessageRole ?? 'msg'}): ${item.lastMessagePreview}`
                    : '';
                  return `[${flags}] ${titlePart} (id: ${item.conversationId}) | active: ${item.lastActivityKst} | msgs: ${item.messageCount}, latestSeq: ${item.latestSeq}${previewPart}`;
                })
                .join('\n');

        const gated = gateToolOutput({
          text: rawText,
          skyHome: deps.skyHome,
          label: LIST_CONVERSATIONS_TOOL_NAME,
          ...(deps.maxOutputChars !== undefined ? { maxChars: deps.maxOutputChars } : {}),
        });

        return {
          content: [{ type: 'text', text: gated.text }],
          details: {
            count: formatted.length,
            conversations: formatted,
            ...(gated.spilled
              ? {
                  spilled: true,
                  originalChars: gated.originalChars,
                  ...(gated.spillPath !== undefined ? { spillPath: gated.spillPath } : {}),
                }
              : {}),
          },
        };
      },
    },
    {
      name: LIST_SEGMENTS_TOOL_NAME,
      label: 'List segments',
      description: [
        'List conversation segments (defaults to the main conversation) with KST time spans, seq ranges, turn counts, and handoff summaries.',
        'Useful as a chronological table of contents to locate past discussions by time or topic before reading raw messages.',
      ].join(' '),
      inputSchema: LIST_SEGMENTS_INPUT_SCHEMA,
      async execute(rawInput) {
        const input = rawInput as ListSegmentsInput;
        const range = parseTimeRange(input.from, input.to);
        if (range.error) {
          return {
            content: [{ type: 'text', text: range.error }],
            isError: true,
          };
        }

        const conversation = input.conversationId
          ? resolveConversation(deps.store, input.conversationId)
          : deps.store.getMainConversation();
        if (!conversation) {
          return {
            content: [
              { type: 'text', text: `Conversation ${input.conversationId} does not exist.` },
            ],
            isError: true,
          };
        }

        const requestedLimit =
          typeof input.limit === 'number' && Number.isFinite(input.limit)
            ? Math.floor(input.limit)
            : DEFAULT_SEGMENT_LIMIT;
        const limit = Math.min(MAX_SEGMENT_LIMIT, Math.max(1, requestedLimit));

        const segments = deps.store.listSegments(conversation.id, {
          ...(range.startTime !== undefined ? { startTime: range.startTime } : {}),
          ...(range.endTime !== undefined ? { endTime: range.endTime } : {}),
          limit,
        });

        const formatted = segments.map((segment) => {
          const endTimeMs = segment.closedAt ?? segment.lastTurnAt;
          return {
            id: segment.id,
            segmentIndex: segment.segmentIndex,
            status: segment.status,
            startSeq: segment.startSeq,
            ...(segment.endSeq !== undefined ? { endSeq: segment.endSeq } : {}),
            turnCount: segment.turnCount,
            startedAtKst: formatKstTimestamp(segment.createdAt),
            ...(endTimeMs !== undefined ? { endedAtKst: formatKstTimestamp(endTimeMs) } : {}),
            ...(segment.handoffSummary !== undefined
              ? { handoffSummary: segment.handoffSummary }
              : {}),
          };
        });

        const rawText =
          formatted.length === 0
            ? `No segments found for conversation ${conversation.id}.`
            : formatted
                .map((segment) => {
                  const seqRange =
                    segment.endSeq !== undefined
                      ? `seq ${segment.startSeq}-${segment.endSeq}`
                      : `seq ${segment.startSeq}-current`;
                  const timeRange = segment.endedAtKst
                    ? `${segment.startedAtKst} -> ${segment.endedAtKst}`
                    : `${segment.startedAtKst} -> active`;
                  const header = `[segment #${segment.segmentIndex} | ${segment.status} | ${seqRange} | ${segment.turnCount} turns | ${timeRange}]`;
                  if (!segment.handoffSummary) {
                    return `${header}\n(no handoff summary)`;
                  }
                  const summary = truncateText(
                    segment.handoffSummary.trim(),
                    DEFAULT_SEGMENT_SUMMARY_CHARS,
                  );
                  return `${header}\n${summary}`;
                })
                .join('\n\n');

        const gated = gateToolOutput({
          text: rawText,
          skyHome: deps.skyHome,
          label: LIST_SEGMENTS_TOOL_NAME,
          ...(deps.maxOutputChars !== undefined ? { maxChars: deps.maxOutputChars } : {}),
        });

        return {
          content: [{ type: 'text', text: gated.text }],
          details: {
            conversationId: conversation.id,
            conversationKind: conversation.kind,
            count: formatted.length,
            segments: formatted,
            ...(gated.spilled
              ? {
                  spilled: true,
                  originalChars: gated.originalChars,
                  ...(gated.spillPath !== undefined ? { spillPath: gated.spillPath } : {}),
                }
              : {}),
          },
        };
      },
    },
    {
      name: SEARCH_HISTORY_TOOL_NAME,
      label: 'Search history',
      description: [
        'Search past conversation messages, titles, and segment handoff summaries across Main and Side Chats (including archived chats by default).',
        'Supports Korean and English, KST date/time filters, role filtering, relevance/recency sorting, cursor pagination (beforeSeq), and relaxed partial-term fallback.',
      ].join(' '),
      inputSchema: SEARCH_HISTORY_INPUT_SCHEMA,
      async execute(rawInput) {
        const input = rawInput as SearchHistoryInput;
        const query = typeof input.query === 'string' ? input.query.trim() : '';
        if (!query) {
          return {
            content: [{ type: 'text', text: 'Search query must be a non-empty string.' }],
            isError: true,
          };
        }

        const range = parseTimeRange(input.from, input.to);
        if (range.error) {
          return {
            content: [{ type: 'text', text: range.error }],
            isError: true,
          };
        }

        let resolvedConversationId: string | undefined;
        if (input.conversationId !== undefined) {
          const resolved = resolveConversation(deps.store, input.conversationId);
          resolvedConversationId = resolved ? resolved.id : input.conversationId;
        }

        const requestedLimit =
          typeof input.limit === 'number' && Number.isFinite(input.limit)
            ? Math.floor(input.limit)
            : DEFAULT_SEARCH_LIMIT;
        const limit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, requestedLimit));
        const includeArchived = input.includeArchived ?? true;
        const scope = input.scope ?? 'all';
        const sort = input.sort ?? 'recent';
        const currentTurnId = deps.getCurrentTurnId?.();

        const explicitDedupeWindow =
          typeof input.dedupeWindow === 'number' && Number.isFinite(input.dedupeWindow)
            ? Math.min(MAX_DEDUPE_WINDOW, Math.max(0, Math.floor(input.dedupeWindow)))
            : undefined;
        const fetchLimit =
          explicitDedupeWindow === 0
            ? limit + 1
            : Math.min(Math.max(limit * 4, limit + 1), 200);

        const rawResults = deps.store.searchMessages({
          query,
          scope,
          ...(resolvedConversationId !== undefined
            ? { conversationId: resolvedConversationId }
            : {}),
          includeArchived,
          ...(range.startTime !== undefined ? { startTime: range.startTime } : {}),
          ...(range.endTime !== undefined ? { endTime: range.endTime } : {}),
          ...(input.role !== undefined ? { role: input.role } : {}),
          statuses: SEARCHABLE_STATUSES,
          ...(currentTurnId !== undefined ? { excludeTurnId: currentTurnId } : {}),
          ...(input.beforeSeq !== undefined ? { beforeSeq: Math.floor(input.beforeSeq) } : {}),
          sort,
          allowRelaxedFallback: true,
          limit: fetchLimit,
        });

        const effectiveDedupeWindow =
          explicitDedupeWindow !== undefined
            ? explicitDedupeWindow
            : rawResults.length > limit
              ? DEFAULT_ADAPTIVE_DEDUPE_WINDOW
              : 0;

        const { kept, hasMore } = deduplicateMatches(rawResults, effectiveDedupeWindow, limit);
        const matchMode: MessageSearchMatchMode = kept[0]?.entry.matchMode ?? 'exact_all';

        const matches = kept.map(({ entry, nearbyMatches }) => {
          const timestampKst = formatKstTimestamp(entry.message.createdAt);
          return {
            conversationId: entry.conversationId,
            conversationKind: entry.conversationKind,
            ...(entry.conversationTitle !== undefined
              ? { conversationTitle: entry.conversationTitle }
              : {}),
            conversationArchived: entry.conversationArchived ?? false,
            ...(entry.conversationMemoryPolicy !== undefined
              ? { conversationMemoryPolicy: entry.conversationMemoryPolicy }
              : {}),
            seq: entry.message.seq,
            timestampKst,
            role: entry.message.role,
            ...(entry.message.origin !== undefined ? { origin: entry.message.origin } : {}),
            status: entry.message.status,
            snippet: entry.snippet,
            ...(nearbyMatches > 0 ? { nearbyMatches } : {}),
          };
        });

        const nextBeforeSeq =
          hasMore && sort === 'recent' && matches.length > 0
            ? matches.reduce((min, match) => Math.min(min, match.seq), matches[0]!.seq)
            : undefined;

        const titleMatches =
          input.beforeSeq !== undefined
            ? []
            : deps.store
                .listConversations({
                  includeArchived,
                  ...(scope !== 'all' ? { kind: scope } : {}),
                  titleQuery: query,
                  ...(range.startTime !== undefined ? { updatedAfter: range.startTime } : {}),
                  ...(range.endTime !== undefined ? { updatedBefore: range.endTime } : {}),
                  limit: DEFAULT_AUX_MATCH_LIMIT,
                })
                .filter((item) =>
                  resolvedConversationId !== undefined
                    ? item.id === resolvedConversationId
                    : true,
                )
                .map((item) => ({
                  conversationId: item.id,
                  conversationKind: item.kind,
                  ...(item.title !== undefined ? { conversationTitle: item.title } : {}),
                  archived: item.archivedAt !== undefined,
                  memoryPolicy: item.memoryPolicy,
                  messageCount: item.messageCount,
                  latestSeq: item.latestSeq,
                  lastActivityKst: formatKstTimestamp(item.lastMessageAt ?? item.updatedAt),
                }));

        const segmentMatches =
          input.beforeSeq !== undefined
            ? []
            : deps.store
                .searchSegments({
                  query,
                  ...(resolvedConversationId !== undefined
                    ? { conversationId: resolvedConversationId }
                    : {}),
                  ...(range.startTime !== undefined ? { startTime: range.startTime } : {}),
                  ...(range.endTime !== undefined ? { endTime: range.endTime } : {}),
                  allowRelaxedFallback: true,
                  limit: DEFAULT_AUX_MATCH_LIMIT,
                })
                .filter((entry) => {
                  if (scope !== 'all' && entry.conversationKind !== scope) return false;
                  if (!includeArchived && entry.conversationArchived) return false;
                  return true;
                })
                .map((entry) => ({
                  segmentId: entry.segment.id,
                  segmentIndex: entry.segment.segmentIndex,
                  conversationId: entry.segment.conversationId,
                  conversationKind: entry.conversationKind,
                  ...(entry.conversationTitle !== undefined
                    ? { conversationTitle: entry.conversationTitle }
                    : {}),
                  startSeq: entry.segment.startSeq,
                  ...(entry.segment.endSeq !== undefined ? { endSeq: entry.segment.endSeq } : {}),
                  startedAtKst: formatKstTimestamp(entry.segment.createdAt),
                  snippet: entry.snippet,
                  matchMode: entry.matchMode,
                }));

        const sections: string[] = [];

        if (matches.length > 0) {
          const header =
            matchMode === 'relaxed'
              ? '[Relaxed match: no single message matched every term; showing partial-term hits ranked by overlap]\n'
              : '';
          const lines = matches.map((match) => {
            const titlePart = match.conversationTitle
              ? `${match.conversationKind}: ${match.conversationTitle}`
              : match.conversationKind;
            const flags = [
              titlePart,
              match.conversationId,
              ...(match.conversationArchived ? ['archived'] : []),
              ...(match.origin && match.origin !== 'user' && match.origin !== 'assistant'
                ? [match.origin]
                : []),
            ].join(' | ');
            const nearbyPart =
              match.nearbyMatches !== undefined ? ` (+${match.nearbyMatches} nearby)` : '';
            return `[seq ${match.seq} | ${match.timestampKst}] (${flags}) ${match.role}: ${match.snippet}${nearbyPart}`;
          });
          sections.push(`${header}${lines.join('\n')}`);
        }

        if (titleMatches.length > 0) {
          const lines = titleMatches.map((item) => {
            const archivedTag = item.archived ? ' | archived' : '';
            return `- (${item.conversationKind}${archivedTag} | ${item.conversationId}) "${item.conversationTitle ?? '(untitled)'}" | active: ${item.lastActivityKst} | msgs: ${item.messageCount}, latestSeq: ${item.latestSeq}`;
          });
          sections.push(`[Matching Conversation Titles]\n${lines.join('\n')}`);
        }

        if (segmentMatches.length > 0) {
          const lines = segmentMatches.map((item) => {
            const seqRange =
              item.endSeq !== undefined
                ? `seq ${item.startSeq}-${item.endSeq}`
                : `seq ${item.startSeq}-current`;
            return `- [segment #${item.segmentIndex} | ${seqRange} | ${item.startedAtKst}] (${item.conversationKind} | ${item.conversationId}): ${item.snippet}`;
          });
          sections.push(`[Matching Segment Summaries]\n${lines.join('\n')}`);
        }

        if (nextBeforeSeq !== undefined) {
          sections.push(
            `[More matches available — pass beforeSeq: ${nextBeforeSeq} to load older results]`,
          );
        }

        const rawText =
          sections.length === 0 ? 'No matching messages found.' : sections.join('\n\n');

        const gated = gateToolOutput({
          text: rawText,
          skyHome: deps.skyHome,
          label: SEARCH_HISTORY_TOOL_NAME,
          ...(deps.maxOutputChars !== undefined ? { maxChars: deps.maxOutputChars } : {}),
        });

        return {
          content: [{ type: 'text', text: gated.text }],
          details: {
            query,
            count: matches.length,
            matchMode,
            hasMore,
            ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
            matches,
            ...(titleMatches.length > 0 ? { titleMatches } : {}),
            ...(segmentMatches.length > 0 ? { segmentMatches } : {}),
            ...(gated.spilled
              ? {
                  spilled: true,
                  originalChars: gated.originalChars,
                  ...(gated.spillPath !== undefined ? { spillPath: gated.spillPath } : {}),
                }
              : {}),
          },
        };
      },
    },
    {
      name: READ_HISTORY_WINDOW_TOOL_NAME,
      label: 'Read history window',
      description: [
        'Read messages from a conversation in one of three modes: around a specific seq (aroundSeq + before/after), across a KST date/time range (from/to), or by cursor/recency (beforeSeq/afterSeq/limit).',
        'Returns KST timestamps, roles, origin/status annotations, attachment metadata, and pagination cursors (up to 30 messages).',
      ].join(' '),
      inputSchema: READ_HISTORY_WINDOW_INPUT_SCHEMA,
      async execute(rawInput) {
        const input = rawInput as ReadHistoryWindowInput;
        const conversation = resolveConversation(deps.store, input.conversationId);
        if (!conversation) {
          return {
            content: [
              { type: 'text', text: `Conversation ${input.conversationId} does not exist.` },
            ],
            isError: true,
          };
        }

        const range = parseTimeRange(input.from, input.to);
        if (range.error) {
          return {
            content: [{ type: 'text', text: range.error }],
            isError: true,
          };
        }

        const full = input.full === true;
        const explicitMaxCharsPerMessage =
          typeof input.maxCharsPerMessage === 'number' &&
          Number.isFinite(input.maxCharsPerMessage)
            ? Math.min(
                MAX_CHARS_PER_MESSAGE,
                Math.max(MIN_CHARS_PER_MESSAGE, Math.floor(input.maxCharsPerMessage)),
              )
            : undefined;

        let messages: ChatMessageRecord[];
        let mode: 'around' | 'range';
        let aroundSeq: number | undefined;

        if (typeof input.aroundSeq === 'number' && Number.isFinite(input.aroundSeq)) {
          mode = 'around';
          aroundSeq = Math.floor(input.aroundSeq);
          const rawBefore =
            typeof input.before === 'number' && Number.isFinite(input.before)
              ? Math.floor(input.before)
              : DEFAULT_WINDOW_BEFORE;
          const rawAfter =
            typeof input.after === 'number' && Number.isFinite(input.after)
              ? Math.floor(input.after)
              : DEFAULT_WINDOW_AFTER;

          const maxAround = MAX_WINDOW_TOTAL - 1;
          const before = Math.min(maxAround, Math.max(0, rawBefore));
          const after = Math.min(maxAround - before, Math.max(0, rawAfter));

          messages = deps.store.getMessageWindow(conversation.id, aroundSeq, before, after);
        } else {
          mode = 'range';
          const requestedLimit =
            typeof input.limit === 'number' && Number.isFinite(input.limit)
              ? Math.floor(input.limit)
              : DEFAULT_RANGE_LIMIT;
          const limit = Math.min(MAX_WINDOW_TOTAL, Math.max(1, requestedLimit));
          const page = deps.store.listMessages(conversation.id, {
            ...(input.beforeSeq !== undefined ? { beforeSeq: Math.floor(input.beforeSeq) } : {}),
            ...(input.afterSeq !== undefined ? { afterSeq: Math.floor(input.afterSeq) } : {}),
            ...(range.startTime !== undefined ? { startTime: range.startTime } : {}),
            ...(range.endTime !== undefined ? { endTime: range.endTime } : {}),
            limit,
          });
          messages = page.messages;
        }

        const maxCharsPerMessage = full
          ? undefined
          : explicitMaxCharsPerMessage ??
            (messages.length > 1 ? DEFAULT_MAX_CHARS_PER_MESSAGE : undefined);

        const oldestSeq = messages[0]?.seq ?? null;
        const latestSeq = messages[messages.length - 1]?.seq ?? null;
        const hasMoreBefore =
          oldestSeq !== null
            ? deps.store.listMessages(conversation.id, {
                beforeSeq: oldestSeq,
                ...(mode === 'range' && range.startTime !== undefined
                  ? { startTime: range.startTime }
                  : {}),
                ...(mode === 'range' && range.endTime !== undefined
                  ? { endTime: range.endTime }
                  : {}),
                limit: 1,
              }).messages.length > 0
            : false;
        const hasMoreAfter =
          latestSeq !== null
            ? deps.store.listMessages(conversation.id, {
                afterSeq: latestSeq,
                ...(mode === 'range' && range.startTime !== undefined
                  ? { startTime: range.startTime }
                  : {}),
                ...(mode === 'range' && range.endTime !== undefined
                  ? { endTime: range.endTime }
                  : {}),
                limit: 1,
              }).messages.length > 0
            : false;

        const formattedMessages = messages.map((message) => {
          const timestampKst = formatKstTimestamp(message.createdAt);
          const attachments = deps.store.listAttachmentsForMessage(message.id);
          const originalLength = message.content.length;
          const truncated =
            maxCharsPerMessage !== undefined && originalLength > maxCharsPerMessage;
          const displayContent = truncated
            ? `${truncateText(message.content, maxCharsPerMessage)}\n[truncated ${originalLength - maxCharsPerMessage} of ${originalLength} chars — pass full: true to read complete message]`
            : message.content;

          return {
            seq: message.seq,
            id: message.id,
            role: message.role,
            ...(message.origin !== undefined ? { origin: message.origin } : {}),
            status: message.status,
            timestampKst,
            content: displayContent,
            ...(truncated ? { truncated: true, originalChars: originalLength } : {}),
            ...(attachments.length > 0
              ? {
                  attachments: attachments.map((att) => ({
                    id: att.id,
                    filename: att.filename,
                    mimeType: att.mimeType,
                    sizeBytes: att.sizeBytes,
                    storagePath: att.storagePath,
                  })),
                }
              : {}),
            rawAttachments: attachments,
            rawMessage: message,
          };
        });

        const headerParts = [
          conversation.title ? `${conversation.kind}: ${conversation.title}` : conversation.kind,
          conversation.id,
          `memory:${conversation.memoryPolicy}`,
          ...(conversation.archivedAt !== undefined ? ['archived'] : []),
        ];

        let rawText: string;
        if (formattedMessages.length === 0) {
          rawText =
            aroundSeq !== undefined
              ? `No messages found around seq ${aroundSeq} in conversation ${conversation.id}.`
              : `No messages found in conversation ${conversation.id} for the requested window.`;
        } else {
          const body = formattedMessages
            .map((entry) => {
              const annotations = formatMessageAnnotations(entry.rawMessage);
              const attachmentLine = formatAttachmentLine(entry.rawAttachments);
              return `[seq ${entry.seq} | ${entry.timestampKst}] ${entry.role}${annotations}:\n${entry.content}${attachmentLine}`;
            })
            .join('\n\n');

          const footerHints: string[] = [`seq ${oldestSeq}-${latestSeq}`];
          if (hasMoreBefore && oldestSeq !== null) {
            footerHints.push(`older available (beforeSeq: ${oldestSeq})`);
          }
          if (hasMoreAfter && latestSeq !== null) {
            footerHints.push(`newer available (afterSeq: ${latestSeq})`);
          }

          rawText = `[Conversation: ${headerParts.join(' | ')}]\n\n${body}\n\n[Window: ${footerHints.join(' | ')}]`;
        }

        const gated = gateToolOutput({
          text: rawText,
          skyHome: deps.skyHome,
          label: READ_HISTORY_WINDOW_TOOL_NAME,
          ...(deps.maxOutputChars !== undefined ? { maxChars: deps.maxOutputChars } : {}),
        });

        return {
          content: [{ type: 'text', text: gated.text }],
          details: {
            conversationId: conversation.id,
            conversationKind: conversation.kind,
            ...(conversation.title !== undefined ? { conversationTitle: conversation.title } : {}),
            conversationArchived: conversation.archivedAt !== undefined,
            conversationMemoryPolicy: conversation.memoryPolicy,
            mode,
            ...(aroundSeq !== undefined ? { aroundSeq } : {}),
            oldestSeq,
            latestSeq,
            hasMoreBefore,
            hasMoreAfter,
            count: formattedMessages.length,
            messages: formattedMessages.map(
              ({ rawAttachments: _rawAttachments, rawMessage: _rawMessage, ...rest }) => rest,
            ),
            ...(gated.spilled
              ? {
                  spilled: true,
                  originalChars: gated.originalChars,
                  ...(gated.spillPath !== undefined ? { spillPath: gated.spillPath } : {}),
                }
              : {}),
          },
        };
      },
    },
  ];
}
