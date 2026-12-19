import type { AgentConfig } from '../agents/types.js';
import type { AgentSessionFactory } from '../agents/backend/types.js';

export type ConversationSource = 'app' | 'slack_dm' | 'scheduled';

export type ChatMessageRole = 'user' | 'assistant' | 'system';

export type ChatMessageStatus = 'streaming' | 'completed' | 'interrupted' | 'failed';

export type ConversationLink = {
  provider: string;
  externalId: string;
};

export type ConversationRecord = {
  id: string;
  title?: string;
  source: ConversationSource;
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
  model?: string;
  link?: ConversationLink;
  createdAt?: number;
};

export type ConversationPatch = {
  title?: string | null;
  model?: string | null;
  archivedAt?: number | null;
  source?: ConversationSource;
};

export type ConversationListOptions = {
  includeArchived?: boolean;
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
  status?: ChatMessageStatus;
  content: string;
  externalId?: string;
  createdAt?: number;
  updatedAt?: number;
};

export type UpdateMessagePatch = {
  content?: string;
  status?: ChatMessageStatus;
  updatedAt?: number;
};

export type ListMessagesOptions = {
  afterSeq?: number;
  beforeSeq?: number;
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
  getMessageByCommandId(conversationId: string, commandId: string): ChatMessageRecord | undefined;
  listMessages(conversationId: string, options?: ListMessagesOptions): ListMessagesPage;
  latestSeq(): number;
  countMessages(conversationId: string): number;
  replaceImportedMessages(conversationId: string, messages: ImportedMessageInput[]): number;
  createAttachment(input: CreateAttachmentInput): ConversationAttachmentRecord;
  getAttachment(id: string): ConversationAttachmentRecord | undefined;
  listAttachmentsForConversation(conversationId: string): ConversationAttachmentRecord[];
  listAttachmentsForMessage(messageId: string): ConversationAttachmentRecord[];
  attachToMessage(attachmentIds: string[], messageId: string): void;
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
  | { kind: 'ok'; text: string; messages: string[]; handle: ConversationHandle }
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
