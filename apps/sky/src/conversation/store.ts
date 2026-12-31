import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  createSkyHome,
  prepareSqliteDatabase,
  secureSqliteFiles,
  type SkyHome,
} from '../sky-home.js';
import type {
  AppendMessageInput,
  ChatMessageOrigin,
  ChatMessageRecord,
  ChatMessageRole,
  ChatMessageStatus,
  CloseSegmentPatch,
  ConversationAttachmentRecord,
  ConversationKind,
  ConversationLink,
  ConversationListItem,
  ConversationListOptions,
  ConversationPatch,
  ConversationRecord,
  ConversationSegmentRecord,
  ConversationSegmentStatus,
  ConversationSource,
  ConversationStore,
  ConversationSummary,
  CreateAttachmentInput,
  CreateConversationOptions,
  CreateSegmentInput,
  EnqueueMainDeltaInput,
  ImportedMessageInput,
  ListMessagesForMemoryOptions,
  ListMessagesOptions,
  ListMessagesPage,
  ListSegmentsOptions,
  MainPendingDeltaKind,
  MainPendingDeltaRecord,
  MemoryMessageRecord,
  MemoryPolicy,
  MessageSearchMatchMode,
  MessageSearchOptions,
  MessageSearchResult,
  PersistedSession,
  SegmentSearchOptions,
  SegmentSearchResult,
  UpdateMessagePatch,
  UpdateSegmentPatch,
} from './types.js';

const CONVERSATION_SCHEMA_VERSION = '8';
export const LEGACY_SLACK_PROVIDER = 'slack';
const LEGACY_SLACK_THREAD_KEY = /^[A-Z0-9]+:\d+\.\d+$/;
const MAIN_CONVERSATION_DEFAULT_TITLE = 'Sky';
const DEFAULT_SEARCH_LIMIT = 50;

export class ConversationLinkConflictError extends Error {
  constructor(link: ConversationLink) {
    super(`Conversation link ${link.provider}:${link.externalId} conflicts with an existing link.`);
    this.name = 'ConversationLinkConflictError';
  }
}

export class UnknownConversationError extends Error {
  constructor(id: string) {
    super(`Conversation ${id} does not exist.`);
    this.name = 'UnknownConversationError';
  }
}

export class MainConversationProtectedError extends Error {
  constructor(action: 'delete' | 'archive') {
    super(`Cannot ${action} the main conversation.`);
    this.name = 'MainConversationProtectedError';
  }
}

export function newConversationId(): string {
  return randomUUID();
}

export function deriveTitleFromMessage(text: string): string | undefined {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > 80 ? collapsed.slice(0, 80) : collapsed;
}

function messagePreview(text: string | null): string | undefined {
  if (!text) return undefined;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > 160 ? `${collapsed.slice(0, 159)}…` : collapsed;
}

function normalizeSource(value: string | null | undefined): ConversationSource {
  if (value === 'slack_dm' || value === 'scheduled') {
    return value;
  }
  return 'app';
}

function normalizeKind(value: string | null | undefined): ConversationKind {
  return value === 'main' ? 'main' : 'side';
}

function normalizeMemoryPolicy(
  value: string | null | undefined,
  kind: ConversationKind,
): MemoryPolicy {
  if (value === 'include' || value === 'exclude') {
    return value;
  }
  return kind === 'main' ? 'include' : 'exclude';
}

function normalizeOrigin(value: string | null | undefined): ChatMessageOrigin | undefined {
  if (
    value === 'user' ||
    value === 'assistant' ||
    value === 'proactive' ||
    value === 'promoted' ||
    value === 'system'
  ) {
    return value;
  }
  return undefined;
}

function parseSearchTerms(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter((term) => term.length > 0);
}

function splitTermsByFtsEligibility(terms: string[]): {
  longTerms: string[];
  shortTerms: string[];
} {
  const longTerms: string[] = [];
  const shortTerms: string[] = [];
  for (const term of terms) {
    if ([...term].length >= 3) {
      longTerms.push(term);
    } else {
      shortTerms.push(term);
    }
  }
  return { longTerms, shortTerms };
}

function buildFtsMatchQuery(terms: string[], operator: 'AND' | 'OR' = 'AND'): string {
  const separator = operator === 'OR' ? ' OR ' : ' ';
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(separator);
}

function normalizeListSegmentsOptions(
  limitOrOptions?: number | ListSegmentsOptions,
): ListSegmentsOptions {
  if (typeof limitOrOptions === 'number') {
    return { limit: limitOrOptions };
  }
  return limitOrOptions ?? {};
}

function countSubstringOccurrences(text: string, term: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = text.indexOf(term, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + term.length;
  }
  return count;
}

function segmentOverlapsRange(
  segment: { createdAt: number; lastTurnAt?: number; closedAt?: number },
  startTime?: number,
  endTime?: number,
): boolean {
  const segmentEnd = segment.closedAt ?? segment.lastTurnAt ?? segment.createdAt;
  if (startTime !== undefined && segmentEnd < startTime) return false;
  if (endTime !== undefined && segment.createdAt > endTime) return false;
  return true;
}

function buildSnippet(content: string, terms: string[]): string {
  const collapsed = content.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= 160) return collapsed;

  const lower = collapsed.toLowerCase();
  let matchIndex = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
      matchIndex = idx;
    }
  }

  if (matchIndex === -1) {
    return `${collapsed.slice(0, 159)}…`;
  }

  const start = Math.max(0, matchIndex - 50);
  const end = Math.min(collapsed.length, start + 150);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < collapsed.length ? '…' : '';
  return `${prefix}${collapsed.slice(start, end)}${suffix}`;
}

type ConversationRow = {
  id: string;
  title: string | null;
  source: string;
  kind: string;
  memory_policy: string;
  parent_message_id: string | null;
  pinned_at: number | null;
  model: string | null;
  archived_at: number | null;
  last_message_at: number | null;
  last_read_seq: number;
  created_at: number;
  updated_at: number;
};

type ConversationListRow = ConversationRow & {
  message_count: number;
  latest_seq: number;
  unread_count: number;
  last_message_content: string | null;
  last_message_role: string | null;
};

type LinkRow = {
  conversation_id: string;
  provider: string;
  external_id: string;
};

type SessionRow = {
  conversation_id: string;
  session_id: string;
  backend: string;
  resume_ref: string | null;
  model: string;
  agent_name: string;
  system_prompt: string | null;
  created_at: number;
  updated_at: number;
};

type MessageRow = {
  seq: number;
  id: string;
  conversation_id: string;
  turn_id: string | null;
  command_id: string | null;
  role: string;
  origin: string | null;
  status: string;
  content: string;
  external_id: string | null;
  created_at: number;
  updated_at: number;
};

type SearchMessageRow = MessageRow & {
  conversation_kind: string;
  conversation_title: string | null;
  conversation_archived_at?: number | null;
  conversation_memory_policy?: string | null;
};

type SearchSegmentRow = SegmentRow & {
  conversation_kind: string;
  conversation_title: string | null;
  conversation_archived_at: number | null;
};

type SegmentRow = {
  id: string;
  conversation_id: string;
  segment_index: number;
  backend: string;
  session_id: string;
  resume_ref: string | null;
  model: string;
  status: string;
  start_seq: number;
  end_seq: number | null;
  turn_count: number;
  last_input_tokens: number;
  last_cache_read_tokens: number;
  last_cache_write_tokens: number;
  handoff_summary: string | null;
  last_turn_at: number | null;
  created_at: number;
  closed_at: number | null;
};

type MainPendingDeltaRow = {
  id: string;
  kind: string;
  source_id: string | null;
  summary: string;
  created_at: number;
  consumed_segment_id: string | null;
  consumed_at: number | null;
};

type AttachmentRow = {
  id: string;
  conversation_id: string;
  message_id: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_path: string;
  created_at: number;
};

type LegacyConversationRow = {
  key: string;
  session_id: string;
  backend: string;
  resume_ref: string | null;
  model: string;
  agent_name: string;
  system_prompt: string | null;
  created_at: number;
  updated_at: number;
};

type LegacyThreadModelRow = {
  key: string;
  model: string;
  created_at: number;
  updated_at: number;
};

function createLegacyConversationsTable(db: DatabaseSync, tableName: string): void {
  db.exec(`
    CREATE TABLE ${tableName} (
      key           TEXT NOT NULL,
      session_id    TEXT NOT NULL,
      backend       TEXT NOT NULL,
      resume_ref    TEXT,
      model         TEXT NOT NULL,
      agent_name    TEXT NOT NULL,
      system_prompt TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      PRIMARY KEY (key, backend)
    )
  `);
}

function createConversationTablesV5(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE conversations (
      id         TEXT PRIMARY KEY,
      model      TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE conversation_links (
      provider        TEXT NOT NULL,
      external_id     TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      created_at      INTEGER NOT NULL,
      PRIMARY KEY (provider, external_id),
      UNIQUE (conversation_id, provider)
    );
    CREATE TABLE conversation_sessions (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      backend         TEXT NOT NULL,
      session_id      TEXT NOT NULL,
      resume_ref      TEXT,
      model           TEXT NOT NULL,
      agent_name      TEXT NOT NULL,
      system_prompt   TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, backend)
    );
  `);
}

function createV6AuxiliaryTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS host_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversation_messages (
      seq             INTEGER PRIMARY KEY AUTOINCREMENT,
      id              TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      turn_id         TEXT,
      command_id      TEXT,
      role            TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      status          TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('streaming', 'completed', 'interrupted', 'failed')),
      content         TEXT NOT NULL,
      external_id     TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_conv_seq
      ON conversation_messages (conversation_id, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_messages_conv_command
      ON conversation_messages (conversation_id, command_id)
      WHERE command_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_messages_conv_external
      ON conversation_messages (conversation_id, external_id)
      WHERE external_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS conversation_attachments (
      id              TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      message_id      TEXT REFERENCES conversation_messages (id) ON DELETE SET NULL,
      filename        TEXT NOT NULL,
      mime_type       TEXT NOT NULL,
      size_bytes      INTEGER NOT NULL,
      storage_path    TEXT NOT NULL,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_attachments_conv_created
      ON conversation_attachments (conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_conversation_attachments_message
      ON conversation_attachments (message_id);
  `);
}

