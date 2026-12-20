import type { AgentConfig } from '../agents/types.js';
import type { AgentBackend, AgentSessionFactory, AgentTurnUsage } from '../agents/backend/types.js';

export type ConversationSource = 'app' | 'slack_dm' | 'scheduled';

export type ConversationKind = 'main' | 'side';

export type MemoryPolicy = 'include' | 'exclude';

export type ChatMessageRole = 'user' | 'assistant' | 'system';

export type ChatMessageOrigin = 'user' | 'assistant' | 'proactive' | 'promoted' | 'system';

export type ChatMessageStatus = 'streaming' | 'completed' | 'interrupted' | 'failed';

export type ConversationSegmentStatus = 'active' | 'rolled_over' | 'closed';

export type MainPendingDeltaKind =
  | 'proactive_delivered'
  | 'side_chat_promoted'
  | 'task_completed'
  | 'memory_updated';

export type MessageSearchScope = 'all' | 'main' | 'side';

export type MessageSearchSort = 'recent' | 'relevance';

export type MessageSearchMatchMode = 'exact_all' | 'relaxed';

export type MessageSearchRoleFilter = 'all' | ChatMessageRole;

export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export type BackgroundTaskSummary = {
  id: string;
  title: string;
  status: BackgroundTaskStatus;
  sourceConversationId: string;
  startedAt: number;
  completedAt?: number;
  summary?: string;
  error?: string;
  spillPath?: string;
};

export type ConversationLink = {
  provider: string;
  externalId: string;
};

export type ConversationRecord = {
  id: string;
  title?: string;
  source: ConversationSource;
  kind: ConversationKind;
  memoryPolicy: MemoryPolicy;
  parentMessageId?: string;
  pinnedAt?: number;
  model?: string;
  archivedAt?: number;
  lastMessageAt?: number;
  lastReadSeq: number;
  links: ConversationLink[];
  createdAt: number;
  updatedAt: number;
};

export type CreateConversationOptions = {
  id?: string;
  title?: string;
  source?: ConversationSource;
  kind?: ConversationKind;
  memoryPolicy?: MemoryPolicy;
  parentMessageId?: string;
  pinnedAt?: number;
  model?: string;
  link?: ConversationLink;
  createdAt?: number;
};

export type ConversationPatch = {
  title?: string | null;
  model?: string | null;
  archivedAt?: number | null;
  source?: ConversationSource;
  memoryPolicy?: MemoryPolicy;
  pinnedAt?: number | null;
};

export type ConversationListOptions = {
  includeArchived?: boolean;
  kind?: ConversationKind;
  titleQuery?: string;
  updatedAfter?: number;
  updatedBefore?: number;
  limit?: number;
};

export type ConversationListItem = ConversationRecord & {
  lastMessagePreview?: string;
  lastMessageRole?: ChatMessageRole;
  messageCount: number;
  latestSeq: number;
  unreadCount: number;
};

export type ChatMessageRecord = {
  seq: number;
  id: string;
  conversationId: string;
  turnId?: string;
  commandId?: string;
  role: ChatMessageRole;
  origin?: ChatMessageOrigin;
  status: ChatMessageStatus;
  content: string;
  externalId?: string;
  createdAt: number;
  updatedAt: number;
};

export type AppendMessageInput = {
  id?: string;
  conversationId: string;
  turnId?: string;
  commandId?: string;
  role: ChatMessageRole;
  origin?: ChatMessageOrigin;
  status?: ChatMessageStatus;
  content: string;
  externalId?: string;
  createdAt?: number;
  updatedAt?: number;
};

export type ConversationSegmentRecord = {
  id: string;
  conversationId: string;
  segmentIndex: number;
  backend: string;
  sessionId: string;
  resumeRef?: string;
  model: string;
  status: ConversationSegmentStatus;
  startSeq: number;
  endSeq?: number;
  turnCount: number;
  lastInputTokens: number;
  lastCacheReadTokens: number;
  lastCacheWriteTokens: number;
  handoffSummary?: string;
  lastTurnAt?: number;
  createdAt: number;
  closedAt?: number;
};

export type CreateSegmentInput = {
  id?: string;
  conversationId: string;
  segmentIndex?: number;
  backend: string;
  sessionId: string;
  resumeRef?: string;
  model: string;
  status?: ConversationSegmentStatus;
  startSeq: number;
  turnCount?: number;
  lastInputTokens?: number;
  lastCacheReadTokens?: number;
  lastCacheWriteTokens?: number;
  handoffSummary?: string;
  lastTurnAt?: number;
  createdAt?: number;
};

