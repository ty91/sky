import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveSlackImportToken } from '../dist/commands/import-slack-dm.js';
import {
  backfillTranscriptsToMessageStore,
  importSlackDmThreads,
  stripSlackUserPrefix,
} from '../dist/conversation/slack-dm-import.js';
import { prepareConversationStorage } from '../dist/conversation/storage-migration.js';
import { openConversationStore } from '../dist/conversation/store.js';
import { createSkyHome, prepareSkyHome } from '../dist/sky-home.js';

function createTempSkyHome() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'sky-slack-dm-import-'));
  const skyHome = createSkyHome({ rootDir });
  prepareSkyHome(skyHome);
  return { rootDir, skyHome };
}

function writeTranscript(skyHome, conversationId, sessionFile, content) {
  const dir = path.join(skyHome.transcriptsDir, conversationId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, sessionFile), content, { mode: 0o600 });
}

test('stripSlackUserPrefix strips legacy Slack user prefixes cleanly', () => {
  assert.equal(stripSlackUserPrefix('<@U12345>: 안녕하세요'), '안녕하세요');
  assert.equal(stripSlackUserPrefix('<@U12345>:안녕하세요'), '안녕하세요');
  assert.equal(stripSlackUserPrefix('DisplayName(<@U12345>): hello world'), 'hello world');
  assert.equal(stripSlackUserPrefix('태영(<@U123>): 작업 상태 알려줘'), '작업 상태 알려줘');
  assert.equal(stripSlackUserPrefix('plain message: keep colon'), 'plain message: keep colon');
});

