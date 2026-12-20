import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import {
  InvalidMemoryPathError,
  inspectWorkspaceMemory,
  readWorkspaceMemoryFile,
} from '../dist/workspace-memory.js';
import { provisionHostLocalToken } from '../dist/skyd/control-uds.js';
import { startSkyd } from './helpers/start-skyd.mjs';

test('inspectWorkspaceMemory reads MEMORY.md, _working.md, and bounded sorted episodes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sky-mem-overview-'));
  const workspace = path.join(root, 'workspace');
  const vaultTarget = path.join(root, 'icloud-vault');

  try {
    await mkdir(workspace, { recursive: true });
    await mkdir(path.join(vaultTarget, 'episodes', 'daily'), { recursive: true });
    await mkdir(path.join(vaultTarget, 'episodes', 'weekly'), { recursive: true });
    await mkdir(path.join(vaultTarget, 'episodes', 'monthly'), { recursive: true });
    await symlink(vaultTarget, path.join(workspace, 'memory'));

    await writeFile(path.join(workspace, 'MEMORY.md'), '# Core Memory\nDurable identity facts', 'utf8');
    await writeFile(
      path.join(vaultTarget, '_working.md'),
      '# Working State\n\n## 🔥 Open Loops\n- [open] (2026-08-01) Task 1',
      'utf8',
    );

    for (let day = 1; day <= 18; day += 1) {
      const dd = String(day).padStart(2, '0');
      await writeFile(
        path.join(vaultTarget, 'episodes', 'daily', `2026-08-${dd}.md`),
        `---\ndate: 2026-08-${dd}\n---\n\n# 2026-08-${dd} 일일 요약\n\n- 핵심 진행 항목 ${day}`,
        'utf8',
      );
    }

    for (let week = 20; week <= 30; week += 1) {
      const ww = String(week).padStart(2, '0');
      await writeFile(
        path.join(vaultTarget, 'episodes', 'weekly', `2026-W${ww}.md`),
        `# 2026-W${ww} 주간 회고\n\n- 주간 패턴 ${week}`,
        'utf8',
      );
    }

    for (let month = 1; month <= 8; month += 1) {
      const mm = String(month).padStart(2, '0');
      await writeFile(
        path.join(vaultTarget, 'episodes', 'monthly', `2026-${mm}.md`),
        `# 2026-${mm} 월간 회고\n\n- 월간 아크 ${month}`,
        'utf8',
      );
    }

    const overview = await inspectWorkspaceMemory(workspace);
    assert.equal(overview.coreMemory.status, 'available');
    assert.ok(overview.coreMemory.content?.includes('Durable identity facts'));
    assert.equal(overview.workingState.status, 'available');
    assert.ok(overview.workingState.content?.includes('Task 1'));

    assert.equal(overview.dailyEpisodes.length, 14);
    assert.equal(overview.dailyEpisodes[0].key, '2026-08-18');
    assert.equal(overview.dailyEpisodes[0].title, '2026-08-18 일일 요약');
    assert.ok(overview.dailyEpisodes[0].preview.includes('핵심 진행 항목 18'));
    assert.equal(overview.dailyEpisodes[13].key, '2026-08-05');

    assert.equal(overview.weeklyEpisodes.length, 8);
    assert.equal(overview.weeklyEpisodes[0].key, '2026-W30');

    assert.equal(overview.monthlyEpisodes.length, 6);
    assert.equal(overview.monthlyEpisodes[0].key, '2026-08');

    const dailyFile = await readWorkspaceMemoryFile(
      workspace,
      'memory/episodes/daily/2026-08-18.md',
    );
    assert.equal(dailyFile.status, 'available');
    assert.ok(dailyFile.content?.includes('핵심 진행 항목 18'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('readWorkspaceMemoryFile rejects path traversal, outside files, and escaping symlinks', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sky-mem-security-'));
  const workspace = path.join(root, 'workspace');
  const outsideSecret = path.join(root, 'secret.txt');

  try {
    await mkdir(path.join(workspace, 'memory', 'episodes', 'daily'), { recursive: true });
    await writeFile(path.join(workspace, 'SOUL.md'), 'Soul prompt', 'utf8');
    await writeFile(path.join(workspace, 'MEMORY.md'), 'Core memory', 'utf8');
    await writeFile(outsideSecret, 'TOP SECRET', 'utf8');
    await symlink(outsideSecret, path.join(workspace, 'memory', 'escape.md'));

    const disallowed = [
      '',
      'SOUL.md',
      '../secret.txt',
      'memory/../SOUL.md',
      'memory/../../secret.txt',
      '/etc/passwd',
      'memory\\episodes\\daily\\2026-08-01.md',
      'memory/escape.md',
      'memory',
      'memory/',
    ];

    for (const candidate of disallowed) {
      await assert.rejects(
        () => readWorkspaceMemoryFile(workspace, candidate),
        (error) => error instanceof InvalidMemoryPathError && error.code === 'invalid_path',
        `Expected ${JSON.stringify(candidate)} to be rejected`,
      );
    }

    const okCore = await readWorkspaceMemoryFile(workspace, 'MEMORY.md');
    assert.equal(okCore.status, 'available');
    assert.equal(okCore.content, 'Core memory');

    const missingDaily = await readWorkspaceMemoryFile(
      workspace,
      'memory/episodes/daily/2099-01-01.md',
    );
    assert.equal(missingDaily.status, 'missing');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Host WebSocket exposes get_memory_overview and get_memory_file with path traversal rejection', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'sky-host-mem-'));
  const skyDir = path.join(homeDir, '.sky');
  const workspace = path.join(skyDir, 'workspace');
  await mkdir(path.join(workspace, 'memory', 'episodes', 'daily'), { recursive: true });
  await writeFile(
    path.join(skyDir, 'settings.json'),
    JSON.stringify({
      model: 'anthropic/claude-opus-4-7',
      agentBackend: 'pi',
      workspace,
    }),
    { mode: 0o600 },
  );
  await writeFile(path.join(workspace, 'MEMORY.md'), '# Core\nSky L1-L4', 'utf8');
  await writeFile(path.join(workspace, 'memory', '_working.md'), '# Working\nActive', 'utf8');
  await writeFile(
    path.join(workspace, 'memory', 'episodes', 'daily', '2026-08-09.md'),
    '# 2026-08-09\n하루 요약 내용',
    'utf8',
  );

  const daemon = await startSkyd({
    homeDir,
    startRuntime: async () => ({ close: async () => {} }),
    hostApi: { host: '127.0.0.1', port: 0 },
  });

  try {
    const grant = await provisionHostLocalToken(daemon.paths.socketFile, { name: 'MemoryTest' });
    const ws = new WebSocket(`ws://127.0.0.1:${grant.port}/v1/ws`, {
      headers: { authorization: `Bearer ${grant.token}` },
    });

    const frames = [];
    const waiters = [];
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString('utf8'));
      const waiterIndex = waiters.findIndex((w) => w.predicate(frame));
      if (waiterIndex >= 0) {
        const [waiter] = waiters.splice(waiterIndex, 1);
        waiter.resolve(frame);
      } else {
        frames.push(frame);
      }
    });

    const nextFrame = (predicate) => {
      const existingIndex = frames.findIndex(predicate);
      if (existingIndex >= 0) {
        return Promise.resolve(frames.splice(existingIndex, 1)[0]);
      }
      return new Promise((resolve) => waiters.push({ predicate, resolve }));
    };

    const sendCommand = async (requestId, command, payload = {}) => {
      ws.send(JSON.stringify({ type: 'command', requestId, command, payload }));
      return nextFrame((f) => f.type === 'command_result' && f.requestId === requestId);
    };

    await nextFrame((f) => f.type === 'hello');

    const overviewRes = await sendCommand('mem-1', 'get_memory_overview');
    assert.equal(overviewRes.ok, true);
    assert.equal(overviewRes.result.coreMemory.status, 'available');
    assert.equal(overviewRes.result.workingState.status, 'available');
    assert.equal(overviewRes.result.dailyEpisodes.length, 1);
    assert.equal(overviewRes.result.dailyEpisodes[0].key, '2026-08-09');

    const fileRes = await sendCommand('mem-2', 'get_memory_file', {
      path: 'memory/episodes/daily/2026-08-09.md',
    });
    assert.equal(fileRes.ok, true);
    assert.ok(fileRes.result.content.includes('하루 요약 내용'));

    const traversalRes = await sendCommand('mem-3', 'get_memory_file', {
      path: 'memory/../../etc/passwd',
    });
    assert.equal(traversalRes.ok, false);
    assert.equal(traversalRes.error.code, 'invalid_path');

    ws.close();
  } finally {
    await daemon.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
