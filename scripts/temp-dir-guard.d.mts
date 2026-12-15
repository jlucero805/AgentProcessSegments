export interface TempDirGuardOptions {
  /** Text appended after `; ` to every finding. */
  message: string;
}

export function tempDirOffenders(
  file: string,
  source: string,
  options: TempDirGuardOptions,
): string[];

/** Recursively list files under `root` matching any extension, relative to root, sorted. */
export function walkSourceFiles(root: string, extensions: readonly string[]): string[];
