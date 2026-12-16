import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isTerminal, type State } from '../domain/request.js';
import { parseWorktreeBranches } from './legacy-branches.js';

const exec = promisify(execFile);

const CANDIDATE_PREFIXES = ['aps/', 'impl/', 'sbox/'] as const;

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs one command and returns its exit status instead of throwing on a nonzero exit. */
export type CommandRunner = (
  cwd: string,
  command: string,
  args: string[],
) => Promise<CommandResult>;

export interface RemoteHead {
  branch: string;
  sha: string;
}

export interface RequestRef {
  id: string;
  state: State;
}

export type PruneDecision = 'would-delete' | 'deleted' | 'retain' | 'error';

export interface BranchPruneEntry {
  branch: string;
  sha: string;
  requestId: string | null;
  state: State | null;
  terminal: boolean | null;
  merged: boolean | null;
  uniqueCommits: number | null;
  decision: PruneDecision;
  reason: string;
}

export interface DeletedBranch {
  branch: string;
  sha: string;
}

export interface BranchPruneCounts {
  candidateHeads: number;
  terminalLinked: { total: number; merged: number; unique: number };
  nonTerminalLinked: { total: number; merged: number; unique: number };
  unlinked: { total: number; merged: number; unique: number };
  errors: number;
}

export interface BranchPruneSummary {
  schemaVersion: 1;
  mode: 'dry-run' | 'apply';
  remote: 'origin';
  mainSha: string;
  counts: BranchPruneCounts;
  entries: BranchPruneEntry[];
  deleted: DeletedBranch[];
}

export interface ClassifyHeadInput {
  repoPath: string;
  mainSha: string;
  head: RemoteHead;
  requests: readonly RequestRef[];
  git?: CommandRunner;
}

export interface ApplyDeletionsInput {
  repoPath: string;
  mainSha: string;
  entries: readonly BranchPruneEntry[];
  getRequest: (id: string) => RequestRef | null;
  git?: CommandRunner;
  gh?: CommandRunner;
}

export interface ApplyDeletionsResult {
  entries: BranchPruneEntry[];
  deleted: DeletedBranch[];
}

function exitCodeOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  const code = (error as { code: unknown }).code;
  return typeof code === 'number' ? code : null;
}

async function runCommand(
  cwd: string,
  command: string,
  args: string[],
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await exec(command, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const code = exitCodeOf(error);
    if (code === null) throw error;
    const output = error as { stdout?: unknown; stderr?: unknown };
    return {
      code,
      stdout: typeof output.stdout === 'string' ? output.stdout : '',
      stderr: typeof output.stderr === 'string' ? output.stderr : '',
    };
  }
}

export function isCandidateBranch(branch: string): boolean {
  if (branch === 'main') return false;
  return CANDIDATE_PREFIXES.some((prefix) => branch.startsWith(prefix) && branch.length > prefix.length);
}

/** Parse `git ls-remote --heads origin`; only candidate heads are returned. */
export function parseRemoteHeads(stdout: string): { mainSha: string | null; heads: RemoteHead[] } {
  let mainSha: string | null = null;
  const heads: RemoteHead[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const [sha, ref] = line.split(/\s+/, 2);
    if (!sha || !ref || !ref.startsWith('refs/heads/')) continue;
    const branch = ref.slice('refs/heads/'.length);
    if (branch === 'main') {
      mainSha = sha;
    } else if (isCandidateBranch(branch)) {
      heads.push({ branch, sha });
    }
  }
  heads.sort((a, b) => a.branch.localeCompare(b.branch));
  return { mainSha, heads };
}

