#!/usr/bin/env node
// Prove that the host's GitHub credential can push changes under
// `.github/workflows/` by pushing a throwaway workflow to a temporary branch,
// verifying the remote ref, and deleting both the branch and the local worktree.
//
// This is the post-grant proof behind `check:github-scope`: a green scope probe
// says the token advertises `workflow`, not that the credential git actually
// uses can write a workflow file.
//
// Usage:
//   node scripts/prove-github-scope.mjs [--host <host>] [--remote <name>]
//       [--base <ref>] [--branch <name>] [--timeout <seconds>]
//       [--dry-run] [--keep] [--json] [--help]
//   node scripts/prove-github-scope.mjs --cleanup <branch> [--host <host>]
//       [--remote <name>] [--dry-run] [--json]
//
// Exit codes: 0 means the push was accepted, the ref matched, and cleanup
// succeeded; 1 means the scope is missing, the push was rejected for the
// workflow scope, the ref did not match, or cleanup failed; 2 means the proof
// could not run (usage, not a git worktree, unsupported remote, gh unavailable
// or unclassified, git/network error, timeout). 129/130/143 mean SIGHUP/SIGINT/
// SIGTERM interrupted the run and cleanup was attempted.
//
// Unlike the hermetic proof scripts, this command deliberately inherits the host
// environment: it must use the real git credential helper and GH_TOKEN. It also
// writes a real branch to the real remote, so it is manual only. The offline
// guard is scripts/prove-github-scope.test.mjs. It never force-pushes, never
// touches main, and never creates a pull request.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_HOST,
  UsageError,
  classify,
  formatHuman,
  redact,
} from './check-github-scope.mjs';

export const BRANCH_PREFIX = 'scope-proof/';
export const PROOF_FILE = '.github/workflows/scope-proof.yml';
export const DEFAULT_TIMEOUT_SECONDS = 120;
const DEFAULT_REMOTE = 'origin';
const DEFAULT_BASE = 'origin/main';
const COMMIT_NAME = 'APS scope proof';
const COMMIT_EMAIL = 'aps-scope-proof@users.noreply.github.com';
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
const TEMP_PREFIX = 'aps-scope-proof-';
const SIGNALS = [
  ['SIGHUP', 129],
  ['SIGINT', 130],
  ['SIGTERM', 143],
];

export const USAGE = [
  'Usage: node scripts/prove-github-scope.mjs [options]',
  '       node scripts/prove-github-scope.mjs --cleanup <branch> [options]',
  '',
  'Pushes a throwaway workflow file to a unique branch, verifies the remote ref,',
  'then deletes the branch and the temporary worktree. Cleanup runs on success,',
  'failure, timeout, and SIGINT/SIGTERM/SIGHUP.',
  '',
  'Options:',
  '  --host <host>        GitHub host to classify (default: github.com).',
  '  --remote <name>      Git remote to push to (default: origin). Its configured',
  '                       URL must be HTTPS and match --host.',
  '  --base <ref>         Base ref for the proof commit (default: origin/main).',
  '  --branch <name>      Explicit branch name, under scope-proof/ (default:',
  '                       scope-proof/<UTC>-<random>).',
  '  --cleanup <branch>   Delete a scope-proof/ branch left by an interrupted run.',
  '  --timeout <seconds>  Per-command timeout (default: 120).',
  '  --dry-run            Print the plan and change nothing.',
  '  --keep               Keep the branch and worktree, and print the cleanup',
  '                       command. This is the only way to retain them.',
  '  --json               Emit one JSON line.',
  '  --help               Show this help.',
  '',
  'Exit codes: 0 = proven and cleaned; 1 = missing scope, rejected push, ref',
  'mismatch, or cleanup failure; 2 = could not run; 129/130/143 = interrupted.',
].join('\n');

export const PROOF_WORKFLOW = [
  'name: scope-proof',
  'on: workflow_dispatch',
  'jobs:',
  '  proof:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo ok',
  '',
].join('\n');

