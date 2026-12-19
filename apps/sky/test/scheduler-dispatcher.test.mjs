import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeSchedulerHarness } from './helpers/scheduler.mjs';

const JOB = {
  id: 'job-1',
  title: '국제운전면허증 신청',
  kind: 'once',
  nextRunAt: 1_799_971_200_000,
  cronExpr: null,
  timezone: 'Asia/Seoul',
  targetChannel: 'app',
  threadStrategy: 'new-root',
  deliveryMode: 'agent',
  prompt: '국제운전면허증을 신청하라고 알려줘',
  status: 'running',
  createdAt: 1_700_000_000_000,
  lastRunAt: 1_799_971_200_000,
  runCount: 1,
  lastError: null,
  run: {
    id: 'run-1',
    jobId: 'job-1',
    conversationId: 'run-1-conversation',
    scheduledFor: 1_799_971_200_000,
    status: 'running',
    attempts: 1,
    startedAt: 1_799_971_200_000,
    updatedAt: 1_799_971_200_000,
    finishedAt: null,
    lastError: null,
  },
};

test('native scheduled dispatcher wakes the agent and writes a scheduled conversation', async () => {
  const harness = createNativeSchedulerHarness({
    finalText: '신청할 시간입니다.',
  });
  try {
    await harness.dispatcher.dispatch(JOB);

    assert.equal(harness.prompts.length, 1);
    assert.match(harness.prompts[0], /<system-reminder>/);
    assert.match(harness.prompts[0], /국제운전면허증 신청/);
    assert.match(harness.prompts[0], /국제운전면허증을 신청하라고 알려줘/);

    const conversation = harness.store.get('run-1-conversation');
    assert.equal(conversation?.source, 'scheduled');
    assert.equal(conversation?.title, '국제운전면허증 신청');

    const messages = harness.store.listMessages('run-1-conversation').messages;
    assert.deepEqual(
      messages.map(({ role, content, status }) => ({ role, content, status })),
      [{ role: 'assistant', content: '신청할 시간입니다.', status: 'completed' }],
    );
    assert.equal(harness.events.some((event) => event.type === 'scheduler_updated'), true);
  } finally {
    await harness.close();
  }
});

test('a retried attempt of the same run continues its conversation while a new run starts another', async () => {
  const harness = createNativeSchedulerHarness({
    finalText: '신청할 시간입니다.',
    error: (attempt) => (attempt === 1 ? new Error('model overloaded') : undefined),
  });
  try {
    await assert.rejects(harness.dispatcher.dispatch(JOB), /model overloaded/);
    await harness.dispatcher.dispatch({
      ...JOB,
      runCount: 2,
      run: { ...JOB.run, attempts: 2 },
    });
    await harness.dispatcher.dispatch({
      ...JOB,
      run: { ...JOB.run, id: 'run-2', conversationId: 'run-2-conversation' },
    });

    assert.equal(harness.prompts.length, 3);
    assert.deepEqual(
      harness.sessions.map(({ conversation }) => conversation.id),
      ['run-1-conversation', 'run-2-conversation'],
    );
    assert.equal(harness.store.get('run-1-conversation')?.source, 'scheduled');
    assert.equal(harness.store.get('run-2-conversation')?.source, 'scheduled');
  } finally {
    await harness.close();
  }
});

test('native scheduled dispatcher appends a system failure message on notifyFailure', async () => {
  const harness = createNativeSchedulerHarness({
    finalText: 'unused',
  });
  try {
    await harness.dispatcher.notifyFailure(JOB, new Error('backend unreachable'), 3);

    const messages = harness.store.listMessages('run-1-conversation').messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, 'system');
    assert.match(messages[0].content, /국제운전면허증 신청/);
    assert.match(messages[0].content, /3회/);
    assert.match(messages[0].content, /backend unreachable/);
  } finally {
    await harness.close();
  }
});
