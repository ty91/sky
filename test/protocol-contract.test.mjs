import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const schemaPath = path.join(repositoryRoot, 'protocol', 'daemon-status.schema.json');
const fixturePath = path.join(repositoryRoot, 'protocol', 'fixtures', 'daemon-status.json');

const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));

function matchesType(value, expectedType) {
  if (expectedType === 'null') return value === null;
  if (expectedType === 'array') return Array.isArray(value);
  if (expectedType === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (expectedType === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expectedType === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === expectedType;
}

function assertMatchesSchema(value, node, pointer = '$') {
  if (node.oneOf) {
    let matchCount = 0;
    for (const candidate of node.oneOf) {
      try {
        assertMatchesSchema(value, candidate, pointer);
        matchCount += 1;
      } catch {
      }
    }
    assert.equal(matchCount, 1, `${pointer} must match exactly one schema branch`);
    return;
  }

  if (node.type) {
    const allowedTypes = Array.isArray(node.type) ? node.type : [node.type];
    assert.ok(
      allowedTypes.some((allowed) => matchesType(value, allowed)),
      `${pointer} expected type ${allowedTypes.join('|')}, got ${value === null ? 'null' : typeof value}`,
    );
  }

  if ('const' in node) {
    assert.deepEqual(value, node.const, `${pointer} must equal ${JSON.stringify(node.const)}`);
  }

  if (node.enum) {
    assert.ok(
      node.enum.some((item) => Object.is(item, value)),
      `${pointer} must be one of ${JSON.stringify(node.enum)}, got ${JSON.stringify(value)}`,
    );
  }

  if (typeof value === 'string') {
    if (typeof node.minLength === 'number') {
      assert.ok(value.length >= node.minLength, `${pointer} length must be >= ${node.minLength}`);
    }
    if (node.format === 'date-time') {
      assert.ok(!Number.isNaN(Date.parse(value)), `${pointer} must be a valid ISO date-time string`);
    }
  }

  if (typeof value === 'number') {
    if (typeof node.minimum === 'number') {
      assert.ok(value >= node.minimum, `${pointer} must be >= ${node.minimum}`);
    }
    if (typeof node.maximum === 'number') {
      assert.ok(value <= node.maximum, `${pointer} must be <= ${node.maximum}`);
    }
  }

  if (Array.isArray(value) && node.items) {
    value.forEach((item, index) => {
      assertMatchesSchema(item, node.items, `${pointer}[${index}]`);
    });
  }

  if (matchesType(value, 'object')) {
    const keys = Object.keys(value);
    if (Array.isArray(node.required)) {
      for (const requiredKey of node.required) {
        assert.ok(
          Object.hasOwn(value, requiredKey),
          `${pointer} is missing required field "${requiredKey}"`,
        );
      }
    }
    if (node.additionalProperties === false && node.properties) {
      for (const key of keys) {
        assert.ok(
          Object.hasOwn(node.properties, key),
          `${pointer} has unexpected property "${key}"`,
        );
      }
    }
    if (node.properties) {
      for (const [key, propertySchema] of Object.entries(node.properties)) {
        if (Object.hasOwn(value, key)) {
          assertMatchesSchema(value[key], propertySchema, `${pointer}.${key}`);
        }
      }
    }
  }
}

test('daemon-status schema declares the expected contract structure', () => {
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.title, 'DaemonStatus');
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  for (const field of [
    'instanceId',
    'supervision',
    'process',
    'runtime',
    'productVersion',
    'agent',
    'activeWorkCount',
    'recentErrors',
  ]) {
    assert.ok(schema.required.includes(field), `schema.required must include ${field}`);
    assert.ok(Object.hasOwn(schema.properties, field), `schema.properties must define ${field}`);
  }
  assert.ok(Object.hasOwn(schema.properties, 'host'), 'schema.properties must define host');
  assert.equal(Object.hasOwn(schema.properties, 'slack'), false);
  assert.equal(Object.hasOwn(schema.properties, 'admin'), false);
});

test('daemon-status fixture satisfies the shared protocol schema', () => {
  assertMatchesSchema(fixture, schema);
  assert.equal(typeof fixture.instanceId, 'string');
  assert.equal(Number.isInteger(fixture.process.pid), true);
  assert.equal(fixture.runtime.state, 'ready');
  assert.equal(Number.isInteger(fixture.activeWorkCount), true);
});

test('schema validator rejects missing required fields and unexpected properties', () => {
  const withoutInstanceId = { ...fixture };
  delete withoutInstanceId.instanceId;
  assert.throws(
    () => assertMatchesSchema(withoutInstanceId, schema),
    /missing required field "instanceId"/,
  );

  const withExtraField = { ...fixture, unexpectedField: true };
  assert.throws(
    () => assertMatchesSchema(withExtraField, schema),
    /unexpected property "unexpectedField"/,
  );
});

test('daemon-status schema accepts agy-acp agent backend', () => {
  assert.ok(
    schema.properties.agent.properties.backend.enum.includes('agy-acp'),
    'schema agent.backend enum must include agy-acp',
  );
  const withAgyAcp = {
    ...fixture,
    agent: {
      backend: 'agy-acp',
      model: 'antigravity/gemini-4-neon',
    },
  };
  assertMatchesSchema(withAgyAcp, schema);
});