export class ProofFailure extends Error {
  constructor(verdict, exitCode, message) {
    super(message);
    this.name = 'ProofFailure';
    this.verdict = verdict;
    this.exitCode = exitCode;
  }
}

export class Interrupted extends Error {
  constructor(signal) {
    super(`interrupted by ${signal}`);
    this.name = 'Interrupted';
    this.signal = signal;
  }
}

function signalExitCode(signal) {
  const match = SIGNALS.find(([name]) => name === signal);
  return match === undefined ? 130 : match[1];
}

function firstLine(text) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .find((entry) => entry.trim() !== '');
  return line === undefined ? '' : redact(line.trim());
}

function outputLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function fail(verdict, exitCode, message) {
  return new ProofFailure(verdict, exitCode, message);
}

function isUsageError(error) {
  return error instanceof UsageError;
}

export function parseArgs(argv) {
  const options = {
    host: DEFAULT_HOST,
    remote: DEFAULT_REMOTE,
    base: DEFAULT_BASE,
    branch: null,
    cleanup: null,
    timeout: DEFAULT_TIMEOUT_SECONDS,
    dryRun: false,
    keep: false,
    json: false,
    help: false,
  };

  const takesValue = new Set(['host', 'remote', 'base', 'branch', 'cleanup', 'timeout']);
  const assign = (name, value) => {
    if (value === undefined || value === '') throw new UsageError(`--${name} needs a value`);
    if (name === 'timeout') {
      const seconds = Number(value);
      if (!Number.isInteger(seconds) || seconds <= 0) {
        throw new UsageError('--timeout needs a positive whole number of seconds');
      }
      options.timeout = seconds;
    } else {
      options[name] = value;
    }
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--keep') {
      options.keep = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const name = (equals === -1 ? arg.slice(2) : arg.slice(2, equals));
      if (!takesValue.has(name)) throw new UsageError(`unknown option: --${name}`);
      if (equals !== -1) {
        assign(name, arg.slice(equals + 1));
      } else {
        const value = argv[index + 1];
        index += 1;
        assign(name, value);
      }
      continue;
    }
    if (arg.startsWith('-')) throw new UsageError(`unknown option: ${arg}`);
    throw new UsageError(`unexpected argument: ${arg}`);
  }

  if (options.branch !== null) {
    if (options.cleanup !== null) {
      throw new UsageError('--branch and --cleanup cannot be used together');
    }
    if (!options.branch.startsWith(BRANCH_PREFIX)) {
      throw new UsageError(`--branch must start with ${BRANCH_PREFIX}`);
    }
  }
  if (options.cleanup !== null) {
    if (options.keep) throw new UsageError('--keep cannot be used with --cleanup');
    if (!options.cleanup.startsWith(BRANCH_PREFIX)) {
      throw new UsageError(`--cleanup must name a ${BRANCH_PREFIX} branch`);
    }
  }

  return options;
}

/** A UTC timestamp in a ref-safe compact form plus a random suffix. */
export function branchName(now = new Date(), suffix = randomBytes(3).toString('hex')) {
  const iso = now.toISOString();
  const stamp = `${iso.slice(0, 10).replace(/-/g, '')}T${iso.slice(11, 19).replace(/:/g, '')}Z`;
  return `${BRANCH_PREFIX}${stamp}-${suffix}`;
}

/** Classify a failed push without printing it: scope, auth, or other. */
export function classifyPushFailure(stdout, stderr) {
  const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`;
  if (
    /refusing to allow (?:an OAuth App|a Personal Access Token|a GitHub App)/i.test(text) ||
    /without ['"`]?workflow['"`]? scope/i.test(text) ||
    /\bworkflow\b[^.\n]{0,80}\bscope\b/i.test(text)
  ) {
    return 'workflow-scope';
  }
  if (
    /authentication failed|could not read Username|terminal prompts disabled/i.test(text) ||
    /\b(?:HTTP|error)[ :]+(?:401|403)\b/i.test(text) ||
    /bad credentials/i.test(text)
  ) {
    return 'auth';
  }
  return 'other';
}

