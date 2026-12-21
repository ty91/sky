import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultAgentSessionFactory,
  resolveAgentSessionFactory,
} from '../dist/agents/backend/index.js';
import {
  getBackendDescriptor,
  isAgentBackend,
  listBackendDescriptors,
} from '../dist/agents/backend/registry.js';
import { summarizeToolInput } from '../dist/agents/backend/tool-summary.js';

test('resolveAgentSessionFactory uses pi as the configured pi backend', () => {
  const createSession = resolveAgentSessionFactory('pi');

  assert.equal(createSession, createDefaultAgentSessionFactory);
  assert.equal(createSession.backend, 'pi');
});

test('resolveAgentSessionFactory exposes the claude-agent-sdk backend', () => {
  const createSession = resolveAgentSessionFactory('claude-agent-sdk');

  assert.equal(createSession.backend, 'claude-agent-sdk');
});

test('resolveAgentSessionFactory exposes the agy-acp backend', () => {
  const createSession = resolveAgentSessionFactory('agy-acp');

  assert.equal(createSession.backend, 'agy-acp');
});

test('listBackendDescriptors and getBackendDescriptor expose registered backends', () => {
  const descriptors = listBackendDescriptors();
  assert.deepEqual(
    descriptors.map((descriptor) => descriptor.id),
    ['pi', 'claude-agent-sdk', 'agy-acp'],
  );

  const pi = getBackendDescriptor('pi');
  assert.equal(pi.id, 'pi');
  assert.equal(pi.displayName, 'Pi');
  assert.deepEqual(pi.requiredSecrets, []);

  const claude = getBackendDescriptor('claude-agent-sdk');
  assert.equal(claude.id, 'claude-agent-sdk');
  assert.equal(claude.displayName, 'Claude Agent SDK');
  assert.deepEqual(claude.requiredSecrets, ['claudeAgentSdk.oauthToken']);

  const agy = getBackendDescriptor('agy-acp');
  assert.equal(agy.id, 'agy-acp');
  assert.equal(agy.displayName, 'Antigravity ACP');
  assert.deepEqual(agy.requiredSecrets, []);

  assert.equal(isAgentBackend('pi'), true);
  assert.equal(isAgentBackend('claude-agent-sdk'), true);
  assert.equal(isAgentBackend('agy-acp'), true);
  assert.equal(isAgentBackend('unknown-backend'), false);
});

test('backend descriptor validateModel enforces per-backend model formats', () => {
  const pi = getBackendDescriptor('pi');
  assert.deepEqual(pi.validateModel('openai/gpt-5'), { ok: true });
  assert.deepEqual(pi.validateModel('anthropic/claude-sonnet-4-6'), { ok: true });
  assert.equal(pi.validateModel('no-slash').ok, false);
  assert.equal(pi.validateModel('').ok, false);
  assert.equal(pi.validateModel('provider/model with space').ok, false);

  const claude = getBackendDescriptor('claude-agent-sdk');
  assert.deepEqual(claude.validateModel('anthropic/claude-sonnet-4-6'), { ok: true });
  assert.deepEqual(claude.validateModel('openai/gpt-5'), {
    ok: false,
    message: 'Claude Agent SDK models must use the anthropic/<model> form.',
  });
  assert.deepEqual(claude.validateModel('invalid'), {
    ok: false,
    message: 'model must use the provider/model form.',
  });

  const agy = getBackendDescriptor('agy-acp');
  assert.deepEqual(agy.validateModel('antigravity/gemini-4-neon'), { ok: true });
  assert.deepEqual(agy.validateModel('anthropic/claude-sonnet-4-6'), {
    ok: false,
    message: 'Antigravity ACP models must use the antigravity/<model> form.',
  });
  assert.deepEqual(agy.validateModel('invalid'), {
    ok: false,
    message: 'model must use the provider/model form.',
  });
});

test('summarizeToolInput extracts and normalizes known tool input keys', () => {
  assert.equal(summarizeToolInput(null), undefined);
  assert.equal(summarizeToolInput(['a']), undefined);
  assert.equal(summarizeToolInput({}), undefined);
  assert.equal(summarizeToolInput({ command: '  ls\n  -la  ' }), 'ls -la');
  assert.equal(summarizeToolInput({ CommandLine: 'pnpm test' }), 'pnpm test');
  assert.equal(summarizeToolInput({ TargetFile: '/tmp/example.ts' }), '/tmp/example.ts');
  assert.equal(summarizeToolInput({ AbsolutePath: '/tmp/abs.ts' }), '/tmp/abs.ts');
  assert.equal(summarizeToolInput({ Path: '/tmp/path.ts' }), '/tmp/path.ts');
  assert.equal(summarizeToolInput({ command: 'x'.repeat(100) }), 'x'.repeat(80));
});
