import { availableParallelism } from 'node:os';

// Vitest defaults maxWorkers to availableParallelism() - 1. On a high-core,
// memory-constrained host that oversubscribes the box and surfaces as
// spawn/git/exec failures instead of assertion failures. Cap the default and
// let an operator widen or remove it with APS_TEST_MAX_WORKERS.

export const DEFAULT_MAX_WORKERS = 4;

/**
 * Resolve `test.maxWorkers` for the server suite.
 *
 * `undefined` means "leave maxWorkers unset" so Vitest uses its own default.
 * The environment and core count are parameters so the guard test can exercise
 * this exact code path with deterministic inputs.
 */
export function resolveMaxWorkers(
  env: NodeJS.ProcessEnv = process.env,
  cpus: number = availableParallelism(),
): number | undefined {
  const value = env.APS_TEST_MAX_WORKERS?.trim() ?? '';
  if (value === '') return Math.max(1, Math.min(DEFAULT_MAX_WORKERS, cpus));

  if (value.toLowerCase() === 'off') return undefined;
  if (!/^\d+$/.test(value)) throw invalidValue(value);

  const workers = Number(value);
  if (workers === 0) return undefined;
  if (!Number.isSafeInteger(workers)) throw invalidValue(value);
  return workers;
}

function invalidValue(value: string): Error {
  return new Error(
    `invalid APS_TEST_MAX_WORKERS "${value}": expected a positive integer, "0", or "off"`,
  );
}
