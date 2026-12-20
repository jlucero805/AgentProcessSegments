import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export type TargetRepoGitRunner = (cwd: string, args: string[]) => Promise<string>;

export interface CurrentCheckout {
  /** Top level of the checkout containing the process working directory. */
  root: string;
  /** The checkout's `origin` remote, or null when it has none. */
  origin: string | null;
}

export type TargetRepoResolution =
  | { kind: 'none' }
  | {
      kind: 'resolved';
      target: string;
      path: string;
      source: 'local-path' | 'mapping' | 'current-checkout';
    }
  | {
      kind: 'unresolved';
      target: string;
      reason:
        | 'missing-local-path'
        | 'unmapped-remote'
        | 'mapped-path-missing'
        | 'mapped-path-not-repo';
      message: string;
    };

export interface TargetRepoResolver {
  resolve(targetRepo: string | null | undefined): Promise<TargetRepoResolution>;
}

export interface TargetRepoResolverOptions {
  /** Canonical remote identity -> absolute local checkout path. */
  map?: ReadonlyMap<string, string>;
  currentCheckout?: CurrentCheckout | null;
  git?: TargetRepoGitRunner;
  exists?: (target: string) => boolean;
}

export type RepoMap = ReadonlyMap<string, string>;

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-C', cwd, ...args], {
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30_000,
  });
  return stdout.trim();
}

function stripRemotePath(rawPath: string): string {
  const trimmed = rawPath
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/g, '');
  const segments = trimmed.split('/');
  if (
    trimmed === '' ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return '';
  }
  return trimmed;
}

function identityFor(host: string, rawPath: string): string | null {
  const normalizedHost = host.trim().toLowerCase();
  const repoPath = stripRemotePath(rawPath);
  if (normalizedHost === '' || repoPath === '') return null;
  if (normalizedHost === 'github.com') {
    const segments = repoPath.split('/');
    if (segments.length !== 2) return null;
    return `github.com/${repoPath.toLowerCase()}`;
  }
  return `${normalizedHost}/${repoPath}`;
}

/**
 * Normalize the remote spellings accepted in `target_repo` and `APS_REPO_MAP`
 * to one host/path identity. Local paths are deliberately not handled here.
 */
export function normalizeRemoteIdentity(value: string): string | null {
  const raw = value.trim();
  if (raw === '' || /\s/.test(raw)) return null;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol) || url.hostname === '') {
      return null;
    }
    return identityFor(url.host, url.pathname);
  }

  const scp = /^([^@\s/]+@)?([^:/\s]+):(.+)$/.exec(raw);
  if (scp && (raw.includes('@') || scp[2]?.includes('.') === true)) {
    return identityFor(scp[2] ?? '', scp[3] ?? '');
  }

  if (!raw.includes('/') || raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../')) {
    return null;
  }
  const segments = raw.replace(/\/+$/i, '').split('/');
  if (segments.length !== 2) return null;
  return identityFor('github.com', raw);
}

/**
 * Parse `APS_REPO_MAP` as a JSON object of remote URL/slug -> absolute local
 * checkout path. Syntax and conflicts fail startup; checkout existence is
 * checked when a request actually resolves.
 */
export function parseRepoMap(raw: string | undefined): RepoMap {
  if (raw === undefined || raw.trim() === '') return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      'invalid APS_REPO_MAP: expected a JSON object mapping a remote URL or owner/repo slug to an absolute checkout path',
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      'invalid APS_REPO_MAP: expected a JSON object mapping a remote URL or owner/repo slug to an absolute checkout path',
    );
  }

  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(parsed)) {
    const identity = normalizeRemoteIdentity(key);
    if (identity === null) {
      throw new Error(
        `invalid APS_REPO_MAP key "${key}": expected a supported remote URL or owner/repo slug`,
      );
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`invalid APS_REPO_MAP value for "${key}": expected an absolute checkout path`);
    }
    if (!path.isAbsolute(value)) {
      throw new Error(
        `invalid APS_REPO_MAP value for "${key}": "${value}" is not an absolute checkout path`,
      );
    }
    const checkout = path.normalize(value);
    const existing = map.get(identity);
    if (existing !== undefined && existing !== checkout) {
      throw new Error(
        `conflicting APS_REPO_MAP entries for ${identity}: "${existing}" and "${checkout}"`,
      );
    }
    map.set(identity, checkout);
  }
  return map;
}

