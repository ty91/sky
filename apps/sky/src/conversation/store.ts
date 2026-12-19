import { randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  createSkyHome,
  prepareSqliteDatabase,
  secureSqliteFiles,
  type SkyHome,
} from '../sky-home.js';
import type {
  AppendMessageInput,
  ChatMessageRecord,
  ChatMessageRole,
  ChatMessageStatus,
  ConversationAttachmentRecord,
  ConversationLink,
  ConversationListItem,
  ConversationListOptions,
  ConversationPatch,
  ConversationRecord,
  ConversationSource,
  ConversationStore,
  ConversationSummary,
  CreateAttachmentInput,
  CreateConversationOptions,
  ImportedMessageInput,
  ListMessagesOptions,
  ListMessagesPage,
  PersistedSession,
  UpdateMessagePatch,
} from './types.js';

const CONVERSATION_SCHEMA_VERSION = '6';
export const LEGACY_SLACK_PROVIDER = 'slack';
const LEGACY_SLACK_THREAD_KEY = /^[A-Z0-9]+:\d+\.\d+$/;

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

type ConversationRow = {
  id: string;
  title: string | null;
  source: string;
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
  status: string;
  content: string;
  external_id: string | null;
  created_at: number;
  updated_at: number;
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

function createConversationTablesV6(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE conversations (
      id              TEXT PRIMARY KEY,
      title           TEXT,
      source          TEXT NOT NULL DEFAULT 'app',
      model           TEXT,
      archived_at     INTEGER,
      last_message_at INTEGER,
      last_read_seq   INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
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
  createV6AuxiliaryTables(db);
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

function ensureSchema(db: DatabaseSync, createId: () => string): void {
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
        createConversationTablesV6(db);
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
    version = CONVERSATION_SCHEMA_VERSION;
  }
  if (version !== CONVERSATION_SCHEMA_VERSION) {
    throw new Error(`Unsupported conversation schema version: ${version}`);
  }
}

type StoreStatements = {
  getConversation: StatementSync;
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
};

export type OpenConversationStoreOptions = {
  createId?: () => string;
};

function linkFromRow(row: LinkRow): ConversationLink {
  return { provider: row.provider, externalId: row.external_id };
}

function conversationFromRow(row: ConversationRow, links: ConversationLink[]): ConversationRecord {
  return {
    id: row.id,
    ...(row.title !== null ? { title: row.title } : {}),
    source: normalizeSource(row.source),
    ...(row.model !== null ? { model: row.model } : {}),
    ...(row.archived_at !== null ? { archivedAt: row.archived_at } : {}),
    ...(row.last_message_at !== null ? { lastMessageAt: row.last_message_at } : {}),
    lastReadSeq: row.last_read_seq,
    links,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function messageFromRow(row: MessageRow): ChatMessageRecord {
  return {
    seq: Number(row.seq),
    id: row.id,
    conversationId: row.conversation_id,
    ...(row.turn_id !== null ? { turnId: row.turn_id } : {}),
    ...(row.command_id !== null ? { commandId: row.command_id } : {}),
    role: row.role as ChatMessageRole,
    status: row.status as ChatMessageStatus,
    content: row.content,
    ...(row.external_id !== null ? { externalId: row.external_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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
    createdAt: row.created_at,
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
  ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC, c.id ASC
`;

export function openConversationStore(
  location: string | SkyHome = createSkyHome(),
  options: OpenConversationStoreOptions = {},
): ConversationStore {
  const createId = options.createId ?? newConversationId;
  const dbPath = prepareSqliteDatabase(location);

  const db = new DatabaseSync(dbPath);
  ensureSchema(db, createId);
  const hostId = ensureHostId(db);
  if (dbPath !== ':memory:') secureSqliteFiles(dbPath);

  const statements: StoreStatements = {
    getConversation: db.prepare(
      'SELECT id, title, source, model, archived_at, last_message_at, last_read_seq, created_at, updated_at FROM conversations WHERE id = ?',
    ),
    insertConversation: db.prepare(
      'INSERT INTO conversations (id, title, source, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
    ),
    touchConversation: db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?'),
    setModel: db.prepare('UPDATE conversations SET model = ?, updated_at = ? WHERE id = ?'),
    updateConversation: db.prepare(
      'UPDATE conversations SET title = ?, source = ?, model = ?, archived_at = ?, updated_at = ? WHERE id = ?',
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
    insertMessage: db.prepare(`
      INSERT INTO conversation_messages
        (id, conversation_id, turn_id, command_id, role, status, content, external_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
  };

  function readConversation(id: string): ConversationRecord | undefined {
    const row = statements.getConversation.get(id) as ConversationRow | undefined;
    if (!row) return undefined;
    return conversationFromRow(row, (statements.linksFor.all(id) as LinkRow[]).map(linkFromRow));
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

    create(createOptions: CreateConversationOptions = {}): ConversationRecord {
      const id = createOptions.id ?? createId();
      inTransaction(db, () => {
        const now = createOptions.createdAt ?? Date.now();
        statements.insertConversation.run(
          id,
          createOptions.title ?? null,
          createOptions.source ?? 'app',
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
      const rows =
        listOptions.limit !== undefined
          ? (statements.listConversationsLimited.all(
              includeArchivedFlag,
              Math.max(0, listOptions.limit),
            ) as ConversationListRow[])
          : (statements.listConversationsAll.all(includeArchivedFlag) as ConversationListRow[]);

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
      const nextTitle = patch.title === undefined ? existing.title : patch.title;
      const nextSource = patch.source === undefined ? existing.source : patch.source;
      const nextModel = patch.model === undefined ? existing.model : patch.model;
      const nextArchivedAt = patch.archivedAt === undefined ? existing.archived_at : patch.archivedAt;
      statements.updateConversation.run(
        nextTitle,
        nextSource,
        nextModel,
        nextArchivedAt,
        Date.now(),
        id,
      );
      return readConversation(id)!;
    },

    deleteConversation(id: string): boolean {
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

      const whereClause = conditions.join(' AND ');
      const backwardWindow = listOptions.afterSeq === undefined && listOptions.limit !== undefined;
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
  const conversations = new Map<string, Omit<ConversationRecord, 'links'>>();
  const links = new Map<string, { id: string; link: ConversationLink }>();
  const sessions = new Map<
    string,
    { conversationId: string; session: PersistedSession; createdAt: number; updatedAt: number }
  >();
  const messages: ChatMessageRecord[] = [];
  const attachments = new Map<string, ConversationAttachmentRecord>();
  let nextSeq = 0;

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

    create(createOptions = {}) {
      const id = createOptions.id ?? createId();
      if (!conversations.has(id)) {
        if (createOptions.link) {
          const existing = links.get(linkKey(createOptions.link));
          if (existing) throw new ConversationLinkConflictError(createOptions.link);
        }
        const now = createOptions.createdAt ?? Date.now();
        conversations.set(id, {
          id,
          ...(createOptions.title !== undefined ? { title: createOptions.title } : {}),
          source: createOptions.source ?? 'app',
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
      const items = [...conversations.values()]
        .filter((conversation) => listOptions.includeArchived || conversation.archivedAt === undefined)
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
        .sort(
          (left, right) =>
            (right.lastMessageAt ?? right.updatedAt) - (left.lastMessageAt ?? left.updatedAt) ||
            left.id.localeCompare(right.id),
        );

      return listOptions.limit !== undefined ? items.slice(0, Math.max(0, listOptions.limit)) : items;
    },

    updateConversation(id, patch) {
      const conversation = requireConversation(id);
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
      conversation.updatedAt = Date.now();
      return read(id)!;
    },

    deleteConversation(id) {
      if (!conversations.delete(id)) return false;
      for (const [key, entry] of links) {
        if (entry.id === id) links.delete(key);
      }
      for (const [key, entry] of sessions) {
        if (entry.conversationId === id) sessions.delete(key);
      }
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.conversationId === id) messages.splice(i, 1);
      }
      for (const [attId, att] of attachments) {
        if (att.conversationId === id) attachments.delete(attId);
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
        .sort((a, b) => a.seq - b.seq);

      let hasMore = false;
      if (listOptions.limit !== undefined) {
        const limit = Math.max(0, listOptions.limit);
        if (listOptions.afterSeq === undefined) {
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

    close() {},
  };
}