function createV7AuxiliaryTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_segments (
      id                      TEXT PRIMARY KEY,
      conversation_id         TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      segment_index           INTEGER NOT NULL,
      backend                 TEXT NOT NULL,
      session_id              TEXT NOT NULL,
      resume_ref              TEXT,
      model                   TEXT NOT NULL,
      status                  TEXT NOT NULL CHECK (status IN ('active', 'rolled_over', 'closed')),
      start_seq               INTEGER NOT NULL DEFAULT 0,
      end_seq                 INTEGER,
      turn_count              INTEGER NOT NULL DEFAULT 0,
      last_input_tokens       INTEGER NOT NULL DEFAULT 0,
      last_cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
      last_cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      handoff_summary         TEXT,
      last_turn_at            INTEGER,
      created_at              INTEGER NOT NULL,
      closed_at               INTEGER,
      UNIQUE (conversation_id, segment_index)
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_segments_conv_status
      ON conversation_segments (conversation_id, status);
    CREATE TABLE IF NOT EXISTS main_pending_deltas (
      id                  TEXT PRIMARY KEY,
      kind                TEXT NOT NULL CHECK (kind IN ('proactive_delivered', 'side_chat_promoted', 'task_completed', 'memory_updated')),
      source_id           TEXT,
      summary             TEXT NOT NULL,
      created_at          INTEGER NOT NULL,
      consumed_segment_id TEXT,
      consumed_at         INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_main_pending_deltas_consumed_created
      ON main_pending_deltas (consumed_segment_id, created_at);
    CREATE VIRTUAL TABLE IF NOT EXISTS conversation_messages_fts USING fts5(
      content,
      content='conversation_messages',
      content_rowid='seq',
      tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS conversation_messages_ai AFTER INSERT ON conversation_messages BEGIN
      INSERT INTO conversation_messages_fts(rowid, content) VALUES (new.seq, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS conversation_messages_ad AFTER DELETE ON conversation_messages BEGIN
      INSERT INTO conversation_messages_fts(conversation_messages_fts, rowid, content) VALUES ('delete', old.seq, old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS conversation_messages_au AFTER UPDATE OF content ON conversation_messages BEGIN
      INSERT INTO conversation_messages_fts(conversation_messages_fts, rowid, content) VALUES ('delete', old.seq, old.content);
      INSERT INTO conversation_messages_fts(rowid, content) VALUES (new.seq, new.content);
    END;
  `);
}

function createConversationTablesV7(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE conversations (
      id                TEXT PRIMARY KEY,
      title             TEXT,
      source            TEXT NOT NULL DEFAULT 'app',
      kind              TEXT NOT NULL DEFAULT 'side' CHECK (kind IN ('main', 'side')),
      memory_policy     TEXT NOT NULL DEFAULT 'exclude' CHECK (memory_policy IN ('include', 'exclude')),
      parent_message_id TEXT REFERENCES conversation_messages (id) ON DELETE SET NULL,
      pinned_at         INTEGER,
      model             TEXT,
      archived_at       INTEGER,
      last_message_at   INTEGER,
      last_read_seq     INTEGER NOT NULL DEFAULT 0,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_singleton_main
      ON conversations (kind) WHERE kind = 'main';
    CREATE TABLE conversation_links (
      provider        TEXT NOT NULL,
      external_id     TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      created_at      INTEGER NOT NULL,
      PRIMARY KEY (provider, external_id),
      UNIQUE (conversation_id, provider)
    );
    CREATE TABLE conversation_sessions (
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      backend         TEXT NOT NULL,
      session_id      TEXT NOT NULL,
      resume_ref      TEXT,
      model           TEXT NOT NULL,
      agent_name      TEXT NOT NULL,
      system_prompt   TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, backend)
    );
    CREATE TABLE host_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE conversation_messages (
      seq             INTEGER PRIMARY KEY AUTOINCREMENT,
      id              TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      turn_id         TEXT,
      command_id      TEXT,
      role            TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      origin          TEXT,
      status          TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('streaming', 'completed', 'interrupted', 'failed')),
      content         TEXT NOT NULL,
      external_id     TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX idx_conversation_messages_conv_seq
      ON conversation_messages (conversation_id, seq);
    CREATE UNIQUE INDEX idx_conversation_messages_conv_command
      ON conversation_messages (conversation_id, command_id)
      WHERE command_id IS NOT NULL;
    CREATE UNIQUE INDEX idx_conversation_messages_conv_external
      ON conversation_messages (conversation_id, external_id)
      WHERE external_id IS NOT NULL;
    CREATE TABLE conversation_attachments (
      id              TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      message_id      TEXT REFERENCES conversation_messages (id) ON DELETE SET NULL,
      filename        TEXT NOT NULL,
      mime_type       TEXT NOT NULL,
      size_bytes      INTEGER NOT NULL,
      storage_path    TEXT NOT NULL,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX idx_conversation_attachments_conv_created
      ON conversation_attachments (conversation_id, created_at);
    CREATE INDEX idx_conversation_attachments_message
      ON conversation_attachments (message_id);
  `);
  createV7AuxiliaryTables(db);
  createV8Indexes(db);
}

function createV8Indexes(db: DatabaseSync): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_conv_created
      ON conversation_messages (conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_created
      ON conversation_messages (created_at);
  `);
}

function ensureMainConversationRow(db: DatabaseSync): string {
  const existing = db
    .prepare("SELECT id FROM conversations WHERE kind = 'main' LIMIT 1")
    .get() as { id: string } | undefined;
  if (existing) return existing.id;

  const id = randomUUID();
  const now = Date.now();
  db.prepare(`
    INSERT INTO conversations
      (id, title, source, kind, memory_policy, created_at, updated_at)
    VALUES (?, ?, 'app', 'main', 'include', ?, ?)
  `).run(id, MAIN_CONVERSATION_DEFAULT_TITLE, now, now);
  return id;
}

function getSchemaVersion(db: DatabaseSync): string | undefined {
  const row = db
    .prepare('SELECT value FROM schema_meta WHERE name = ?')
    .get('conversation_schema_version') as { value: string } | undefined;
  return row?.value;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | null | undefined;
  return row != null;
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some((row) => row.name === column);
}

function setSchemaVersion(db: DatabaseSync, version: string): void {
  db.prepare('INSERT OR REPLACE INTO schema_meta (name, value) VALUES (?, ?)').run(
    'conversation_schema_version',
    version,
  );
}

function inTransaction(db: DatabaseSync, work: () => void): void {
  db.exec('BEGIN');
  try {
    work();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function migrateConversationsV1ToV4(db: DatabaseSync): void {
  inTransaction(db, () => {
    createLegacyConversationsTable(db, 'conversations_v4');
    db.exec(`
      INSERT INTO conversations_v4
        (key, session_id, backend, resume_ref, model, agent_name, system_prompt, created_at, updated_at)
      SELECT
        key, session_id, 'pi', session_file, model, agent_name, NULL, created_at, updated_at
      FROM conversations
    `);
    db.exec('DROP TABLE conversations');
    db.exec('ALTER TABLE conversations_v4 RENAME TO conversations');
    setSchemaVersion(db, '4');
  });
}

function migrateConversationsV2OrV3ToV4(db: DatabaseSync): void {
  inTransaction(db, () => {
    createLegacyConversationsTable(db, 'conversations_v4');
    db.exec(`
      INSERT INTO conversations_v4
        (key, session_id, backend, resume_ref, model, agent_name, system_prompt, created_at, updated_at)
      SELECT
        key, session_id, backend, resume_ref, model, agent_name, NULL, created_at, updated_at
      FROM conversations
    `);
    db.exec('DROP TABLE conversations');
    db.exec('ALTER TABLE conversations_v4 RENAME TO conversations');
    setSchemaVersion(db, '4');
  });
}

type LegacyConversation = {
  createdAt: number;
  updatedAt: number;
  model?: string;
};

function migrateConversationsV4ToV5(db: DatabaseSync, createId: () => string): void {
  inTransaction(db, () => {
    db.exec('ALTER TABLE conversations RENAME TO legacy_conversations_v4');
    createConversationTablesV5(db);

    const sessions = db
      .prepare('SELECT * FROM legacy_conversations_v4 ORDER BY key, backend')
      .all() as LegacyConversationRow[];
    const threadModels = hasTable(db, 'thread_models')
      ? (db.prepare('SELECT key, model, created_at, updated_at FROM thread_models ORDER BY key').all() as LegacyThreadModelRow[])
      : [];

    const legacy = new Map<string, LegacyConversation>();
    const remember = (key: string, createdAt: number, updatedAt: number, model?: string) => {
      const current = legacy.get(key);
      legacy.set(key, {
        createdAt: Math.min(current?.createdAt ?? createdAt, createdAt),
        updatedAt: Math.max(current?.updatedAt ?? updatedAt, updatedAt),
        ...(model !== undefined ? { model } : current?.model !== undefined ? { model: current.model } : {}),
      });
    };
    for (const session of sessions) remember(session.key, session.created_at, session.updated_at);
    for (const threadModel of threadModels) {
      remember(threadModel.key, threadModel.created_at, threadModel.updated_at, threadModel.model);
    }

    const insertConversation = db.prepare(
      'INSERT INTO conversations (id, model, created_at, updated_at) VALUES (?, ?, ?, ?)',
    );
    const insertLink = db.prepare(
      'INSERT INTO conversation_links (provider, external_id, conversation_id, created_at) VALUES (?, ?, ?, ?)',
    );
    const insertSession = db.prepare(`
      INSERT INTO conversation_sessions
        (conversation_id, backend, session_id, resume_ref, model, agent_name, system_prompt, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const ids = new Map<string, string>();
    for (const [key, conversation] of legacy) {
      const id = createId();
      ids.set(key, id);
      insertConversation.run(id, conversation.model ?? null, conversation.createdAt, conversation.updatedAt);
      if (LEGACY_SLACK_THREAD_KEY.test(key)) {
        insertLink.run(LEGACY_SLACK_PROVIDER, key, id, conversation.createdAt);
      }
    }
    for (const session of sessions) {
      insertSession.run(
        ids.get(session.key)!,
        session.backend,
        session.session_id,
        session.resume_ref,
        session.model,
        session.agent_name,
        session.system_prompt,
        session.created_at,
        session.updated_at,
      );
    }

    db.exec('DROP TABLE legacy_conversations_v4');
    db.exec('DROP TABLE IF EXISTS thread_models');
    setSchemaVersion(db, '5');
  });
}

function migrateConversationsV5ToV6(db: DatabaseSync): void {
  inTransaction(db, () => {
    if (!hasColumn(db, 'conversations', 'title')) {
      db.exec('ALTER TABLE conversations ADD COLUMN title TEXT');
    }
    if (!hasColumn(db, 'conversations', 'source')) {
      db.exec("ALTER TABLE conversations ADD COLUMN source TEXT NOT NULL DEFAULT 'app'");
    }
    if (!hasColumn(db, 'conversations', 'archived_at')) {
      db.exec('ALTER TABLE conversations ADD COLUMN archived_at INTEGER');
    }
    if (!hasColumn(db, 'conversations', 'last_message_at')) {
      db.exec('ALTER TABLE conversations ADD COLUMN last_message_at INTEGER');
    }
    if (!hasColumn(db, 'conversations', 'last_read_seq')) {
      db.exec('ALTER TABLE conversations ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0');
    }

    db.exec(`
      UPDATE conversations
      SET source = 'slack_dm'
      WHERE id IN (
        SELECT conversation_id
        FROM conversation_links
        WHERE provider = 'slack' AND external_id LIKE 'D%:%'
      )
    `);

    createV6AuxiliaryTables(db);
    setSchemaVersion(db, '6');
  });
}

function migrateConversationsV6ToV7(db: DatabaseSync): void {
  inTransaction(db, () => {
    if (!hasColumn(db, 'conversations', 'kind')) {
      db.exec("ALTER TABLE conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'side' CHECK (kind IN ('main', 'side'))");
    }
    if (!hasColumn(db, 'conversations', 'memory_policy')) {
      db.exec(
        "ALTER TABLE conversations ADD COLUMN memory_policy TEXT NOT NULL DEFAULT 'exclude' CHECK (memory_policy IN ('include', 'exclude'))",
      );
    }
    if (!hasColumn(db, 'conversations', 'parent_message_id')) {
      db.exec(
        'ALTER TABLE conversations ADD COLUMN parent_message_id TEXT REFERENCES conversation_messages (id) ON DELETE SET NULL',
      );
    }
    if (!hasColumn(db, 'conversations', 'pinned_at')) {
      db.exec('ALTER TABLE conversations ADD COLUMN pinned_at INTEGER');
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_singleton_main
        ON conversations (kind) WHERE kind = 'main'
    `);

    if (!hasColumn(db, 'conversation_messages', 'origin')) {
      db.exec('ALTER TABLE conversation_messages ADD COLUMN origin TEXT');
    }

    createV7AuxiliaryTables(db);
    db.exec("INSERT INTO conversation_messages_fts(conversation_messages_fts) VALUES('rebuild')");
    ensureMainConversationRow(db);
    setSchemaVersion(db, '7');
  });
}

function migrateConversationsV7ToV8(db: DatabaseSync): void {
  inTransaction(db, () => {
    createV8Indexes(db);
    ensureMainConversationRow(db);
    setSchemaVersion(db, CONVERSATION_SCHEMA_VERSION);
  });
}

function ensureHostId(db: DatabaseSync): string {
  db.prepare("INSERT OR IGNORE INTO host_meta (key, value) VALUES ('host_id', ?)").run(randomUUID());
  const row = db
    .prepare("SELECT value FROM host_meta WHERE key = 'host_id'")
    .get() as { value: string };
  return row.value;
}

function backupBeforeMigration(db: DatabaseSync, dbPath: string, version: string): void {
  if (dbPath === ':memory:') return;
  const backup = `${dbPath}.schema-${version}.backup`;
  if (existsSync(backup)) return;
  const pending = `${backup}.tmp`;
  rmSync(pending, { force: true });
  db.prepare('VACUUM INTO ?').run(pending);
  chmodSync(pending, 0o600);
  renameSync(pending, backup);
}

function ensureSchema(db: DatabaseSync, dbPath: string, createId: () => string): void {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  let version = getSchemaVersion(db);
  if (!version) {
    if (!hasTable(db, 'conversations')) {
      inTransaction(db, () => {
        createConversationTablesV7(db);
        ensureMainConversationRow(db);
        setSchemaVersion(db, CONVERSATION_SCHEMA_VERSION);
      });
      return;
    }
    if (!hasColumn(db, 'conversations', 'system_prompt')) {
      db.exec('ALTER TABLE conversations ADD COLUMN system_prompt TEXT');
    }
    setSchemaVersion(db, '4');
    version = '4';
  }
  if (Number(version) < Number(CONVERSATION_SCHEMA_VERSION)) {
    backupBeforeMigration(db, dbPath, version);
  }
  if (version === '1') {
    migrateConversationsV1ToV4(db);
    version = '4';
  }
  if (version === '2' || version === '3') {
    migrateConversationsV2OrV3ToV4(db);
    version = '4';
  }
  if (version === '4') {
    migrateConversationsV4ToV5(db, createId);
    version = '5';
  }
  if (version === '5') {
    migrateConversationsV5ToV6(db);
    version = '6';
  }
  if (version === '6') {
    migrateConversationsV6ToV7(db);
    version = '7';
  }
  if (version === '7') {
    migrateConversationsV7ToV8(db);
    version = CONVERSATION_SCHEMA_VERSION;
  }
  if (version !== CONVERSATION_SCHEMA_VERSION) {
    throw new Error(`Unsupported conversation schema version: ${version}`);
  }
  ensureMainConversationRow(db);
}

type StoreStatements = {
  getMeta: StatementSync;
  setMeta: StatementSync;
  getConversation: StatementSync;
  getMainConversation: StatementSync;
  insertConversation: StatementSync;
  touchConversation: StatementSync;
  setModel: StatementSync;
  updateConversation: StatementSync;
  deleteConversation: StatementSync;
  markRead: StatementSync;
  listConversationsAll: StatementSync;
  listConversationsLimited: StatementSync;
  linksFor: StatementSync;
  allLinks: StatementSync;
  findLink: StatementSync;
  insertLink: StatementSync;
  getSession: StatementSync;
  listSessions: StatementSync;
  putSession: StatementSync;
  removeSession: StatementSync;
  getMessageById: StatementSync;
  getMessageByCommandId: StatementSync;
  getMessageByExternalId: StatementSync;
  getMessagesBeforeSeq: StatementSync;
  getMessageAtSeq: StatementSync;
  getMessagesAfterSeq: StatementSync;
  insertMessage: StatementSync;
  updateMessage: StatementSync;
  updateImportedMessage: StatementSync;
  deleteTranscriptMessages: StatementSync;
  touchConversationForMessage: StatementSync;
  setTitleIfNull: StatementSync;
  latestSeq: StatementSync;
  countMessages: StatementSync;
  maxMessageCreatedAt: StatementSync;
  firstUserMessage: StatementSync;
  syncConversationLastMessageAt: StatementSync;
  insertAttachment: StatementSync;
  getAttachment: StatementSync;
  listAttachmentsForConversation: StatementSync;
  listAttachmentsForMessage: StatementSync;
  attachToMessage: StatementSync;
  getActiveSegment: StatementSync;
  getActiveSegmentByBackend: StatementSync;
  listSegmentsAll: StatementSync;
  listSegmentsLimited: StatementSync;
  nextSegmentIndex: StatementSync;
  insertSegment: StatementSync;
  getSegmentById: StatementSync;
  updateSegment: StatementSync;
  closeSegment: StatementSync;
  insertMainDelta: StatementSync;
  getMainDeltaById: StatementSync;
  listUnconsumedMainDeltas: StatementSync;
  consumeMainDelta: StatementSync;
};

export type OpenConversationStoreOptions = {
  createId?: () => string;
};

function linkFromRow(row: LinkRow): ConversationLink {
  return { provider: row.provider, externalId: row.external_id };
}

function conversationFromRow(row: ConversationRow, links: ConversationLink[]): ConversationRecord {
  const kind = normalizeKind(row.kind);
  return {
    id: row.id,
    ...(row.title !== null ? { title: row.title } : {}),
    source: normalizeSource(row.source),
    kind,
    memoryPolicy: normalizeMemoryPolicy(row.memory_policy, kind),
    ...(row.parent_message_id !== null ? { parentMessageId: row.parent_message_id } : {}),
    ...(row.pinned_at !== null ? { pinnedAt: Number(row.pinned_at) } : {}),
    ...(row.model !== null ? { model: row.model } : {}),
    ...(row.archived_at !== null ? { archivedAt: Number(row.archived_at) } : {}),
    ...(row.last_message_at !== null ? { lastMessageAt: Number(row.last_message_at) } : {}),
    lastReadSeq: Number(row.last_read_seq),
    links,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function messageFromRow(row: MessageRow): ChatMessageRecord {
  const origin = normalizeOrigin(row.origin);
  return {
    seq: Number(row.seq),
    id: row.id,
    conversationId: row.conversation_id,
    ...(row.turn_id !== null ? { turnId: row.turn_id } : {}),
    ...(row.command_id !== null ? { commandId: row.command_id } : {}),
    role: row.role as ChatMessageRole,
    ...(origin !== undefined ? { origin } : {}),
    status: row.status as ChatMessageStatus,
    content: row.content,
    ...(row.external_id !== null ? { externalId: row.external_id } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function segmentFromRow(row: SegmentRow): ConversationSegmentRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    segmentIndex: Number(row.segment_index),
    backend: row.backend,
    sessionId: row.session_id,
    ...(row.resume_ref !== null ? { resumeRef: row.resume_ref } : {}),
    model: row.model,
    status: row.status as ConversationSegmentStatus,
    startSeq: Number(row.start_seq),
    ...(row.end_seq !== null ? { endSeq: Number(row.end_seq) } : {}),
    turnCount: Number(row.turn_count),
    lastInputTokens: Number(row.last_input_tokens),
    lastCacheReadTokens: Number(row.last_cache_read_tokens),
    lastCacheWriteTokens: Number(row.last_cache_write_tokens),
    ...(row.handoff_summary !== null ? { handoffSummary: row.handoff_summary } : {}),
    ...(row.last_turn_at !== null ? { lastTurnAt: Number(row.last_turn_at) } : {}),
    createdAt: Number(row.created_at),
    ...(row.closed_at !== null ? { closedAt: Number(row.closed_at) } : {}),
  };
}

function deltaFromRow(row: MainPendingDeltaRow): MainPendingDeltaRecord {
  return {
    id: row.id,
    kind: row.kind as MainPendingDeltaKind,
    ...(row.source_id !== null ? { sourceId: row.source_id } : {}),
    summary: row.summary,
    createdAt: Number(row.created_at),
    ...(row.consumed_segment_id !== null ? { consumedSegmentId: row.consumed_segment_id } : {}),
    ...(row.consumed_at !== null ? { consumedAt: Number(row.consumed_at) } : {}),
  };
}

function attachmentFromRow(row: AttachmentRow): ConversationAttachmentRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    ...(row.message_id !== null ? { messageId: row.message_id } : {}),
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    storagePath: row.storage_path,
    createdAt: Number(row.created_at),
  };
}

function linkKey(link: ConversationLink): string {
  return `${link.provider}\u0000${link.externalId}`;
}

function sessionKey(id: string, backend: string): string {
  return `${id}\u0000${backend}`;
}

const LIST_CONVERSATIONS_BASE_SQL = `
  SELECT
    c.id,
    c.title,
    c.source,
    c.kind,
    c.memory_policy,
    c.parent_message_id,
    c.pinned_at,
    c.model,
    c.archived_at,
    c.last_message_at,
    c.last_read_seq,
    c.created_at,
    c.updated_at,
    (SELECT COUNT(*) FROM conversation_messages m WHERE m.conversation_id = c.id) AS message_count,
    (SELECT COALESCE(MAX(m.seq), 0) FROM conversation_messages m WHERE m.conversation_id = c.id) AS latest_seq,
    (SELECT COUNT(*) FROM conversation_messages m WHERE m.conversation_id = c.id AND m.seq > c.last_read_seq AND m.role = 'assistant') AS unread_count,
    (SELECT m.content FROM conversation_messages m WHERE m.conversation_id = c.id ORDER BY m.seq DESC LIMIT 1) AS last_message_content,
    (SELECT m.role FROM conversation_messages m WHERE m.conversation_id = c.id ORDER BY m.seq DESC LIMIT 1) AS last_message_role
  FROM conversations c
  WHERE (? = 1 OR c.archived_at IS NULL)
    AND (? IS NULL OR c.kind = ?)
  ORDER BY
    CASE WHEN c.kind = 'main' THEN 0 ELSE 1 END ASC,
    CASE WHEN c.pinned_at IS NOT NULL THEN 0 ELSE 1 END ASC,
    COALESCE(c.pinned_at, 0) DESC,
    COALESCE(c.last_message_at, c.updated_at) DESC,
    c.id ASC
`;

export function openConversationStore(
  location: string | SkyHome = createSkyHome(),
  options: OpenConversationStoreOptions = {},
): ConversationStore {
  const createId = options.createId ?? newConversationId;
  const dbPath = prepareSqliteDatabase(location);

  const db = new DatabaseSync(dbPath);
  ensureSchema(db, dbPath, createId);
  const hostId = ensureHostId(db);
  if (dbPath !== ':memory:') secureSqliteFiles(dbPath);

  const statements: StoreStatements = {
    getMeta: db.prepare('SELECT value FROM host_meta WHERE key = ?'),
    setMeta: db.prepare(
      'INSERT INTO host_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    ),
    getConversation: db.prepare(
      'SELECT id, title, source, kind, memory_policy, parent_message_id, pinned_at, model, archived_at, last_message_at, last_read_seq, created_at, updated_at FROM conversations WHERE id = ?',
    ),
    getMainConversation: db.prepare(
      "SELECT id, title, source, kind, memory_policy, parent_message_id, pinned_at, model, archived_at, last_message_at, last_read_seq, created_at, updated_at FROM conversations WHERE kind = 'main' LIMIT 1",
    ),
    insertConversation: db.prepare(
      'INSERT INTO conversations (id, title, source, kind, memory_policy, parent_message_id, pinned_at, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
    ),
    touchConversation: db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?'),
    setModel: db.prepare('UPDATE conversations SET model = ?, updated_at = ? WHERE id = ?'),
    updateConversation: db.prepare(
      'UPDATE conversations SET title = ?, source = ?, memory_policy = ?, pinned_at = ?, model = ?, archived_at = ?, updated_at = ? WHERE id = ?',
    ),
    deleteConversation: db.prepare('DELETE FROM conversations WHERE id = ?'),
    markRead: db.prepare(
      'UPDATE conversations SET last_read_seq = CASE WHEN last_read_seq < ? THEN ? ELSE last_read_seq END WHERE id = ?',
    ),
    listConversationsAll: db.prepare(LIST_CONVERSATIONS_BASE_SQL),
    listConversationsLimited: db.prepare(`${LIST_CONVERSATIONS_BASE_SQL} LIMIT ?`),
    linksFor: db.prepare(
      'SELECT conversation_id, provider, external_id FROM conversation_links WHERE conversation_id = ? ORDER BY provider, external_id',
    ),
    allLinks: db.prepare(
      'SELECT conversation_id, provider, external_id FROM conversation_links ORDER BY provider, external_id',
    ),
    findLink: db.prepare(
      'SELECT conversation_id FROM conversation_links WHERE provider = ? AND external_id = ?',
    ),
    insertLink: db.prepare(
      'INSERT INTO conversation_links (provider, external_id, conversation_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
    ),
    getSession: db.prepare(
      'SELECT * FROM conversation_sessions WHERE conversation_id = ? AND backend = ?',
    ),
    listSessions: db.prepare(
      'SELECT * FROM conversation_sessions WHERE backend = ? ORDER BY updated_at DESC, conversation_id',
    ),
    putSession: db.prepare(`
      INSERT INTO conversation_sessions
        (conversation_id, backend, session_id, resume_ref, model, agent_name, system_prompt, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (conversation_id, backend) DO UPDATE SET
        session_id = excluded.session_id,
        resume_ref = excluded.resume_ref,
        model = excluded.model,
        agent_name = excluded.agent_name,
        system_prompt = excluded.system_prompt,
        updated_at = excluded.updated_at
    `),
    removeSession: db.prepare(
      'DELETE FROM conversation_sessions WHERE conversation_id = ? AND backend = ?',
    ),
    getMessageById: db.prepare('SELECT * FROM conversation_messages WHERE id = ?'),
    getMessageByCommandId: db.prepare(
      'SELECT * FROM conversation_messages WHERE conversation_id = ? AND command_id = ?',
    ),
    getMessageByExternalId: db.prepare(
      'SELECT * FROM conversation_messages WHERE conversation_id = ? AND external_id = ?',
    ),
    getMessagesBeforeSeq: db.prepare(
      'SELECT * FROM conversation_messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
    ),
    getMessageAtSeq: db.prepare(
      'SELECT * FROM conversation_messages WHERE conversation_id = ? AND seq = ? LIMIT 1',
    ),
    getMessagesAfterSeq: db.prepare(
      'SELECT * FROM conversation_messages WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
    ),
    insertMessage: db.prepare(`
      INSERT INTO conversation_messages
        (id, conversation_id, turn_id, command_id, role, origin, status, content, external_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateMessage: db.prepare(
      'UPDATE conversation_messages SET content = ?, status = ?, updated_at = ? WHERE id = ?',
    ),
    updateImportedMessage: db.prepare(
      'UPDATE conversation_messages SET role = ?, content = ?, created_at = ?, updated_at = ? WHERE id = ?',
    ),
    deleteTranscriptMessages: db.prepare(
      "DELETE FROM conversation_messages WHERE conversation_id = ? AND external_id LIKE 'transcript:%'",
    ),
    touchConversationForMessage: db.prepare(`
      UPDATE conversations
      SET
        last_message_at = CASE WHEN last_message_at IS NULL OR last_message_at < ? THEN ? ELSE last_message_at END,
        updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
      WHERE id = ?
    `),
    setTitleIfNull: db.prepare('UPDATE conversations SET title = ? WHERE id = ? AND title IS NULL'),
    latestSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM conversation_messages'),
    countMessages: db.prepare(
      'SELECT COUNT(*) AS count FROM conversation_messages WHERE conversation_id = ?',
    ),
    maxMessageCreatedAt: db.prepare(
      'SELECT MAX(created_at) AS max_created_at FROM conversation_messages WHERE conversation_id = ?',
    ),
    firstUserMessage: db.prepare(
      "SELECT content FROM conversation_messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_at ASC, seq ASC LIMIT 1",
    ),
    syncConversationLastMessageAt: db.prepare(`
      UPDATE conversations
      SET
        last_message_at = ?,
        updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
      WHERE id = ?
    `),
    insertAttachment: db.prepare(`
      INSERT INTO conversation_attachments
        (id, conversation_id, message_id, filename, mime_type, size_bytes, storage_path, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getAttachment: db.prepare('SELECT * FROM conversation_attachments WHERE id = ?'),
    listAttachmentsForConversation: db.prepare(
      'SELECT * FROM conversation_attachments WHERE conversation_id = ? ORDER BY created_at ASC, id ASC',
    ),
    listAttachmentsForMessage: db.prepare(
      'SELECT * FROM conversation_attachments WHERE message_id = ? ORDER BY created_at ASC, id ASC',
    ),
    attachToMessage: db.prepare(
      'UPDATE conversation_attachments SET message_id = ? WHERE id = ? AND conversation_id = ?',
    ),
    getActiveSegment: db.prepare(
      "SELECT * FROM conversation_segments WHERE conversation_id = ? AND status = 'active' ORDER BY segment_index DESC LIMIT 1",
    ),
    getActiveSegmentByBackend: db.prepare(
      "SELECT * FROM conversation_segments WHERE conversation_id = ? AND backend = ? AND status = 'active' ORDER BY segment_index DESC LIMIT 1",
    ),
    listSegmentsAll: db.prepare(
      'SELECT * FROM conversation_segments WHERE conversation_id = ? ORDER BY segment_index DESC',
    ),
    listSegmentsLimited: db.prepare(
      'SELECT * FROM conversation_segments WHERE conversation_id = ? ORDER BY segment_index DESC LIMIT ?',
    ),
    nextSegmentIndex: db.prepare(
      'SELECT COALESCE(MAX(segment_index), 0) + 1 AS next_index FROM conversation_segments WHERE conversation_id = ?',
    ),
    insertSegment: db.prepare(`
      INSERT INTO conversation_segments (
        id, conversation_id, segment_index, backend, session_id, resume_ref, model,
        status, start_seq, end_seq, turn_count, last_input_tokens,
        last_cache_read_tokens, last_cache_write_tokens, handoff_summary,
        last_turn_at, created_at, closed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL)
    `),
    getSegmentById: db.prepare('SELECT * FROM conversation_segments WHERE id = ?'),
    updateSegment: db.prepare(`
      UPDATE conversation_segments
      SET
        session_id = ?,
        resume_ref = ?,
        model = ?,
        status = ?,
        end_seq = ?,
        turn_count = ?,
        last_input_tokens = ?,
        last_cache_read_tokens = ?,
        last_cache_write_tokens = ?,
        handoff_summary = ?,
        last_turn_at = ?,
        closed_at = ?
      WHERE id = ?
    `),
    closeSegment: db.prepare(`
      UPDATE conversation_segments
      SET
        status = ?,
        end_seq = ?,
        handoff_summary = ?,
        closed_at = ?
      WHERE id = ?
    `),
    insertMainDelta: db.prepare(`
      INSERT INTO main_pending_deltas
        (id, kind, source_id, summary, created_at, consumed_segment_id, consumed_at)
      VALUES (?, ?, ?, ?, ?, NULL, NULL)
    `),
    getMainDeltaById: db.prepare('SELECT * FROM main_pending_deltas WHERE id = ?'),
    listUnconsumedMainDeltas: db.prepare(
      'SELECT * FROM main_pending_deltas WHERE consumed_segment_id IS NULL ORDER BY created_at ASC, id ASC',
    ),
    consumeMainDelta: db.prepare(`
      UPDATE main_pending_deltas
      SET consumed_segment_id = ?, consumed_at = ?
      WHERE id = ? AND consumed_segment_id IS NULL
    `),
  };

  function readConversation(id: string): ConversationRecord | undefined {
    const row = statements.getConversation.get(id) as ConversationRow | undefined;
    if (!row) return undefined;
    return conversationFromRow(row, (statements.linksFor.all(id) as LinkRow[]).map(linkFromRow));
  }

  function readMainConversation(): ConversationRecord {
    const existing = statements.getMainConversation.get() as ConversationRow | undefined;
    if (existing) {
      return conversationFromRow(
        existing,
        (statements.linksFor.all(existing.id) as LinkRow[]).map(linkFromRow),
      );
    }
    let id = '';
    inTransaction(db, () => {
      id = ensureMainConversationRow(db);
    });
    return readConversation(id)!;
  }

  function requireConversation(id: string): ConversationRow {
    const row = statements.getConversation.get(id) as ConversationRow | undefined;
    if (!row) throw new UnknownConversationError(id);
    return row;
  }

  function attachLink(id: string, link: ConversationLink): void {
    statements.insertLink.run(link.provider, link.externalId, id, Date.now());
    const owner = statements.findLink.get(link.provider, link.externalId) as
      | { conversation_id: string }
      | undefined;
    if (owner?.conversation_id !== id) throw new ConversationLinkConflictError(link);
  }

  const store: ConversationStore = {
    getHostId(): string {
      return hostId;
    },

    getMeta(key: string): string | undefined {
      const row = statements.getMeta.get(key) as { value: string } | undefined;
      return row?.value;
    },

    setMeta(key: string, value: string): void {
      statements.setMeta.run(key, value);
    },

    ensureMainConversation(): ConversationRecord {
      return readMainConversation();
    },

    getMainConversation(): ConversationRecord {
      return readMainConversation();
    },

    create(createOptions: CreateConversationOptions = {}): ConversationRecord {
      const id = createOptions.id ?? createId();
      const kind: ConversationKind = createOptions.kind ?? 'side';
      const memoryPolicy: MemoryPolicy =
        createOptions.memoryPolicy ?? (kind === 'main' ? 'include' : 'exclude');
      inTransaction(db, () => {
        const now = createOptions.createdAt ?? Date.now();
        statements.insertConversation.run(
          id,
          createOptions.title ?? null,
          createOptions.source ?? 'app',
          kind,
          memoryPolicy,
          createOptions.parentMessageId ?? null,
          createOptions.pinnedAt ?? null,
          createOptions.model ?? null,
          now,
          now,
        );
        if (createOptions.link) attachLink(id, createOptions.link);
      });
      return readConversation(id)!;
    },

    get(id: string): ConversationRecord | undefined {
      return readConversation(id);
    },

    listConversations(listOptions: ConversationListOptions = {}): ConversationListItem[] {
      const includeArchivedFlag = listOptions.includeArchived ? 1 : 0;
      const kindFilter = listOptions.kind ?? null;
      const titleTerms =
        listOptions.titleQuery !== undefined ? parseSearchTerms(listOptions.titleQuery) : [];
      const hasExtraFilters =
        titleTerms.length > 0 ||
        listOptions.updatedAfter !== undefined ||
        listOptions.updatedBefore !== undefined;

      let rows: ConversationListRow[];
      if (!hasExtraFilters) {
        rows =
          listOptions.limit !== undefined
            ? (statements.listConversationsLimited.all(
                includeArchivedFlag,
                kindFilter,
                kindFilter,
                Math.max(0, listOptions.limit),
              ) as ConversationListRow[])
            : (statements.listConversationsAll.all(
                includeArchivedFlag,
                kindFilter,
                kindFilter,
              ) as ConversationListRow[]);
      } else {
        const conditions: string[] = [
          '(? = 1 OR c.archived_at IS NULL)',
          '(? IS NULL OR c.kind = ?)',
        ];
        const params: Array<string | number | null> = [
          includeArchivedFlag,
          kindFilter,
          kindFilter,
        ];
        for (const term of titleTerms) {
          conditions.push("INSTR(LOWER(COALESCE(c.title, '')), LOWER(?)) > 0");
          params.push(term);
        }
        if (listOptions.updatedAfter !== undefined) {
          conditions.push('COALESCE(c.last_message_at, c.updated_at) >= ?');
          params.push(listOptions.updatedAfter);
        }
        if (listOptions.updatedBefore !== undefined) {
          conditions.push('COALESCE(c.last_message_at, c.updated_at) <= ?');
          params.push(listOptions.updatedBefore);
        }
        const limitClause = listOptions.limit !== undefined ? ' LIMIT ?' : '';
        if (listOptions.limit !== undefined) {
          params.push(Math.max(0, listOptions.limit));
        }
        rows = db
          .prepare(`
            SELECT
              c.id,
              c.title,
              c.source,
              c.kind,
              c.memory_policy,
              c.parent_message_id,
              c.pinned_at,
              c.model,
              c.archived_at,
              c.last_message_at,
              c.last_read_seq,
              c.created_at,
              c.updated_at,
              (SELECT COUNT(*) FROM conversation_messages m WHERE m.conversation_id = c.id) AS message_count,
              (SELECT COALESCE(MAX(m.seq), 0) FROM conversation_messages m WHERE m.conversation_id = c.id) AS latest_seq,
              (SELECT COUNT(*) FROM conversation_messages m WHERE m.conversation_id = c.id AND m.seq > c.last_read_seq AND m.role = 'assistant') AS unread_count,
              (SELECT m.content FROM conversation_messages m WHERE m.conversation_id = c.id ORDER BY m.seq DESC LIMIT 1) AS last_message_content,
              (SELECT m.role FROM conversation_messages m WHERE m.conversation_id = c.id ORDER BY m.seq DESC LIMIT 1) AS last_message_role
            FROM conversations c
            WHERE ${conditions.join(' AND ')}
            ORDER BY
              CASE WHEN c.kind = 'main' THEN 0 ELSE 1 END ASC,
              CASE WHEN c.pinned_at IS NOT NULL THEN 0 ELSE 1 END ASC,
              COALESCE(c.pinned_at, 0) DESC,
              COALESCE(c.last_message_at, c.updated_at) DESC,
              c.id ASC${limitClause}
          `)
          .all(...params) as ConversationListRow[];
      }

      const linksByConversation = new Map<string, ConversationLink[]>();
      for (const row of statements.allLinks.all() as LinkRow[]) {
        const current = linksByConversation.get(row.conversation_id) ?? [];
        current.push(linkFromRow(row));
        linksByConversation.set(row.conversation_id, current);
      }

      return rows.map((row) => {
        const base = conversationFromRow(row, linksByConversation.get(row.id) ?? []);
        const preview = messagePreview(row.last_message_content);
        const role =
          row.last_message_role === 'user' ||
          row.last_message_role === 'assistant' ||
          row.last_message_role === 'system'
            ? row.last_message_role
            : undefined;
        return {
          ...base,
          ...(preview !== undefined ? { lastMessagePreview: preview } : {}),
          ...(role !== undefined ? { lastMessageRole: role } : {}),
          messageCount: Number(row.message_count),
          latestSeq: Number(row.latest_seq),
          unreadCount: Number(row.unread_count),
        };
      });
    },

    updateConversation(id: string, patch: ConversationPatch): ConversationRecord {
      const existing = requireConversation(id);
      if (
        normalizeKind(existing.kind) === 'main' &&
        patch.archivedAt !== undefined &&
        patch.archivedAt !== null
      ) {
        throw new MainConversationProtectedError('archive');
      }
      const nextTitle = patch.title === undefined ? existing.title : patch.title;
      const nextSource = patch.source === undefined ? existing.source : patch.source;
      const nextMemoryPolicy =
        patch.memoryPolicy === undefined ? existing.memory_policy : patch.memoryPolicy;
      const nextPinnedAt = patch.pinnedAt === undefined ? existing.pinned_at : patch.pinnedAt;
      const nextModel = patch.model === undefined ? existing.model : patch.model;
      const nextArchivedAt = patch.archivedAt === undefined ? existing.archived_at : patch.archivedAt;
      statements.updateConversation.run(
        nextTitle,
        nextSource,
        nextMemoryPolicy,
        nextPinnedAt,
        nextModel,
        nextArchivedAt,
        Date.now(),
        id,
      );
      return readConversation(id)!;
    },

    deleteConversation(id: string): boolean {
      const existing = statements.getConversation.get(id) as ConversationRow | undefined;
      if (!existing) return false;
      if (normalizeKind(existing.kind) === 'main') {
        throw new MainConversationProtectedError('delete');
      }
      const result = statements.deleteConversation.run(id);
      return Number(result.changes) > 0;
    },

    markRead(id: string, seq: number): void {
      requireConversation(id);
      statements.markRead.run(seq, seq, id);
    },

    findByLink(link: ConversationLink): ConversationRecord | undefined {
      const row = statements.findLink.get(link.provider, link.externalId) as
        | { conversation_id: string }
        | undefined;
      return row ? readConversation(row.conversation_id) : undefined;
    },

    link(id: string, link: ConversationLink): void {
      requireConversation(id);
      attachLink(id, link);
      statements.touchConversation.run(Date.now(), id);
    },

    setModel(id: string, model: string): void {
      requireConversation(id);
      statements.setModel.run(model, Date.now(), id);
    },

    getSession(id: string, backend: string): PersistedSession | undefined {
      const row = statements.getSession.get(id, backend) as SessionRow | undefined;
      if (!row) return undefined;
      return {
        sessionId: row.session_id,
        backend: row.backend,
        model: row.model,
        agentName: row.agent_name,
        ...(row.resume_ref !== null ? { resumeRef: row.resume_ref } : {}),
        ...(row.system_prompt !== null ? { systemPrompt: row.system_prompt } : {}),
      };
    },

    putSession(id: string, session: PersistedSession): void {
      requireConversation(id);
      const now = Date.now();
      inTransaction(db, () => {
        statements.putSession.run(
          id,
          session.backend,
          session.sessionId,
          session.resumeRef ?? null,
          session.model,
          session.agentName,
          session.systemPrompt ?? null,
          now,
          now,
        );
        statements.touchConversation.run(now, id);
      });
    },

    removeSession(id: string, backend: string): void {
      statements.removeSession.run(id, backend);
    },

    listSessions(backend: string): ConversationSummary[] {
      const links = new Map<string, ConversationLink[]>();
      for (const row of statements.allLinks.all() as LinkRow[]) {
        const current = links.get(row.conversation_id) ?? [];
        current.push(linkFromRow(row));
        links.set(row.conversation_id, current);
      }
      return (statements.listSessions.all(backend) as SessionRow[]).map((row) => ({
        conversationId: row.conversation_id,
        links: links.get(row.conversation_id) ?? [],
        sessionId: row.session_id,
        backend: row.backend,
        model: row.model,
        agentName: row.agent_name,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    },

    appendMessage(input: AppendMessageInput): ChatMessageRecord {
      requireConversation(input.conversationId);
      let result!: ChatMessageRecord;

      inTransaction(db, () => {
        if (input.commandId !== undefined) {
          const existing = statements.getMessageByCommandId.get(
            input.conversationId,
            input.commandId,
          ) as MessageRow | undefined;
          if (existing) {
            result = messageFromRow(existing);
            return;
          }
        }

        const id = input.id ?? randomUUID();
        const createdAt = input.createdAt ?? Date.now();
        const updatedAt = input.updatedAt ?? createdAt;
        const status: ChatMessageStatus = input.status ?? 'completed';

        statements.insertMessage.run(
          id,
          input.conversationId,
          input.turnId ?? null,
          input.commandId ?? null,
          input.role,
          input.origin ?? null,
          status,
          input.content,
          input.externalId ?? null,
          createdAt,
          updatedAt,
        );

        statements.touchConversationForMessage.run(
          createdAt,
          createdAt,
          updatedAt,
          updatedAt,
          input.conversationId,
        );

        if (input.role === 'user') {
          const derivedTitle = deriveTitleFromMessage(input.content);
          if (derivedTitle) {
            statements.setTitleIfNull.run(derivedTitle, input.conversationId);
          }
        }

        const inserted = statements.getMessageById.get(id) as MessageRow;
        result = messageFromRow(inserted);
      });

      return result;
    },

    updateMessage(id: string, patch: UpdateMessagePatch): ChatMessageRecord | undefined {
      const existing = statements.getMessageById.get(id) as MessageRow | undefined;
      if (!existing) return undefined;
      const content = patch.content === undefined ? existing.content : patch.content;
      const status = patch.status === undefined ? existing.status : patch.status;
      const updatedAt = patch.updatedAt ?? Date.now();
      inTransaction(db, () => {
        statements.updateMessage.run(content, status, updatedAt, id);
        statements.touchConversation.run(updatedAt, existing.conversation_id);
      });
      const updated = statements.getMessageById.get(id) as MessageRow;
      return messageFromRow(updated);
    },

    getMessageById(id: string): ChatMessageRecord | undefined {
      const row = statements.getMessageById.get(id) as MessageRow | undefined;
      return row ? messageFromRow(row) : undefined;
    },

    getMessageByCommandId(conversationId: string, commandId: string): ChatMessageRecord | undefined {
      const row = statements.getMessageByCommandId.get(conversationId, commandId) as
        | MessageRow
        | undefined;
      return row ? messageFromRow(row) : undefined;
    },

    listMessages(conversationId: string, listOptions: ListMessagesOptions = {}): ListMessagesPage {
      const conditions = ['conversation_id = ?'];
      const params: Array<string | number> = [conversationId];

      if (listOptions.afterSeq !== undefined) {
        conditions.push('seq > ?');
        params.push(listOptions.afterSeq);
      }
      if (listOptions.beforeSeq !== undefined) {
        conditions.push('seq < ?');
        params.push(listOptions.beforeSeq);
      }
      if (listOptions.startTime !== undefined) {
        conditions.push('created_at >= ?');
        params.push(listOptions.startTime);
      }
      if (listOptions.endTime !== undefined) {
        conditions.push('created_at <= ?');
        params.push(listOptions.endTime);
      }

      const whereClause = conditions.join(' AND ');
      const backwardWindow =
        listOptions.afterSeq === undefined &&
        listOptions.startTime === undefined &&
        listOptions.limit !== undefined;
      let rows: MessageRow[];
      let hasMore = false;

      if (listOptions.limit !== undefined) {
        const limit = Math.max(0, listOptions.limit);
        const order = backwardWindow ? 'DESC' : 'ASC';
        const fetched = db
          .prepare(`SELECT * FROM conversation_messages WHERE ${whereClause} ORDER BY seq ${order} LIMIT ?`)
          .all(...params, limit + 1) as MessageRow[];
        hasMore = fetched.length > limit;
        rows = hasMore ? fetched.slice(0, limit) : fetched;
        if (backwardWindow) {
          rows.reverse();
        }
      } else {
        rows = db
          .prepare(`SELECT * FROM conversation_messages WHERE ${whereClause} ORDER BY seq ASC`)
          .all(...params) as MessageRow[];
      }

      const messages = rows.map(messageFromRow);
      return {
        messages,
        hasMore,
        oldestSeq: messages[0]?.seq ?? null,
        latestSeq: messages[messages.length - 1]?.seq ?? null,
      };
    },

    getMessageWindow(
      conversationId: string,
      aroundSeq: number,
      before = 5,
      after = 5,
    ): ChatMessageRecord[] {
      const safeBefore = Math.max(0, Math.floor(before));
      const safeAfter = Math.max(0, Math.floor(after));
      const prevRows =
        safeBefore > 0
          ? (statements.getMessagesBeforeSeq.all(
              conversationId,
              aroundSeq,
              safeBefore,
            ) as MessageRow[]).reverse()
          : [];
      const centerRow = statements.getMessageAtSeq.get(conversationId, aroundSeq) as
        | MessageRow
        | undefined;
      const nextRows =
        safeAfter > 0
          ? (statements.getMessagesAfterSeq.all(conversationId, aroundSeq, safeAfter) as MessageRow[])
          : [];
      const combined = [...prevRows, ...(centerRow ? [centerRow] : []), ...nextRows];
      return combined.map(messageFromRow);
    },

    listMessagesForMemory(listOptions: ListMessagesForMemoryOptions = {}): MemoryMessageRecord[] {
      const conditions = ["c.memory_policy = 'include'", "m.status = 'completed'"];
      const params: Array<string | number> = [];

      if (listOptions.afterSeq !== undefined) {
        conditions.push('m.seq > ?');
        params.push(listOptions.afterSeq);
      }
      if (listOptions.startTime !== undefined) {
        conditions.push('m.created_at >= ?');
        params.push(listOptions.startTime);
      }
      if (listOptions.endTime !== undefined) {
        conditions.push('m.created_at < ?');
        params.push(listOptions.endTime);
      }

      const limitClause = listOptions.limit !== undefined ? ' LIMIT ?' : '';
      if (listOptions.limit !== undefined) {
        params.push(Math.max(0, listOptions.limit));
      }

      const rows = db
        .prepare(`
          SELECT m.*, c.kind AS conversation_kind, c.title AS conversation_title
          FROM conversation_messages m
          JOIN conversations c ON c.id = m.conversation_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY m.seq ASC${limitClause}
        `)
        .all(...params) as SearchMessageRow[];

      return rows.map((row) => ({
        ...messageFromRow(row),
        conversationKind: normalizeKind(row.conversation_kind),
        ...(row.conversation_title !== null ? { conversationTitle: row.conversation_title } : {}),
      }));
    },

    searchMessages(searchOptions: MessageSearchOptions): MessageSearchResult[] {
      const terms = parseSearchTerms(searchOptions.query);
      if (terms.length === 0) return [];
      const limit =
        searchOptions.limit !== undefined
          ? Math.max(0, searchOptions.limit)
          : DEFAULT_SEARCH_LIMIT;
      if (limit === 0) return [];

      const scope = searchOptions.scope ?? 'all';
      const sort = searchOptions.sort ?? 'recent';
      const sharedConditions: string[] = [];
      const sharedParams: Array<string | number> = [];

      if (scope === 'main' || scope === 'side') {
        sharedConditions.push('c.kind = ?');
        sharedParams.push(scope);
      }
      if (searchOptions.conversationId !== undefined) {
        sharedConditions.push('m.conversation_id = ?');
        sharedParams.push(searchOptions.conversationId);
      }
      if (searchOptions.includeArchived === false) {
        sharedConditions.push('c.archived_at IS NULL');
      }
      if (searchOptions.startTime !== undefined) {
        sharedConditions.push('m.created_at >= ?');
        sharedParams.push(searchOptions.startTime);
      }
      if (searchOptions.endTime !== undefined) {
        sharedConditions.push('m.created_at <= ?');
        sharedParams.push(searchOptions.endTime);
      }
      if (searchOptions.role !== undefined && searchOptions.role !== 'all') {
        sharedConditions.push('m.role = ?');
        sharedParams.push(searchOptions.role);
      }
      if (searchOptions.statuses !== undefined && searchOptions.statuses.length > 0) {
        sharedConditions.push(
          `m.status IN (${searchOptions.statuses.map(() => '?').join(', ')})`,
        );
        sharedParams.push(...searchOptions.statuses);
      }
      if (searchOptions.excludeTurnId !== undefined) {
        sharedConditions.push('(m.turn_id IS NULL OR m.turn_id != ?)');
        sharedParams.push(searchOptions.excludeTurnId);
      }
      if (searchOptions.beforeSeq !== undefined) {
        sharedConditions.push('m.seq < ?');
        sharedParams.push(searchOptions.beforeSeq);
      }

      const { longTerms, shortTerms } = splitTermsByFtsEligibility(terms);
      let rows: SearchMessageRow[];
      let matchMode: MessageSearchMatchMode = 'exact_all';

      const selectColumns = `
        m.*,
        c.kind AS conversation_kind,
        c.title AS conversation_title,
        c.archived_at AS conversation_archived_at,
        c.memory_policy AS conversation_memory_policy
      `;

      if (longTerms.length > 0) {
        const conditions = ['conversation_messages_fts MATCH ?', ...sharedConditions];
        const params: Array<string | number> = [
          buildFtsMatchQuery(longTerms, 'AND'),
          ...sharedParams,
        ];
        for (const shortTerm of shortTerms) {
          conditions.push('INSTR(LOWER(m.content), LOWER(?)) > 0');
          params.push(shortTerm);
        }
        const orderBy =
          sort === 'relevance' ? 'bm25(conversation_messages_fts) ASC, m.seq DESC' : 'm.seq DESC';
        rows = db
          .prepare(`
            SELECT ${selectColumns}
            FROM conversation_messages_fts
            JOIN conversation_messages m ON m.seq = conversation_messages_fts.rowid
            JOIN conversations c ON c.id = m.conversation_id
            WHERE ${conditions.join(' AND ')}
            ORDER BY ${orderBy}
            LIMIT ?
          `)
          .all(...params, limit) as SearchMessageRow[];
      } else {
        const conditions = [...sharedConditions];
        const params: Array<string | number> = [...sharedParams];
        for (const term of terms) {
          conditions.push('INSTR(LOWER(m.content), LOWER(?)) > 0');
          params.push(term);
        }
        rows = db
          .prepare(`
            SELECT ${selectColumns}
            FROM conversation_messages m
            JOIN conversations c ON c.id = m.conversation_id
            WHERE ${conditions.join(' AND ')}
            ORDER BY m.seq DESC
            LIMIT ?
          `)
          .all(...params, limit) as SearchMessageRow[];
      }

      if (rows.length === 0 && searchOptions.allowRelaxedFallback && terms.length >= 2) {
        matchMode = 'relaxed';
        const matchScoreExpr = terms
          .map(() => '(CASE WHEN INSTR(LOWER(m.content), LOWER(?)) > 0 THEN 1 ELSE 0 END)')
          .join(' + ');

        if (shortTerms.length === 0 && longTerms.length > 0) {
          const conditions = ['conversation_messages_fts MATCH ?', ...sharedConditions];
          const params: Array<string | number> = [
            ...terms,
            buildFtsMatchQuery(longTerms, 'OR'),
            ...sharedParams,
          ];
          const orderBy =
            sort === 'relevance'
              ? 'match_score DESC, bm25(conversation_messages_fts) ASC, m.seq DESC'
              : 'match_score DESC, m.seq DESC';
          rows = db
            .prepare(`
              SELECT
                ${selectColumns},
                (${matchScoreExpr}) AS match_score
              FROM conversation_messages_fts
              JOIN conversation_messages m ON m.seq = conversation_messages_fts.rowid
              JOIN conversations c ON c.id = m.conversation_id
              WHERE ${conditions.join(' AND ')}
              ORDER BY ${orderBy}
              LIMIT ?
            `)
            .all(...params, limit) as SearchMessageRow[];
        } else {
          const orCondition = terms
            .map(() => 'INSTR(LOWER(m.content), LOWER(?)) > 0')
            .join(' OR ');
          const conditions = [...sharedConditions, `(${orCondition})`];
          const params: Array<string | number> = [...terms, ...sharedParams, ...terms];
          rows = db
            .prepare(`
              SELECT
                ${selectColumns},
                (${matchScoreExpr}) AS match_score
              FROM conversation_messages m
              JOIN conversations c ON c.id = m.conversation_id
              WHERE ${conditions.join(' AND ')}
              ORDER BY match_score DESC, m.seq DESC
              LIMIT ?
            `)
            .all(...params, limit) as SearchMessageRow[];
        }
      }

      return rows.map((row) => {
        const message = messageFromRow(row);
        const kind = normalizeKind(row.conversation_kind);
        return {
          message,
          conversationId: message.conversationId,
          conversationKind: kind,
          ...(row.conversation_title !== null ? { conversationTitle: row.conversation_title } : {}),
          conversationArchived: row.conversation_archived_at !== null && row.conversation_archived_at !== undefined,
          conversationMemoryPolicy: normalizeMemoryPolicy(row.conversation_memory_policy, kind),
          matchMode,
          snippet: buildSnippet(message.content, terms),
        };
      });
    },

    latestSeq(): number {
      const row = statements.latestSeq.get() as { seq: number };
      return Number(row.seq);
    },

    countMessages(conversationId: string): number {
      const row = statements.countMessages.get(conversationId) as { count: number };
      return Number(row.count);
    },

    replaceImportedMessages(conversationId: string, messages: ImportedMessageInput[]): number {
      requireConversation(conversationId);
      const sorted = messages
        .map((message, index) => ({ message, index }))
        .sort((a, b) => a.message.createdAt - b.message.createdAt || a.index - b.index)
        .map((item) => item.message);

      let inserted = 0;

      inTransaction(db, () => {
        const hasNonTranscriptExternalId = sorted.some(
          (message) =>
            message.externalId !== undefined && !message.externalId.startsWith('transcript:'),
        );
        if (hasNonTranscriptExternalId) {
          statements.deleteTranscriptMessages.run(conversationId);
        }

        for (const message of sorted) {
          if (message.externalId !== undefined) {
            const existing = statements.getMessageByExternalId.get(
              conversationId,
              message.externalId,
            ) as MessageRow | undefined;
            if (existing) {
              if (
                existing.role !== message.role ||
                existing.content !== message.content ||
                existing.created_at !== message.createdAt
              ) {
                statements.updateImportedMessage.run(
                  message.role,
                  message.content,
                  message.createdAt,
                  message.createdAt,
                  existing.id,
                );
              }
              continue;
            }
          } else if (message.id !== undefined) {
            const existing = statements.getMessageById.get(message.id) as MessageRow | undefined;
            if (existing && existing.conversation_id === conversationId) {
              if (
                existing.role !== message.role ||
                existing.content !== message.content ||
                existing.created_at !== message.createdAt
              ) {
                statements.updateImportedMessage.run(
                  message.role,
                  message.content,
                  message.createdAt,
                  message.createdAt,
                  existing.id,
                );
              }
              continue;
            }
          }

          statements.insertMessage.run(
            message.id ?? randomUUID(),
            conversationId,
            null,
            null,
            message.role,
            null,
            'completed',
            message.content,
            message.externalId ?? null,
            message.createdAt,
            message.createdAt,
          );
          inserted += 1;
        }

        const maxRow = statements.maxMessageCreatedAt.get(conversationId) as
          | { max_created_at: number | null }
          | undefined;
        if (maxRow?.max_created_at != null) {
          statements.syncConversationLastMessageAt.run(
            maxRow.max_created_at,
            maxRow.max_created_at,
            maxRow.max_created_at,
            conversationId,
          );
        }

        const firstUser = statements.firstUserMessage.get(conversationId) as
          | { content: string }
          | undefined;
        if (firstUser) {
          const derivedTitle = deriveTitleFromMessage(firstUser.content);
          if (derivedTitle) {
            statements.setTitleIfNull.run(derivedTitle, conversationId);
          }
        }
      });

      return inserted;
    },

    createAttachment(input: CreateAttachmentInput): ConversationAttachmentRecord {
      requireConversation(input.conversationId);
      const id = input.id ?? randomUUID();
      const createdAt = input.createdAt ?? Date.now();
      statements.insertAttachment.run(
        id,
        input.conversationId,
        input.messageId ?? null,
        input.filename,
        input.mimeType,
        input.sizeBytes,
        input.storagePath,
        createdAt,
      );
      return attachmentFromRow(statements.getAttachment.get(id) as AttachmentRow);
    },

    getAttachment(id: string): ConversationAttachmentRecord | undefined {
      const row = statements.getAttachment.get(id) as AttachmentRow | undefined;
      return row ? attachmentFromRow(row) : undefined;
    },

    listAttachmentsForConversation(conversationId: string): ConversationAttachmentRecord[] {
      return (statements.listAttachmentsForConversation.all(conversationId) as AttachmentRow[]).map(
        attachmentFromRow,
      );
    },

    listAttachmentsForMessage(messageId: string): ConversationAttachmentRecord[] {
      return (statements.listAttachmentsForMessage.all(messageId) as AttachmentRow[]).map(
        attachmentFromRow,
      );
    },

    attachToMessage(attachmentIds: string[], messageId: string): void {
      if (attachmentIds.length === 0) return;
      const message = statements.getMessageById.get(messageId) as MessageRow | undefined;
      if (!message) {
        throw new Error(`Message ${messageId} does not exist.`);
      }
      inTransaction(db, () => {
        for (const attachmentId of attachmentIds) {
          statements.attachToMessage.run(messageId, attachmentId, message.conversation_id);
        }
      });
    },

    getActiveSegment(
      conversationId: string,
      backend?: string,
    ): ConversationSegmentRecord | undefined {
      const row =
        backend !== undefined
          ? (statements.getActiveSegmentByBackend.get(conversationId, backend) as
              | SegmentRow
              | undefined)
          : (statements.getActiveSegment.get(conversationId) as SegmentRow | undefined);
      return row ? segmentFromRow(row) : undefined;
    },

    listSegments(
      conversationId: string,
      limitOrOptions?: number | ListSegmentsOptions,
    ): ConversationSegmentRecord[] {
      const segmentOptions = normalizeListSegmentsOptions(limitOrOptions);
      if (segmentOptions.startTime === undefined && segmentOptions.endTime === undefined) {
        const rows =
          segmentOptions.limit !== undefined
            ? (statements.listSegmentsLimited.all(
                conversationId,
                Math.max(0, segmentOptions.limit),
              ) as SegmentRow[])
            : (statements.listSegmentsAll.all(conversationId) as SegmentRow[]);
        return rows.map(segmentFromRow);
      }

      const conditions = ['conversation_id = ?'];
      const params: Array<string | number> = [conversationId];
      if (segmentOptions.startTime !== undefined) {
        conditions.push('COALESCE(closed_at, last_turn_at, created_at) >= ?');
        params.push(segmentOptions.startTime);
      }
      if (segmentOptions.endTime !== undefined) {
        conditions.push('created_at <= ?');
        params.push(segmentOptions.endTime);
      }
      const limitClause = segmentOptions.limit !== undefined ? ' LIMIT ?' : '';
      if (segmentOptions.limit !== undefined) {
        params.push(Math.max(0, segmentOptions.limit));
      }
      const rows = db
        .prepare(`
          SELECT * FROM conversation_segments
          WHERE ${conditions.join(' AND ')}
          ORDER BY segment_index DESC${limitClause}
        `)
        .all(...params) as SegmentRow[];
      return rows.map(segmentFromRow);
    },

    searchSegments(searchOptions: SegmentSearchOptions): SegmentSearchResult[] {
      const terms = parseSearchTerms(searchOptions.query);
      if (terms.length === 0) return [];
      const limit =
        searchOptions.limit !== undefined
          ? Math.max(0, searchOptions.limit)
          : DEFAULT_SEARCH_LIMIT;
      if (limit === 0) return [];

      const sharedConditions = [
        "s.handoff_summary IS NOT NULL AND TRIM(s.handoff_summary) != ''",
      ];
      const sharedParams: Array<string | number> = [];
      if (searchOptions.conversationId !== undefined) {
        sharedConditions.push('s.conversation_id = ?');
        sharedParams.push(searchOptions.conversationId);
      }
      if (searchOptions.startTime !== undefined) {
        sharedConditions.push('COALESCE(s.closed_at, s.last_turn_at, s.created_at) >= ?');
        sharedParams.push(searchOptions.startTime);
      }
      if (searchOptions.endTime !== undefined) {
        sharedConditions.push('s.created_at <= ?');
        sharedParams.push(searchOptions.endTime);
      }

      const exactConditions = [...sharedConditions];
      const exactParams: Array<string | number> = [...sharedParams];
      for (const term of terms) {
        exactConditions.push('INSTR(LOWER(s.handoff_summary), LOWER(?)) > 0');
        exactParams.push(term);
      }

      let matchMode: MessageSearchMatchMode = 'exact_all';
      let rows = db
        .prepare(`
          SELECT
            s.*,
            c.kind AS conversation_kind,
            c.title AS conversation_title,
            c.archived_at AS conversation_archived_at
          FROM conversation_segments s
          JOIN conversations c ON c.id = s.conversation_id
          WHERE ${exactConditions.join(' AND ')}
          ORDER BY COALESCE(s.closed_at, s.last_turn_at, s.created_at) DESC, s.segment_index DESC
          LIMIT ?
        `)
        .all(...exactParams, limit) as SearchSegmentRow[];

      if (rows.length === 0 && searchOptions.allowRelaxedFallback && terms.length >= 2) {
        matchMode = 'relaxed';
        const matchScoreExpr = terms
          .map(() => '(CASE WHEN INSTR(LOWER(s.handoff_summary), LOWER(?)) > 0 THEN 1 ELSE 0 END)')
          .join(' + ');
        const orCondition = terms
          .map(() => 'INSTR(LOWER(s.handoff_summary), LOWER(?)) > 0')
          .join(' OR ');
        rows = db
          .prepare(`
            SELECT
              s.*,
              c.kind AS conversation_kind,
              c.title AS conversation_title,
              c.archived_at AS conversation_archived_at,
              (${matchScoreExpr}) AS match_score
            FROM conversation_segments s
            JOIN conversations c ON c.id = s.conversation_id
            WHERE ${sharedConditions.join(' AND ')} AND (${orCondition})
            ORDER BY match_score DESC, COALESCE(s.closed_at, s.last_turn_at, s.created_at) DESC, s.segment_index DESC
            LIMIT ?
          `)
          .all(...terms, ...sharedParams, ...terms, limit) as SearchSegmentRow[];
      }

      return rows.map((row) => {
        const segment = segmentFromRow(row);
        return {
          segment,
          conversationKind: normalizeKind(row.conversation_kind),
          ...(row.conversation_title !== null ? { conversationTitle: row.conversation_title } : {}),
          conversationArchived: row.conversation_archived_at !== null,
          matchMode,
          snippet: buildSnippet(segment.handoffSummary ?? '', terms),
        };
      });
    },

    createSegment(input: CreateSegmentInput): ConversationSegmentRecord {
      requireConversation(input.conversationId);
      const id = input.id ?? randomUUID();
      const createdAt = input.createdAt ?? Date.now();
      inTransaction(db, () => {
        const segmentIndex =
          input.segmentIndex ??
          Number(
            (statements.nextSegmentIndex.get(input.conversationId) as { next_index: number })
              .next_index,
          );
        statements.insertSegment.run(
          id,
          input.conversationId,
          segmentIndex,
          input.backend,
          input.sessionId,
          input.resumeRef ?? null,
          input.model,
          input.status ?? 'active',
          input.startSeq,
          input.turnCount ?? 0,
          input.lastInputTokens ?? 0,
          input.lastCacheReadTokens ?? 0,
          input.lastCacheWriteTokens ?? 0,
          input.handoffSummary ?? null,
          input.lastTurnAt ?? null,
          createdAt,
        );
      });
      return segmentFromRow(statements.getSegmentById.get(id) as SegmentRow);
    },

    updateSegment(id: string, patch: UpdateSegmentPatch): ConversationSegmentRecord | undefined {
      const existing = statements.getSegmentById.get(id) as SegmentRow | undefined;
      if (!existing) return undefined;
      statements.updateSegment.run(
        patch.sessionId === undefined ? existing.session_id : patch.sessionId,
        patch.resumeRef === undefined ? existing.resume_ref : patch.resumeRef,
        patch.model === undefined ? existing.model : patch.model,
        patch.status === undefined ? existing.status : patch.status,
        patch.endSeq === undefined ? existing.end_seq : patch.endSeq,
        patch.turnCount === undefined ? existing.turn_count : patch.turnCount,
        patch.lastInputTokens === undefined ? existing.last_input_tokens : patch.lastInputTokens,
        patch.lastCacheReadTokens === undefined
          ? existing.last_cache_read_tokens
          : patch.lastCacheReadTokens,
        patch.lastCacheWriteTokens === undefined
          ? existing.last_cache_write_tokens
          : patch.lastCacheWriteTokens,
        patch.handoffSummary === undefined ? existing.handoff_summary : patch.handoffSummary,
        patch.lastTurnAt === undefined ? existing.last_turn_at : patch.lastTurnAt,
        patch.closedAt === undefined ? existing.closed_at : patch.closedAt,
        id,
      );
      return segmentFromRow(statements.getSegmentById.get(id) as SegmentRow);
    },

    closeSegment(id: string, patch: CloseSegmentPatch = {}): ConversationSegmentRecord | undefined {
      const existing = statements.getSegmentById.get(id) as SegmentRow | undefined;
      if (!existing) return undefined;
      const nextStatus = patch.status ?? 'rolled_over';
      const nextEndSeq = patch.endSeq === undefined ? existing.end_seq : patch.endSeq;
      const nextHandoffSummary =
        patch.handoffSummary === undefined ? existing.handoff_summary : patch.handoffSummary;
      const nextClosedAt = patch.closedAt ?? Date.now();
      statements.closeSegment.run(nextStatus, nextEndSeq, nextHandoffSummary, nextClosedAt, id);
      return segmentFromRow(statements.getSegmentById.get(id) as SegmentRow);
    },

    enqueueMainDelta(input: EnqueueMainDeltaInput): MainPendingDeltaRecord {
      const id = input.id ?? randomUUID();
      const createdAt = input.createdAt ?? Date.now();
      statements.insertMainDelta.run(id, input.kind, input.sourceId ?? null, input.summary, createdAt);
      return deltaFromRow(statements.getMainDeltaById.get(id) as MainPendingDeltaRow);
    },

    listUnconsumedMainDeltas(): MainPendingDeltaRecord[] {
      return (statements.listUnconsumedMainDeltas.all() as MainPendingDeltaRow[]).map(deltaFromRow);
    },

    consumeMainDeltas(ids: string[], segmentId: string): number {
      if (ids.length === 0) return 0;
      const now = Date.now();
      let consumed = 0;
      inTransaction(db, () => {
        for (const id of ids) {
          const result = statements.consumeMainDelta.run(segmentId, now, id);
          consumed += Number(result.changes);
        }
      });
      return consumed;
    },

    close(): void {
      db.close();
    },
  };
  return store;
}

export function createInMemoryConversationStore(
  options: OpenConversationStoreOptions = {},
): ConversationStore {
  const createId = options.createId ?? newConversationId;
  const hostId = randomUUID();
  const meta = new Map<string, string>([['host_id', hostId]]);
  const conversations = new Map<string, Omit<ConversationRecord, 'links'>>();
  const links = new Map<string, { id: string; link: ConversationLink }>();
  const sessions = new Map<
    string,
    { conversationId: string; session: PersistedSession; createdAt: number; updatedAt: number }
  >();
  const messages: ChatMessageRecord[] = [];
  const attachments = new Map<string, ConversationAttachmentRecord>();
  const segments = new Map<string, ConversationSegmentRecord>();
  const pendingDeltas = new Map<string, MainPendingDeltaRecord>();
  let nextSeq = 0;

  const ensureMain = (): Omit<ConversationRecord, 'links'> => {
    for (const conversation of conversations.values()) {
      if (conversation.kind === 'main') return conversation;
    }
    const now = Date.now();
    const id = randomUUID();
    const created: Omit<ConversationRecord, 'links'> = {
      id,
      title: MAIN_CONVERSATION_DEFAULT_TITLE,
      source: 'app',
      kind: 'main',
      memoryPolicy: 'include',
      lastReadSeq: 0,
      createdAt: now,
      updatedAt: now,
    };
    conversations.set(id, created);
    return created;
  };
  ensureMain();

  const linksFor = (id: string) =>
    [...links.values()].filter((entry) => entry.id === id).map((entry) => ({ ...entry.link }));
  const read = (id: string): ConversationRecord | undefined => {
    const conversation = conversations.get(id);
    return conversation ? { ...conversation, links: linksFor(id) } : undefined;
  };
  const requireConversation = (id: string) => {
    const conversation = conversations.get(id);
    if (!conversation) throw new UnknownConversationError(id);
    return conversation;
  };
  const attachLink = (id: string, link: ConversationLink) => {
    const existing = links.get(linkKey(link));
    if (existing) {
      if (existing.id !== id) throw new ConversationLinkConflictError(link);
      return;
    }
    if (linksFor(id).some((current) => current.provider === link.provider)) {
      throw new ConversationLinkConflictError(link);
    }
    links.set(linkKey(link), { id, link: { ...link } });
  };

  return {
    getHostId() {
      return hostId;
    },

    getMeta(key) {
      return meta.get(key);
    },

    setMeta(key, value) {
      meta.set(key, value);
    },

    ensureMainConversation() {
      const main = ensureMain();
      return read(main.id)!;
    },

    getMainConversation() {
      const main = ensureMain();
      return read(main.id)!;
    },

    create(createOptions = {}) {
      const id = createOptions.id ?? createId();
      if (!conversations.has(id)) {
        const kind: ConversationKind = createOptions.kind ?? 'side';
        if (kind === 'main') {
          for (const existing of conversations.values()) {
            if (existing.kind === 'main') {
              throw new Error('UNIQUE constraint failed: conversations.kind');
            }
          }
        }
        if (createOptions.link) {
          const existing = links.get(linkKey(createOptions.link));
          if (existing) throw new ConversationLinkConflictError(createOptions.link);
        }
        const now = createOptions.createdAt ?? Date.now();
        const memoryPolicy: MemoryPolicy =
          createOptions.memoryPolicy ?? (kind === 'main' ? 'include' : 'exclude');
        conversations.set(id, {
          id,
          ...(createOptions.title !== undefined ? { title: createOptions.title } : {}),
          source: createOptions.source ?? 'app',
          kind,
          memoryPolicy,
          ...(createOptions.parentMessageId !== undefined
            ? { parentMessageId: createOptions.parentMessageId }
            : {}),
          ...(createOptions.pinnedAt !== undefined ? { pinnedAt: createOptions.pinnedAt } : {}),
          ...(createOptions.model !== undefined ? { model: createOptions.model } : {}),
          lastReadSeq: 0,
          createdAt: now,
          updatedAt: now,
        });
      }
      if (createOptions.link) attachLink(id, createOptions.link);
      return read(id)!;
    },

    get: read,

    listConversations(listOptions = {}) {
      const titleTerms =
        listOptions.titleQuery !== undefined
          ? parseSearchTerms(listOptions.titleQuery).map((term) => term.toLowerCase())
          : [];
      const items = [...conversations.values()]
        .filter((conversation) => listOptions.includeArchived || conversation.archivedAt === undefined)
        .filter((conversation) => (listOptions.kind ? conversation.kind === listOptions.kind : true))
        .filter((conversation) => {
          if (titleTerms.length === 0) return true;
          const lowerTitle = (conversation.title ?? '').toLowerCase();
          return titleTerms.every((term) => lowerTitle.includes(term));
        })
        .filter((conversation) => {
          const activityAt = conversation.lastMessageAt ?? conversation.updatedAt;
          if (listOptions.updatedAfter !== undefined && activityAt < listOptions.updatedAfter) {
            return false;
          }
          if (listOptions.updatedBefore !== undefined && activityAt > listOptions.updatedBefore) {
            return false;
          }
          return true;
        })
        .map((conversation): ConversationListItem => {
          const convMessages = messages
            .filter((msg) => msg.conversationId === conversation.id)
            .sort((a, b) => a.seq - b.seq);
          const last = convMessages[convMessages.length - 1];
          const preview = last ? messagePreview(last.content) : undefined;
          const unreadCount = convMessages.filter(
            (msg) => msg.seq > conversation.lastReadSeq && msg.role === 'assistant',
          ).length;
          return {
            ...conversation,
            links: linksFor(conversation.id),
            ...(preview !== undefined ? { lastMessagePreview: preview } : {}),
            ...(last ? { lastMessageRole: last.role } : {}),
            messageCount: convMessages.length,
            latestSeq: last?.seq ?? 0,
            unreadCount,
          };
        })
        .sort((left, right) => {
          const leftMain = left.kind === 'main' ? 0 : 1;
          const rightMain = right.kind === 'main' ? 0 : 1;
          if (leftMain !== rightMain) return leftMain - rightMain;
          const leftPinned = left.pinnedAt !== undefined ? 0 : 1;
          const rightPinned = right.pinnedAt !== undefined ? 0 : 1;
          if (leftPinned !== rightPinned) return leftPinned - rightPinned;
          if ((right.pinnedAt ?? 0) !== (left.pinnedAt ?? 0)) {
            return (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0);
          }
          return (
            (right.lastMessageAt ?? right.updatedAt) - (left.lastMessageAt ?? left.updatedAt) ||
            left.id.localeCompare(right.id)
          );
        });

      return listOptions.limit !== undefined ? items.slice(0, Math.max(0, listOptions.limit)) : items;
    },

    updateConversation(id, patch) {
      const conversation = requireConversation(id);
      if (
        conversation.kind === 'main' &&
        patch.archivedAt !== undefined &&
        patch.archivedAt !== null
      ) {
        throw new MainConversationProtectedError('archive');
      }
      if (patch.title !== undefined) {
        if (patch.title === null) {
          delete conversation.title;
        } else {
          conversation.title = patch.title;
        }
      }
      if (patch.model !== undefined) {
        if (patch.model === null) {
          delete conversation.model;
        } else {
          conversation.model = patch.model;
        }
      }
      if (patch.archivedAt !== undefined) {
        if (patch.archivedAt === null) {
          delete conversation.archivedAt;
        } else {
          conversation.archivedAt = patch.archivedAt;
        }
      }
      if (patch.source !== undefined) {
        conversation.source = patch.source;
      }
      if (patch.memoryPolicy !== undefined) {
        conversation.memoryPolicy = patch.memoryPolicy;
      }
      if (patch.pinnedAt !== undefined) {
        if (patch.pinnedAt === null) {
          delete conversation.pinnedAt;
        } else {
          conversation.pinnedAt = patch.pinnedAt;
        }
      }
      conversation.updatedAt = Date.now();
      return read(id)!;
    },

    deleteConversation(id) {
      const existing = conversations.get(id);
      if (!existing) return false;
      if (existing.kind === 'main') {
        throw new MainConversationProtectedError('delete');
      }
      conversations.delete(id);
      const removedMessageIds = new Set<string>();
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.conversationId === id) {
          removedMessageIds.add(messages[i]!.id);
          messages.splice(i, 1);
        }
      }
      for (const conversation of conversations.values()) {
        if (conversation.parentMessageId && removedMessageIds.has(conversation.parentMessageId)) {
          delete conversation.parentMessageId;
        }
      }
      for (const [key, entry] of links) {
        if (entry.id === id) links.delete(key);
      }
      for (const [key, entry] of sessions) {
        if (entry.conversationId === id) sessions.delete(key);
      }
      for (const [attId, att] of attachments) {
        if (att.conversationId === id) attachments.delete(attId);
      }
      for (const [segId, seg] of segments) {
        if (seg.conversationId === id) segments.delete(segId);
      }
      return true;
    },

    markRead(id, seq) {
      const conversation = requireConversation(id);
      if (seq > conversation.lastReadSeq) {
        conversation.lastReadSeq = seq;
      }
    },

    findByLink(link) {
      const entry = links.get(linkKey(link));
      return entry ? read(entry.id) : undefined;
    },

    link(id, link) {
      requireConversation(id);
      attachLink(id, link);
      conversations.get(id)!.updatedAt = Date.now();
    },

    setModel(id, model) {
      const conversation = requireConversation(id);
      conversation.model = model;
      conversation.updatedAt = Date.now();
    },

    getSession(id, backend) {
      const entry = sessions.get(sessionKey(id, backend));
      return entry ? { ...entry.session } : undefined;
    },

    putSession(id, session) {
      requireConversation(id);
      const now = Date.now();
      const key = sessionKey(id, session.backend);
      sessions.set(key, {
        conversationId: id,
        session: { ...session },
        createdAt: sessions.get(key)?.createdAt ?? now,
        updatedAt: now,
      });
      conversations.get(id)!.updatedAt = now;
    },

    removeSession(id, backend) {
      sessions.delete(sessionKey(id, backend));
    },

    listSessions(backend) {
      return [...sessions.values()]
        .filter((entry) => entry.session.backend === backend)
        .sort(
          (left, right) =>
            right.updatedAt - left.updatedAt || left.conversationId.localeCompare(right.conversationId),
        )
        .map((entry) => ({
          conversationId: entry.conversationId,
          links: linksFor(entry.conversationId),
          sessionId: entry.session.sessionId,
          backend: entry.session.backend,
          model: entry.session.model,
          agentName: entry.session.agentName,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        }));
    },

    appendMessage(input) {
      const conversation = requireConversation(input.conversationId);
      if (input.commandId !== undefined) {
        const existing = messages.find(
          (msg) => msg.conversationId === input.conversationId && msg.commandId === input.commandId,
        );
        if (existing) return { ...existing };
      }

      const createdAt = input.createdAt ?? Date.now();
      const updatedAt = input.updatedAt ?? createdAt;
      const record: ChatMessageRecord = {
        seq: ++nextSeq,
        id: input.id ?? randomUUID(),
        conversationId: input.conversationId,
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        ...(input.commandId !== undefined ? { commandId: input.commandId } : {}),
        role: input.role,
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        status: input.status ?? 'completed',
        content: input.content,
        ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
        createdAt,
        updatedAt,
      };
      messages.push(record);
      if (conversation.lastMessageAt === undefined || createdAt > conversation.lastMessageAt) {
        conversation.lastMessageAt = createdAt;
      }
      if (updatedAt > conversation.updatedAt) {
        conversation.updatedAt = updatedAt;
      }
      if (input.role === 'user' && conversation.title === undefined) {
        const derivedTitle = deriveTitleFromMessage(input.content);
        if (derivedTitle) conversation.title = derivedTitle;
      }
      return { ...record };
    },

    updateMessage(id, patch) {
      const message = messages.find((item) => item.id === id);
      if (!message) return undefined;
      if (patch.content !== undefined) message.content = patch.content;
      if (patch.status !== undefined) message.status = patch.status;
      message.updatedAt = patch.updatedAt ?? Date.now();
      const conversation = conversations.get(message.conversationId);
      if (conversation && message.updatedAt > conversation.updatedAt) {
        conversation.updatedAt = message.updatedAt;
      }
      return { ...message };
    },

    getMessageById(id) {
      const found = messages.find((msg) => msg.id === id);
      return found ? { ...found } : undefined;
    },

    getMessageByCommandId(conversationId, commandId) {
      const found = messages.find(
        (msg) => msg.conversationId === conversationId && msg.commandId === commandId,
      );
      return found ? { ...found } : undefined;
    },

    listMessages(conversationId, listOptions = {}) {
      let filtered = messages
        .filter((msg) => msg.conversationId === conversationId)
        .filter((msg) => (listOptions.afterSeq !== undefined ? msg.seq > listOptions.afterSeq : true))
        .filter((msg) => (listOptions.beforeSeq !== undefined ? msg.seq < listOptions.beforeSeq : true))
        .filter((msg) =>
          listOptions.startTime !== undefined ? msg.createdAt >= listOptions.startTime : true,
        )
        .filter((msg) =>
          listOptions.endTime !== undefined ? msg.createdAt <= listOptions.endTime : true,
        )
        .sort((a, b) => a.seq - b.seq);

      let hasMore = false;
      if (listOptions.limit !== undefined) {
        const limit = Math.max(0, listOptions.limit);
        if (listOptions.afterSeq === undefined && listOptions.startTime === undefined) {
          hasMore = filtered.length > limit;
          filtered = filtered.slice(Math.max(0, filtered.length - limit));
        } else {
          hasMore = filtered.length > limit;
          filtered = filtered.slice(0, limit);
        }
      }

      const page = filtered.map((msg) => ({ ...msg }));
      return {
        messages: page,
        hasMore,
        oldestSeq: page[0]?.seq ?? null,
        latestSeq: page[page.length - 1]?.seq ?? null,
      };
    },

    getMessageWindow(conversationId, aroundSeq, before = 5, after = 5) {
      const safeBefore = Math.max(0, Math.floor(before));
      const safeAfter = Math.max(0, Math.floor(after));
      const convMessages = messages
        .filter((msg) => msg.conversationId === conversationId)
        .sort((a, b) => a.seq - b.seq);
      const prev =
        safeBefore > 0
          ? convMessages.filter((msg) => msg.seq < aroundSeq).slice(-safeBefore)
          : [];
      const center = convMessages.filter((msg) => msg.seq === aroundSeq);
      const next =
        safeAfter > 0
          ? convMessages.filter((msg) => msg.seq > aroundSeq).slice(0, safeAfter)
          : [];
      return [...prev, ...center, ...next].map((msg) => ({ ...msg }));
    },

    listMessagesForMemory(listOptions = {}) {
      let filtered = messages
        .filter((msg) => {
          const conversation = conversations.get(msg.conversationId);
          return conversation?.memoryPolicy === 'include' && msg.status === 'completed';
        })
        .filter((msg) => (listOptions.afterSeq !== undefined ? msg.seq > listOptions.afterSeq : true))
        .filter((msg) => (listOptions.startTime !== undefined ? msg.createdAt >= listOptions.startTime : true))
        .filter((msg) => (listOptions.endTime !== undefined ? msg.createdAt < listOptions.endTime : true))
        .sort((a, b) => a.seq - b.seq);

      if (listOptions.limit !== undefined) {
        filtered = filtered.slice(0, Math.max(0, listOptions.limit));
      }

      return filtered.map((msg) => {
        const conversation = conversations.get(msg.conversationId)!;
        return {
          ...msg,
          conversationKind: conversation.kind,
          ...(conversation.title !== undefined ? { conversationTitle: conversation.title } : {}),
        };
      });
    },

    searchMessages(searchOptions) {
      const terms = parseSearchTerms(searchOptions.query);
      if (terms.length === 0) return [];
      const limit =
        searchOptions.limit !== undefined
          ? Math.max(0, searchOptions.limit)
          : DEFAULT_SEARCH_LIMIT;
      if (limit === 0) return [];

      const scope = searchOptions.scope ?? 'all';
      const sort = searchOptions.sort ?? 'recent';
      const lowerTerms = terms.map((term) => term.toLowerCase());
      const statusSet =
        searchOptions.statuses && searchOptions.statuses.length > 0
          ? new Set(searchOptions.statuses)
          : undefined;

      const eligible = messages.filter((message) => {
        if (
          searchOptions.conversationId !== undefined &&
          message.conversationId !== searchOptions.conversationId
        ) {
          return false;
        }
        const conversation = conversations.get(message.conversationId);
        if (!conversation) return false;
        if ((scope === 'main' || scope === 'side') && conversation.kind !== scope) {
          return false;
        }
        if (searchOptions.includeArchived === false && conversation.archivedAt !== undefined) {
          return false;
        }
        if (searchOptions.startTime !== undefined && message.createdAt < searchOptions.startTime) {
          return false;
        }
        if (searchOptions.endTime !== undefined && message.createdAt > searchOptions.endTime) {
          return false;
        }
        if (
          searchOptions.role !== undefined &&
          searchOptions.role !== 'all' &&
          message.role !== searchOptions.role
        ) {
          return false;
        }
        if (statusSet && !statusSet.has(message.status)) {
          return false;
        }
        if (
          searchOptions.excludeTurnId !== undefined &&
          message.turnId === searchOptions.excludeTurnId
        ) {
          return false;
        }
        if (searchOptions.beforeSeq !== undefined && message.seq >= searchOptions.beforeSeq) {
          return false;
        }
        return true;
      });

      const scoreMatches = (message: ChatMessageRecord) => {
        const lowerContent = message.content.toLowerCase();
        let matchedDistinct = 0;
        let totalHits = 0;
        for (const term of lowerTerms) {
          const hits = countSubstringOccurrences(lowerContent, term);
          if (hits > 0) {
            matchedDistinct += 1;
            totalHits += hits;
          }
        }
        return { matchedDistinct, totalHits };
      };

      let matchMode: MessageSearchMatchMode = 'exact_all';
      let scored = eligible
        .map((message) => ({ message, ...scoreMatches(message) }))
        .filter((entry) => entry.matchedDistinct === lowerTerms.length);

      if (scored.length === 0 && searchOptions.allowRelaxedFallback && lowerTerms.length >= 2) {
        matchMode = 'relaxed';
        scored = eligible
          .map((message) => ({ message, ...scoreMatches(message) }))
          .filter((entry) => entry.matchedDistinct > 0);
      }

      scored.sort((a, b) => {
        if (matchMode === 'relaxed' && b.matchedDistinct !== a.matchedDistinct) {
          return b.matchedDistinct - a.matchedDistinct;
        }
        if (sort === 'relevance' && b.totalHits !== a.totalHits) {
          return b.totalHits - a.totalHits;
        }
        return b.message.seq - a.message.seq;
      });

      return scored.slice(0, limit).map(({ message }) => {
        const conversation = conversations.get(message.conversationId)!;
        return {
          message: { ...message },
          conversationId: message.conversationId,
          conversationKind: conversation.kind,
          ...(conversation.title !== undefined ? { conversationTitle: conversation.title } : {}),
          conversationArchived: conversation.archivedAt !== undefined,
          conversationMemoryPolicy: conversation.memoryPolicy,
          matchMode,
          snippet: buildSnippet(message.content, terms),
        };
      });
    },

    latestSeq() {
      return messages.reduce((max, msg) => Math.max(max, msg.seq), 0);
    },

    countMessages(conversationId) {
      return messages.filter((msg) => msg.conversationId === conversationId).length;
    },

    replaceImportedMessages(conversationId, imported) {
      const conversation = requireConversation(conversationId);
      const sorted = imported
        .map((message, index) => ({ message, index }))
        .sort((a, b) => a.message.createdAt - b.message.createdAt || a.index - b.index)
        .map((item) => item.message);

      const hasNonTranscriptExternalId = sorted.some(
        (message) =>
          message.externalId !== undefined && !message.externalId.startsWith('transcript:'),
      );
      if (hasNonTranscriptExternalId) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const item = messages[i];
          if (item?.conversationId === conversationId && item.externalId?.startsWith('transcript:')) {
            messages.splice(i, 1);
          }
        }
      }

      let inserted = 0;
      for (const message of sorted) {
        if (message.externalId !== undefined) {
          const existing = messages.find(
            (item) =>
              item.conversationId === conversationId && item.externalId === message.externalId,
          );
          if (existing) {
            existing.role = message.role;
            existing.content = message.content;
            existing.createdAt = message.createdAt;
            existing.updatedAt = message.createdAt;
            continue;
          }
        } else if (message.id !== undefined) {
          const existing = messages.find(
            (item) => item.conversationId === conversationId && item.id === message.id,
          );
          if (existing) {
            existing.role = message.role;
            existing.content = message.content;
            existing.createdAt = message.createdAt;
            existing.updatedAt = message.createdAt;
            continue;
          }
        }

        messages.push({
          seq: ++nextSeq,
          id: message.id ?? randomUUID(),
          conversationId,
          role: message.role,
          status: 'completed',
          content: message.content,
          ...(message.externalId !== undefined ? { externalId: message.externalId } : {}),
          createdAt: message.createdAt,
          updatedAt: message.createdAt,
        });
        inserted += 1;
      }

      const convMessages = messages.filter((item) => item.conversationId === conversationId);
      if (convMessages.length > 0) {
        const maxCreatedAt = convMessages.reduce(
          (max, item) => Math.max(max, item.createdAt),
          convMessages[0]!.createdAt,
        );
        conversation.lastMessageAt = maxCreatedAt;
        if (maxCreatedAt > conversation.updatedAt) {
          conversation.updatedAt = maxCreatedAt;
        }
      }

      if (conversation.title === undefined) {
        const firstUser = convMessages
          .filter((item) => item.role === 'user')
          .sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq)[0];
        if (firstUser) {
          const derivedTitle = deriveTitleFromMessage(firstUser.content);
          if (derivedTitle) conversation.title = derivedTitle;
        }
      }

      return inserted;
    },

    createAttachment(input) {
      requireConversation(input.conversationId);
      const record: ConversationAttachmentRecord = {
        id: input.id ?? randomUUID(),
        conversationId: input.conversationId,
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        filename: input.filename,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        storagePath: input.storagePath,
        createdAt: input.createdAt ?? Date.now(),
      };
      attachments.set(record.id, record);
      return { ...record };
    },

    getAttachment(id) {
      const record = attachments.get(id);
      return record ? { ...record } : undefined;
    },

    listAttachmentsForConversation(conversationId) {
      return [...attachments.values()]
        .filter((item) => item.conversationId === conversationId)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map((item) => ({ ...item }));
    },

    listAttachmentsForMessage(messageId) {
      return [...attachments.values()]
        .filter((item) => item.messageId === messageId)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map((item) => ({ ...item }));
    },

    attachToMessage(attachmentIds, messageId) {
      if (attachmentIds.length === 0) return;
      const message = messages.find((item) => item.id === messageId);
      if (!message) {
        throw new Error(`Message ${messageId} does not exist.`);
      }
      for (const attachmentId of attachmentIds) {
        const attachment = attachments.get(attachmentId);
        if (attachment && attachment.conversationId === message.conversationId) {
          attachment.messageId = messageId;
        }
      }
    },

    getActiveSegment(conversationId, backend) {
      const matching = [...segments.values()]
        .filter(
          (seg) =>
            seg.conversationId === conversationId &&
            seg.status === 'active' &&
            (backend === undefined || seg.backend === backend),
        )
        .sort((a, b) => b.segmentIndex - a.segmentIndex);
      return matching[0] ? { ...matching[0] } : undefined;
    },

    listSegments(conversationId, limitOrOptions) {
      const segmentOptions = normalizeListSegmentsOptions(limitOrOptions);
      const items = [...segments.values()]
        .filter((seg) => seg.conversationId === conversationId)
        .filter((seg) => segmentOverlapsRange(seg, segmentOptions.startTime, segmentOptions.endTime))
        .sort((a, b) => b.segmentIndex - a.segmentIndex)
        .map((seg) => ({ ...seg }));
      return segmentOptions.limit !== undefined
        ? items.slice(0, Math.max(0, segmentOptions.limit))
        : items;
    },

    searchSegments(searchOptions) {
      const terms = parseSearchTerms(searchOptions.query);
      if (terms.length === 0) return [];
      const limit =
        searchOptions.limit !== undefined
          ? Math.max(0, searchOptions.limit)
          : DEFAULT_SEARCH_LIMIT;
      if (limit === 0) return [];
      const lowerTerms = terms.map((term) => term.toLowerCase());

      const eligible = [...segments.values()].filter((seg) => {
        if (!seg.handoffSummary || !seg.handoffSummary.trim()) return false;
        if (
          searchOptions.conversationId !== undefined &&
          seg.conversationId !== searchOptions.conversationId
        ) {
          return false;
        }
        return segmentOverlapsRange(seg, searchOptions.startTime, searchOptions.endTime);
      });

      const scoreSegment = (seg: ConversationSegmentRecord) => {
        const lower = (seg.handoffSummary ?? '').toLowerCase();
        return lowerTerms.filter((term) => lower.includes(term)).length;
      };

      let matchMode: MessageSearchMatchMode = 'exact_all';
      let scored = eligible
        .map((seg) => ({ seg, matched: scoreSegment(seg) }))
        .filter((entry) => entry.matched === lowerTerms.length);

      if (scored.length === 0 && searchOptions.allowRelaxedFallback && lowerTerms.length >= 2) {
        matchMode = 'relaxed';
        scored = eligible
          .map((seg) => ({ seg, matched: scoreSegment(seg) }))
          .filter((entry) => entry.matched > 0);
      }

      scored.sort((a, b) => {
        if (matchMode === 'relaxed' && b.matched !== a.matched) {
          return b.matched - a.matched;
        }
        const endA = a.seg.closedAt ?? a.seg.lastTurnAt ?? a.seg.createdAt;
        const endB = b.seg.closedAt ?? b.seg.lastTurnAt ?? b.seg.createdAt;
        return endB - endA || b.seg.segmentIndex - a.seg.segmentIndex;
      });

      return scored.slice(0, limit).map(({ seg }) => {
        const conversation = conversations.get(seg.conversationId)!;
        return {
          segment: { ...seg },
          conversationKind: conversation.kind,
          ...(conversation.title !== undefined ? { conversationTitle: conversation.title } : {}),
          conversationArchived: conversation.archivedAt !== undefined,
          matchMode,
          snippet: buildSnippet(seg.handoffSummary ?? '', terms),
        };
      });
    },

    createSegment(input) {
      requireConversation(input.conversationId);
      const existingIndexes = [...segments.values()]
        .filter((seg) => seg.conversationId === input.conversationId)
        .map((seg) => seg.segmentIndex);
      const nextIndex = existingIndexes.length > 0 ? Math.max(...existingIndexes) + 1 : 1;
      const segmentIndex = input.segmentIndex ?? nextIndex;
      if (existingIndexes.includes(segmentIndex)) {
        throw new Error('UNIQUE constraint failed: conversation_segments.conversation_id, conversation_segments.segment_index');
      }
      const record: ConversationSegmentRecord = {
        id: input.id ?? randomUUID(),
        conversationId: input.conversationId,
        segmentIndex,
        backend: input.backend,
        sessionId: input.sessionId,
        ...(input.resumeRef !== undefined ? { resumeRef: input.resumeRef } : {}),
        model: input.model,
        status: input.status ?? 'active',
        startSeq: input.startSeq,
        turnCount: input.turnCount ?? 0,
        lastInputTokens: input.lastInputTokens ?? 0,
        lastCacheReadTokens: input.lastCacheReadTokens ?? 0,
        lastCacheWriteTokens: input.lastCacheWriteTokens ?? 0,
        ...(input.handoffSummary !== undefined ? { handoffSummary: input.handoffSummary } : {}),
        ...(input.lastTurnAt !== undefined ? { lastTurnAt: input.lastTurnAt } : {}),
        createdAt: input.createdAt ?? Date.now(),
      };
      segments.set(record.id, record);
      return { ...record };
    },

    updateSegment(id, patch) {
      const existing = segments.get(id);
      if (!existing) return undefined;
      if (patch.sessionId !== undefined) existing.sessionId = patch.sessionId;
      if (patch.resumeRef !== undefined) {
        if (patch.resumeRef === null) delete existing.resumeRef;
        else existing.resumeRef = patch.resumeRef;
      }
      if (patch.model !== undefined) existing.model = patch.model;
      if (patch.status !== undefined) existing.status = patch.status;
      if (patch.endSeq !== undefined) {
        if (patch.endSeq === null) delete existing.endSeq;
        else existing.endSeq = patch.endSeq;
      }
      if (patch.turnCount !== undefined) existing.turnCount = patch.turnCount;
      if (patch.lastInputTokens !== undefined) existing.lastInputTokens = patch.lastInputTokens;
      if (patch.lastCacheReadTokens !== undefined) existing.lastCacheReadTokens = patch.lastCacheReadTokens;
      if (patch.lastCacheWriteTokens !== undefined) existing.lastCacheWriteTokens = patch.lastCacheWriteTokens;
      if (patch.handoffSummary !== undefined) {
        if (patch.handoffSummary === null) delete existing.handoffSummary;
        else existing.handoffSummary = patch.handoffSummary;
      }
      if (patch.lastTurnAt !== undefined) {
        if (patch.lastTurnAt === null) delete existing.lastTurnAt;
        else existing.lastTurnAt = patch.lastTurnAt;
      }
      if (patch.closedAt !== undefined) {
        if (patch.closedAt === null) delete existing.closedAt;
        else existing.closedAt = patch.closedAt;
      }
      return { ...existing };
    },

    closeSegment(id, patch = {}) {
      const existing = segments.get(id);
      if (!existing) return undefined;
      existing.status = patch.status ?? 'rolled_over';
      if (patch.endSeq !== undefined) existing.endSeq = patch.endSeq;
      if (patch.handoffSummary !== undefined) existing.handoffSummary = patch.handoffSummary;
      existing.closedAt = patch.closedAt ?? Date.now();
      return { ...existing };
    },

    enqueueMainDelta(input) {
      const record: MainPendingDeltaRecord = {
        id: input.id ?? randomUUID(),
        kind: input.kind,
        ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
        summary: input.summary,
        createdAt: input.createdAt ?? Date.now(),
      };
      pendingDeltas.set(record.id, record);
      return { ...record };
    },

    listUnconsumedMainDeltas() {
      return [...pendingDeltas.values()]
        .filter((delta) => delta.consumedSegmentId === undefined)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map((delta) => ({ ...delta }));
    },

    consumeMainDeltas(ids, segmentId) {
      if (ids.length === 0) return 0;
      const now = Date.now();
      let consumed = 0;
      for (const id of ids) {
        const delta = pendingDeltas.get(id);
        if (delta && delta.consumedSegmentId === undefined) {
          delta.consumedSegmentId = segmentId;
          delta.consumedAt = now;
          consumed += 1;
        }
      }
      return consumed;
    },

    close() {},
  };
}
