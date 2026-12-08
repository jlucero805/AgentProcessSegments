import { availableParallelism } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_WORKERS,
  resolveMaxWorkers,
} from '../../../scripts/vitest-workers.mjs';
import config from '../vite.config';

describe('web vitest config', () => {
  it('pins the test environment and the per-worker jsdom pool', () => {
    expect(config.test?.env?.NODE_ENV).toBe('test');
    expect(config.test?.pool).toBe('vmThreads');
  });

  it('caps the default at four workers without exceeding the core count', () => {
    expect(DEFAULT_MAX_WORKERS).toBe(4);
    expect(resolveMaxWorkers(undefined, 65)).toBe(4);
    expect(resolveMaxWorkers('', 65)).toBe(4);
    expect(resolveMaxWorkers('   ', 65)).toBe(4);
    expect(resolveMaxWorkers(undefined, 4)).toBe(4);
    expect(resolveMaxWorkers(undefined, 2)).toBe(2);
    expect(resolveMaxWorkers(undefined, 1)).toBe(1);
  });

  it('honors an explicit count, including above the core count', () => {
    expect(resolveMaxWorkers('2', 65)).toBe(2);
    expect(resolveMaxWorkers(' 3 ', 4)).toBe(3);
    expect(resolveMaxWorkers('8', 4)).toBe(8);
  });

  it('treats zero and off as an opt-out', () => {
    for (const raw of ['0', '00', 'off', 'OFF', ' off ']) {
      expect(resolveMaxWorkers(raw, 65)).toBeUndefined();
    }
  });

  it('rejects anything that is not a positive integer, zero, or off', () => {
    for (const raw of ['-1', '1.5', 'abc', 'on', '1e3', '9'.repeat(40)]) {
      expect(() => resolveMaxWorkers(raw, 65)).toThrow(/APS_TEST_MAX_WORKERS/);
    }
  });

  it('wires the cap into the web Vitest config', () => {
    expect(config.test?.maxWorkers).toBe(
      resolveMaxWorkers(process.env.APS_TEST_MAX_WORKERS, availableParallelism()),
    );
  });
});
