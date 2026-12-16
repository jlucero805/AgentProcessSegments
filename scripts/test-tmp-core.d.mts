export interface CreateOutsideRepoDirOptions {
  tmpdir?: string;
  repoRoot: string;
  fallbacks?: readonly string[];
  mkdtempPrefix: string;
  create?: (base: string) => string;
  remove?: (dir: string) => void;
  label?: string;
}

export function createOutsideRepoDir(options: CreateOutsideRepoDirOptions): string;

export interface CreateFixtureDirOptions {
  root: string;
  prefix: string;
  repoRoot: string;
  create?: (template: string) => string;
  remove?: (dir: string) => void;
}

export function createFixtureDir(options: CreateFixtureDirOptions): string;
