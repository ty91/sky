import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('Pi adapter converts backend-neutral tool specs to Pi tool definitions', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-pi-tool-adapter-'));

  try {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
import assert from 'node:assert/strict';
import { z } from 'zod';
import { toPiToolDefinition } from './dist/agents/backend/pi.js';

const calls = [];
const piTool = toPiToolDefinition({
  name: 'sample_tool',
  label: 'Sample tool',
  description: 'Run a sample tool.',
  inputSchema: {
    message: z.string(),
  },
  execute: async (input) => {
    calls.push(input);
    return {
      content: [{ type: 'text', text: 'ok' }],
      details: { echoed: input.message },
    };
  },
});

assert.equal(piTool.name, 'sample_tool');
assert.equal(piTool.label, 'Sample tool');
assert.equal(piTool.description, 'Run a sample tool.');
assert.equal(piTool.executionMode, 'sequential');
assert.deepEqual(piTool.parameters.properties.message, { type: 'string' });

const result = await piTool.execute('tool-1', { message: 'hello' }, undefined, undefined, {
  signal: undefined,
  isIdle: () => false,
  shutdown: () => undefined,
});

assert.deepEqual(calls, [{ message: 'hello' }]);
assert.deepEqual(result, {
  content: [{ type: 'text', text: 'ok' }],
  details: { echoed: 'hello' },
});

const failingTool = toPiToolDefinition({
  name: 'failing_tool',
  description: 'Fail.',
  inputSchema: {},
  execute: async () => ({
    content: [{ type: 'text', text: 'nope' }],
    isError: true,
  }),
});
await assert.rejects(
  () => failingTool.execute('tool-2', {}, undefined, undefined, {
    signal: undefined,
    isIdle: () => false,
    shutdown: () => undefined,
  }),
  /nope/,
);

console.log('pi-tool-adapter-ok');
        `,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, HOME: homeDir },
        encoding: 'utf8',
      },
    );

    assert.match(output, /pi-tool-adapter-ok/);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
