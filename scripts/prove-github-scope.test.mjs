// Offline guard for scripts/prove-github-scope.mjs. A fake `gh` on GH_BIN feeds
// canned `gh api -i user` responses, and a local bare repository stands in for
// the GitHub remote: the configured origin stays an HTTPS URL, with
// `url.<bare>.insteadOf` routing every fetch/push/delete to the temp repo. No
// test touches the network, a real token, or the host gh config.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BRANCH_PREFIX,
  PROOF_FILE,
  PROOF_WORKFLOW,
  branchName,
  classifyPushFailure,
  orchestrate,
  parseArgs,
  redactRemote,
  remoteProblem,
  runCommand,
} from './prove-github-scope.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const script = path.join(repoRoot, 'scripts', 'prove-github-scope.mjs');
const posixOnly = { skip: process.platform === 'win32' };
const GOOD_SCOPES = 'gist, read:org, repo, workflow';

let root;
let gh;
let ghStdoutFile;
let sequence = 0;

before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'aps-proof-test-'));
  gh = path.join(root, 'gh');
  ghStdoutFile = path.join(root, 'gh-default.txt');
  writeFileSync(
    gh,
    [
      '#!/bin/sh',
      'if [ -n "$FAKE_GH_STDOUT_FILE" ]; then',
      '  cat "$FAKE_GH_STDOUT_FILE"',
      'fi',
      'if [ -n "$FAKE_GH_STDERR" ]; then',
      '  printf \'%s\' "$FAKE_GH_STDERR" >&2',
      'fi',
      'exit "${FAKE_GH_STATUS:-0}"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  chmodSync(gh, 0o755);
  writeFileSync(ghStdoutFile, headerBlock(GOOD_SCOPES));
  // Direct `orchestrate` calls read the gh override from the process env, the
  // same way the CLI does; each CLI case passes its own env explicitly.
  process.env.GH_BIN = gh;
  process.env.FAKE_GH_STDOUT_FILE = ghStdoutFile;
  process.env.FAKE_GH_STATUS = '0';
  process.env.FAKE_GH_STDERR = '';
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function headerBlock(scopes) {
  return [
    'HTTP/2.0 200 OK',
    'Content-Type: application/json; charset=utf-8',
    ...(scopes === null ? [] : [`X-Oauth-Scopes: ${scopes}`]),
    '',
    '{"login":"octocat"}',
    '',
  ].join('\n');
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRemote() {
  const base = mkdtempSync(path.join(root, 'remote-'));
  const bare = path.join(base, 'remote.git');
  const repo = path.join(base, 'work');
  const home = path.join(base, 'home');
  const xdg = path.join(base, 'xdg');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  git(base, ['init', '-q', '--bare', bare]);
  git(base, ['init', '-q', '-b', 'main', repo]);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/acme/proof.git']);
  git(repo, ['config', `url.${bare}.insteadOf`, 'https://github.com/acme/proof.git']);
  writeFileSync(path.join(repo, 'README.md'), 'test\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-qm', 'init']);
  git(repo, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
  git(repo, ['fetch', '-q', 'origin']);
  git(repo, ['remote', 'set-head', 'origin', 'main']);
  return { base, bare, repo, home, xdg };
}

function branchRefs(ctx) {
  const output = git(ctx.bare, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
  return output === '' ? [] : output.split('\n').sort();
}

function tempProofDirs() {
  return new Set(
    readdirSync(os.tmpdir()).filter((entry) => entry.startsWith('aps-scope-proof-')),
  );
}

function cliEnv(ctx, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: ctx.home,
    XDG_CONFIG_HOME: ctx.xdg,
    GIT_CONFIG_NOSYSTEM: '1',
    GH_BIN: gh,
    ...extra,
  };
}

function runCli(ctx, args = [], options = {}) {
  const id = (sequence += 1);
  const stdoutFile = path.join(root, `gh-out-${id}.txt`);
  writeFileSync(stdoutFile, options.stdout ?? headerBlock(GOOD_SCOPES));
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: ctx.repo,
    encoding: 'utf8',
    timeout: 30000,
    env: cliEnv(ctx, {
      FAKE_GH_STDOUT_FILE: stdoutFile,
      FAKE_GH_STDERR: options.stderr ?? '',
      FAKE_GH_STATUS: String(options.status ?? 0),
      ...(options.env ?? {}),
    }),
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error?.message}`);
  return result;
}

function parseJson(result) {
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1, `expected one JSON line, got: ${result.stdout}`);
  return JSON.parse(lines[0]);
}

function assertCleanCheckout(ctx) {
  assert.equal(git(ctx.repo, ['status', '--porcelain']), '');
}

test('parseArgs reads defaults, values, and flags', () => {
  assert.deepEqual(parseArgs([]), {
    host: 'github.com',
    remote: 'origin',
    base: 'origin/main',
    branch: null,
    cleanup: null,
    timeout: 120,
    dryRun: false,
    keep: false,
    json: false,
    help: false,
  });

  assert.deepEqual(
    parseArgs([
      '--host=ghe.example.com',
      '--remote',
      'upstream',
      '--base',
      'origin/dev',
      '--branch',
      'scope-proof/example',
      '--timeout=5',
      '--dry-run',
      '--json',
    ]),
    {
      host: 'ghe.example.com',
      remote: 'upstream',
      base: 'origin/dev',
      branch: 'scope-proof/example',
      cleanup: null,
      timeout: 5,
      dryRun: true,
      keep: false,
      json: true,
      help: false,
    },
  );

  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--nope']), /unknown option/);
  assert.throws(() => parseArgs(['extra']), /unexpected argument/);
  assert.throws(() => parseArgs(['--host']), /--host needs a value/);
  assert.throws(() => parseArgs(['--timeout', '0']), /positive whole number/);
  assert.throws(() => parseArgs(['--timeout=nope']), /positive whole number/);
  assert.throws(() => parseArgs(['--branch', 'topic/x']), /must start with scope-proof\//);
  assert.throws(
    () => parseArgs(['--branch', 'scope-proof/x', '--cleanup', 'scope-proof/y']),
    /cannot be used together/,
  );
  assert.throws(
    () => parseArgs(['--cleanup', 'scope-proof/x', '--keep']),
    /cannot be used with --cleanup/,
  );
  assert.throws(
    () => parseArgs(['--cleanup', 'topic/x']),
    /must name a scope-proof\//,
  );
});

test('branchName is a ref-safe UTC name under the proof namespace', () => {
  assert.equal(
    branchName(new Date('2026-11-27T17:30:00Z'), 'a1b2c3'),
    'scope-proof/20261127T173000Z-a1b2c3',
  );
  assert.match(branchName(), new RegExp(`^${BRANCH_PREFIX}\\d{8}T\\d{6}Z-[0-9a-f]{6}$`));
});

test('the proof workflow is dispatch-only', () => {
  assert.match(PROOF_WORKFLOW, /^name: scope-proof$/m);
  assert.match(PROOF_WORKFLOW, /^on: workflow_dispatch$/m);
  assert.doesNotMatch(PROOF_WORKFLOW, /^on:\s*push/m);
});

test('remoteProblem accepts only HTTPS URLs on the requested host', () => {
  assert.deepEqual(remoteProblem(['https://github.com/acme/proof.git'], 'github.com'), {
    ok: true,
    reason: null,
  });
  assert.match(remoteProblem([], 'github.com').reason, /no remote URL/);
  assert.match(
    remoteProblem(['git@github.com:acme/proof.git'], 'github.com').reason,
    /SSH.*never switches origin to SSH/,
  );
  assert.match(
    remoteProblem(['git://github.com/acme/proof.git'], 'github.com').reason,
    /not HTTPS/,
  );
  assert.match(remoteProblem(['/tmp/remote.git'], 'github.com').reason, /not an HTTP\(S\) URL/);
  assert.match(
    remoteProblem(['https://ghe.example.com/acme/proof.git'], 'github.com').reason,
    /does not match --host/,
  );
  assert.equal(
    remoteProblem(
      ['https://github.com/acme/proof.git', 'https://github.com/acme/other.git'],
      'github.com',
    ).ok,
    true,
  );
  const mixed = remoteProblem(
    ['https://github.com/acme/proof.git', 'ssh://git@example.com/repo.git'],
    'github.com',
  );
  assert.equal(mixed.ok, false);
});

test('redactRemote hides URL userinfo', () => {
  assert.equal(
    redactRemote('https://user:ghp_secret@github.com/acme/proof.git'),
    'https://[redacted]@github.com/acme/proof.git',
  );
  assert.equal(
    redactRemote('https://github.com/acme/proof.git'),
    'https://github.com/acme/proof.git',
  );
});

test('classifyPushFailure separates scope, auth, and other rejections', () => {
  assert.equal(
    classifyPushFailure(
      '',
      "refusing to allow an OAuth App to create or update workflow `.github/workflows/scope-proof.yml` without `workflow` scope",
    ),
    'workflow-scope',
  );
  assert.equal(
    classifyPushFailure(
      '',
      'refusing to allow a Personal Access Token to create or update workflow',
    ),
    'workflow-scope',
  );
  assert.equal(
    classifyPushFailure('', 'error: GH013: refusing to allow ... without workflow scope'),
    'workflow-scope',
  );
  assert.equal(
    classifyPushFailure('', 'fatal: Authentication failed for https://github.com/acme/proof.git'),
    'auth',
  );
  assert.equal(classifyPushFailure('', 'fatal: could not read Username'), 'auth');
  assert.equal(classifyPushFailure('! [remote rejected] main (pre-receive hook declined)', ''), 'other');
});

test('a proof pushes, verifies, and leaves no branch or worktree', posixOnly, () => {
  const ctx = makeRemote();
  const beforeDirs = tempProofDirs();
  const head = git(ctx.repo, ['rev-parse', 'HEAD']);

  const result = runCli(ctx, ['--json']);
  const json = parseJson(result);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(json.exitCode, 0);
  assert.equal(json.verdict, 'ok');
  assert.equal(json.host, 'github.com');
  assert.equal(json.remote, 'origin');
  assert.equal(json.remoteUrl, 'https://github.com/acme/proof.git');
  assert.equal(json.base, 'origin/main');
  assert.match(json.baseSha, /^[0-9a-f]{40}$/);
  assert.match(json.branch, new RegExp(`^${BRANCH_PREFIX}\\d{8}T\\d{6}Z-[0-9a-f]{6}$`));
  assert.match(json.commit, /^[0-9a-f]{40}$/);
  assert.equal(json.pushed, true);
  assert.equal(json.verified, true);
  assert.deepEqual(json.cleanup, { remote: 'deleted', worktree: 'removed' });
  assert.equal(json.worktree, undefined);

  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
  assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), head);
  assertCleanCheckout(ctx);
  assert.deepEqual(tempProofDirs(), beforeDirs);
});

test('the human output ends with a green-light line', posixOnly, () => {
  const ctx = makeRemote();
  const result = runCli(ctx);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /credential: classic/);
  assert.match(result.stdout, /push: accepted/);
  assert.match(result.stdout, /cleanup: remote deleted; worktree removed/);
  assert.match(result.stdout, /OK: the credential can push \.github\/workflows/);
  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
});

test('a missing workflow scope fails closed before any write', posixOnly, () => {
  const ctx = makeRemote();
  const beforeDirs = tempProofDirs();
  const result = runCli(ctx, [], { stdout: headerBlock('gist, read:org, repo') });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /FAIL: missing scope\(s\): workflow/);
  assert.match(result.stdout, /skipped the throwaway push; run npm run grant:github-scope first/);
  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
  assertCleanCheckout(ctx);
  assert.deepEqual(tempProofDirs(), beforeDirs);
});

test('an unclassified credential exits 2 without a write', posixOnly, () => {
  const ctx = makeRemote();
  const fineGrained = runCli(ctx, [], { stdout: headerBlock(null) });
  assert.equal(fineGrained.status, 2);
  assert.match(fineGrained.stdout, /UNKNOWN: .*Workflows: Read and write/);

  const unauthenticated = runCli(ctx, [], {
    status: 1,
    stderr: 'HTTP 401: Bad credentials (https://api.github.com/user)\n',
  });
  assert.equal(unauthenticated.status, 2);
  assert.match(unauthenticated.stdout, /UNKNOWN: gh is not authenticated/);

  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
});

test('a missing gh binary exits 2', () => {
  const ctx = makeRemote();
  const result = runCli(ctx, [], { env: { GH_BIN: path.join(root, 'does-not-exist') } });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /gh CLI not found \(set GH_BIN to override\)/);
});

test('an SSH origin is refused', posixOnly, () => {
  const ctx = makeRemote();
  git(ctx.repo, ['remote', 'set-url', 'origin', 'git@github.com:acme/proof.git']);
  const result = runCli(ctx);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /SSH/);
  assert.match(result.stdout, /do not switch origin to SSH/);
  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
});

test('an SSH pushurl with an HTTPS fetch URL is refused', posixOnly, () => {
  const ctx = makeRemote();
  git(ctx.repo, ['config', 'remote.origin.pushurl', 'git@github.com:acme/proof.git']);
  const result = runCli(ctx);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /SSH/);
});

test('a host mismatch is refused', posixOnly, () => {
  const ctx = makeRemote();
  git(ctx.repo, ['remote', 'set-url', 'origin', 'https://ghe.example.com/acme/proof.git']);
  const result = runCli(ctx);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /does not match --host github\.com/);
});

test('a workflow-scope push rejection exits 1 and cleans up', posixOnly, () => {
  const ctx = makeRemote();
  const hook = path.join(ctx.bare, 'hooks', 'pre-receive');
  writeFileSync(
    hook,
    [
      '#!/bin/sh',
      'echo "refusing to allow an OAuth App to create or update workflow `.github/workflows/scope-proof.yml` without `workflow` scope" >&2',
      'exit 1',
      '',
    ].join('\n'),
  );
  chmodSync(hook, 0o755);

  const beforeDirs = tempProofDirs();
  const result = runCli(ctx);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /push rejected for the workflow scope/);
  assert.match(result.stdout, /different credential/);
  assert.match(result.stdout, /gh reports the workflow scope but git was rejected/);
  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
  assert.deepEqual(tempProofDirs(), beforeDirs);
});

test('a generic push rejection exits 2 and cleans up', posixOnly, () => {
  const ctx = makeRemote();
  const hook = path.join(ctx.bare, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho "policy denied" >&2\nexit 1\n');
  chmodSync(hook, 0o755);

  const result = runCli(ctx);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /push failed: .*policy denied/);
  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
});

test('an existing target branch is never overwritten', posixOnly, () => {
  const ctx = makeRemote();
  const branch = `${BRANCH_PREFIX}existing`;
  execFileSync('git', ['--git-dir', ctx.bare, 'branch', branch, 'main']);
  const result = runCli(ctx, ['--branch', branch]);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /already exists; refusing to overwrite it/);
  assert.deepEqual(branchRefs(ctx), ['refs/heads/main', `refs/heads/${branch}`].sort());
});

test('--dry-run plans without creating a worktree or branch', posixOnly, () => {
  const ctx = makeRemote();
  const beforeDirs = tempProofDirs();
  const result = runCli(ctx, ['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\(dry run\)/);
  assert.match(result.stdout, /plan: create a temp worktree/);
  assert.match(result.stdout, /no mutation was made/);
  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
  assert.deepEqual(tempProofDirs(), beforeDirs);
  assertCleanCheckout(ctx);
});

test('--keep retains the branch and worktree until --cleanup', posixOnly, () => {
  const ctx = makeRemote();
  const result = runCli(ctx, ['--keep']);
  assert.equal(result.status, 0, result.stderr);

  const branch = /branch: (scope-proof\/\S+)/.exec(result.stdout)?.[1];
  const worktree = /kept: .*worktree (\S+)$/m.exec(result.stdout)?.[1];
  assert.ok(branch, result.stdout);
  assert.ok(worktree, result.stdout);
  assert.ok(existsSync(worktree));
  assert.match(result.stdout, new RegExp(`--cleanup ${branch.replace(/[/]/g, '\\/')}`));
  assert.equal(readFileSync(path.join(worktree, PROOF_FILE), 'utf8'), PROOF_WORKFLOW);
  const files = git(worktree, ['show', '--name-only', '--format=', 'HEAD'])
    .split('\n')
    .filter(Boolean);
  assert.deepEqual(files, [PROOF_FILE]);
  assert.ok(branchRefs(ctx).includes(`refs/heads/${branch}`));

  const cleanup = runCli(ctx, ['--cleanup', branch]);
  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.match(cleanup.stdout, /the branch is gone/);
  assert.ok(!branchRefs(ctx).includes(`refs/heads/${branch}`));

  git(ctx.repo, ['worktree', 'remove', '--force', worktree]);
  git(ctx.repo, ['worktree', 'prune']);
  rmSync(path.dirname(worktree), { recursive: true, force: true });
  assertCleanCheckout(ctx);
});

test('--cleanup removes a leftover, is idempotent, and is namespace-scoped', posixOnly, () => {
  const ctx = makeRemote();
  const leftover = `${BRANCH_PREFIX}leftover`;
  execFileSync('git', ['--git-dir', ctx.bare, 'branch', leftover, 'main']);

  const dry = runCli(ctx, ['--cleanup', leftover, '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would delete/);
  assert.ok(branchRefs(ctx).includes(`refs/heads/${leftover}`));

  const removed = runCli(ctx, ['--cleanup', leftover]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.match(removed.stdout, /the branch is gone/);
  assert.ok(!branchRefs(ctx).includes(`refs/heads/${leftover}`));

  const again = runCli(ctx, ['--cleanup', leftover]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already absent/);

  const other = 'topic/keep-me';
  execFileSync('git', ['--git-dir', ctx.bare, 'branch', other, 'main']);
  const refused = runCli(ctx, ['--cleanup', other]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /must name a scope-proof\//);
  assert.ok(branchRefs(ctx).includes(`refs/heads/${other}`));
});

test('--help exits 0 and documents the cleanup contract', () => {
  const result = spawnSync(process.execPath, [script, '--help'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Pushes a throwaway workflow file/);
  assert.match(result.stdout, /--cleanup <branch>/);
  assert.match(result.stdout, /Cleanup runs on success/);
  assert.match(result.stdout, /Exit codes:/);
});

test('a usage error exits 2 with the usage on stderr', () => {
  const result = spawnSync(process.execPath, [script, '--nope'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /prove-github-scope: unknown option: --nope/);
  assert.match(result.stderr, /Usage: node scripts\/prove-github-scope\.mjs/);
});

async function withEnv(overrides, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function directOptions(branch) {
  return parseArgs(['--branch', branch]);
}

test('orchestrate still deletes the branch when post-push verification fails', async () => {
  const ctx = makeRemote();
  const options = directOptions(`${BRANCH_PREFIX}verify-fail`);
  let pushed = false;
  const run = async (command, args, runOptions = {}) => {
    const result = await runCommand(command, args, runOptions);
    if (command === 'git' && args[0] === 'push' && !args.includes('--delete') && result.status === 0) {
      pushed = true;
    }
    if (
      pushed &&
      command === 'git' &&
      args[0] === 'ls-remote' &&
      !args.includes('--exit-code') &&
      runOptions.ignoreInterrupt !== true
    ) {
      return {
        ...result,
        status: 0,
        stdout: `${'0'.repeat(40)}\trefs/heads/${options.branch}\n`,
      };
    }
    return result;
  };

  const outcome = await withEnv(
    { HOME: ctx.home, XDG_CONFIG_HOME: ctx.xdg, GIT_CONFIG_NOSYSTEM: '1' },
    () => orchestrate(options, { run, cwd: ctx.repo }),
  );

  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.verdict, 'mismatch');
  assert.equal(outcome.cleanup.remote, 'deleted');
  assert.equal(outcome.cleanup.worktree, 'removed');
  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
});

test('orchestrate reports a failed remote delete loudly', async () => {
  const ctx = makeRemote();
  const options = directOptions(`${BRANCH_PREFIX}delete-fail`);
  const run = async (command, args, runOptions = {}) => {
    if (
      command === 'git' &&
      args[0] === 'push' &&
      args.includes('--delete') &&
      runOptions.ignoreInterrupt === true
    ) {
      return { status: 1, signal: null, stdout: '', stderr: 'denied', error: null };
    }
    return runCommand(command, args, runOptions);
  };

  const outcome = await withEnv(
    { HOME: ctx.home, XDG_CONFIG_HOME: ctx.xdg, GIT_CONFIG_NOSYSTEM: '1' },
    () => orchestrate(options, { run, cwd: ctx.repo }),
  );

  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.verdict, 'cleanup-failed');
  assert.equal(outcome.cleanup.remote, 'failed');
  assert.match(outcome.cleanupNote, /--delete/);
  assert.ok(branchRefs(ctx).includes(`refs/heads/${options.branch}`));

  git(ctx.repo, ['push', '-q', 'origin', '--delete', options.branch]);
  assert.deepEqual(branchRefs(ctx), ['refs/heads/main']);
});

test('orchestrate leaves a ref at another commit alone', async () => {
  const ctx = makeRemote();
  const options = directOptions(`${BRANCH_PREFIX}race`);
  let pushed = false;
  let cleanupChecked = false;
  const run = async (command, args, runOptions = {}) => {
    const result = await runCommand(command, args, runOptions);
    if (command === 'git' && args[0] === 'push' && !args.includes('--delete') && result.status === 0) {
      pushed = true;
    }
    if (
      pushed &&
      !cleanupChecked &&
      command === 'git' &&
      args[0] === 'ls-remote' &&
      args.includes('--exit-code')
    ) {
      cleanupChecked = true;
      return {
        ...result,
        status: 0,
        stdout: `${'a'.repeat(40)}\trefs/heads/${options.branch}\n`,
      };
    }
    return result;
  };

  const outcome = await withEnv(
    { HOME: ctx.home, XDG_CONFIG_HOME: ctx.xdg, GIT_CONFIG_NOSYSTEM: '1' },
    () => orchestrate(options, { run, cwd: ctx.repo }),
  );

  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.cleanup.remote, 'kept');
  assert.match(outcome.cleanupNote, /left it alone/);
  assert.ok(branchRefs(ctx).includes(`refs/heads/${options.branch}`));

  git(ctx.repo, ['push', '-q', 'origin', '--delete', options.branch]);
});

function waitForFile(file, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (existsSync(file)) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timed out waiting for ${file}`));
        return;
      }
      setTimeout(poll, 25);
    };
    poll();
  });
}

