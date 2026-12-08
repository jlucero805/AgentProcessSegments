export const DEFAULT_MAX_WORKERS: number;

/** The trimmed value to forward, or `undefined` when unset/empty. */
export function parseMaxWorkers(raw: string | undefined): string | undefined;

/** `undefined` means "leave maxWorkers unset" so Vitest uses its own default. */
export function resolveMaxWorkers(raw: string | undefined, cpus: number): number | undefined;
