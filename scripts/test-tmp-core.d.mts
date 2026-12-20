export function canonicalPath(target: string): string;

export function isWithin(parent: string, child: string): boolean;

export function defaultFallbackBases(repoRoot: string): string[];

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

export interface ResolveScanRootsOptions {
  root: string;
  repoRoot: string;
  fallbacks?: readonly string[];
  canonicalize?: (target: string) => string;
}

export interface ResolvedScanRoots {
  checkoutLocal: boolean;
  repoRoot: string;
  root: string;
  fallbackRoots: string[];
  roots: string[];
}

export function resolveScanRoots(options: ResolveScanRootsOptions): ResolvedScanRoots;