/**
 * Discover the checkout running this process and its origin. Failure means no
 * current-checkout fallback, not a startup error.
 */
export async function discoverCurrentCheckout(
  cwd: string = process.cwd(),
  git: TargetRepoGitRunner = runGit,
): Promise<CurrentCheckout | null> {
  try {
    const root = await git(cwd, ['rev-parse', '--show-toplevel']);
    if (root === '') return null;
    let origin: string | null = null;
    try {
      origin = (await git(root, ['remote', 'get-url', 'origin'])) || null;
    } catch {
      origin = null;
    }
    return { root, origin };
  } catch {
    return null;
  }
}

function isExplicitPath(value: string): boolean {
  return (
    path.isAbsolute(value) ||
    value === '.' ||
    value === '..' ||
    value.startsWith('./') ||
    value.startsWith('../')
  );
}

function unresolved(
  target: string,
  reason: Extract<TargetRepoResolution, { kind: 'unresolved' }>['reason'],
  message: string,
): TargetRepoResolution {
  return { kind: 'unresolved', target, reason, message };
}

function mappingHint(target: string): string {
  const identity = normalizeRemoteIdentity(target);
  // `identity` is host/path; an https URL keeps the example valid and strips credentials.
  const key = identity === null ? target : `https://${identity}`;
  return `configure it in APS_REPO_MAP as {"${key}":"/absolute/path/to/checkout"}`;
}

/**
 * Resolve a stored `target_repo` value to a local checkout without rewriting
 * the stored string. No implicit filesystem or network discovery is done.
 */
export function createTargetRepoResolver(
  options: TargetRepoResolverOptions = {},
): TargetRepoResolver {
  const map = options.map ?? new Map();
  const currentCheckout = options.currentCheckout ?? null;
  const git = options.git ?? runGit;
  const exists = options.exists ?? existsSync;

  async function validateMapped(
    target: string,
    mapped: string,
  ): Promise<TargetRepoResolution> {
    if (!exists(mapped)) {
      return unresolved(
        target,
        'mapped-path-missing',
        `checkout mapped for ${target} does not exist: ${mapped}; fix APS_REPO_MAP`,
      );
    }
    try {
      const inside = await git(mapped, ['rev-parse', '--is-inside-work-tree']);
      if (inside !== 'true') {
        return unresolved(
          target,
          'mapped-path-not-repo',
          `checkout mapped for ${target} is not a git work tree: ${mapped}; fix APS_REPO_MAP`,
        );
      }
      const root = await git(mapped, ['rev-parse', '--show-toplevel']);
      return { kind: 'resolved', target, path: root || mapped, source: 'mapping' };
    } catch {
      return unresolved(
        target,
        'mapped-path-not-repo',
        `checkout mapped for ${target} is not a readable git work tree: ${mapped}; fix APS_REPO_MAP`,
      );
    }
  }

  return {
    async resolve(targetRepo) {
      if (targetRepo === null || targetRepo === undefined || targetRepo.trim() === '') {
        return { kind: 'none' };
      }
      const target = targetRepo;
      if (exists(target)) {
        return { kind: 'resolved', target, path: target, source: 'local-path' };
      }
      if (isExplicitPath(target)) {
        return unresolved(
          target,
          'missing-local-path',
          `target repo does not exist: ${target}`,
        );
      }

      const identity = normalizeRemoteIdentity(target);
      if (identity === null) {
        return unresolved(
          target,
          'missing-local-path',
          `target repo does not exist: ${target}`,
        );
      }

      const mapped = map.get(identity);
      if (mapped !== undefined) return validateMapped(target, mapped);

      if (currentCheckout?.origin) {
        const originIdentity = normalizeRemoteIdentity(currentCheckout.origin);
        if (originIdentity === identity) {
          if (exists(currentCheckout.root)) {
            return {
              kind: 'resolved',
              target,
              path: currentCheckout.root,
              source: 'current-checkout',
            };
          }
          return unresolved(
            target,
            'missing-local-path',
            `current checkout does not exist: ${currentCheckout.root}`,
          );
        }
      }

      return unresolved(
        target,
        'unmapped-remote',
        `no local checkout configured for ${target}; ${mappingHint(target)}`,
      );
    },
  };
}

/** Resolver used by unit-level callers that only pass local checkout paths. */
export const localTargetRepoResolver: TargetRepoResolver = createTargetRepoResolver();
