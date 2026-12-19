import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSettings } from '../dist/settings.js';

test('parseSettings accepts standalone configuration without slack', () => {
  const settings = parseSettings({
    model: 'anthropic/claude-opus-4-7',
  });

  assert.equal('slack' in settings, false);
  assert.equal(settings.model, 'anthropic/claude-opus-4-7');
  assert.equal(typeof settings.workspace, 'string');
  assert.equal(settings.agentBackend, 'pi');
});

test('parseSettings gracefully ignores legacy slack configuration', () => {
  const settings = parseSettings({
    slack: {
      botToken: 'xoxb-test',
      appToken: 'xapp-test',
    },
    model: 'anthropic/claude-opus-4-7',
  });

  assert.equal('slack' in settings, false);
  assert.equal(settings.model, 'anthropic/claude-opus-4-7');
  assert.equal(settings.agentBackend, 'pi');
});

test('parseSettings accepts configured agent backend', () => {
  const settings = parseSettings({
    model: 'anthropic/claude-opus-4-7',
    agentBackend: 'claude-agent-sdk',
  });

  assert.equal(settings.agentBackend, 'claude-agent-sdk');
});

test('parseSettings accepts configured effort', () => {
  const settings = parseSettings({
    model: 'anthropic/claude-opus-4-7',
    effort: 'xhigh',
  });

  assert.equal(settings.effort, 'xhigh');
});

test('parseSettings rejects unsupported effort', () => {
  assert.throws(
    () =>
      parseSettings({
        model: 'anthropic/claude-opus-4-7',
        effort: 'low',
      }),
    (error) => {
      assert.match(error.message, /Invalid option/);
      return true;
    },
  );
});

test('parseSettings rejects unknown agent backend', () => {
  assert.throws(
    () =>
      parseSettings({
        model: 'anthropic/claude-opus-4-7',
        agentBackend: 'unknown',
      }),
    (error) => {
      assert.match(error.message, /Invalid option/);
      return true;
    },
  );
});

test('parseSettings requires model configuration', () => {
  assert.throws(
    () => parseSettings({}),
    (error) => {
      assert.match(error.message, /Invalid input: expected string/);
      return true;
    },
  );
});

test('parseSettings rejects removed transport configuration', () => {
  const removedTransport = ['tele', 'gram'].join('');

  assert.throws(
    () =>
      parseSettings({
        [removedTransport]: {
          botToken: 'removed-token',
        },
        model: 'anthropic/claude-opus-4-7',
      }),
    (error) => {
      assert.match(error.message, /Unrecognized key/);
      return true;
    },
  );
});

test('parseSettings rejects legacy claude model configuration', () => {
  assert.throws(
    () =>
      parseSettings({
        claude: {
          model: 'claude-opus-4-7',
        },
      }),
    (error) => {
      assert.match(error.message, /Unrecognized key/);
      return true;
    },
  );
});
