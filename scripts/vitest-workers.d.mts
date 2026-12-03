export const DEFAULT_MAX_WORKERS: number;

/** `undefined` means "leave maxWorkers unset" so Vitest uses its own default. */
export function resolveMaxWorkers(raw: string | undefined, cpus: number): number | undefined;
