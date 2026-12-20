import { z } from 'zod';
import { formatKstTimestamp } from '../../conversation/context-envelope.js';
import type { ConversationStore, MessageSearchScope } from '../../conversation/types.js';
import type { SkyHome } from '../../sky-home.js';
import type { AgentToolSpec } from '../backend/types.js';
import { gateToolOutput } from './output-gate.js';

export const SEARCH_HISTORY_TOOL_NAME = 'search_history';
export const READ_HISTORY_WINDOW_TOOL_NAME = 'read_history_window';

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_WINDOW_BEFORE = 5;
const DEFAULT_WINDOW_AFTER = 5;
const MAX_WINDOW_TOTAL = 30;

export type HistoryToolDependencies = {
  store: ConversationStore;
  skyHome?: SkyHome;
  maxOutputChars?: number;
};

type SearchHistoryInput = {
  query: string;
  scope?: MessageSearchScope;
  conversationId?: string;
  limit?: number;
};

type ReadHistoryWindowInput = {
  conversationId: string;
  aroundSeq: number;
  before?: number;
  after?: number;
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
    .describe('Optional conversation ID to restrict results to a single conversation.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SEARCH_LIMIT)
    .optional()
    .describe('Maximum number of matching messages to return (1-50, default 10).'),
};

const READ_HISTORY_WINDOW_INPUT_SCHEMA = {
  conversationId: z.string().min(1).describe('Conversation ID to read messages from.'),
  aroundSeq: z
    .number()
    .int()
    .min(1)
    .describe('Target message sequence number to center the context window around.'),
  before: z
    .number()
    .int()
    .min(0)
    .max(MAX_WINDOW_TOTAL - 1)
    .optional()
    .describe('Number of messages to include before aroundSeq (default 5).'),
  after: z
    .number()
    .int()
    .min(0)
    .max(MAX_WINDOW_TOTAL - 1)
    .optional()
    .describe('Number of messages to include after aroundSeq (default 5).'),
};

export function createHistoryToolSpecs(deps: HistoryToolDependencies): AgentToolSpec[] {
  return [
    {
      name: SEARCH_HISTORY_TOOL_NAME,
      label: 'Search history',
      description: [
        'Search past conversation messages across Main and Side Chats.',
        'Returns matching snippets with conversation ID, kind, title, sequence number, KST timestamp, and role.',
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

        const requestedLimit =
          typeof input.limit === 'number' && Number.isFinite(input.limit)
            ? Math.floor(input.limit)
            : DEFAULT_SEARCH_LIMIT;
        const limit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, requestedLimit));

        const results = deps.store.searchMessages({
          query,
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
          limit,
        });

        const matches = results.map((entry) => {
          const timestampKst = formatKstTimestamp(entry.message.createdAt);
          return {
            conversationId: entry.conversationId,
            conversationKind: entry.conversationKind,
            ...(entry.conversationTitle !== undefined
              ? { conversationTitle: entry.conversationTitle }
              : {}),
            seq: entry.message.seq,
            timestampKst,
            role: entry.message.role,
            snippet: entry.snippet,
          };
        });

        const rawText =
          matches.length === 0
            ? 'No matching messages found.'
            : matches
                .map((match) => {
                  const titlePart = match.conversationTitle
                    ? `${match.conversationKind}: ${match.conversationTitle}`
                    : match.conversationKind;
                  return `[seq ${match.seq} | ${match.timestampKst}] (${titlePart} | ${match.conversationId}) ${match.role}: ${match.snippet}`;
                })
                .join('\n');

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
            matches,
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
        'Read a slice of messages around a specific sequence number in a conversation.',
        'Useful after search_history to inspect surrounding context (up to 30 messages total).',
      ].join(' '),
      inputSchema: READ_HISTORY_WINDOW_INPUT_SCHEMA,
      async execute(rawInput) {
        const input = rawInput as ReadHistoryWindowInput;
        const conversation = deps.store.get(input.conversationId);
        if (!conversation) {
          return {
            content: [
              { type: 'text', text: `Conversation ${input.conversationId} does not exist.` },
            ],
            isError: true,
          };
        }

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

        const messages = deps.store.getMessageWindow(
          conversation.id,
          Math.floor(input.aroundSeq),
          before,
          after,
        );

        const formattedMessages = messages.map((message) => {
          const timestampKst = formatKstTimestamp(message.createdAt);
          return {
            seq: message.seq,
            id: message.id,
            role: message.role,
            timestampKst,
            content: message.content,
          };
        });

        const rawText =
          formattedMessages.length === 0
            ? `No messages found around seq ${input.aroundSeq} in conversation ${conversation.id}.`
            : formattedMessages
                .map(
                  (message) =>
                    `[seq ${message.seq} | ${message.timestampKst}] ${message.role}:\n${message.content}`,
                )
                .join('\n\n');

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
            aroundSeq: Math.floor(input.aroundSeq),
            count: formattedMessages.length,
            messages: formattedMessages,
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
