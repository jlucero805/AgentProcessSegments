import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { resolveMaxWorkers } from './test/vitest-workers.js';

// Vitest defaults to availableParallelism() - 1 workers, which oversubscribes a
// high-core, memory-constrained host and turns the suite into spawn/git/exec
// failures. Four keeps a 4-core CI runner at full width; APS_TEST_MAX_WORKERS
// sets another count, and 0 or off restores Vitest's own default (see AGENTS.md).
const maxWorkers = resolveMaxWorkers(
  process.env.APS_TEST_MAX_WORKERS,
  availableParallelism(),
);

export default defineConfig({
  test: {
    // Each test file's temp root is removed by afterAll in test/setup.ts.
    setupFiles: ['./test/setup.ts'],
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
  },
});
