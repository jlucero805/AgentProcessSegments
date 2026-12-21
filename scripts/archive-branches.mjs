#!/usr/bin/env node
// Archive and delete reviewed retained branches after a content triage.
// A branch is never deleted until its reviewed tip is durable as a remote tag.
// Dry run by default; --apply archives and deletes explicit reviewed rows only.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const ELIGIBLE_CLASSES = Object.freeze(['merged-content', 'superseded/dropped']);
const ELIGIBLE_SET = new Set(ELIGIBLE_CLASSES);
export const ARCHIVE_REF_PREFIX = 'refs/tags/aps-archived/';
export const DEFAULT_REMOTE = 'origin';

export class UsageError extends Error {}

export const USAGE = [
  'Usage: node scripts/archive-branches.mjs --repo <dir> --manifest <file> [--remote <name>] [--apply]',
  '',
  'Archive and delete reviewed retained aps/* or impl/* branches. Dry run by default;',
  'nothing changes on the remote or locally without --apply.',
  '',
  'Options:',
  '  --repo <dir>       Local git checkout/worktree whose configured remote is used',
  '                     (reviewed head commits must already exist in this repo).',
  '  --manifest <file>  JSON array of reviewed rows:',
  '                     { "branch": "aps/...", "head": "<40 lowercase hex>",',
  '                       "class": "merged-content" | "superseded/dropped" }',
  '  --remote <name>    Remote name configured in --repo (default: origin).',
  '  --apply            Archive each branch as a remote tag, then delete the branch.',
  '  --help, -h         Show this help.',
  '',
  'Dry run prints the per-row plan and validates every row before any mutation. With',
  '--apply, each branch is first archived to',
  'refs/tags/aps-archived/<branch>-<full-40-hex-head>, verified on the remote, then',
  'deleted with a --force-with-lease pinned to the reviewed head. unique work, unknown,',
  'main, malformed, moved, missing, checked-out, and archive-conflicting rows refuse.',
  'Exit codes: 0 all rows eligible/complete (or clean dry run), 1 any row refused or a',
  'mutation/verification failed, 2 usage, manifest, repo, remote, or git setup error.',
  'Restore a deleted branch with: git branch <branch> <archive-tag-ref>.',
].join('\n');

export function parseArgs(argv) {
  const options = {
    repo: null,
    manifest: null,
    remote: DEFAULT_REMOTE,
    apply: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--repo' || arg === '--manifest' || arg === '--remote') {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new UsageError(`${arg} needs a value`);
      }
      if (arg === '--repo') options.repo = value;
      else if (arg === '--manifest') options.manifest = value;
      else options.remote = value;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }

  return options;
}

export function validateRemote(remote) {
  if (typeof remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) {
    throw new UsageError('--remote must be a configured remote name');
  }
}

export function branchProblem(branch) {
  if (typeof branch !== 'string' || branch === '') {
    return 'branch must be a non-empty string';
  }
  if (!branch.startsWith('aps/') && !branch.startsWith('impl/')) {
    return 'branch must be under aps/ or impl/';
  }
  for (const char of branch) {
    if (char <= ' ' || char === '\x7f' || '~^:?*[\\'.includes(char)) {
      return 'branch contains an invalid ref character';
    }
  }
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) {
    return 'branch is not a valid ref name';
  }
  if (branch.endsWith('/') || branch.endsWith('.')) {
    return 'branch is not a valid ref name';
  }
  for (const part of branch.split('/')) {
    if (part === '' || part.startsWith('.') || part.endsWith('.lock')) {
      return 'branch is not a valid ref name';
    }
  }
  return null;
}

export function archiveTagRef(branch, head) {
  return `${ARCHIVE_REF_PREFIX}${branch}-${head}`;
}

export function buildArchivePushArgs(remote, head, tagRef) {
  return ['push', remote, `${head}:${tagRef}`];
}

export function buildDeletePushArgs(remote, branch, head) {
  return ['push', `--force-with-lease=refs/heads/${branch}:${head}`, remote, `:refs/heads/${branch}`];
}

export function parseRemoteRefs(stdout) {
  const refs = new Map();
  for (const line of String(stdout ?? '').split('\n')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const sha = line.slice(0, tab).trim();
    const ref = line.slice(tab + 1).trim();
    if (sha !== '' && ref !== '') refs.set(ref, sha);
  }
  return refs;
}

export function parseCheckedOutBranches(porcelain) {
  const branches = new Set();
  for (const line of String(porcelain ?? '').split('\n')) {
    if (line.startsWith('branch refs/heads/')) {
      branches.add(line.slice('branch refs/heads/'.length).trim());
    }
  }
  return branches;
}