async function listRemoteHeads(
  repoPath: string,
  git: CommandRunner,
): Promise<{ mainSha: string; heads: RemoteHead[] }> {
  const result = await git(repoPath, 'git', ['ls-remote', '--heads', 'origin']);
  if (result.code !== 0) {
    throw new Error(`git ls-remote failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  const parsed = parseRemoteHeads(result.stdout);
  if (parsed.mainSha === null) throw new Error('origin/main was not found');
  return { mainSha: parsed.mainSha, heads: parsed.heads };
}

/**
 * Refresh origin/main and the candidate remote heads so their commit objects
 * are available locally. Only remote-tracking refs and objects are updated.
 */
export async function refreshRemoteBranches(
  repoPath: string,
  git: CommandRunner = runCommand,
): Promise<void> {
  const result = await git(repoPath, 'git', [
    'fetch',
    '--no-tags',
    'origin',
    '+refs/heads/main:refs/remotes/origin/main',
    '+refs/heads/aps/*:refs/remotes/origin/aps/*',
    '+refs/heads/impl/*:refs/remotes/origin/impl/*',
    '+refs/heads/sbox/*:refs/remotes/origin/sbox/*',
  ]);
  if (result.code !== 0) {
    throw new Error(`git fetch failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
}

function isEightHex(token: string | undefined): token is string {
  return token !== undefined && /^[0-9a-f]{8}$/.test(token);
}

function rowsForToken(token: string, requests: readonly RequestRef[]): RequestRef[] {
  return requests.filter((request) => request.id.slice(0, 8).toLowerCase() === token);
}

/**
 * Link a branch to its request row. A leading 8-hex token is authoritative;
 * without one, a sole 8-hex token elsewhere in the name may identify the row.
 */
export function linkBranchToRequest(
  branch: string,
  requests: readonly RequestRef[],
): RequestRef | null {
  const slash = branch.indexOf('/');
  if (slash < 0) return null;
  const tokens = branch
    .slice(slash + 1)
    .split('-')
    .filter((token) => token.length > 0);

  const leading = tokens[0];
  if (isEightHex(leading)) {
    const matches = rowsForToken(leading, requests);
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }

  const resolved = new Map<string, RequestRef>();
  for (const token of tokens) {
    if (!isEightHex(token)) continue;
    const matches = rowsForToken(token, requests);
    if (matches.length > 1) return null;
    if (matches.length === 1) {
      const match = matches[0];
      if (match) resolved.set(match.id, match);
    }
  }
  return resolved.size === 1 ? ([...resolved.values()][0] ?? null) : null;
}

function parseCount(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const count = Number(trimmed);
  return Number.isSafeInteger(count) ? count : null;
}

function proofError(
  head: RemoteHead,
  request: RequestRef | null,
  reason: string,
): BranchPruneEntry {
  return {
    branch: head.branch,
    sha: head.sha,
    requestId: request?.id ?? null,
    state: request?.state ?? null,
    terminal: request ? isTerminal(request.state) : null,
    merged: null,
    uniqueCommits: null,
    decision: 'error',
    reason,
  };
}

/** Classify one remote head against the request rows and the recorded main SHA. */
export async function classifyHead(input: ClassifyHeadInput): Promise<BranchPruneEntry> {
  const git = input.git ?? runCommand;
  const { head, mainSha, repoPath, requests } = input;
  const request = linkBranchToRequest(head.branch, requests);

  let ancestry: CommandResult;
  try {
    ancestry = await git(repoPath, 'git', [
      'merge-base',
      '--is-ancestor',
      head.sha,
      mainSha,
    ]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return proofError(head, request, `merge-base failed: ${detail}`);
  }
  if (ancestry.code !== 0 && ancestry.code !== 1) {
    const detail = ancestry.stderr.trim() || `exit ${ancestry.code}`;
    return proofError(head, request, `merge-base failed: ${detail}`);
  }

  let countResult: CommandResult;
  try {
    countResult = await git(repoPath, 'git', [
      'rev-list',
      '--count',
      `${mainSha}..${head.sha}`,
    ]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return proofError(head, request, `rev-list failed: ${detail}`);
  }
  if (countResult.code !== 0) {
    const detail = countResult.stderr.trim() || `exit ${countResult.code}`;
    return proofError(head, request, `rev-list failed: ${detail}`);
  }
  const uniqueCommits = parseCount(countResult.stdout);
  if (uniqueCommits === null) {
    return proofError(head, request, 'rev-list returned a non-numeric count');
  }

  const merged = ancestry.code === 0;
  if (merged && uniqueCommits !== 0) {
    return proofError(head, request, 'merge-base and rev-list disagreed');
  }
  if (!merged && uniqueCommits === 0) {
    return proofError(head, request, 'merge-base and rev-list disagreed');
  }

  const terminal = request ? isTerminal(request.state) : null;
  if (request && terminal === true && merged) {
    return {
      branch: head.branch,
      sha: head.sha,
      requestId: request.id,
      state: request.state,
      terminal,
      merged,
      uniqueCommits,
      decision: 'would-delete',
      reason: 'merged terminal request',
    };
  }

  let reason = merged ? 'merged' : `${uniqueCommits} unique commit(s)`;
  if (request === null) reason = `unlinked; ${reason}`;
  else if (terminal !== true) reason = `request ${request.state}; ${reason}`;

  return {
    branch: head.branch,
    sha: head.sha,
    requestId: request?.id ?? null,
    state: request?.state ?? null,
    terminal,
    merged,
    uniqueCommits,
    decision: 'retain',
    reason,
  };
}

export function summarize(
  mode: 'dry-run' | 'apply',
  mainSha: string,
  entries: readonly BranchPruneEntry[],
  deleted: readonly DeletedBranch[],
): BranchPruneSummary {
  const counts: BranchPruneCounts = {
    candidateHeads: entries.length,
    terminalLinked: { total: 0, merged: 0, unique: 0 },
    nonTerminalLinked: { total: 0, merged: 0, unique: 0 },
    unlinked: { total: 0, merged: 0, unique: 0 },
    errors: 0,
  };

  for (const entry of entries) {
    const bucket =
      entry.requestId === null
        ? counts.unlinked
        : entry.terminal === true
          ? counts.terminalLinked
          : counts.nonTerminalLinked;
    bucket.total += 1;
    if (entry.merged === true) bucket.merged += 1;
    else if (entry.merged === false) bucket.unique += 1;
    if (entry.decision === 'error') counts.errors += 1;
  }

  return {
    schemaVersion: 1,
    mode,
    remote: 'origin',
    mainSha,
    counts,
    entries: [...entries],
    deleted: [...deleted],
  };
}

function parseRemoteRefs(stdout: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const [sha, ref] = line.split(/\s+/, 2);
    if (sha && ref) refs.set(ref, sha);
  }
  return refs;
}

function retain(entry: BranchPruneEntry, reason: string): BranchPruneEntry {
  return { ...entry, decision: 'retain', reason };
}

function fail(entry: BranchPruneEntry, reason: string): BranchPruneEntry {
  return { ...entry, decision: 'error', reason };
}

/**
 * Apply the deletion gate to classified entries. Dry-run never calls this.
 * Every branch is re-proved immediately before one explicit non-force delete.
 */
export async function applyDeletions(
  input: ApplyDeletionsInput,
): Promise<ApplyDeletionsResult> {
  const git = input.git ?? runCommand;
  const gh = input.gh ?? runCommand;
  const entries = input.entries.map((entry) => ({ ...entry }));
  const deleted: DeletedBranch[] = [];

  const hasEligible = entries.some((entry) => entry.decision === 'would-delete');
  if (!hasEligible) return { entries, deleted };

  let checkedOut: Set<string> | null = null;
  try {
    const listed = await git(input.repoPath, 'git', ['worktree', 'list', '--porcelain']);
    if (listed.code === 0) checkedOut = parseWorktreeBranches(listed.stdout).branches;
  } catch {
    checkedOut = null;
  }

  let mainMoved = false;
  for (const entry of entries) {
    if (entry.decision !== 'would-delete') continue;

    if (mainMoved) {
      entry.decision = 'error';
      entry.reason = 'origin/main moved during apply; proof is stale';
      continue;
    }

    if (!isCandidateBranch(entry.branch)) {
      entry.decision = 'error';
      entry.reason = 'ref is not a deletable branch namespace';
      continue;
    }

    if (checkedOut === null) {
      entry.decision = 'error';
      entry.reason = 'cannot verify local worktrees';
      continue;
    }
    if (checkedOut.has(entry.branch)) {
      Object.assign(entry, retain(entry, 'checked out in a local worktree'));
      continue;
    }

    let prResult: CommandResult;
    try {
      prResult = await gh(input.repoPath, 'gh', [
        'pr',
        'list',
        '--state',
        'open',
        '--head',
        entry.branch,
        '--json',
        'number,url',
      ]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      Object.assign(entry, fail(entry, `open PR check failed: ${detail}`));
      continue;
    }
    if (prResult.code !== 0) {
      Object.assign(
        entry,
        fail(entry, `open PR check failed: ${prResult.stderr.trim() || `exit ${prResult.code}`}`),
      );
      continue;
    }
    let openPrs: unknown;
    try {
      openPrs = JSON.parse(prResult.stdout.trim() || '[]');
    } catch {
      Object.assign(entry, fail(entry, 'open PR check returned invalid JSON'));
      continue;
    }
    if (!Array.isArray(openPrs)) {
      Object.assign(entry, fail(entry, 'open PR check returned an unexpected value'));
      continue;
    }
    if (openPrs.length > 0) {
      Object.assign(entry, retain(entry, 'open PR uses this branch'));
      continue;
    }

    if (entry.requestId === null) {
      Object.assign(entry, fail(entry, 'request id missing at delete time'));
      continue;
    }
    let currentRequest: RequestRef | null;
    try {
      currentRequest = input.getRequest(entry.requestId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      Object.assign(entry, fail(entry, `request check failed: ${detail}`));
      continue;
    }
    if (currentRequest === null || !isTerminal(currentRequest.state)) {
      Object.assign(entry, retain(entry, 'request is no longer terminal'));
      continue;
    }

    let remoteResult: CommandResult;
    try {
      remoteResult = await git(input.repoPath, 'git', [
        'ls-remote',
        '--heads',
        'origin',
        'refs/heads/main',
        `refs/heads/${entry.branch}`,
      ]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      Object.assign(entry, fail(entry, `remote recheck failed: ${detail}`));
      continue;
    }
    if (remoteResult.code !== 0) {
      Object.assign(
        entry,
        fail(
          entry,
          `remote recheck failed: ${remoteResult.stderr.trim() || `exit ${remoteResult.code}`}`,
        ),
      );
      continue;
    }
    const refs = parseRemoteRefs(remoteResult.stdout);
    const currentMain = refs.get('refs/heads/main');
    if (currentMain !== input.mainSha) {
      mainMoved = true;
      entry.decision = 'error';
      entry.reason = 'origin/main moved during apply; proof is stale';
      continue;
    }
    const currentHead = refs.get(`refs/heads/${entry.branch}`);
    if (currentHead === undefined) {
      Object.assign(entry, retain(entry, 'already absent'));
      continue;
    }
    if (currentHead !== entry.sha) {
      Object.assign(entry, retain(entry, 'remote head moved'));
      continue;
    }

    let ancestry: CommandResult;
    try {
      ancestry = await git(input.repoPath, 'git', [
        'merge-base',
        '--is-ancestor',
        entry.sha,
        currentMain,
      ]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      Object.assign(entry, fail(entry, `ancestry recheck failed: ${detail}`));
      continue;
    }
    if (ancestry.code === 1) {
      Object.assign(entry, retain(entry, 'no longer an ancestor of origin/main'));
      continue;
    }
    if (ancestry.code !== 0) {
      Object.assign(
        entry,
        fail(
          entry,
          `ancestry recheck failed: ${ancestry.stderr.trim() || `exit ${ancestry.code}`}`,
        ),
      );
      continue;
    }

    let deletion: CommandResult;
    try {
      deletion = await git(input.repoPath, 'git', [
        'push',
        'origin',
        '--delete',
        entry.branch,
      ]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      Object.assign(entry, fail(entry, `delete failed: ${detail}`));
      continue;
    }
    if (deletion.code !== 0) {
      Object.assign(
        entry,
        fail(entry, `delete failed: ${deletion.stderr.trim() || `exit ${deletion.code}`}`),
      );
      continue;
    }

    let verify: CommandResult;
    try {
      verify = await git(input.repoPath, 'git', [
        'ls-remote',
        '--heads',
        'origin',
        `refs/heads/${entry.branch}`,
      ]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      Object.assign(entry, fail(entry, `delete verification failed: ${detail}`));
      continue;
    }
    if (verify.code !== 0 || verify.stdout.trim() !== '') {
      Object.assign(entry, fail(entry, 'delete could not be verified'));
      continue;
    }

    entry.decision = 'deleted';
    entry.reason = 'deleted after re-proof';
    deleted.push({ branch: entry.branch, sha: entry.sha });
  }

  return { entries, deleted };
}

export async function classifyRemoteHeads(input: {
  repoPath: string;
  requests: readonly RequestRef[];
  git?: CommandRunner;
}): Promise<{ mainSha: string; entries: BranchPruneEntry[] }> {
  const git = input.git ?? runCommand;
  await refreshRemoteBranches(input.repoPath, git);
  const { mainSha, heads } = await listRemoteHeads(input.repoPath, git);
  const entries: BranchPruneEntry[] = [];
  for (const head of heads) {
    entries.push(
      await classifyHead({
        repoPath: input.repoPath,
        mainSha,
        head,
        requests: input.requests,
        git,
      }),
    );
  }
  return { mainSha, entries };
}
