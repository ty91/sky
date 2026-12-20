import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentConfig } from '../agents/types.js';
import type { RuntimeController } from '../runtime/controller.js';
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  inspectPrivateFile,
  type SkyHome,
} from '../sky-home.js';
import { assembleAgentPrompt } from './context-envelope.js';
import {
  createHostEventBus,
  type HostEventBus,
  type QueuedMessageRecord,
  type ToolActivityStatus,
} from './events.js';
import {
  createSegmentSteward,
  type SegmentRolloverContext,
  type SegmentSteward,
} from './steward.js';
import { MainConversationProtectedError, UnknownConversationError } from './store.js';
import type {
  BackgroundTaskSummary,
  ChatMessageOrigin,
  ChatMessageRecord,
  ConversationAttachmentRecord,
  ConversationListItem,
  ConversationListOptions,
  ConversationManager,
  ConversationPatch,
  ConversationSegmentRecord,
  ConversationSource,
  ConversationStore,
  ConversationTurnResult,
  CreateConversationOptions,
  ListMessagesOptions,
  ListMessagesPage,
  MainPendingDeltaKind,
  MainPendingDeltaRecord,
  MessageSearchOptions,
  MessageSearchResult,
} from './types.js';

const SAFE_EXTENSION_REGEX = /^\.[a-zA-Z0-9]{1,10}$/;

export class RuntimeDrainingError extends Error {
  constructor() {
    super('Sky runtime is draining and cannot accept new turns.');
    this.name = 'RuntimeDrainingError';
  }
}

export type ActiveToolActivity = {
  toolCallId: string;
  toolName: string;
  status: ToolActivityStatus;
  summary?: string;
};

export type ActiveTurnState = {
  conversationId: string;
  turnId: string;
  assistantMessageId: string;
  text: string;
  startedAt: number;
  tools: ActiveToolActivity[];
};

export type MessageDispatchMode = 'queue' | 'steer';

export type SendMessageInput = {
  conversationId: string;
  text: string;
  commandId?: string;
  attachmentIds?: string[];
  mode?: MessageDispatchMode;
};

export type SendMessageResult =
  | {
      deduplicated: true;
      queued?: false;
      userMessage: ChatMessageRecord;
      turnId?: string;
    }
  | {
      deduplicated: true;
      queued: true;
      queuedMessage: QueuedMessageRecord;
    }
  | {
      deduplicated: false;
      queued: true;
      queuedMessage: QueuedMessageRecord;
    }
  | {
      deduplicated: false;
      queued?: false;
      userMessage: ChatMessageRecord;
      assistantMessageId: string;
      turnId: string;
      done: Promise<ConversationTurnResult>;
    };

export type UpdateQueuedMessageInput = {
  conversationId: string;
  queuedMessageId: string;
  text: string;
  attachmentIds?: string[];
};

export type PromoteQueuedMessageResult = {
  userMessage: ChatMessageRecord;
  assistantMessageId: string;
  turnId: string;
  done: Promise<ConversationTurnResult>;
};

export type RunProactiveTurnInput = {
  conversationId?: string;
  prompt: string;
  title?: string;
  source?: ConversationSource;
  origin?: ChatMessageOrigin;
  agent?: AgentConfig;
};

export type DeliverProactiveMessageInput = {
  conversationId?: string;
  text: string;
  deltaSummary?: string;
  deltaKind?: MainPendingDeltaKind;
  sourceId?: string;
};

export type BackgroundTaskControl = {
  listTasks(): BackgroundTaskSummary[];
  cancelTask(id: string): Promise<boolean>;
};

export type PromoteSideChatResult = {
  mainMessage: ChatMessageRecord;
  delta: MainPendingDeltaRecord;
};

export type RolloverMainSegmentResult = {
  closedSegment?: ConversationSegmentRecord;
};

export type RunProactiveTurnResult = {
  conversationId: string;
  turnId: string;
  assistantMessage?: ChatMessageRecord;
  result: ConversationTurnResult;
};

export type SaveAttachmentInput = {
  conversationId: string;
  filename: string;
  mimeType: string;
  data: Buffer;
  messageId?: string;
};

export type AgentConfigFactoryContext = {
  conversationId: string;
  turnId: string;
  getActiveTurnId: () => string | undefined;
  saveTurnAttachment: (input: {
    filename: string;
    mimeType: string;
    data: Buffer;
  }) => ConversationAttachmentRecord;
};