export function validateRows(rows) {
  const valid = [];
  const refusals = [];
  const seen = new Set();

  const refuse = (index, branch, reason) => {
    refusals.push({ index, ...(typeof branch === 'string' ? { branch } : {}), reason });
  };

  rows.forEach((row, index) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      refuse(index, null, 'row must be an object');
      return;
    }
    const { branch, head, class: klass } = row;
    if (typeof branch !== 'string' || typeof head !== 'string' || typeof klass !== 'string') {
      refuse(index, branch, 'row needs string branch, head, and class fields');
      return;
    }

    let ok = true;
    const branchIssue = branchProblem(branch);
    if (branchIssue !== null) {
      refuse(index, branch, branchIssue);
      ok = false;
    }
    if (!/^[0-9a-f]{40}$/.test(head)) {
      refuse(index, branch, 'head must be a 40-character lowercase hex SHA');
      ok = false;
    }
    if (!ELIGIBLE_SET.has(klass)) {
      refuse(
        index,
        branch,
        klass === 'unique work' || klass === 'unknown'
          ? `class "${klass}" is never eligible`
          : `class "${klass}" is not eligible (use merged-content or superseded/dropped)`,
      );
      ok = false;
    }
    if (seen.has(branch)) {
      refuse(index, branch, 'duplicate branch row');
      ok = false;
    }
    seen.add(branch);
    if (ok) valid.push({ branch, head, class: klass });
  });

  return { rows: valid, refusals };
}