export type UpdateSegmentPatch = {
  sessionId?: string;
  resumeRef?: string | null;
  model?: string;
  status?: ConversationSegmentStatus;
  endSeq?: number | null;
  turnCount?: number;
  lastInputTokens?: number;
  lastCacheReadTokens?: number;
  lastCacheWriteTokens?: number;
  handoffSummary?: string | null;
  lastTurnAt?: number | null;
  closedAt?: number | null;
};

export type CloseSegmentPatch = {
  status?: Extract<ConversationSegmentStatus, 'rolled_over' | 'closed'>;
  endSeq?: number;
  handoffSummary?: string;
  closedAt?: number;
};

export type MainPendingDeltaRecord = {
  id: string;
  kind: MainPendingDeltaKind;
  sourceId?: string;
  summary: string;
  createdAt: number;
  consumedSegmentId?: string;
  consumedAt?: number;
};

export type EnqueueMainDeltaInput = {
  id?: string;
  kind: MainPendingDeltaKind;
  sourceId?: string;
  summary: string;
  createdAt?: number;
};

export type MessageSearchOptions = {
  query: string;
  scope?: MessageSearchScope;
  conversationId?: string;
  includeArchived?: boolean;
  startTime?: number;
  endTime?: number;
  role?: MessageSearchRoleFilter;
  statuses?: ChatMessageStatus[];
  excludeTurnId?: string;
  beforeSeq?: number;
  sort?: MessageSearchSort;
  allowRelaxedFallback?: boolean;
  limit?: number;
};

export type MessageSearchResult = {
  message: ChatMessageRecord;
  conversationId: string;
  conversationKind: ConversationKind;
  conversationTitle?: string;
  conversationArchived?: boolean;
  conversationMemoryPolicy?: MemoryPolicy;
  matchMode?: MessageSearchMatchMode;
  snippet: string;
};

export type ListSegmentsOptions = {
  startTime?: number;
  endTime?: number;
  limit?: number;
};

export type SegmentSearchOptions = {
  query: string;
  conversationId?: string;
  startTime?: number;
  endTime?: number;
  allowRelaxedFallback?: boolean;
  limit?: number;
};

export type SegmentSearchResult = {
  segment: ConversationSegmentRecord;
  conversationKind: ConversationKind;
  conversationTitle?: string;
  conversationArchived?: boolean;
  matchMode: MessageSearchMatchMode;
  snippet: string;
};

export type ListMessagesForMemoryOptions = {
  afterSeq?: number;
  startTime?: number;
  endTime?: number;
  limit?: number;
};

export type MemoryMessageRecord = ChatMessageRecord & {
  conversationKind: ConversationKind;
  conversationTitle?: string;
};

export type UpdateMessagePatch = {
  content?: string;
  status?: ChatMessageStatus;
  updatedAt?: number;
};

export type ListMessagesOptions = {
  afterSeq?: number;
  beforeSeq?: number;
  startTime?: number;
  endTime?: number;
  limit?: number;
};

export type ListMessagesPage = {
  messages: ChatMessageRecord[];
  hasMore: boolean;
  oldestSeq: number | null;
  latestSeq: number | null;
};

export type ImportedMessageInput = {
  id?: string;
  role: ChatMessageRole;
  content: string;
  externalId?: string;
  createdAt: number;
};

export type ConversationAttachmentRecord = {
  id: string;
  conversationId: string;
  messageId?: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
  createdAt: number;
};

export type CreateAttachmentInput = {
  id?: string;
  conversationId: string;
  messageId?: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
  createdAt?: number;
};

export type ConversationHandle = {
  sessionId: string;
  sessionFile?: string;
};

export type PersistedSession = {
  sessionId: string;
  backend: string;
  model: string;
  agentName: string;
  resumeRef?: string;
  systemPrompt?: string;
};

export type ConversationSummary = PersistedSession & {
  conversationId: string;
  links: ConversationLink[];
  createdAt: number;
  updatedAt: number;
};