export type ConversationServiceOptions = {
  store: ConversationStore;
  conversationManager: ConversationManager;
  eventBus?: HostEventBus;
  runtimeController?: Pick<RuntimeController, 'lease'>;
  skyHome: SkyHome;
  agentConfigFactory: (context: AgentConfigFactoryContext) => AgentConfig;
  createTurnId?: () => string;
  workspace?: string;
  backendName?: string;
  now?: () => number;
  onBeforeSegmentRollover?: (context: SegmentRolloverContext) => Promise<string | undefined>;
  getTaskRunner?: () => BackgroundTaskControl | undefined;
};

export type ConversationService = {
  readonly eventBus: HostEventBus;
  readonly segmentSteward: SegmentSteward;
  getHostId(): string;
  latestSeq(): number;
  getMainConversation(): ConversationListItem;
  listSideChats(options?: Omit<ConversationListOptions, 'kind'>): ConversationListItem[];
  createSideChat(options?: Omit<CreateConversationOptions, 'kind'>): ConversationListItem;
  listConversations(options?: ConversationListOptions): ConversationListItem[];
  getConversation(id: string): ConversationListItem | undefined;
  createConversation(options?: CreateConversationOptions): ConversationListItem;
  updateConversation(id: string, patch: ConversationPatch): ConversationListItem;
  deleteConversation(id: string): Promise<boolean>;
  markRead(id: string, seq: number): void;
  listMessages(conversationId: string, options?: ListMessagesOptions): ListMessagesPage;
  searchMessages(options: MessageSearchOptions): MessageSearchResult[];
  promoteSideChatToMain(sideChatId: string, summaryOverride?: string): PromoteSideChatResult;
  getActiveSegment(conversationId: string): ConversationSegmentRecord | undefined;
  listSegments(conversationId: string, limit?: number): ConversationSegmentRecord[];
  rolloverMainSegment(reason?: string): Promise<RolloverMainSegmentResult>;
  getActiveTurn(conversationId: string): ActiveTurnState | undefined;
  listQueuedMessages(conversationId: string): QueuedMessageRecord[];
  sendMessage(input: SendMessageInput): SendMessageResult;
  updateQueuedMessage(input: UpdateQueuedMessageInput): QueuedMessageRecord | undefined;
  cancelQueuedMessage(conversationId: string, queuedMessageId: string): boolean;
  promoteQueuedMessage(
    conversationId: string,
    queuedMessageId: string,
  ): PromoteQueuedMessageResult | undefined;
  runProactiveTurn(input: RunProactiveTurnInput): Promise<RunProactiveTurnResult>;
  deliverProactiveMessage(input: DeliverProactiveMessageInput): ChatMessageRecord;
  listBackgroundTasks(): BackgroundTaskSummary[];
  cancelBackgroundTask(id: string): Promise<boolean>;
  abortTurn(conversationId: string): Promise<boolean>;
  saveAttachment(input: SaveAttachmentInput): ConversationAttachmentRecord;
  saveTurnAttachment(
    conversationId: string,
    input: { filename: string; mimeType: string; data: Buffer },
  ): ConversationAttachmentRecord;
  getAttachment(id: string): ConversationAttachmentRecord | undefined;
  listAttachmentsForConversation(conversationId: string): ConversationAttachmentRecord[];
  listAttachmentsForMessage(messageId: string): ConversationAttachmentRecord[];
  readAttachmentData(
    id: string,
  ): { attachment: ConversationAttachmentRecord; data: Buffer } | undefined;
  appendSystemMessage(
    conversationId: string,
    content: string,
    origin?: ChatMessageOrigin,
  ): ChatMessageRecord;
};

function buildSideChatPromotionSummary(
  title: string | undefined,
  messages: readonly ChatMessageRecord[],
): string {
  const recent = messages
    .filter((message) => message.content.trim().length > 0)
    .slice(-6)
    .map((message) => {
      const collapsed = message.content.replace(/\s+/g, ' ').trim();
      const snippet = collapsed.length > 160 ? `${collapsed.slice(0, 159)}…` : collapsed;
      const speaker =
        message.role === 'user' ? 'User' : message.role === 'assistant' ? 'Assistant' : 'System';
      return `- ${speaker}: ${snippet}`;
    });
  if (recent.length > 0) {
    return recent.join('\n');
  }
  return title?.trim() || 'Side chat';
}

function sanitizeExtension(filename: string): string {
  const ext = path.extname(path.basename(filename));
  return SAFE_EXTENSION_REGEX.test(ext) ? ext.toLowerCase() : '';
}

