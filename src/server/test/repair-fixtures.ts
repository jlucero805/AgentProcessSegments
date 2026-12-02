import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';

/** The permission bits of `target` (owner, group, and other). */
export function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

/** Create `target` recursively and force its mode. */
export function dir(target: string, mode = 0o755): void {
  mkdirSync(target, { recursive: true });
  chmodSync(target, mode);
}

/** Create any missing ancestors of `target`, forcing each to `mode`. */
function ensureParents(target: string, mode = 0o755): void {
  const missing: string[] = [];
  let current = path.dirname(target);
  while (!existsSync(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const directory of missing.reverse()) {
    mkdirSync(directory);
    chmodSync(directory, mode);
  }
}

/**
 * Write `body` to `target`, forcing the file mode.
 * Missing parents are created `0755`; existing parents keep their modes.
 */
export function file(target: string, mode = 0o644, body = '{}'): void {
  ensureParents(target);
  writeFileSync(target, body);
  chmodSync(target, mode);
}

/** Silence the CLI report while a test drives a repair `main()`. */
export function silenceConsole(): void {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
}
