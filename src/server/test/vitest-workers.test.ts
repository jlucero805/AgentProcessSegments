import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_WORKERS, resolveMaxWorkers } from './vitest-workers.js';

const serverRoot = fileURLToPath(new URL('..', import.meta.url));
const config = readFileSync(path.join(serverRoot, 'vitest.config.mts'), 'utf8');

describe('server Vitest worker cap', () => {
  it('caps the default at four workers without exceeding the core count', () => {
    expect(DEFAULT_MAX_WORKERS).toBe(4);
    expect(resolveMaxWorkers(undefined, 65)).toBe(4);
    expect(resolveMaxWorkers(undefined, 8)).toBe(4);
    expect(resolveMaxWorkers(undefined, 4)).toBe(4);
    expect(resolveMaxWorkers(undefined, 2)).toBe(2);
    expect(resolveMaxWorkers(undefined, 1)).toBe(1);
    expect(resolveMaxWorkers('', 65)).toBe(4);
    expect(resolveMaxWorkers('   ', 65)).toBe(4);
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

  it('wires the cap into the server Vitest config', () => {
    const flat = config.replace(/\s+/g, ' ');
    expect(flat).toContain('resolveMaxWorkers( process.env.APS_TEST_MAX_WORKERS');
    expect(flat).toContain('availableParallelism()');
    expect(flat).toContain('maxWorkers');
    expect(config).toContain("setupFiles: ['./test/setup.ts']");
  });
});
