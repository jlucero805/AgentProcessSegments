export interface ResolveTempBasesOptions {
  /** Configured temp root; defaults to `os.tmpdir()`. */
  tmpdir?: string;
  /** Checkout that external bases must stay outside. */
  repoRoot: string;
  /** Bases tried after `tmpdir`; defaults to `/tmp`, `/var/tmp`, repo parent. */
  fallbacks?: readonly string[];
  /** Resolve symlinks where possible; injected by offline tests. */
  canonicalize?: (target: string) => string;
}

export interface TempBaseCandidate {
  /** Original candidate passed by the caller. */
  candidate: string;
  /** Canonical path used for containment and creation. */
  base: string;
  /** True when `base` is the checkout or a descendant. */
  insideRepository: boolean;
}

export interface ResolveTempBasesResult {
  canonicalRepo: string;
  bases: TempBaseCandidate[];
}

export interface CreateExternalTempDirOptions extends ResolveTempBasesOptions {
  /** Prefix passed to the default `mkdtempSync` creation. */
  prefix: string;
  /** Caller noun used in the refusal error, such as `server test temp root`. */
  label: string;
  create?: (base: string) => string;
  remove?: (dir: string) => void;
}

export function canonicalPath(target: string): string;
export function isWithin(parent: string, child: string): boolean;
export function defaultFallbackBases(repoRoot: string): string[];
export function resolveTempBases(options: ResolveTempBasesOptions): ResolveTempBasesResult;
export function createExternalTempDir(options: CreateExternalTempDirOptions): string;
