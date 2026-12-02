import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';

/** The permission bits of `target` (owner, group, and other). */
export function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

/**
 * Create the missing directories from the nearest existing ancestor down to
 * `target`, forcing each new directory to `0755`. `mkdirSync` would mask its
 * mode with the caller's umask, so the explicit chmod keeps fixtures stable on
 * hosts that run `umask 077` while leaving existing directories alone.
 */
function parents(target: string): void {
  const missing: string[] = [];
  let current = path.resolve(target);
  while (!existsSync(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const entry of missing.reverse()) {
    mkdirSync(entry);
    chmodSync(entry, 0o755);
  }
}

/** Create `target`, its missing ancestors, and force `target`'s mode. */
export function dir(target: string, mode = 0o755): void {
  parents(target);
  chmodSync(target, mode);
}

/** Write `body` to `target` through created parents and force the file's mode. */
export function file(target: string, mode = 0o644, body = '{}'): void {
  parents(path.dirname(target));
  writeFileSync(target, body);
  chmodSync(target, mode);
}

/** Silence the CLI report while a test drives a repair `main()`. */
export function silenceConsole(): void {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
}
