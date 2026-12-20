import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadSystemPrompt } from '../dist/bot.js';
import { inspectWorkspacePrompts, WORKSPACE_PROMPTS } from '../dist/workspace-prompts.js';

async function withTempWorkspace(fn) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'sky-prompt-'));
  try {
    await fn(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test('loadSystemPrompt loads only Layer 0 files (SOUL, AGENTS, USER) in fixed order and excludes MEMORY', async () => {
  await withTempWorkspace(async (workspace) => {
    await mkdir(path.join(workspace, 'memory'), { recursive: true });
    await writeFile(path.join(workspace, 'MEMORY.md'), 'dynamic memory', 'utf8');
    await writeFile(path.join(workspace, 'memory', '_working.md'), 'working state', 'utf8');
    await writeFile(path.join(workspace, 'memory', '_recent.md'), 'recent state', 'utf8');
    await writeFile(path.join(workspace, 'AGENTS.md'), 'agents', 'utf8');
    await writeFile(path.join(workspace, 'SOUL.md'), 'soul', 'utf8');
    await writeFile(path.join(workspace, 'USER.md'), 'user', 'utf8');

    const first = loadSystemPrompt(workspace);
    assert.equal(first, 'soul\n\nagents\n\nuser');
    assert.equal(first.includes('dynamic memory'), false);
    assert.equal(first.includes('working state'), false);
    assert.equal(first.includes('recent state'), false);

    await writeFile(path.join(workspace, 'MEMORY.md'), 'updated memory v2', 'utf8');
    await writeFile(path.join(workspace, 'memory', '_working.md'), 'updated working v2', 'utf8');

    const second = loadSystemPrompt(workspace);
    assert.equal(second, first);
  });
});

test('loadSystemPrompt skips missing files without changing loaded file order', async () => {
  await withTempWorkspace(async (workspace) => {
    await writeFile(path.join(workspace, 'MEMORY.md'), 'memory', 'utf8');
    await writeFile(path.join(workspace, 'SOUL.md'), 'soul', 'utf8');
    await writeFile(path.join(workspace, 'USER.md'), 'user', 'utf8');

    assert.equal(loadSystemPrompt(workspace), 'soul\n\nuser');
  });
});

test('WORKSPACE_PROMPTS and inspectWorkspacePrompts include memory/_working.md', async () => {
  assert.deepEqual(
    WORKSPACE_PROMPTS.map((entry) => [entry.role, entry.filename]),
    [
      ['soul', 'SOUL.md'],
      ['agents', 'AGENTS.md'],
      ['user', 'USER.md'],
      ['memory', 'MEMORY.md'],
      ['working', 'memory/_working.md'],
    ],
  );

  await withTempWorkspace(async (workspace) => {
    await mkdir(path.join(workspace, 'memory'), { recursive: true });
    await writeFile(path.join(workspace, 'SOUL.md'), 'soul content', 'utf8');
    await writeFile(path.join(workspace, 'memory', '_working.md'), 'active working notes', 'utf8');

    const snapshot = await inspectWorkspacePrompts(workspace);
    const working = snapshot.prompts.find((item) => item.role === 'working');
    assert.ok(working);
    assert.equal(working.filename, 'memory/_working.md');
    assert.equal(working.status, 'available');
    assert.equal(working.content, 'active working notes');
  });
});
