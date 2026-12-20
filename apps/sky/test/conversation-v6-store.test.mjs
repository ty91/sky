import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createInMemoryConversationStore,
  openConversationStore,
} from '../dist/conversation/store.js';

function tempDatabase() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sky-v6-store-'));
  return { dir, dbPath: path.join(dir, 'sky.db') };
}

function createV5Database(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE schema_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO schema_meta (name, value) VALUES ('conversation_schema_version', '5');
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

    INSERT INTO conversations (id, model, created_at, updated_at) VALUES
      ('conv-dm', 'anthropic/claude-opus-4-7', 1000, 2000),
      ('conv-ch', 'anthropic/claude-sonnet-4-6', 1100, 2100),
      ('conv-local', NULL, 1200, 2200);

    INSERT INTO conversation_links (provider, external_id, conversation_id, created_at) VALUES
      ('slack', 'D999:1777901000.000100', 'conv-dm', 1000),
      ('slack', 'C888:1777902000.000200', 'conv-ch', 1100);

    INSERT INTO conversation_sessions
      (conversation_id, backend, session_id, resume_ref, model, agent_name, system_prompt, created_at, updated_at)
    VALUES
      ('conv-dm', 'claude-agent-sdk', 'claude-dm-1', NULL, 'anthropic/claude-opus-4-7', 'main', 'frozen', 1000, 2000),
      ('conv-ch', 'pi', 'pi-ch-1', '/tmp/pi.jsonl', 'anthropic/claude-sonnet-4-6', 'main', NULL, 1100, 2100);
  `);
  db.close();
}

test('v5 to v6 migration preserves conversations, links, sessions, tags slack_dm, and persists host_id', () => {
  const { dir, dbPath } = tempDatabase();
  try {
    createV5Database(dbPath);

    const store = openConversationStore(dbPath);
    const hostId = store.getHostId();
    assert.match(hostId, /^[0-9a-f-]{36}$/i);

    const dm = store.get('conv-dm');
    assert.equal(dm?.source, 'slack_dm');
    assert.equal(dm?.model, 'anthropic/claude-opus-4-7');
    assert.equal(dm?.lastReadSeq, 0);
    assert.deepEqual(dm?.links, [{ provider: 'slack', externalId: 'D999:1777901000.000100' }]);
    assert.equal(store.getSession('conv-dm', 'claude-agent-sdk')?.sessionId, 'claude-dm-1');

    const ch = store.get('conv-ch');
    assert.equal(ch?.source, 'app');
    assert.deepEqual(ch?.links, [{ provider: 'slack', externalId: 'C888:1777902000.000200' }]);
    assert.equal(store.getSession('conv-ch', 'pi')?.sessionId, 'pi-ch-1');

    const local = store.get('conv-local');
    assert.equal(local?.source, 'app');
    assert.deepEqual(local?.links, []);

    store.close();

    const reopened = openConversationStore(dbPath);
    assert.equal(reopened.getHostId(), hostId);
    assert.equal(reopened.get('conv-dm')?.source, 'slack_dm');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function defineStoreContractTests(name, createStore) {
  test(`${name}: messages, pagination, commandId idempotency, auto-title, unread counts, and list ordering`, () => {
    const store = createStore();
    try {
      const convA = store.create({ id: 'conv-a', createdAt: 100 });
      const convB = store.create({ id: 'conv-b', createdAt: 200 });

      const longFirstMessage = `   First   line\nwith   ${'x'.repeat(100)}`;
      const msg1 = store.appendMessage({
        conversationId: convA.id,
        commandId: 'cmd-1',
        role: 'user',
        content: longFirstMessage,
        createdAt: 1000,
      });
      assert.equal(msg1.seq, 1);
      assert.equal(store.get(convA.id)?.title?.length, 80);
      assert.ok(store.get(convA.id)?.title?.startsWith('First line with xxx'));

      const duplicate = store.appendMessage({
        conversationId: convA.id,
        commandId: 'cmd-1',
        role: 'user',
        content: 'different content should be ignored',
        createdAt: 1050,
      });
      assert.equal(duplicate.id, msg1.id);
      assert.equal(duplicate.seq, msg1.seq);
      assert.equal(store.getMessageByCommandId(convA.id, 'cmd-1')?.id, msg1.id);
      assert.equal(store.countMessages(convA.id), 1);

      const msg2 = store.appendMessage({
        conversationId: convA.id,
        role: 'assistant',
        status: 'streaming',
        content: '',
        createdAt: 1100,
      });
      const updatedMsg2 = store.updateMessage(msg2.id, {
        content: 'Assistant reply 1',
        status: 'completed',
        updatedAt: 1150,
      });
      assert.equal(updatedMsg2?.content, 'Assistant reply 1');
      assert.equal(updatedMsg2?.status, 'completed');

      const msg3 = store.appendMessage({
        conversationId: convA.id,
        role: 'user',
        content: 'Second user turn',
        createdAt: 1200,
      });
      const msg4 = store.appendMessage({
        conversationId: convA.id,
        role: 'assistant',
        content: 'Assistant reply 2',
        createdAt: 1300,
      });

      store.appendMessage({
        conversationId: convB.id,
        role: 'user',
        content: 'Older conversation B message',
        createdAt: 500,
      });

      assert.equal(store.latestSeq(), 5);

      const allA = store.listMessages(convA.id);
      assert.deepEqual(
        allA.messages.map((m) => m.seq),
        [msg1.seq, msg2.seq, msg3.seq, msg4.seq],
      );
      assert.equal(allA.hasMore, false);
      assert.equal(allA.oldestSeq, msg1.seq);
      assert.equal(allA.latestSeq, msg4.seq);

      const latestTwo = store.listMessages(convA.id, { limit: 2 });
      assert.deepEqual(
        latestTwo.messages.map((m) => m.seq),
        [msg3.seq, msg4.seq],
      );
      assert.equal(latestTwo.hasMore, true);
      assert.equal(latestTwo.oldestSeq, msg3.seq);
      assert.equal(latestTwo.latestSeq, msg4.seq);

      const beforeThree = store.listMessages(convA.id, { beforeSeq: msg3.seq, limit: 2 });
      assert.deepEqual(
        beforeThree.messages.map((m) => m.seq),
        [msg1.seq, msg2.seq],
      );
      assert.equal(beforeThree.hasMore, false);

      const afterOne = store.listMessages(convA.id, { afterSeq: msg1.seq, limit: 2 });
      assert.deepEqual(
        afterOne.messages.map((m) => m.seq),
        [msg2.seq, msg3.seq],
      );
      assert.equal(afterOne.hasMore, true);

      const main = store.getMainConversation();
      const listed = store.listConversations({ kind: 'side' });
      assert.deepEqual(
        listed.map((item) => item.id),
        [convA.id, convB.id],
      );
      assert.deepEqual(
        store.listConversations().map((item) => item.id),
        [main.id, convA.id, convB.id],
      );
      assert.equal(listed[0].messageCount, 4);
      assert.equal(listed[0].latestSeq, msg4.seq);
      assert.equal(listed[0].unreadCount, 2);
      assert.equal(listed[0].lastMessagePreview, 'Assistant reply 2');
      assert.equal(listed[0].lastMessageRole, 'assistant');

      store.markRead(convA.id, msg2.seq);
      assert.equal(store.listConversations({ kind: 'side' })[0].unreadCount, 1);

      store.markRead(convA.id, msg1.seq);
      assert.equal(store.get(convA.id)?.lastReadSeq, msg2.seq);

      store.markRead(convA.id, msg4.seq);
      assert.equal(store.listConversations({ kind: 'side' })[0].unreadCount, 0);

      store.updateConversation(convB.id, { title: 'Renamed B', archivedAt: 9999 });
      assert.deepEqual(
        store.listConversations({ kind: 'side' }).map((item) => item.id),
        [convA.id],
      );
      assert.deepEqual(
        store.listConversations({ kind: 'side', includeArchived: true }).map((item) => item.id),
        [convA.id, convB.id],
      );
      assert.equal(store.get(convB.id)?.title, 'Renamed B');

      assert.equal(store.deleteConversation(convB.id), true);
      assert.equal(store.deleteConversation(convB.id), false);
      assert.equal(store.get(convB.id), undefined);
      assert.equal(store.countMessages(convB.id), 0);
    } finally {
      store.close();
    }
  });

  test(`${name}: replaceImportedMessages is idempotent and preserves app messages and sessions`, () => {
    const store = createStore();
    try {
      const conv = store.create({ id: 'conv-import' });
      store.putSession(conv.id, {
        sessionId: 'claude-keep',
        backend: 'claude-agent-sdk',
        model: 'anthropic/claude-opus-4-7',
        agentName: 'main',
      });

      const appMsg = store.appendMessage({
        conversationId: conv.id,
        role: 'user',
        content: 'Newer app message',
        createdAt: 5000,
      });

      const transcriptInserted = store.replaceImportedMessages(conv.id, [
        { role: 'user', content: 'Old transcript prompt', externalId: 'transcript:s1:0', createdAt: 1000 },
      ]);
      assert.equal(transcriptInserted, 1);

      const slackMessages = [
        { role: 'user', content: 'Slack prompt', externalId: 'slack:D1:1000.001', createdAt: 1000 },
        { role: 'assistant', content: 'Slack reply', externalId: 'slack:D1:1001.001', createdAt: 2000 },
      ];
      assert.equal(store.replaceImportedMessages(conv.id, slackMessages), 2);
      assert.equal(store.replaceImportedMessages(conv.id, slackMessages), 0);

      const all = store.listMessages(conv.id).messages;
      assert.equal(all.length, 3);
      assert.ok(all.some((m) => m.id === appMsg.id));
      assert.ok(all.some((m) => m.externalId === 'slack:D1:1000.001'));
      assert.ok(all.some((m) => m.externalId === 'slack:D1:1001.001'));
      assert.ok(!all.some((m) => m.externalId === 'transcript:s1:0'));
      assert.equal(store.getSession(conv.id, 'claude-agent-sdk')?.sessionId, 'claude-keep');
    } finally {
      store.close();
    }
  });

  test(`${name}: attachments can be created, listed, and linked to a message`, () => {
    const store = createStore();
    try {
      const conv = store.create({ id: 'conv-att' });
      const msg = store.appendMessage({
        conversationId: conv.id,
        role: 'user',
        content: 'See attached',
      });

      const att1 = store.createAttachment({
        conversationId: conv.id,
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1234,
        storagePath: '/tmp/report.pdf',
        createdAt: 100,
      });
      const att2 = store.createAttachment({
        conversationId: conv.id,
        filename: 'chart.png',
        mimeType: 'image/png',
        sizeBytes: 5678,
        storagePath: '/tmp/chart.png',
        createdAt: 200,
      });

      assert.equal(store.getAttachment(att1.id)?.filename, 'report.pdf');
      assert.equal(store.listAttachmentsForConversation(conv.id).length, 2);
      assert.equal(store.listAttachmentsForMessage(msg.id).length, 0);

      store.attachToMessage([att1.id, att2.id], msg.id);
      assert.deepEqual(
        store.listAttachmentsForMessage(msg.id).map((a) => a.id),
        [att1.id, att2.id],
      );
    } finally {
      store.close();
    }
  });
}

defineStoreContractTests('sqlite conversation store v6', () => openConversationStore(':memory:'));
defineStoreContractTests('in-memory conversation store v6', () => createInMemoryConversationStore());
