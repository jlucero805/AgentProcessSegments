import { defineConfig } from 'vitest/config';
import { resolveMaxWorkers } from './vitest-workers.js';

// Cap the worker pool so a high-core, memory-constrained host does not turn the
// suite into spawn/git/exec failures. APS_TEST_MAX_WORKERS can widen or remove
// the cap (see AGENTS.md).
const maxWorkers = resolveMaxWorkers();

export default defineConfig({
  test: {
    // Each test file's temp root is removed by afterAll in test/setup.ts.
    setupFiles: ['./test/setup.ts'],
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
  },
});
