export interface CreateTmpDirLifecycleOptions {
  createRoot: () => string;
  remove?: (dir: string) => void;
}

export interface TmpDirLifecycle {
  tmpRoot(): string;
  cleanupTmpDirs(): void;
  installTmpDirBackstop(): () => void;
}

export function createTmpDirLifecycle(options: CreateTmpDirLifecycleOptions): TmpDirLifecycle;
