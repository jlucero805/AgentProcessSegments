import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';

/** The permission bits of `target` (owner, group, and other). */
export function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

/**
 * Create `target` recursively. Directories created on the way are forced to
 * `0755` so fixtures do not inherit the process umask; existing directories
 * keep their mode. When `forceMode` is given, `target` itself is forced to it.
 */
function ensureDirs(target: string, forceMode?: number): void {
  const targetPath = path.resolve(target);
  const missing: string[] = [];
  let current = targetPath;
  while (!existsSync(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  mkdirSync(targetPath, { recursive: true });
  for (const created of missing) {
    const createdMode = created === targetPath && forceMode !== undefined ? forceMode : 0o755;
    chmodSync(created, createdMode);
  }
  if (forceMode !== undefined) chmodSync(targetPath, forceMode);
}

/** Create `target` recursively and force its mode. */
export function dir(target: string, mode = 0o755): void {
  ensureDirs(target, mode);
}

/**
 * Write `body` to `target` through created parents, forcing those parents to
 * `0755` and the file to `mode`, regardless of the process umask.
 */
export function file(target: string, mode = 0o644, body = '{}'): void {
  ensureDirs(path.dirname(target));
  writeFileSync(target, body);
  chmodSync(target, mode);
}

/** Silence the CLI report while a test drives a repair `main()`. */
export function silenceConsole(): void {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
}