test('backfillTranscriptsToMessageStore populates empty conversations, strips prefixes, collapses duplicate assistant messages, and tags slack_dm', () => {
  const { rootDir, skyHome } = createTempSkyHome();
  try {
    const store = openConversationStore(skyHome);
    const dmConv = store.create({
      id: 'conv-dm-1',
      link: { provider: 'slack', externalId: 'D123:1777901000.000100' },
    });
    const nonEmpty = store.create({ id: 'conv-already-filled' });
    store.appendMessage({
      conversationId: nonEmpty.id,
      role: 'user',
      content: 'Existing message',
    });

    const transcript = [
      '### user (2026-11-01T00:00:00.000Z)',
      '',
      '태영(<@U123>): 오늘 일정 정리해줘',
      '',
      '### assistant (2026-11-01T00:00:05.000Z)',
      '',
      '오늘 일정은 2건입니다.',
      '',
      '### assistant (2026-11-01T00:00:06.000Z)',
      '',
      '오늘 일정은 2건입니다.',
      '',
      '### user (2026-11-01T00:01:00.000Z)',
      '',
      '<@U123>: 고마워',
      '',
    ].join('\n');

    writeTranscript(skyHome, dmConv.id, 'session-1.md', transcript);
    writeTranscript(skyHome, nonEmpty.id, 'session-2.md', transcript);

    const firstCount = backfillTranscriptsToMessageStore(skyHome, store);
    assert.equal(firstCount, 3);

    const updated = store.get(dmConv.id);
    assert.equal(updated?.source, 'slack_dm');
    assert.equal(updated?.title, '오늘 일정 정리해줘');

    const msgs = store.listMessages(dmConv.id).messages;
    assert.deepEqual(
      msgs.map((m) => ({ role: m.role, content: m.content })),
      [
        { role: 'user', content: '오늘 일정 정리해줘' },
        { role: 'assistant', content: '오늘 일정은 2건입니다.' },
        { role: 'user', content: '고마워' },
      ],
    );

    assert.equal(store.countMessages(nonEmpty.id), 1);

    const secondCount = backfillTranscriptsToMessageStore(skyHome, store);
    assert.equal(secondCount, 0);
    store.close();
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('prepareConversationStorage automatically runs transcript backfill on boot', () => {
  const { rootDir, skyHome } = createTempSkyHome();
  try {
    const store = openConversationStore(skyHome);
    const conv = store.create({
      link: { provider: 'slack', externalId: 'D777:1777901000.000100' },
    });
    store.close();

    writeTranscript(
      skyHome,
      conv.id,
      'session-boot.md',
      '### user (2026-11-01T01:00:00.000Z)\n\n<@U999>: 부팅 테스트\n\n### assistant (2026-11-01T01:00:02.000Z)\n\n확인했습니다.\n\n',
    );

    prepareConversationStorage(skyHome);

    const verify = openConversationStore(skyHome);
    const messages = verify.listMessages(conv.id).messages;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].content, '부팅 테스트');
    assert.equal(messages[1].content, '확인했습니다.');
    assert.equal(verify.get(conv.id)?.source, 'slack_dm');
    assert.equal(verify.get(conv.id)?.title, '부팅 테스트');
    verify.close();
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('importSlackDmThreads preserves existing conversation_id and sessions, creates missing older threads, and is idempotent', async () => {
  const { rootDir, skyHome } = createTempSkyHome();
  try {
    const store = openConversationStore(skyHome);
    const existing = store.create({
      id: 'existing-dm-conv',
      link: { provider: 'slack', externalId: 'D100:1700000100.000100' },
    });
    store.putSession(existing.id, {
      sessionId: 'claude-session-keep',
      backend: 'claude-agent-sdk',
      model: 'anthropic/claude-opus-4-7',
      agentName: 'main',
      systemPrompt: 'keep me',
    });
    store.close();

    const requests = [];
    const mockFetch = async (urlString, init) => {
      assert.equal(init?.headers?.Authorization, 'Bearer xoxb-import-token');
      const url = new URL(urlString);
      const method = url.pathname.replace('/api/', '');
      const cursor = url.searchParams.get('cursor') ?? '';
      const channel = url.searchParams.get('channel') ?? '';
      const ts = url.searchParams.get('ts') ?? '';
      requests.push({ method, cursor, channel, ts });

      if (method === 'auth.test') {
        return Response.json({ ok: true, user_id: 'UBOT', bot_id: 'BBOT' });
      }
      if (method === 'conversations.list') {
        if (!cursor) {
          return Response.json({
            ok: true,
            channels: [{ id: 'D100' }],
            response_metadata: { next_cursor: 'page-2' },
          });
        }
        return Response.json({
          ok: true,
          channels: [{ id: 'D200' }],
          response_metadata: { next_cursor: '' },
        });
      }
      if (method === 'conversations.history' && channel === 'D100') {
        return Response.json({
          ok: true,
          messages: [
            {
              ts: '1700000100.000100',
              thread_ts: '1700000100.000100',
              user: 'UUSER',
              text: '기존 스레드 질문입니다',
              reply_count: 1,
            },
            {
              ts: '1690000000.000100',
              user: 'UUSER',
              text: '   예전 단독 DM 메시지\n두번째 줄   ',
            },
          ],
          response_metadata: { next_cursor: '' },
        });
      }
      if (method === 'conversations.history' && channel === 'D200') {
        return Response.json({
          ok: true,
          messages: [
            {
              ts: '1700000200.000100',
              user: 'UUSER',
              text: '다른 DM 채널 메시지',
              reply_count: 1,
            },
          ],
          response_metadata: { next_cursor: '' },
        });
      }
      if (method === 'conversations.replies' && channel === 'D100' && ts === '1700000100.000100') {
        return Response.json({
          ok: true,
          messages: [
            {
              ts: '1700000100.000100',
              thread_ts: '1700000100.000100',
              user: 'UUSER',
              text: '기존 스레드 질문입니다',
            },
            {
              ts: '1700000105.000200',
              thread_ts: '1700000100.000100',
              user: 'UBOT',
              bot_id: 'BBOT',
              text: '기존 스레드 답변입니다',
            },
          ],
          response_metadata: { next_cursor: '' },
        });
      }
      if (method === 'conversations.replies' && channel === 'D200' && ts === '1700000200.000100') {
        if (!cursor) {
          return Response.json({
            ok: true,
            messages: [
              {
                ts: '1700000200.000100',
                thread_ts: '1700000200.000100',
                user: 'UUSER',
                text: '다른 DM 채널 메시지',
              },
            ],
            response_metadata: { next_cursor: 'replies-2' },
          });
        }
        return Response.json({
          ok: true,
          messages: [
            {
              ts: '1700000205.000200',
              thread_ts: '1700000200.000100',
              subtype: 'bot_message',
              text: '페이지네이션된 답변입니다',
            },
          ],
          response_metadata: { next_cursor: '' },
        });
      }
      throw new Error(`Unexpected Slack API request: ${urlString}`);
    };

    const first = await importSlackDmThreads({
      skyHome,
      token: 'xoxb-import-token',
      fetchImpl: mockFetch,
    });
    assert.deepEqual(first, {
      channelsScanned: 2,
      importedConversations: 2,
      updatedConversations: 1,
      importedMessages: 5,
    });

    const verify = openConversationStore(skyHome);
    const preserved = verify.findByLink({
      provider: 'slack',
      externalId: 'D100:1700000100.000100',
    });
    assert.equal(preserved?.id, 'existing-dm-conv');
    assert.equal(preserved?.source, 'slack_dm');
    assert.equal(preserved?.title, '기존 스레드 질문입니다');
    assert.equal(
      verify.getSession('existing-dm-conv', 'claude-agent-sdk')?.sessionId,
      'claude-session-keep',
    );
    assert.deepEqual(
      verify.listMessages('existing-dm-conv').messages.map((m) => ({
        role: m.role,
        content: m.content,
        externalId: m.externalId,
      })),
      [
        {
          role: 'user',
          content: '기존 스레드 질문입니다',
          externalId: 'slack:D100:1700000100.000100',
        },
        {
          role: 'assistant',
          content: '기존 스레드 답변입니다',
          externalId: 'slack:D100:1700000105.000200',
        },
      ],
    );

    const older = verify.findByLink({
      provider: 'slack',
      externalId: 'D100:1690000000.000100',
    });
    assert.ok(older);
    assert.equal(older.source, 'slack_dm');
    assert.equal(older.title, '예전 단독 DM 메시지 두번째 줄');

    const paginated = verify.findByLink({
      provider: 'slack',
      externalId: 'D200:1700000200.000100',
    });
    assert.ok(paginated);
    assert.equal(verify.countMessages(paginated.id), 2);
    verify.close();

    const second = await importSlackDmThreads({
      skyHome,
      token: 'xoxb-import-token',
      fetchImpl: mockFetch,
    });
    assert.deepEqual(second, {
      channelsScanned: 2,
      importedConversations: 0,
      updatedConversations: 3,
      importedMessages: 0,
    });
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('resolveSlackImportToken prefers flag, then env, then secrets.json', () => {
  const { rootDir, skyHome } = createTempSkyHome();
  try {
    writeFileSync(
      skyHome.secretsFile,
      JSON.stringify({ slack: { botToken: 'xoxb-from-secrets' } }),
      { mode: 0o600 },
    );

    assert.equal(
      resolveSlackImportToken('xoxb-from-flag', { SLACK_BOT_TOKEN: 'xoxb-from-env' }, skyHome),
      'xoxb-from-flag',
    );
    assert.equal(
      resolveSlackImportToken(undefined, { SLACK_BOT_TOKEN: 'xoxb-from-env' }, skyHome),
      'xoxb-from-env',
    );
    assert.equal(resolveSlackImportToken(undefined, {}, skyHome), 'xoxb-from-secrets');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
