import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseTranscriptFile, type TranscriptEntry } from '../agents/dream/transcripts.js';
import { inspectPrivateDirectory, inspectPrivateFile, type SkyHome } from '../sky-home.js';
import {
  deriveTitleFromMessage,
  LEGACY_SLACK_PROVIDER,
  openConversationStore,
} from './store.js';
import type { ConversationStore, ImportedMessageInput } from './types.js';

const SLACK_API_BASE = 'https://slack.com/api';
const SLACK_USER_PREFIX_REGEX = /^(?:[^:\n]+?\(<@[A-Z0-9]+>\)|<@[A-Z0-9]+>)\s*:\s*/;
const SLACK_DM_EXTERNAL_ID_REGEX = /^D[^:]*:/;
const ALLOWED_SLACK_SUBTYPES = new Set(['bot_message', 'file_share', 'thread_broadcast']);

export type SlackDmImportOptions = {
  skyHome: SkyHome;
  token: string;
  fetchImpl?: typeof fetch;
  includeChannels?: boolean;
};

export type SlackDmImportResult = {
  channelsScanned: number;
  importedConversations: number;
  updatedConversations: number;
  importedMessages: number;
};

type SlackApiResponse = {
  ok?: boolean;
  error?: string;
  response_metadata?: {
    next_cursor?: string;
  };
};

type SlackAuthTestResponse = SlackApiResponse & {
  user_id?: string;
  bot_id?: string;
};

type SlackChannelSummary = {
  id: string;
};

type SlackConversationsListResponse = SlackApiResponse & {
  channels?: SlackChannelSummary[];
};

type SlackMessage = {
  ts?: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  reply_count?: number;
};

type SlackMessagesResponse = SlackApiResponse & {
  messages?: SlackMessage[];
};

export function stripSlackUserPrefix(text: string): string {
  return text.replace(SLACK_USER_PREFIX_REGEX, '');
}