function waitForClose(child, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, signal: 'timeout' });
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

test('SIGINT during the push kills the child and cleans up', posixOnly, async () => {
  const ctx = makeRemote();
  const bin = path.join(ctx.base, 'bin');
  mkdirSync(bin, { recursive: true });
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const marker = path.join(ctx.base, 'push-started');
  writeFileSync(
    path.join(bin, 'git'),
    [
      '#!/bin/sh',
      'if [ "$1" = "push" ]; then',
      '  case " $* " in',
      '    *" --delete "*) ;;',
      '    *) : > "$MARKER"; exec sleep 30 ;;',
      '  esac',
      'fi',
      `exec ${realGit} "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  chmodSync(path.join(bin, 'git'), 0o755);

  const id = (sequence += 1);
  const stdoutFile = path.join(root, `gh-out-${id}.txt`);
  writeFileSync(stdoutFile, headerBlock(GOOD_SCOPES));
  const beforeDirs = tempProofDirs();
  const branch = `${BRANCH_PREFIX}sigint`;
  const child = spawn(process.execPath, [script, '--branch', branch], {
    cwd: ctx.repo,
    env: cliEnv(ctx, {
      PATH: `${bin}:${process.env.PATH}`,
      MARKER: marker,
      FAKE_GH_STDOUT_FILE: stdoutFile,
      FAKE_GH_STDERR: '',
      FAKE_GH_STATUS: '0',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  await waitForFile(marker);
  child.kill('SIGINT');
  const closed = await waitForClose(child);

  assert.equal(closed.code, 130, `stdout=${stdout}\nstderr=${stderr}`);
  assert.ok(!branchRefs(ctx).includes(`refs/heads/${branch}`));
  assert.deepEqual(tempProofDirs(), beforeDirs);
  assertCleanCheckout(ctx);
});
