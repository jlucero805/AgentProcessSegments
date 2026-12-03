// Guard for scripts/web-stress/env.mjs: a stress run forwards exactly one
// inherited APS_* value (the Vitest worker cap) and scrubs everything else.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStressEnv, resolveStressMaxWorkers } from './env.mjs';

test('unset, empty, and whitespace-only leave the worker override unset', () => {
  for (const raw of [undefined, '', '   ']) {
    assert.equal(resolveStressMaxWorkers(raw), undefined);
  }
});

test('a positive integer is forwarded exactly, including above the core count', () => {
  assert.equal(resolveStressMaxWorkers('2'), '2');
  assert.equal(resolveStressMaxWorkers(' 3 '), '3');
  assert.equal(resolveStressMaxWorkers('8'), '8');
});

test('zero and off opt out and are forwarded for the config to resolve', () => {
  for (const raw of ['0', '00', 'off', 'OFF', ' off ']) {
    assert.equal(resolveStressMaxWorkers(raw), raw.trim());
  }
});

test('an invalid value throws before the suite starts', () => {
  for (const raw of ['-1', '1.5', 'abc', 'on', '1e3', '9'.repeat(40)]) {
    assert.throws(
      () => resolveStressMaxWorkers(raw),
      {
        name: 'TypeError',
        message: /APS_TEST_MAX_WORKERS .* positive integer, "0", or "off"/,
      },
      raw,
    );
  }
});

test('the built child env pins NODE_ENV and only the worker override', () => {
  const env = buildStressEnv(
    {
      PATH: '/usr/bin',
      NODE_ENV: 'production',
      APS_TEST_MAX_WORKERS: '2',
      APS_HARNESS: 'opencode',
      SBOX_DB: '/hostile/agent.db',
      ANTHROPIC_API_KEY: 'secret',
    },
    '2',
  );

  assert.equal(env.NODE_ENV, 'test');
  assert.equal(env.APS_TEST_MAX_WORKERS, '2');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal('APS_HARNESS' in env, false);
  assert.equal('SBOX_DB' in env, false);
  assert.equal('ANTHROPIC_API_KEY' in env, false);
});

test('an unset worker override is absent from the child env', () => {
  const env = buildStressEnv({ APS_TEST_MAX_WORKERS: '2' }, undefined);

  assert.equal('APS_TEST_MAX_WORKERS' in env, false);
  assert.equal(env.NODE_ENV, 'test');
});