/** True when every configured remote URL is HTTPS on the requested host. */
export function remoteProblem(urls, host) {
  const list = (urls ?? []).map((url) => String(url).trim()).filter((url) => url !== '');
  if (list.length === 0) return { ok: false, reason: 'no remote URL is configured' };

  for (const raw of list) {
    if (/^[^/@\s]+@[^:\s]+:/.test(raw)) {
      return {
        ok: false,
        reason:
          `remote URL is SSH (${redactRemote(raw)}); the proof needs an HTTPS remote ` +
          'and never switches origin to SSH',
      };
    }
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return { ok: false, reason: `remote URL is not an HTTP(S) URL: ${redactRemote(raw)}` };
    }
    if (parsed.protocol !== 'https:') {
      return {
        ok: false,
        reason:
          `remote URL is not HTTPS (${redactRemote(raw)}); the proof would not exercise ` +
          'the gh token',
      };
    }
    if (parsed.hostname.toLowerCase() !== String(host).toLowerCase()) {
      return {
        ok: false,
        reason: `remote host ${parsed.hostname} does not match --host ${host}`,
      };
    }
  }

  return { ok: true, reason: null };
}

/** Hide URL userinfo (`https://user:token@host/...`) from output. */
export function redactRemote(url) {
  return String(url ?? '').replace(/\/\/[^/@\s]+@/g, '//[redacted]@');
}

/**
 * Run one child and collect its output. No shell, no inherited stdio, and a
 * hard timeout so a credential prompt or a hung network call cannot block the
 * turn forever.
 */
export function runCommand(command, args, options = {}) {
  const { cwd, env, timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1000, onChild } = options;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ status: null, signal: null, stdout, stderr, error });
      return;
    }
    onChild?.(child);

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onChild?.(null);
      resolve(result);
    };

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => settle({ status: null, signal: null, stdout, stderr, error }));
    child.on('close', (status, signal) => {
      const error = timedOut
        ? Object.assign(new Error('command timed out'), { code: 'ETIMEDOUT' })
        : null;
      settle({ status, signal, stdout, stderr, error });
    });
  });
}

/**
 * An interruptible runner. `interrupt` records the signal and kills the active
 * child; every awaited command then rejects with `Interrupted`, so the caller's
 * `finally` cleanup still runs. Cleanup commands pass `ignoreInterrupt: true`.
 */
export function createRunner({ timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1000 } = {}) {
  const state = { interrupted: null, child: null };
  const run = async (command, args, options = {}) => {
    if (state.interrupted !== null && options.ignoreInterrupt !== true) {
      throw new Interrupted(state.interrupted);
    }
    const result = await runCommand(command, args, {
      ...options,
      timeoutMs: options.timeoutMs ?? timeoutMs,
      onChild: (child) => {
        if (child !== null && state.interrupted !== null && options.ignoreInterrupt !== true) {
          child.kill('SIGKILL');
        }
        if (options.ignoreInterrupt !== true) state.child = child;
        options.onChild?.(child);
      },
    });
    state.child = null;
    if (state.interrupted !== null && options.ignoreInterrupt !== true) {
      throw new Interrupted(state.interrupted);
    }
    return result;
  };
  const interrupt = (signal) => {
    if (state.interrupted !== null) return;
    state.interrupted = signal;
    state.child?.kill('SIGKILL');
  };
  return { run, interrupt, state };
}

function makeState(options) {
  return {
    host: options.host,
    remote: options.remote,
    remoteUrl: null,
    base: options.base,
    baseSha: null,
    branch: options.branch ?? null,
    commit: null,
    pushed: false,
    verified: false,
    classification: null,
    cleanup: { remote: 'skipped', worktree: 'skipped' },
    cleanupNote: null,
    worktree: null,
    worktreeRoot: null,
    dryRun: options.dryRun,
    kept: options.keep,
    mismatch: false,
    error: null,
    verdict: 'ok',
    exitCode: 0,
  };
}