function isInsideDirectory(parentDir: string, filePath: string): boolean {
  const relative = path.relative(parentDir, filePath);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function createConversationService(
  options: ConversationServiceOptions,
): ConversationService {
  const { store, conversationManager, runtimeController, skyHome, agentConfigFactory } = options;
  const eventBus = options.eventBus ?? createHostEventBus();
  const createTurnId = options.createTurnId ?? randomUUID;
  const backendName = options.backendName ?? conversationManager.backend ?? 'default';
  const now = options.now ?? Date.now;
  const activeTurns = new Map<string, ActiveTurnState>();
  const queuedTurns = new Map<string, QueuedMessageRecord[]>();
  const pendingTurnAttachments = new Map<string, string[]>();

  const segmentSteward = createSegmentSteward({
    store,
    conversationManager,
    hasActiveTurn: (conversationId) => activeTurns.has(conversationId),
    publishConversationUpserted: (conversationId) => {
      publishConversationUpserted(conversationId);
    },
    backendName,
    now,
    ...(options.onBeforeSegmentRollover
      ? { summarizeSegment: options.onBeforeSegmentRollover }
      : {}),
  });

  function cloneQueuedMessages(conversationId: string): QueuedMessageRecord[] {
    const list = queuedTurns.get(conversationId);
    if (!list || list.length === 0) return [];
    return list.map((entry) => ({
      ...entry,
      attachmentIds: [...entry.attachmentIds],
    }));
  }

  function publishQueueUpdated(conversationId: string): void {
    eventBus.publish({
      type: 'queue_updated',
      conversationId,
      queuedMessages: cloneQueuedMessages(conversationId),
    });
  }

  function startMessageTurn(params: {
    conversationId: string;
    text: string;
    commandId?: string;
    attachmentIds?: string[];
  }): PromoteQueuedMessageResult {
    const lease = runtimeController?.lease('agent_turn');
    if (runtimeController && !lease) {
      throw new RuntimeDrainingError();
    }

    const turnId = createTurnId();
    const userMessage = store.appendMessage({
      conversationId: params.conversationId,
      turnId,
      ...(params.commandId !== undefined ? { commandId: params.commandId } : {}),
      role: 'user',
      origin: 'user',
      status: 'completed',
      content: params.text,
    });

    const resolvedAttachments: ConversationAttachmentRecord[] = [];
    if (params.attachmentIds && params.attachmentIds.length > 0) {
      store.attachToMessage(params.attachmentIds, userMessage.id);
      for (const attachmentId of params.attachmentIds) {
        const record = store.getAttachment(attachmentId);
        if (record && record.conversationId === params.conversationId) {
          resolvedAttachments.push(record);
        }
      }
    }

    eventBus.publish({
      type: 'message_created',
      conversationId: params.conversationId,
      message: userMessage,
    });
    publishConversationUpserted(params.conversationId);

    const assistantMessage = store.appendMessage({
      conversationId: params.conversationId,
      turnId,
      role: 'assistant',
      origin: 'assistant',
      status: 'streaming',
      content: '',
    });

    eventBus.publish({
      type: 'turn_started',
      conversationId: params.conversationId,
      turnId,
      assistantMessageId: assistantMessage.id,
    });
    eventBus.publish({
      type: 'message_created',
      conversationId: params.conversationId,
      message: assistantMessage,
    });

    const agent = agentConfigFactory({
      conversationId: params.conversationId,
      turnId,
      getActiveTurnId: () => activeTurns.get(params.conversationId)?.turnId,
      saveTurnAttachment: (file) => saveTurnAttachmentInternal(params.conversationId, file),
    });

    const done = executeTurnInBackground({
      conversationId: params.conversationId,
      turnId,
      assistantMessageId: assistantMessage.id,
      userMessageId: userMessage.id,
      userMessageSeq: userMessage.seq,
      userText: params.text,
      attachments: resolvedAttachments,
      agent,
      lease,
    });

    return {
      userMessage,
      assistantMessageId: assistantMessage.id,
      turnId,
      done,
    };
  }

  function drainNextQueuedTurn(conversationId: string): void {
    if (activeTurns.has(conversationId)) return;
    if (!store.get(conversationId)) {
      queuedTurns.delete(conversationId);
      return;
    }
    const queue = queuedTurns.get(conversationId);
    if (!queue || queue.length === 0) return;

    const next = queue.shift()!;
    if (queue.length === 0) {
      queuedTurns.delete(conversationId);
    }

    try {
      const started = startMessageTurn({
        conversationId,
        text: next.text,
        ...(next.commandId !== undefined ? { commandId: next.commandId } : {}),
        ...(next.attachmentIds.length > 0 ? { attachmentIds: next.attachmentIds } : {}),
      });
      publishQueueUpdated(conversationId);
      void started.done.catch(() => undefined);
    } catch {
      const current = queuedTurns.get(conversationId) ?? [];
      current.unshift(next);
      queuedTurns.set(conversationId, current);
      publishQueueUpdated(conversationId);
    }
  }

  function getListItem(id: string): ConversationListItem | undefined {
    if (!store.get(id)) return undefined;
    return store.listConversations({ includeArchived: true }).find((item) => item.id === id);
  }

  function publishConversationUpserted(id: string): ConversationListItem | undefined {
    const item = getListItem(id);
    if (item) {
      eventBus.publish({ type: 'conversation_upserted', conversation: item });
    }
    return item;
  }

  function saveAttachmentInternal(input: SaveAttachmentInput): ConversationAttachmentRecord {
    if (!store.get(input.conversationId)) {
      throw new UnknownConversationError(input.conversationId);
    }
    ensurePrivateDirectory(skyHome.attachmentsDir);
    const id = randomUUID();
    const cleanFilename = path.basename(input.filename) || 'attachment';
    const ext = sanitizeExtension(cleanFilename);
    const storagePath = path.join(skyHome.attachmentsDir, `${id}${ext}`);
    writeFileSync(storagePath, input.data, { mode: 0o600 });
    ensurePrivateFile(storagePath);

    return store.createAttachment({
      id,
      conversationId: input.conversationId,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      filename: cleanFilename,
      mimeType: input.mimeType,
      sizeBytes: input.data.length,
      storagePath,
    });
  }

  function saveTurnAttachmentInternal(
    conversationId: string,
    input: { filename: string; mimeType: string; data: Buffer },
  ): ConversationAttachmentRecord {
    const activeTurn = activeTurns.get(conversationId);
    const record = saveAttachmentInternal({
      conversationId,
      filename: input.filename,
      mimeType: input.mimeType,
      data: input.data,
      ...(activeTurn ? { messageId: activeTurn.assistantMessageId } : {}),
    });
    if (activeTurn) {
      const queued = pendingTurnAttachments.get(activeTurn.turnId) ?? [];
      queued.push(record.id);
      pendingTurnAttachments.set(activeTurn.turnId, queued);
    }
    return record;
  }

  function executeTurnInBackground(params: {
    conversationId: string;
    turnId: string;
    assistantMessageId: string;
    userMessageId?: string;
    userMessageSeq?: number;
    userText: string;
    attachments?: ConversationAttachmentRecord[];
    agent: AgentConfig;
    lease: ReturnType<NonNullable<typeof runtimeController>['lease']>;
  }): Promise<ConversationTurnResult> {
    const {
      conversationId,
      turnId,
      assistantMessageId,
      userMessageId,
      userMessageSeq,
      userText,
      attachments,
      agent,
      lease,
    } = params;

    const activeTurn: ActiveTurnState = {
      conversationId,
      turnId,
      assistantMessageId,
      text: '',
      startedAt: now(),
      tools: [],
    };
    activeTurns.set(conversationId, activeTurn);

    return (async (): Promise<ConversationTurnResult> => {
      let shouldDrainQueue = false;
      try {
        const conversation = store.get(conversationId);
        let activeSegment = store.getActiveSegment(conversationId, backendName);
        if (!activeSegment) {
          const startSeq =
            userMessageSeq ??
            store.listMessages(conversationId, { limit: 1 }).latestSeq ??
            0;
          activeSegment = store.createSegment({
            conversationId,
            backend: backendName,
            sessionId: '',
            model: agent.model ?? '',
            status: 'active',
            startSeq,
            createdAt: now(),
          });
        }

        const isFirstTurnInSegment = activeSegment.turnCount === 0;
        const pendingDeltas =
          conversation?.kind === 'main' ? store.listUnconsumedMainDeltas() : [];
        const excludeMessageIds = new Set<string>([assistantMessageId]);
        if (userMessageId) {
          excludeMessageIds.add(userMessageId);
        }
        const agentPrompt = conversation
          ? assembleAgentPrompt({
              conversation,
              userText,
              isFirstTurnInSegment,
              store,
              workspace: options.workspace,
              nowMs: now(),
              pendingDeltas,
              attachments,
              beforeSeq: userMessageSeq,
              excludeMessageIds,
            })
          : userText;

        const result = await conversationManager.runTurn(conversationId, agent, agentPrompt, {
          onTextDelta: (delta) => {
            activeTurn.text += delta;
            eventBus.publish({
              type: 'text_delta',
              conversationId,
              turnId,
              messageId: assistantMessageId,
              delta,
            });
          },
          onToolStart: (tool) => {
            activeTurn.tools.push({
              toolCallId: tool.toolCallId,
              toolName: tool.toolName,
              status: 'running',
              ...(tool.summary !== undefined ? { summary: tool.summary } : {}),
            });
            eventBus.publish({
              type: 'tool_activity',
              conversationId,
              turnId,
              toolCallId: tool.toolCallId,
              toolName: tool.toolName,
              status: 'running',
              ...(tool.summary !== undefined ? { summary: tool.summary } : {}),
            });
          },
          onToolEnd: (tool) => {
            const status: ToolActivityStatus = tool.isError ? 'error' : 'completed';
            const existing = activeTurn.tools.find((entry) => entry.toolCallId === tool.toolCallId);
            if (existing) {
              existing.status = status;
            } else {
              activeTurn.tools.push({
                toolCallId: tool.toolCallId,
                toolName: tool.toolName,
                status,
              });
            }
            eventBus.publish({
              type: 'tool_activity',
              conversationId,
              turnId,
              toolCallId: tool.toolCallId,
              toolName: tool.toolName,
              status,
            });
          },
        });

        const queuedAttachments = pendingTurnAttachments.get(turnId);
        if (queuedAttachments && queuedAttachments.length > 0) {
          store.attachToMessage(queuedAttachments, assistantMessageId);
        }

        if (result.kind === 'ok') {
          const finalContent = result.text || activeTurn.text;

          const updated = store.updateMessage(assistantMessageId, {
            content: finalContent,
            status: 'completed',
          });

          const currentSegment = store.getActiveSegment(conversationId, backendName) ?? activeSegment;
          const usage = result.usage;
          const totalInputTokens = usage
            ? (usage.inputTokens ?? 0) +
              (usage.cacheReadTokens ?? 0) +
              (usage.cacheWriteTokens ?? 0)
            : undefined;
          store.updateSegment(currentSegment.id, {
            sessionId: result.handle.sessionId,
            ...(result.handle.sessionFile !== undefined
              ? { resumeRef: result.handle.sessionFile }
              : {}),
            model: agent.model ?? currentSegment.model,
            turnCount: currentSegment.turnCount + 1,
            ...(updated ? { endSeq: updated.seq } : {}),
            lastTurnAt: now(),
            ...(usage
              ? {
                  lastInputTokens: totalInputTokens,
                  lastCacheReadTokens: usage.cacheReadTokens ?? 0,
                  lastCacheWriteTokens: usage.cacheWriteTokens ?? 0,
                }
              : {}),
          });
          if (pendingDeltas.length > 0) {
            store.consumeMainDeltas(
              pendingDeltas.map((delta) => delta.id),
              currentSegment.id,
            );
          }

          if (activeTurns.get(conversationId)?.turnId === turnId) {
            activeTurns.delete(conversationId);
            shouldDrainQueue = true;
          }
          if (updated) {
            eventBus.publish({ type: 'message_updated', conversationId, message: updated });
            eventBus.publish({ type: 'turn_completed', conversationId, turnId, message: updated });
          }
          publishConversationUpserted(conversationId);
          return result;
        }

        if (result.kind === 'interrupted') {
          const updated = store.updateMessage(assistantMessageId, {
            content: activeTurn.text,
            status: 'interrupted',
          });
          if (activeTurns.get(conversationId)?.turnId === turnId) {
            activeTurns.delete(conversationId);
          }
          if (updated) {
            eventBus.publish({ type: 'message_updated', conversationId, message: updated });
          }
          eventBus.publish({
            type: 'turn_interrupted',
            conversationId,
            turnId,
            messageId: assistantMessageId,
          });
          publishConversationUpserted(conversationId);
          return result;
        }

        const updated = store.updateMessage(assistantMessageId, {
          content: activeTurn.text,
          status: 'failed',
        });
        if (activeTurns.get(conversationId)?.turnId === turnId) {
          activeTurns.delete(conversationId);
        }
        if (updated) {
          eventBus.publish({ type: 'message_updated', conversationId, message: updated });
        }
        eventBus.publish({
          type: 'turn_failed',
          conversationId,
          turnId,
          messageId: assistantMessageId,
          error: result.error.message,
        });
        publishConversationUpserted(conversationId);
        return result;
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        const updated = store.updateMessage(assistantMessageId, {
          content: activeTurn.text,
          status: 'failed',
        });
        if (activeTurns.get(conversationId)?.turnId === turnId) {
          activeTurns.delete(conversationId);
        }
        if (updated) {
          eventBus.publish({ type: 'message_updated', conversationId, message: updated });
        }
        eventBus.publish({
          type: 'turn_failed',
          conversationId,
          turnId,
          messageId: assistantMessageId,
          error: err.message,
        });
        publishConversationUpserted(conversationId);
        return { kind: 'error', error: err };
      } finally {
        pendingTurnAttachments.delete(turnId);
        if (activeTurns.get(conversationId)?.turnId === turnId) {
          activeTurns.delete(conversationId);
        }
        lease?.release();
        if (shouldDrainQueue) {
          drainNextQueuedTurn(conversationId);
        }
      }
    })();
  }

  const service: ConversationService = {
    eventBus,
    segmentSteward,

    getHostId() {
      return store.getHostId();
    },

    latestSeq() {
      return store.latestSeq();
    },

    getMainConversation() {
      const main = store.ensureMainConversation();
      return getListItem(main.id)!;
    },

    listSideChats(listOptions) {
      return store.listConversations({ ...listOptions, kind: 'side' });
    },

    createSideChat(createOptions) {
      const created = store.create({ ...createOptions, kind: 'side' });
      return publishConversationUpserted(created.id)!;
    },

    listConversations(listOptions) {
      return store.listConversations(listOptions);
    },

    getConversation(id) {
      return getListItem(id);
    },

    createConversation(createOptions) {
      if (createOptions?.kind === 'main') {
        const main = store.ensureMainConversation();
        return publishConversationUpserted(main.id)!;
      }
      const created = store.create({ ...createOptions, kind: 'side' });
      return publishConversationUpserted(created.id)!;
    },

    updateConversation(id, patch) {
      store.updateConversation(id, patch);
      return publishConversationUpserted(id)!;
    },

    async deleteConversation(id) {
      if (store.get(id)?.kind === 'main') {
        throw new MainConversationProtectedError('delete');
      }
      await conversationManager.close(id);
      const attachments = store.listAttachmentsForConversation(id);
      const deleted = store.deleteConversation(id);
      if (deleted) {
        activeTurns.delete(id);
        queuedTurns.delete(id);
        for (const attachment of attachments) {
          if (isInsideDirectory(skyHome.attachmentsDir, attachment.storagePath)) {
            rmSync(attachment.storagePath, { force: true });
          }
        }
        eventBus.publish({ type: 'conversation_deleted', conversationId: id });
      }
      return deleted;
    },

    markRead(id, seq) {
      store.markRead(id, seq);
      publishConversationUpserted(id);
    },

    listMessages(conversationId, listOptions) {
      return store.listMessages(conversationId, listOptions);
    },

    searchMessages(searchOptions) {
      return store.searchMessages(searchOptions);
    },

    promoteSideChatToMain(sideChatId, summaryOverride) {
      const sideChat = store.get(sideChatId);
      if (!sideChat) {
        throw new UnknownConversationError(sideChatId);
      }
      if (sideChat.kind === 'main') {
        throw new Error('Cannot promote the main conversation to itself.');
      }
      const main = store.ensureMainConversation();
      const recent = store.listMessages(sideChatId, { limit: 12 }).messages;
      const trimmedOverride = summaryOverride?.trim();
      const summary = trimmedOverride || buildSideChatPromotionSummary(sideChat.title, recent);
      const label = sideChat.title ? `${sideChat.title} (${sideChat.id})` : sideChat.id;
      const content = `[Promoted from side chat: ${label}]\n\n${summary}`;

      const mainMessage = store.appendMessage({
        conversationId: main.id,
        role: 'assistant',
        origin: 'promoted',
        status: 'completed',
        content,
      });
      const delta = store.enqueueMainDelta({
        kind: 'side_chat_promoted',
        sourceId: sideChat.id,
        summary: `${label}: ${summary}`,
      });

      eventBus.publish({ type: 'message_created', conversationId: main.id, message: mainMessage });
      publishConversationUpserted(main.id);
      return { mainMessage, delta };
    },

    getActiveSegment(conversationId) {
      return (
        store.getActiveSegment(conversationId, backendName) ??
        store.getActiveSegment(conversationId)
      );
    },

    listSegments(conversationId, limit) {
      return store.listSegments(conversationId, limit);
    },

    async rolloverMainSegment(reason) {
      const result = await segmentSteward.rolloverMain(reason ?? 'manual');
      return result.closedSegment ? { closedSegment: result.closedSegment } : {};
    },

    getActiveTurn(conversationId) {
      const turn = activeTurns.get(conversationId);
      if (!turn) return undefined;
      return {
        ...turn,
        tools: turn.tools.map((tool) => ({ ...tool })),
      };
    },

    listQueuedMessages(conversationId) {
      return cloneQueuedMessages(conversationId);
    },

    sendMessage(input) {
      if (!store.get(input.conversationId)) {
        throw new UnknownConversationError(input.conversationId);
      }

      if (input.commandId !== undefined) {
        const existing = store.getMessageByCommandId(input.conversationId, input.commandId);
        if (existing) {
          return {
            deduplicated: true,
            queued: false,
            userMessage: existing,
            ...(existing.turnId !== undefined ? { turnId: existing.turnId } : {}),
          };
        }
        const existingQueued = queuedTurns
          .get(input.conversationId)
          ?.find((entry) => entry.commandId === input.commandId);
        if (existingQueued) {
          return {
            deduplicated: true,
            queued: true,
            queuedMessage: {
              ...existingQueued,
              attachmentIds: [...existingQueued.attachmentIds],
            },
          };
        }
      }

      if (activeTurns.has(input.conversationId) && input.mode !== 'steer') {
        const queuedMessage: QueuedMessageRecord = {
          id: randomUUID(),
          conversationId: input.conversationId,
          ...(input.commandId !== undefined ? { commandId: input.commandId } : {}),
          text: input.text,
          attachmentIds: [...(input.attachmentIds ?? [])],
          createdAt: Date.now(),
        };
        const queue = queuedTurns.get(input.conversationId) ?? [];
        queue.push(queuedMessage);
        queuedTurns.set(input.conversationId, queue);
        publishQueueUpdated(input.conversationId);
        return {
          deduplicated: false,
          queued: true,
          queuedMessage: {
            ...queuedMessage,
            attachmentIds: [...queuedMessage.attachmentIds],
          },
        };
      }

      const started = startMessageTurn({
        conversationId: input.conversationId,
        text: input.text,
        ...(input.commandId !== undefined ? { commandId: input.commandId } : {}),
        ...(input.attachmentIds !== undefined ? { attachmentIds: input.attachmentIds } : {}),
      });

      return {
        deduplicated: false,
        queued: false,
        ...started,
      };
    },

    updateQueuedMessage(input) {
      if (!store.get(input.conversationId)) {
        throw new UnknownConversationError(input.conversationId);
      }
      const queue = queuedTurns.get(input.conversationId);
      if (!queue) return undefined;
      const entry = queue.find((item) => item.id === input.queuedMessageId);
      if (!entry) return undefined;
      entry.text = input.text;
      if (input.attachmentIds !== undefined) {
        entry.attachmentIds = [...input.attachmentIds];
      }
      publishQueueUpdated(input.conversationId);
      return {
        ...entry,
        attachmentIds: [...entry.attachmentIds],
      };
    },

    cancelQueuedMessage(conversationId, queuedMessageId) {
      if (!store.get(conversationId)) {
        throw new UnknownConversationError(conversationId);
      }
      const queue = queuedTurns.get(conversationId);
      if (!queue) return false;
      const index = queue.findIndex((item) => item.id === queuedMessageId);
      if (index === -1) return false;
      queue.splice(index, 1);
      if (queue.length === 0) {
        queuedTurns.delete(conversationId);
      }
      publishQueueUpdated(conversationId);
      return true;
    },

    promoteQueuedMessage(conversationId, queuedMessageId) {
      if (!store.get(conversationId)) {
        throw new UnknownConversationError(conversationId);
      }
      const queue = queuedTurns.get(conversationId);
      if (!queue) return undefined;
      const index = queue.findIndex((item) => item.id === queuedMessageId);
      if (index === -1) return undefined;
      const [entry] = queue.splice(index, 1);
      if (queue.length === 0) {
        queuedTurns.delete(conversationId);
      }
      try {
        const started = startMessageTurn({
          conversationId,
          text: entry.text,
          ...(entry.commandId !== undefined ? { commandId: entry.commandId } : {}),
          ...(entry.attachmentIds.length > 0 ? { attachmentIds: entry.attachmentIds } : {}),
        });
        publishQueueUpdated(conversationId);
        return started;
      } catch (error) {
        const restored = queuedTurns.get(conversationId) ?? [];
        restored.splice(Math.min(index, restored.length), 0, entry);
        queuedTurns.set(conversationId, restored);
        publishQueueUpdated(conversationId);
        throw error;
      }
    },

    async runProactiveTurn(input) {
      let conversationId: string;
      if (input.conversationId) {
        const existing = store.get(input.conversationId);
        conversationId = existing
          ? existing.id
          : store.create({
              id: input.conversationId,
              source: input.source ?? 'scheduled',
              ...(input.title !== undefined ? { title: input.title } : {}),
            }).id;
      } else {
        conversationId = store.ensureMainConversation().id;
      }

      publishConversationUpserted(conversationId);

      const turnId = createTurnId();
      const lease = runtimeController?.lease('agent_turn');
      if (runtimeController && !lease) {
        return {
          conversationId,
          turnId,
          result: { kind: 'error', error: new RuntimeDrainingError() },
        };
      }

      const assistantMessage = store.appendMessage({
        conversationId,
        turnId,
        role: 'assistant',
        origin: input.origin ?? 'proactive',
        status: 'streaming',
        content: '',
      });

      eventBus.publish({
        type: 'turn_started',
        conversationId,
        turnId,
        assistantMessageId: assistantMessage.id,
      });
      eventBus.publish({
        type: 'message_created',
        conversationId,
        message: assistantMessage,
      });

      const agent =
        input.agent ??
        agentConfigFactory({
          conversationId,
          turnId,
          getActiveTurnId: () => activeTurns.get(conversationId)?.turnId,
          saveTurnAttachment: (file) => saveTurnAttachmentInternal(conversationId, file),
        });

      const result = await executeTurnInBackground({
        conversationId,
        turnId,
        assistantMessageId: assistantMessage.id,
        userMessageSeq: assistantMessage.seq,
        userText: input.prompt,
        agent,
        lease,
      });

      const latestMessages = store.listMessages(conversationId, { limit: 1 }).messages;
      const finalMessage = latestMessages.find((msg) => msg.id === assistantMessage.id);

      return {
        conversationId,
        turnId,
        ...(finalMessage ? { assistantMessage: finalMessage } : {}),
        result,
      };
    },

    deliverProactiveMessage(input) {
      let targetConversation = input.conversationId
        ? store.get(input.conversationId)
        : store.ensureMainConversation();
      if (!targetConversation) {
        throw new UnknownConversationError(input.conversationId!);
      }

      const message = store.appendMessage({
        conversationId: targetConversation.id,
        role: 'assistant',
        origin: 'proactive',
        status: 'completed',
        content: input.text,
      });

      if (targetConversation.kind === 'main' && input.deltaSummary) {
        store.enqueueMainDelta({
          kind: input.deltaKind ?? 'proactive_delivered',
          ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
          summary: input.deltaSummary,
        });
      }

      eventBus.publish({
        type: 'message_created',
        conversationId: targetConversation.id,
        message,
      });
      publishConversationUpserted(targetConversation.id);
      return message;
    },

    listBackgroundTasks() {
      return options.getTaskRunner?.()?.listTasks() ?? [];
    },

    async cancelBackgroundTask(id) {
      const runner = options.getTaskRunner?.();
      if (!runner) return false;
      return runner.cancelTask(id);
    },

    async abortTurn(conversationId) {
      return conversationManager.abort(conversationId);
    },

    saveAttachment(input) {
      return saveAttachmentInternal(input);
    },

    saveTurnAttachment(conversationId, input) {
      return saveTurnAttachmentInternal(conversationId, input);
    },

    getAttachment(id) {
      return store.getAttachment(id);
    },

    listAttachmentsForConversation(conversationId) {
      return store.listAttachmentsForConversation(conversationId);
    },

    listAttachmentsForMessage(messageId) {
      return store.listAttachmentsForMessage(messageId);
    },

    readAttachmentData(id) {
      const attachment = store.getAttachment(id);
      if (!attachment) return undefined;
      if (!inspectPrivateFile(attachment.storagePath)) {
        return undefined;
      }
      return {
        attachment,
        data: readFileSync(attachment.storagePath),
      };
    },

    appendSystemMessage(conversationId, content, origin = 'system') {
      const message = store.appendMessage({
        conversationId,
        role: 'system',
        origin,
        status: 'completed',
        content,
      });
      eventBus.publish({ type: 'message_created', conversationId, message });
      publishConversationUpserted(conversationId);
      return message;
    },
  };

  return service;
}