export function backfillTranscriptsToMessageStore(
  skyHome: SkyHome,
  store: ConversationStore,
): number {
  let conversationDirs: string[];
  try {
    conversationDirs = readdirSync(skyHome.transcriptsDir).sort();
  } catch {
    return 0;
  }

  let totalImported = 0;

  for (const conversationId of conversationDirs) {
    const dirPath = path.join(skyHome.transcriptsDir, conversationId);
    if (!inspectPrivateDirectory(dirPath)) continue;

    const conversation = store.get(conversationId);
    if (!conversation) continue;
    if (store.countMessages(conversationId) > 0) continue;

    let files: string[];
    try {
      files = readdirSync(dirPath)
        .filter((file) => file.endsWith('.md'))
        .sort();
    } catch {
      continue;
    }

    const parsed: Array<{ entry: TranscriptEntry; order: number }> = [];
    let order = 0;
    for (const file of files) {
      const fullPath = path.join(dirPath, file);
      if (!inspectPrivateFile(fullPath)) continue;
      let contents: string;
      try {
        contents = readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      const sessionId = file.replace(/\.md$/, '');
      for (const entry of parseTranscriptFile(conversationId, sessionId, contents)) {
        parsed.push({ entry, order: order++ });
      }
    }

    parsed.sort(
      (a, b) =>
        a.entry.timestamp.getTime() - b.entry.timestamp.getTime() ||
        a.entry.sessionId.localeCompare(b.entry.sessionId) ||
        a.order - b.order,
    );

    const prepared: ImportedMessageInput[] = [];
    for (const { entry, order: entryOrder } of parsed) {
      const content = entry.role === 'user' ? stripSlackUserPrefix(entry.text) : entry.text;
      if (!content.trim()) continue;
      const previous = prepared[prepared.length - 1];
      if (
        entry.role === 'assistant' &&
        previous?.role === 'assistant' &&
        previous.content === content
      ) {
        continue;
      }
      prepared.push({
        role: entry.role,
        content,
        externalId: `transcript:${entry.sessionId}:${entryOrder}`,
        createdAt: entry.timestamp.getTime(),
      });
    }

    if (prepared.length === 0) continue;

    const isSlackDm = conversation.links.some(
      (link) =>
        link.provider === LEGACY_SLACK_PROVIDER && SLACK_DM_EXTERNAL_ID_REGEX.test(link.externalId),
    );
    if (isSlackDm && conversation.source !== 'slack_dm') {
      store.updateConversation(conversationId, { source: 'slack_dm' });
    }

    totalImported += store.replaceImportedMessages(conversationId, prepared);
  }

  return totalImported;
}

async function slackApiGet<T extends SlackApiResponse>(
  fetchImpl: typeof fetch,
  token: string,
  method: string,
  params: Record<string, string> = {},
): Promise<T> {
  const url = new URL(`${SLACK_API_BASE}/${method}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== '') {
      url.searchParams.set(key, value);
    }
  }

  const response = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    throw new Error(`Slack API ${method} failed with HTTP ${response.status}`);
  }

  const payload = (await response.json()) as T;
  if (!payload.ok) {
    throw new Error(`Slack API ${method} error: ${payload.error ?? 'unknown_error'}`);
  }

  return payload;
}

async function listSlackChannels(
  fetchImpl: typeof fetch,
  token: string,
  includeChannels: boolean,
): Promise<SlackChannelSummary[]> {
  const channels: SlackChannelSummary[] = [];
  const types = includeChannels ? 'im,public_channel,private_channel' : 'im';
  let cursor = '';

  while (true) {
    const response = await slackApiGet<SlackConversationsListResponse>(
      fetchImpl,
      token,
      'conversations.list',
      {
        types,
        limit: '200',
        ...(cursor ? { cursor } : {}),
      },
    );
    if (Array.isArray(response.channels)) {
      channels.push(...response.channels);
    }
    const nextCursor = response.response_metadata?.next_cursor?.trim() ?? '';
    if (!nextCursor) break;
    cursor = nextCursor;
  }

  return channels;
}

async function fetchChannelHistory(
  fetchImpl: typeof fetch,
  token: string,
  channelId: string,
): Promise<SlackMessage[]> {
  const messages: SlackMessage[] = [];
  let cursor = '';

  while (true) {
    const response = await slackApiGet<SlackMessagesResponse>(
      fetchImpl,
      token,
      'conversations.history',
      {
        channel: channelId,
        limit: '200',
        ...(cursor ? { cursor } : {}),
      },
    );
    if (Array.isArray(response.messages)) {
      messages.push(...response.messages);
    }
    const nextCursor = response.response_metadata?.next_cursor?.trim() ?? '';
    if (!nextCursor) break;
    cursor = nextCursor;
  }

  return messages;
}

async function fetchThreadReplies(
  fetchImpl: typeof fetch,
  token: string,
  channelId: string,
  threadTs: string,
): Promise<SlackMessage[]> {
  const messages: SlackMessage[] = [];
  let cursor = '';

  while (true) {
    const response = await slackApiGet<SlackMessagesResponse>(
      fetchImpl,
      token,
      'conversations.replies',
      {
        channel: channelId,
        ts: threadTs,
        limit: '200',
        ...(cursor ? { cursor } : {}),
      },
    );
    if (Array.isArray(response.messages)) {
      messages.push(...response.messages);
    }
    const nextCursor = response.response_metadata?.next_cursor?.trim() ?? '';
    if (!nextCursor) break;
    cursor = nextCursor;
  }

  return messages;
}

function isUsableSlackMessage(message: SlackMessage): message is SlackMessage & { ts: string } {
  if (typeof message.ts !== 'string' || message.ts.length === 0) return false;
  if (message.subtype !== undefined && !ALLOWED_SLACK_SUBTYPES.has(message.subtype)) {
    return false;
  }
  return typeof message.text === 'string' && message.text.trim().length > 0;
}

function slackTsToMs(ts: string): number {
  const parsed = Number.parseFloat(ts);
  return Number.isFinite(parsed) ? Math.round(parsed * 1000) : Date.now();
}

function isBotSlackMessage(
  message: SlackMessage,
  botUserId: string | undefined,
  botId: string | undefined,
): boolean {
  if (message.subtype === 'bot_message') return true;
  if (typeof message.bot_id === 'string' && message.bot_id.length > 0) return true;
  if (botId && message.bot_id === botId) return true;
  if (botUserId && message.user === botUserId) return true;
  return false;
}

export async function importSlackDmThreads(
  options: SlackDmImportOptions,
): Promise<SlackDmImportResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const token = options.token.trim();
  if (!token) {
    throw new Error('Slack bot token is required for import.');
  }

  const auth = await slackApiGet<SlackAuthTestResponse>(fetchImpl, token, 'auth.test');
  const botUserId = auth.user_id;
  const botId = auth.bot_id;

  const channels = await listSlackChannels(fetchImpl, token, options.includeChannels === true);
  const store = openConversationStore(options.skyHome);

  let importedConversations = 0;
  let updatedConversations = 0;
  let importedMessages = 0;

  try {
    for (const channel of channels) {
      const history = await fetchChannelHistory(fetchImpl, token, channel.id);
      const threads = new Map<string, Map<string, SlackMessage>>();

      for (const message of history) {
        if (typeof message.ts !== 'string' || message.ts.length === 0) continue;
        const rootTs =
          typeof message.thread_ts === 'string' && message.thread_ts.length > 0
            ? message.thread_ts
            : message.ts;

        let bucket = threads.get(rootTs);
        if (!bucket) {
          bucket = new Map<string, SlackMessage>();
          threads.set(rootTs, bucket);
        }
        bucket.set(message.ts, message);

        if ((message.reply_count ?? 0) > 0 || message.thread_ts === message.ts) {
          const replies = await fetchThreadReplies(fetchImpl, token, channel.id, rootTs);
          for (const reply of replies) {
            if (typeof reply.ts === 'string' && reply.ts.length > 0) {
              bucket.set(reply.ts, reply);
            }
          }
        }
      }

      const sortedRoots = [...threads.keys()].sort((a, b) => slackTsToMs(a) - slackTsToMs(b));

      for (const rootTs of sortedRoots) {
        const rawMessages = [...(threads.get(rootTs)?.values() ?? [])]
          .filter(isUsableSlackMessage)
          .sort((a, b) => slackTsToMs(a.ts) - slackTsToMs(b.ts) || a.ts.localeCompare(b.ts));

        if (rawMessages.length === 0) continue;

        const prepared: ImportedMessageInput[] = rawMessages.map((msg) => ({
          role: isBotSlackMessage(msg, botUserId, botId) ? 'assistant' : 'user',
          content: msg.text!.trim(),
          externalId: `slack:${channel.id}:${msg.ts}`,
          createdAt: slackTsToMs(msg.ts),
        }));

        const firstUser = prepared.find((item) => item.role === 'user');
        const derivedTitle = firstUser ? deriveTitleFromMessage(firstUser.content) : undefined;
        const externalId = `${channel.id}:${rootTs}`;
        const link = { provider: LEGACY_SLACK_PROVIDER, externalId };

        const existing = store.findByLink(link);
        if (existing) {
          const patch: { source: 'slack_dm'; title?: string } = { source: 'slack_dm' };
          if (!existing.title && derivedTitle) {
            patch.title = derivedTitle;
          }
          store.updateConversation(existing.id, patch);
          const added = store.replaceImportedMessages(existing.id, prepared);
          importedMessages += added;
          updatedConversations += 1;
        } else {
          const created = store.create({
            source: 'slack_dm',
            ...(derivedTitle ? { title: derivedTitle } : {}),
            link,
            createdAt: prepared[0]!.createdAt,
          });
          const added = store.replaceImportedMessages(created.id, prepared);
          importedMessages += added;
          importedConversations += 1;
        }
      }
    }
  } finally {
    store.close();
  }

  return {
    channelsScanned: channels.length,
    importedConversations,
    updatedConversations,
    importedMessages,
  };
}
