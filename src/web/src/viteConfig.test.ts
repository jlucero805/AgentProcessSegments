import { availableParallelism } from 'node:os';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveMaxWorkers } from '../../../scripts/vitest-workers.mjs';
import config from '../vite.config';

// Vitest runs this workspace with cwd src/web, where the config lives.
const configSource = readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf8');

describe('web vitest config', () => {
  it('pins the test environment and the per-worker jsdom pool', () => {
    expect(config.test?.env?.NODE_ENV).toBe('test');
    expect(config.test?.pool).toBe('vmThreads');
    expect(config.test?.setupFiles).toEqual(['./src/test/setup.ts']);
  });

  it('computes the worker cap from the shared resolver', () => {
    const flat = configSource.replace(/\s+/g, ' ');
    expect(flat).toContain("from '../../scripts/vitest-workers.mjs'");
    expect(flat).toContain('resolveMaxWorkers( process.env.APS_TEST_MAX_WORKERS');
    expect(flat).toContain('availableParallelism()');
    expect(flat).toContain('maxWorkers === undefined ? {} : { maxWorkers }');
  });

  it('wires the resolved cap into the web Vitest config', () => {
    expect(config.test?.maxWorkers).toBe(
      resolveMaxWorkers(process.env.APS_TEST_MAX_WORKERS, availableParallelism()),
    );
  });
});
