import { availableParallelism } from 'node:os';
import { describe, expect, it } from 'vitest';
import config from '../vitest.config.mjs';
import {
  DEFAULT_MAX_WORKERS,
  resolveMaxWorkers,
} from '../../../scripts/vitest-workers.mjs';

describe('shared Vitest worker cap', () => {
  it('caps the default at four workers without exceeding the core count', () => {
    expect(DEFAULT_MAX_WORKERS).toBe(4);
    expect(resolveMaxWorkers(undefined, 65)).toBe(4);
    expect(resolveMaxWorkers(undefined, 8)).toBe(4);
    expect(resolveMaxWorkers(undefined, 4)).toBe(4);
    expect(resolveMaxWorkers(undefined, 2)).toBe(2);
    expect(resolveMaxWorkers(undefined, 1)).toBe(1);
    expect(resolveMaxWorkers(undefined, 0)).toBe(1);
    expect(resolveMaxWorkers('', 65)).toBe(4);
    expect(resolveMaxWorkers('   ', 65)).toBe(4);
  });

  it('honors an explicit count, including above the core count', () => {
    expect(resolveMaxWorkers('2', 65)).toBe(2);
    expect(resolveMaxWorkers(' 3 ', 4)).toBe(3);
    expect(resolveMaxWorkers('8', 4)).toBe(8);
  });

  it('treats zero and off as an opt-out', () => {
    for (const value of ['0', '00', 'off', 'OFF', ' off ']) {
      expect(resolveMaxWorkers(value, 65)).toBeUndefined();
    }
  });

  it('rejects anything that is not a positive integer, zero, or off', () => {
    for (const value of ['-1', '1.5', 'abc', 'on', '1e3', '9'.repeat(40)]) {
      expect(() => resolveMaxWorkers(value, 65)).toThrow(/APS_TEST_MAX_WORKERS/);
    }
  });

  it('names the variable and the accepted forms in the error', () => {
    expect(() => resolveMaxWorkers('nope', 4)).toThrow(
      /positive integer.*"0".*"off"/,
    );
  });

  it('wires the resolved cap into the server Vitest config', () => {
    expect(config.test?.maxWorkers).toBe(
      resolveMaxWorkers(process.env.APS_TEST_MAX_WORKERS, availableParallelism()),
    );
    expect(config.test?.setupFiles).toEqual(['./test/setup.ts']);
  });
});