async function readRemoteUrls(runGit, remote) {
  const pushUrls = await runGit(['config', '--get-all', `remote.${remote}.pushurl`]);
  if (pushUrls.status === 0) return outputLines(pushUrls.stdout);
  if (pushUrls.status !== 1) {
    throw fail('error', 2, `could not read remote.${remote}.pushurl: ${firstLine(pushUrls.stderr)}`);
  }
  const fetchUrls = await runGit(['config', '--get-all', `remote.${remote}.url`]);
  if (fetchUrls.status !== 0) {
    throw fail('error', 2, `remote '${remote}' is not configured`);
  }
  return outputLines(fetchUrls.stdout);
}

async function ensureWorktree(runGit) {
  const top = await runGit(['rev-parse', '--show-toplevel']);
  if (top.status !== 0) {
    throw fail('error', 2, `not a git worktree: ${firstLine(top.stderr) || 'git failed'}`);
  }
}

async function cleanupRemote(state, runGit, options) {
  if (state.branch === null) return;
  const ref = `refs/heads/${state.branch}`;
  const present = await runGit(['ls-remote', '--exit-code', '--heads', options.remote, ref]);
  if (present.status === 2) {
    state.cleanup.remote = 'absent';
    return;
  }
  if (present.status !== 0) {
    state.cleanup.remote = 'failed';
    state.cleanupNote = `could not inspect ${state.branch}; run: git push ${options.remote} --delete ${state.branch}`;
    return;
  }

  const sha = outputLines(present.stdout)[0]?.split(/\s+/)[0];
  if (state.commit === null || sha !== state.commit) {
    state.cleanup.remote = 'kept';
    state.cleanupNote =
      `remote ref ${state.branch} is at ${sha ?? 'unknown'}, not this run's commit; ` +
      `left it alone. Delete it by hand only after checking: git push ${options.remote} --delete ${state.branch}`;
    return;
  }

  const deleted = await runGit(['push', options.remote, '--delete', ref]);
  if (deleted.status !== 0) {
    state.cleanup.remote = 'failed';
    state.cleanupNote = `could not delete ${state.branch}; run: git push ${options.remote} --delete ${state.branch}`;
    return;
  }
  const after = await runGit(['ls-remote', '--exit-code', '--heads', options.remote, ref]);
  if (after.status === 2) {
    state.cleanup.remote = 'deleted';
  } else {
    state.cleanup.remote = 'failed';
    state.cleanupNote = `remote ref ${state.branch} still exists after delete`;
  }
}

async function cleanupWorktree(state, runGit) {
  const worktree = state.worktree;
  if (worktree === null) return;
  const removed = await runGit(['worktree', 'remove', '--force', worktree]);
  if (removed.status === 0) {
    state.cleanup.worktree = 'removed';
  } else {
    rmSync(worktree, { recursive: true, force: true });
    await runGit(['worktree', 'prune']);
    if (existsSync(worktree)) {
      state.cleanup.worktree = 'failed';
      state.cleanupNote = `could not remove ${worktree}`;
    } else {
      state.cleanup.worktree = 'removed';
    }
  }
  if (state.cleanup.worktree !== 'failed') state.worktree = null;
  if (state.worktreeRoot !== null && !existsSync(worktree)) {
    rmSync(state.worktreeRoot, { recursive: true, force: true });
    state.worktreeRoot = null;
  }
}

async function cleanup(state, options, deps) {
  const { run, timeoutMs } = deps;
  if (options.keep) {
    state.cleanup = { remote: 'kept', worktree: 'kept' };
    state.kept = true;
    return;
  }

  const base = { cwd: deps.cwd, env: GIT_ENV, timeoutMs, ignoreInterrupt: true };
  const runGit = (args) => run('git', args, base);

  await cleanupRemote(state, runGit, options);
  await cleanupWorktree(state, runGit);
}