export async function runGit(repo, args) {
  const { stdout } = await exec('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 60_000,
    env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
}

function errorMessage(error) {
  if (error !== null && typeof error === 'object') {
    const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : '';
    const stdout = typeof error.stdout === 'string' ? error.stdout.trim() : '';
    if (stderr !== '') return stderr;
    if (stdout !== '') return stdout;
    if (error instanceof Error && error.message !== '') return error.message;
  }
  return String(error);
}

export async function main(argv, deps = {}) {
  const {
    git = runGit,
    out = (line) => console.log(line),
    err = (line) => console.error(line),
  } = deps;

  let options;
  try {
    options = parseArgs(argv);
    if (!options.help) {
      if (options.repo === null || options.manifest === null) {
        throw new UsageError('--repo and --manifest are required');
      }
      validateRemote(options.remote);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      err(`archive-branches: ${error.message}`);
      return 2;
    }
    throw error;
  }

  if (options.help) {
    out(USAGE);
    return 0;
  }

  const repo = path.resolve(options.repo);
  const manifestPath = path.resolve(options.manifest);

  try {
    const inside = (await git(repo, ['rev-parse', '--is-inside-work-tree'])).trim();
    if (inside !== 'true') {
      err(`archive-branches: ${repo} is not a git worktree`);
      return 2;
    }
  } catch (error) {
    err(`archive-branches: ${repo} is not a readable git worktree: ${errorMessage(error)}`);
    return 2;
  }

  try {
    await git(repo, ['remote', 'get-url', options.remote]);
  } catch (error) {
    err(
      `archive-branches: remote "${options.remote}" is not configured in ${repo}: ` +
        errorMessage(error),
    );
    return 2;
  }

  let raw;
  try {
    raw = readFileSync(manifestPath, 'utf8');
  } catch (error) {
    err(`archive-branches: cannot read manifest ${manifestPath}: ${errorMessage(error)}`);
    return 2;
  }

  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    err(`archive-branches: invalid manifest JSON: ${errorMessage(error)}`);
    return 2;
  }
  if (!Array.isArray(manifest)) {
    err('archive-branches: manifest must be a JSON array');
    return 2;
  }

  const { rows, refusals } = validateRows(manifest);
  for (const refusal of refusals) {
    const label = refusal.branch === undefined ? '' : ` (${refusal.branch})`;
    err(`refuse row ${refusal.index + 1}${label}: ${refusal.reason}`);
  }
  if (refusals.length > 0) return 1;

  let checkedOut;
  try {
    checkedOut = parseCheckedOutBranches(
      await git(repo, ['worktree', 'list', '--porcelain']),
    );
  } catch (error) {
    err(`archive-branches: cannot list worktrees: ${errorMessage(error)}`);
    return 2;
  }

  const plan = [];
  const preflightRefusals = [];
  for (const [index, row] of rows.entries()) {
    const tagRef = archiveTagRef(row.branch, row.head);
    let refs;
    try {
      refs = parseRemoteRefs(
        await git(repo, [
          'ls-remote',
          '--refs',
          options.remote,
          `refs/heads/${row.branch}`,
          tagRef,
        ]),
      );
    } catch (error) {
      err(`archive-branches: git ls-remote failed: ${errorMessage(error)}`);
      return 2;
    }

    const remoteHead = refs.get(`refs/heads/${row.branch}`) ?? null;
    const archiveSha = refs.get(tagRef) ?? null;
    let reason = null;

    if (archiveSha !== null && archiveSha !== row.head) {
      reason = `archive tag ${tagRef} points at ${archiveSha}, expected ${row.head}`;
    } else if (remoteHead === null) {
      if (archiveSha !== row.head) {
        reason = `branch refs/heads/${row.branch} is missing on ${options.remote} and has no matching archive tag`;
      }
    } else if (remoteHead !== row.head) {
      reason = `remote refs/heads/${row.branch} is at ${remoteHead}, expected reviewed head ${row.head}`;
    } else if (checkedOut.has(row.branch)) {
      reason = 'branch is checked out in a worktree';
    } else if (archiveSha === null) {
      try {
        await git(repo, ['cat-file', '-e', `${row.head}^{commit}`]);
      } catch {
        reason = `reviewed head ${row.head} is not a commit present in ${repo}`;
      }
    }

    if (reason !== null) {
      preflightRefusals.push({ index, row, reason });
      continue;
    }
    const action =
      remoteHead === null ? 'complete' : archiveSha === row.head ? 'delete' : 'archive-delete';
    plan.push({ index, row, tagRef, action });
  }

  if (preflightRefusals.length > 0) {
    for (const refusal of preflightRefusals) {
      err(`refuse row ${refusal.index + 1} (${refusal.row.branch}): ${refusal.reason}`);
    }
    return 1;
  }

  if (!options.apply) {
    for (const item of plan) {
      if (item.action === 'complete') {
        out(`complete ${item.row.branch} (${item.tagRef} already at ${item.row.head})`);
      } else if (item.action === 'delete') {
        out(
          `would delete refs/heads/${item.row.branch} ` +
            `(archive ${item.tagRef} already at ${item.row.head})`,
        );
      } else {
        out(`would archive refs/heads/${item.row.branch} (${item.row.head}) -> ${item.tagRef}`);
        out(`would delete refs/heads/${item.row.branch}`);
      }
    }
    return 0;
  }

  for (const item of plan) {
    const { index, row, tagRef, action } = item;
    if (action === 'complete') {
      out(`complete ${row.branch} (${tagRef} already at ${row.head})`);
      continue;
    }

    if (action === 'archive-delete') {
      try {
        await git(repo, buildArchivePushArgs(options.remote, row.head, tagRef));
      } catch (error) {
        err(`row ${index + 1} (${row.branch}): archive push failed: ${errorMessage(error)}`);
        return 1;
      }
      let verified;
      try {
        verified =
          parseRemoteRefs(await git(repo, ['ls-remote', '--refs', options.remote, tagRef])).get(
            tagRef,
          ) ?? null;
      } catch (error) {
        err(
          `row ${index + 1} (${row.branch}): archive verification failed: ${errorMessage(error)}`,
        );
        return 1;
      }
      if (verified !== row.head) {
        err(
          `row ${index + 1} (${row.branch}): archive verification failed: ${tagRef} resolved to ` +
            `${verified ?? 'nothing'}, expected ${row.head}`,
        );
        return 1;
      }
      out(`archived refs/heads/${row.branch} -> ${tagRef} (${row.head})`);
    }

    try {
      await git(repo, buildDeletePushArgs(options.remote, row.branch, row.head));
    } catch (error) {
      err(`row ${index + 1} (${row.branch}): delete failed: ${errorMessage(error)}`);
      return 1;
    }

    let after;
    try {
      after = parseRemoteRefs(
        await git(repo, [
          'ls-remote',
          '--refs',
          options.remote,
          `refs/heads/${row.branch}`,
          tagRef,
        ]),
      );
    } catch (error) {
      err(`row ${index + 1} (${row.branch}): post-delete verification failed: ${errorMessage(error)}`);
      return 1;
    }
    if (after.has(`refs/heads/${row.branch}`) || after.get(tagRef) !== row.head) {
      err(
        `row ${index + 1} (${row.branch}): post-delete verification failed ` +
          `(branch present: ${after.has(`refs/heads/${row.branch}`)}, ` +
          `archive tag at ${after.get(tagRef) ?? 'nothing'})`,
      );
      return 1;
    }
    out(`deleted refs/heads/${row.branch} (archived at ${tagRef})`);
  }

  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
