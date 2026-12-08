import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { resolveMaxWorkers } from '../../scripts/vitest-workers.mjs';

// Cap the worker pool so a high-core, memory-constrained host does not turn the
// suite into spawn/git/exec failures. APS_TEST_MAX_WORKERS can widen or remove
// the cap (see AGENTS.md).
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
