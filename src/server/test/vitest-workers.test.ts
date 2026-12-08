import { availableParallelism } from 'node:os';
import { describe, expect, it } from 'vitest';
import config from '../vitest.config.mjs';
import { DEFAULT_MAX_WORKERS, resolveMaxWorkers } from '../../../scripts/vitest-workers.mjs';

// Keep the existing env-object assertions readable while both suites exercise
// the shared raw-value resolver.
const resolve = (env: NodeJS.ProcessEnv, cpus: number) =>
  resolveMaxWorkers(env.APS_TEST_MAX_WORKERS, cpus);

describe('server Vitest worker cap', () => {
  it('caps the default at four workers without exceeding the core count', () => {
    expect(DEFAULT_MAX_WORKERS).toBe(4);
    expect(resolve({}, 65)).toBe(4);
    expect(resolve({}, 8)).toBe(4);
    expect(resolve({}, 4)).toBe(4);
    expect(resolve({}, 2)).toBe(2);
    expect(resolve({}, 1)).toBe(1);
    expect(resolve({ APS_TEST_MAX_WORKERS: '' }, 65)).toBe(4);
    expect(resolve({ APS_TEST_MAX_WORKERS: '   ' }, 65)).toBe(4);
  });

  it('honors an explicit count, including above the core count', () => {
    expect(resolve({ APS_TEST_MAX_WORKERS: '2' }, 65)).toBe(2);
    expect(resolve({ APS_TEST_MAX_WORKERS: ' 3 ' }, 4)).toBe(3);
    expect(resolve({ APS_TEST_MAX_WORKERS: '8' }, 4)).toBe(8);
  });

  it('treats zero and off as an opt-out', () => {
    for (const value of ['0', '00', 'off', 'OFF', ' off ']) {
      expect(resolve({ APS_TEST_MAX_WORKERS: value }, 65)).toBeUndefined();
    }
  });

  it('rejects anything that is not a positive integer, zero, or off', () => {
    for (const value of ['-1', '1.5', 'abc', 'on', '1e3', '9'.repeat(40)]) {
      expect(() => resolve({ APS_TEST_MAX_WORKERS: value }, 65)).toThrow(
        /APS_TEST_MAX_WORKERS/,
      );
    }
  });

  it('names the variable and the accepted forms in the error', () => {
    expect(() => resolve({ APS_TEST_MAX_WORKERS: 'nope' }, 4)).toThrow(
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
