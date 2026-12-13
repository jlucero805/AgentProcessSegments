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

  it('leaves the Vitest case and hook timeouts at their defaults', () => {
    // D150 keeps the 5 s default so genuine hangs stay visible; check:web-wait-budgets
    // relies on the 5 s case / 10 s hook defaults when it compares wait budgets.
    expect(config.test?.testTimeout).toBeUndefined();
    expect(config.test?.hookTimeout).toBeUndefined();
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

    const invalid = (raw: string): Error => {
      try {
        resolveMaxWorkers(raw, 65);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        return error as Error;
      }
      throw new Error(`expected resolveMaxWorkers(${JSON.stringify(raw)}) to throw`);
    };

    // Both invalid paths echo the trimmed input, not the padded environment value.
    expect(invalid(' nope ').message).toBe(
      'invalid APS_TEST_MAX_WORKERS "nope": expected a positive integer, "0", or "off"',
    );
    expect(invalid(` ${'9'.repeat(40)} `).message).toBe(
      `invalid APS_TEST_MAX_WORKERS "${'9'.repeat(40)}": expected a positive integer, "0", or "off"`,
    );
  });

  it('wires the cap into the web Vitest config', () => {
    expect(config.test?.maxWorkers).toBe(
      resolveMaxWorkers(process.env.APS_TEST_MAX_WORKERS, availableParallelism()),
    );
  });
});