export async function orchestrate(options, deps = {}) {
  const run = deps.run ?? createRunner().run;
  const cwd = deps.cwd ?? process.cwd();
  const timeoutMs = (options.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const state = makeState(options);
  if (state.branch === null) {
    state.branch = branchName(deps.now ? deps.now() : new Date(), deps.random ? deps.random() : undefined);
  }

  const base = { cwd, env: GIT_ENV, timeoutMs };
  const runGit = (args) => run('git', args, base);
  const runGitInWorktree = (args) => run('git', args, { ...base, cwd: state.worktree });

  try {
    await ensureWorktree(runGit);

    const urls = await readRemoteUrls(runGit, options.remote);
    const problem = remoteProblem(urls, options.host);
    if (!problem.ok) {
      throw fail('error', 2, `${problem.reason}; do not switch origin to SSH`);
    }
    state.remoteUrl = redactRemote(urls[0]);

    const ghBin = process.env.GH_BIN || 'gh';
    const gh = await run(ghBin, ['api', '-i', 'user', '--hostname', options.host], {
      cwd,
      env: { LC_ALL: 'C' },
      timeoutMs,
    });
    state.classification = classify({
      error: gh.error ?? null,
      status: gh.status,
      stdout: gh.stdout,
      stderr: gh.stderr,
    });
    if (state.classification.exitCode !== 0) {
      state.verdict =
        state.classification.verdict === 'missing-scope' ? 'missing-scope' : 'unclassified';
      state.exitCode = state.classification.exitCode;
      return state;
    }

    const refCheck = await runGit(['check-ref-format', '--branch', state.branch]);
    if (refCheck.status !== 0) {
      throw fail('error', 2, `invalid branch name: ${state.branch}`);
    }

    if (options.dryRun) {
      state.dryRun = true;
      return state;
    }

    const fetched = await runGit(['fetch', '--quiet', '--no-tags', options.remote]);
    if (fetched.status !== 0) {
      throw fail(
        'error',
        2,
        `git fetch failed: ${firstLine(fetched.stderr) || firstLine(fetched.stdout) || 'unknown error'}`,
      );
    }

    const resolved = await runGit(['rev-parse', '--verify', `${options.base}^{commit}`]);
    if (resolved.status !== 0) {
      throw fail('error', 2, `cannot resolve base '${options.base}'`);
    }
    state.baseSha = resolved.stdout.trim();

    const hasProof = await runGit(['cat-file', '-e', `${state.baseSha}:${PROOF_FILE}`]);
    if (hasProof.status === 0) {
      throw fail(
        'error',
        2,
        `${PROOF_FILE} already exists on ${options.base}; a proof must add the file`,
      );
    }

    const exists = await runGit([
      'ls-remote',
      '--exit-code',
      '--heads',
      options.remote,
      `refs/heads/${state.branch}`,
    ]);
    if (exists.status === 0) {
      throw fail('error', 2, `remote branch ${state.branch} already exists; refusing to overwrite it`);
    }
    if (exists.status !== 2) {
      throw fail(
        'error',
        2,
        `could not check remote branch: ${firstLine(exists.stderr) || 'git failed'}`,
      );
    }

    state.worktreeRoot = mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
    state.worktree = path.join(state.worktreeRoot, 'worktree');
    const added = await runGit(['worktree', 'add', '--detach', state.worktree, state.baseSha]);
    if (added.status !== 0) {
      rmSync(state.worktreeRoot, { recursive: true, force: true });
      state.worktreeRoot = null;
      state.worktree = null;
      throw fail(
        'error',
        2,
        `could not create the proof worktree: ${firstLine(added.stderr) || 'git failed'}`,
      );
    }

    const proofPath = path.join(state.worktree, PROOF_FILE);
    mkdirSync(path.dirname(proofPath), { recursive: true });
    writeFileSync(proofPath, PROOF_WORKFLOW);

    const staged = await runGitInWorktree(['add', PROOF_FILE]);
    if (staged.status !== 0) {
      throw fail('error', 2, `git add failed: ${firstLine(staged.stderr) || 'git failed'}`);
    }

    const committed = await runGitInWorktree([
      '-c',
      `user.name=${COMMIT_NAME}`,
      '-c',
      `user.email=${COMMIT_EMAIL}`,
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--no-verify',
      '-m',
      'chore: prove workflow scope',
    ]);
    if (committed.status !== 0) {
      throw fail('error', 2, `git commit failed: ${firstLine(committed.stderr) || 'git failed'}`);
    }

    const revision = await runGitInWorktree(['rev-parse', 'HEAD']);
    state.commit = revision.stdout.trim();

    const pushed = await runGitInWorktree([
      'push',
      options.remote,
      `HEAD:refs/heads/${state.branch}`,
    ]);
    if (pushed.status !== 0) {
      const kind = classifyPushFailure(pushed.stdout, pushed.stderr);
      if (kind === 'workflow-scope') {
        state.mismatch = state.classification?.exitCode === 0;
        throw fail(
          'rejected',
          1,
          `push rejected for the workflow scope: ${firstLine(pushed.stderr) || 'no detail'}`,
        );
      }
      if (kind === 'auth') {
        state.mismatch = state.classification?.exitCode === 0;
        throw fail('auth', 2, `push failed authentication: ${firstLine(pushed.stderr) || 'no detail'}`);
      }
      throw fail(
        'error',
        2,
        `push failed: ${firstLine(pushed.stderr) || firstLine(pushed.stdout) || 'unknown error'}`,
      );
    }
    state.pushed = true;

    const verified = await runGit([
      'ls-remote',
      '--heads',
      options.remote,
      `refs/heads/${state.branch}`,
    ]);
    const remoteSha = outputLines(verified.stdout)[0]?.split(/\s+/)[0] ?? null;
    if (verified.status !== 0 || remoteSha !== state.commit) {
      throw fail(
        'mismatch',
        1,
        `remote ref ${state.branch} is ${remoteSha ?? 'missing'}, expected ${state.commit}`,
      );
    }
    state.verified = true;
  } catch (error) {
    if (error instanceof Interrupted) {
      state.verdict = 'error';
      state.exitCode = signalExitCode(error.signal);
      state.error = `${error.message}; cleanup attempted`;
    } else if (error instanceof ProofFailure) {
      state.verdict = error.verdict;
      state.exitCode = error.exitCode;
      state.error = error.message;
    } else {
      state.verdict = 'error';
      state.exitCode = 2;
      state.error = redact(error?.message ?? String(error));
    }
  } finally {
    if (state.worktree !== null || state.commit !== null) {
      try {
        await cleanup(state, options, { run, cwd, timeoutMs });
      } catch (error) {
        state.cleanup = { remote: 'failed', worktree: 'failed' };
        state.cleanupNote = redact(error?.message ?? String(error));
      }
    }
    if (
      options.keep !== true &&
      (state.cleanup.remote === 'failed' || state.cleanup.worktree === 'failed')
    ) {
      state.verdict = 'cleanup-failed';
      state.exitCode = 1;
    }
  }

  return state;
}

async function cleanupBranch(options, deps = {}) {
  const run = deps.run ?? createRunner().run;
  const cwd = deps.cwd ?? process.cwd();
  const timeoutMs = (options.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const base = { cwd, env: GIT_ENV, timeoutMs };
  const runGit = (args) => run('git', args, base);
  const ref = `refs/heads/${options.cleanup}`;
  const state = {
    host: options.host,
    remote: options.remote,
    remoteUrl: null,
    base: null,
    baseSha: null,
    branch: options.cleanup,
    commit: null,
    pushed: false,
    verified: false,
    classification: null,
    cleanup: { remote: 'skipped', worktree: 'skipped' },
    cleanupNote: null,
    worktree: null,
    worktreeRoot: null,
    dryRun: options.dryRun,
    kept: false,
    mismatch: false,
    error: null,
    verdict: 'ok',
    exitCode: 0,
  };

  try {
    await ensureWorktree(runGit);
    const urls = await readRemoteUrls(runGit, options.remote);
    const problem = remoteProblem(urls, options.host);
    if (!problem.ok) {
      throw fail('error', 2, `${problem.reason}; do not switch origin to SSH`);
    }
    state.remoteUrl = redactRemote(urls[0]);

    const refCheck = await runGit(['check-ref-format', '--branch', options.cleanup]);
    if (refCheck.status !== 0) {
      throw fail('error', 2, `invalid branch name: ${options.cleanup}`);
    }

    const present = await runGit(['ls-remote', '--exit-code', '--heads', options.remote, ref]);
    if (present.status === 2) {
      state.cleanup.remote = 'absent';
      return state;
    }
    if (present.status !== 0) {
      throw fail(
        'error',
        2,
        `could not inspect ${options.cleanup}: ${firstLine(present.stderr) || 'git failed'}`,
      );
    }
    if (options.dryRun) {
      state.cleanup.remote = 'would-delete';
      return state;
    }

    const deleted = await runGit(['push', options.remote, '--delete', ref]);
    if (deleted.status !== 0) {
      state.cleanup.remote = 'failed';
      throw fail(
        'cleanup-failed',
        1,
        `could not delete ${options.cleanup}: ${firstLine(deleted.stderr) || 'git failed'}`,
      );
    }
    const after = await runGit(['ls-remote', '--exit-code', '--heads', options.remote, ref]);
    if (after.status !== 2) {
      state.cleanup.remote = 'failed';
      throw fail('cleanup-failed', 1, `${options.cleanup} still exists after delete`);
    }
    state.cleanup.remote = 'deleted';
  } catch (error) {
    if (error instanceof Interrupted) {
      state.verdict = 'error';
      state.exitCode = signalExitCode(error.signal);
      state.error = `${error.message}; cleanup attempted`;
    } else if (error instanceof ProofFailure) {
      state.verdict = error.verdict;
      state.exitCode = error.exitCode;
      state.error = error.message;
    } else {
      state.verdict = 'error';
      state.exitCode = 2;
      state.error = redact(error?.message ?? String(error));
    }
  }

  return state;
}

export function formatResult(result) {
  if (result.classification !== null && result.classification.exitCode !== 0) {
    const lines = formatHuman(result.classification, result.host).split('\n');
    if (result.verdict === 'missing-scope') {
      lines.push('prove-github-scope: skipped the throwaway push; run npm run grant:github-scope first');
    } else {
      lines.push(
        'prove-github-scope: skipped the throwaway push; the credential could not be classified',
      );
    }
    return lines.join('\n');
  }

  const lines = [`prove-github-scope: ${result.host}${result.dryRun ? ' (dry run)' : ''}`];
  if (result.classification !== null) {
    lines.push(`  credential: ${result.classification.kind}`);
    lines.push(
      `  scopes: ${result.classification.scopes.length === 0 ? 'unknown' : result.classification.scopes.join(', ')}`,
    );
  }
  lines.push(`  remote: ${result.remote} (${result.remoteUrl ?? 'not configured'})`);
  lines.push(
    `  base: ${result.baseSha === null ? (result.base ?? 'not resolved') : `${result.base} (${result.baseSha})`}`,
  );
  lines.push(`  branch: ${result.branch}`);

  if (result.dryRun) {
    lines.push(
      `  plan: create a temp worktree, commit ${PROOF_FILE}, push ` +
        `refs/heads/${result.branch}, verify it, then delete the branch and worktree`,
    );
    lines.push('OK: the credential is a green light; no mutation was made.');
    return lines.join('\n');
  }

  if (result.commit !== null) lines.push(`  commit: ${result.commit}`);
  if (result.pushed) lines.push('  push: accepted');
  else if (result.verdict !== 'ok') lines.push('  push: not accepted');
  if (result.verified) {
    lines.push(`  verify: refs/heads/${result.branch} = ${result.commit}`);
  }
  lines.push(`  cleanup: remote ${result.cleanup.remote}; worktree ${result.cleanup.worktree}`);
  if (result.cleanupNote !== null) lines.push(`  note: ${result.cleanupNote}`);
  if (result.kept) {
    lines.push(`  kept: branch ${result.branch}; worktree ${result.worktree}`);
    lines.push(`  cleanup later: npm run prove:github-scope -- --cleanup ${result.branch}`);
  }
  if (result.mismatch) {
    lines.push(
      '  note: gh reports the workflow scope but git was rejected; git is using a different ' +
        'credential (credential helper, GH_TOKEN, or a push URL)',
    );
  }
  if (result.verdict === 'ok') {
    lines.push('OK: the credential can push .github/workflows/** changes.');
  } else {
    lines.push(`FAIL: ${result.error ?? result.verdict}`);
  }
  return lines.join('\n');
}

export function formatCleanupResult(result) {
  const lines = [
    `prove-github-scope: ${result.host} (cleanup)`,
    `  remote: ${result.remote} (${result.remoteUrl ?? 'not configured'})`,
    `  branch: ${result.branch}`,
    `  cleanup: ${result.cleanup.remote}`,
  ];
  if (result.cleanupNote !== null) lines.push(`  note: ${result.cleanupNote}`);
  if (result.verdict === 'ok') {
    if (result.cleanup.remote === 'would-delete') {
      lines.push(`OK: the branch exists; a real run would delete it (dry run, nothing changed).`);
    } else if (result.cleanup.remote === 'absent') {
      lines.push('OK: the branch was already absent.');
    } else {
      lines.push('OK: the branch is gone.');
    }
  } else {
    lines.push(`FAIL: ${result.error ?? result.verdict}`);
  }
  return lines.join('\n');
}

function toJson(result) {
  const output = {
    host: result.host,
    remote: result.remote,
    remoteUrl: result.remoteUrl,
    base: result.base,
    baseSha: result.baseSha,
    branch: result.branch,
    commit: result.commit,
    pushed: result.pushed,
    verified: result.verified,
    cleanup: result.cleanup,
    verdict: result.verdict,
    exitCode: result.exitCode,
  };
  if (result.worktree !== null) output.worktree = result.worktree;
  if (result.error !== null) output.error = result.error;
  if (result.cleanupNote !== null) output.cleanupNote = result.cleanupNote;
  return output;
}

export async function main(argv, deps = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (isUsageError(error)) {
      console.error(`prove-github-scope: ${error.message}`);
      console.error(USAGE);
      return 2;
    }
    throw error;
  }

  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const runner = deps.run === undefined ? createRunner() : { run: deps.run, interrupt: () => {} };
  const installed = [];
  for (const [signal] of SIGNALS) {
    const handler = () => runner.interrupt(signal);
    process.on(signal, handler);
    installed.push([signal, handler]);
  }

  try {
    const result =
      options.cleanup === null
        ? await orchestrate(options, { ...deps, run: runner.run })
        : await cleanupBranch(options, { ...deps, run: runner.run });
    console.log(
      options.json
        ? JSON.stringify(toJson(result))
        : options.cleanup === null
          ? formatResult(result)
          : formatCleanupResult(result),
    );
    return result.exitCode;
  } finally {
    for (const [signal, handler] of installed) process.off(signal, handler);
  }
}

const invoked =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invoked) {
  process.exitCode = await main(process.argv.slice(2));
}
