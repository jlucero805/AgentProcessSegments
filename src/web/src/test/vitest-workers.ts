// Resolves the web suite's Vitest worker cap. Kept pure and Node-free so
// vite.config.ts can import it while loading the config bundle.
//
// Vitest defaults maxWorkers to availableParallelism() - 1. On a high-core,
// memory-constrained host that oversubscribes the box; each vmThreads worker also
// builds its own jsdom environment, so the failure surfaces as OOM or spawn
// errors instead of assertion failures. Cap the default and let an operator
// widen or remove it with APS_TEST_MAX_WORKERS.

export const DEFAULT_MAX_WORKERS = 4;

/** `undefined` means "leave maxWorkers unset" so Vitest uses its own default. */
export function resolveMaxWorkers(
  raw: string | undefined,
  cpus: number,
): number | undefined {
  const value = raw?.trim() ?? '';
  if (value === '') return Math.max(1, Math.min(DEFAULT_MAX_WORKERS, cpus));

  if (value.toLowerCase() === 'off') return undefined;
  if (!/^\d+$/.test(value)) throw invalidValue(raw ?? '');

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