export interface ConversationStore {
  getHostId(): string;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  ensureMainConversation(): ConversationRecord;
  getMainConversation(): ConversationRecord;
  create(options?: CreateConversationOptions): ConversationRecord;
  get(id: string): ConversationRecord | undefined;
  listConversations(options?: ConversationListOptions): ConversationListItem[];
  updateConversation(id: string, patch: ConversationPatch): ConversationRecord;
  deleteConversation(id: string): boolean;
  markRead(id: string, seq: number): void;
  findByLink(link: ConversationLink): ConversationRecord | undefined;
  link(id: string, link: ConversationLink): void;
  setModel(id: string, model: string): void;
  getSession(id: string, backend: string): PersistedSession | undefined;
  putSession(id: string, session: PersistedSession): void;
  removeSession(id: string, backend: string): void;
  listSessions(backend: string): ConversationSummary[];
  appendMessage(input: AppendMessageInput): ChatMessageRecord;
  updateMessage(id: string, patch: UpdateMessagePatch): ChatMessageRecord | undefined;
  getMessageById(id: string): ChatMessageRecord | undefined;
  getMessageByCommandId(conversationId: string, commandId: string): ChatMessageRecord | undefined;
  listMessages(conversationId: string, options?: ListMessagesOptions): ListMessagesPage;
  getMessageWindow(
    conversationId: string,
    aroundSeq: number,
    before?: number,
    after?: number,
  ): ChatMessageRecord[];
  listMessagesForMemory(options?: ListMessagesForMemoryOptions): MemoryMessageRecord[];
  searchMessages(options: MessageSearchOptions): MessageSearchResult[];
  latestSeq(): number;
  countMessages(conversationId: string): number;
  replaceImportedMessages(conversationId: string, messages: ImportedMessageInput[]): number;
  createAttachment(input: CreateAttachmentInput): ConversationAttachmentRecord;
  getAttachment(id: string): ConversationAttachmentRecord | undefined;
  listAttachmentsForConversation(conversationId: string): ConversationAttachmentRecord[];
  listAttachmentsForMessage(messageId: string): ConversationAttachmentRecord[];
  attachToMessage(attachmentIds: string[], messageId: string): void;
  getActiveSegment(conversationId: string, backend?: string): ConversationSegmentRecord | undefined;
  listSegments(
    conversationId: string,
    limitOrOptions?: number | ListSegmentsOptions,
  ): ConversationSegmentRecord[];
  searchSegments(options: SegmentSearchOptions): SegmentSearchResult[];
  createSegment(input: CreateSegmentInput): ConversationSegmentRecord;
  updateSegment(id: string, patch: UpdateSegmentPatch): ConversationSegmentRecord | undefined;
  closeSegment(id: string, patch?: CloseSegmentPatch): ConversationSegmentRecord | undefined;
  enqueueMainDelta(input: EnqueueMainDeltaInput): MainPendingDeltaRecord;
  listUnconsumedMainDeltas(): MainPendingDeltaRecord[];
  consumeMainDeltas(ids: string[], segmentId: string): number;
  close(): void;
}

export type ConversationToolStartEvent = {
  toolCallId: string;
  toolName: string;
  summary?: string;
};

export type ConversationToolEndEvent = {
  toolCallId: string;
  toolName: string;
  isError?: boolean;
};

export type ConversationTurnResult =
  | {
      kind: 'ok';
      text: string;
      messages: string[];
      handle: ConversationHandle;
      usage?: AgentTurnUsage;
    }
  | { kind: 'interrupted' }
  | { kind: 'error'; error: Error };

export type ConversationTurnOptions = {
  onTextDelta?: (delta: string) => void | Promise<void>;
  onMessage?: (message: string) => void | Promise<void>;
  onFinal?: (text: string) => void | Promise<void>;
  onToolStart?: (event: ConversationToolStartEvent) => void | Promise<void>;
  onToolEnd?: (event: ConversationToolEndEvent) => void | Promise<void>;
};

export type ConversationManagerOptions = {
  defaultCwd: string;
  createSession?: AgentSessionFactory;
  store?: ConversationStore;
};

export type ConversationManager = {
  readonly backend?: AgentBackend;
  create(options?: CreateConversationOptions): string;
  get(id: string): ConversationRecord | undefined;
  find(link: ConversationLink): string | undefined;
  ensure(link: ConversationLink): string;
  link(id: string, link: ConversationLink): void;
  setModel(id: string, model: string): void;
  runTurn(
    id: string,
    agent: AgentConfig,
    text: string,
    options?: ConversationTurnOptions,
  ): Promise<ConversationTurnResult>;
  abort(id: string): Promise<boolean>;
  has(id: string, agent?: AgentConfig): boolean;
  getHandle(id: string, agent?: AgentConfig): ConversationHandle | undefined;
  activeWorkCount(): number;
  list(): Promise<ConversationSummary[]>;
  close(id: string): Promise<void>;
  purge(id: string): Promise<boolean>;
  closeAll(): Promise<void>;
};
