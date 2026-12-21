// Offline guard for scripts/archive-branches.mjs. Every remote is a local bare
// repo under a test temp dir; no test touches the network or the project remote.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ARCHIVE_REF_PREFIX,
  UsageError,
  archiveTagRef,
  buildArchivePushArgs,
  buildDeletePushArgs,
  main,
  parseArgs,
  parseCheckedOutBranches,
  parseRemoteRefs,
  validateRemote,
  validateRows,
} from './archive-branches.mjs';
import { testTmpDir } from './test-tmp.mjs';

const posixOnly = { skip: process.platform === 'win32' };
const script = fileURLToPath(new URL('./archive-branches.mjs', import.meta.url));
const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const roots = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function makeRoot(label = 'fixture') {
  const root = testTmpDir(`aps-archive-branches-${label}-`);
  roots.push(root);
  return root;
}

function gitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'APS Test',
    GIT_AUTHOR_EMAIL: 'aps-test@example.com',
    GIT_COMMITTER_NAME: 'APS Test',
    GIT_COMMITTER_EMAIL: 'aps-test@example.com',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}

function gitResult(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: gitEnv(),
  });
}

function git(cwd, args) {
  const result = gitResult(cwd, args);
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}${result.stdout}`);
  return result.stdout.trim();
}

function branchFileName(branch) {
  return `file-${branch.replace(/[^A-Za-z0-9]+/g, '-')}.txt`;
}

function writeHook(remote, name, body) {
  const hooks = path.join(remote, 'hooks');
  mkdirSync(hooks, { recursive: true });
  const file = path.join(hooks, name);
  writeFileSync(file, ['#!/bin/sh', body, ''].join('\n'));
  chmodSync(file, 0o755);
}

function initFixture(branches = []) {
  const root = makeRoot('repo');
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'work');
  git(root, ['init', '--bare', '--initial-branch=main', remote]);
  git(root, ['init', '--initial-branch=main', repo]);
  git(repo, ['config', 'user.name', 'APS Test']);
  git(repo, ['config', 'user.email', 'aps-test@example.com']);
  writeFileSync(path.join(repo, 'main.txt'), 'main\n');
  git(repo, ['add', 'main.txt']);
  git(repo, ['commit', '-m', 'initial main']);
  const mainHead = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-u', 'origin', 'main']);

  const heads = {};
  for (const branch of branches) {
    git(repo, ['checkout', '-b', branch, 'main']);
    writeFileSync(path.join(repo, branchFileName(branch)), `${branch}\n`);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', `commit on ${branch}`]);
    heads[branch] = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['push', 'origin', branch]);
    git(repo, ['checkout', 'main']);
  }
  return { root, remote, repo, mainHead, heads };
}

function writeManifest(root, rows, name = 'manifest.json') {
  const file = path.join(root, name);
  writeFileSync(file, JSON.stringify(rows, null, 2));
  return file;
}

function runCli(args, cwd) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    env: gitEnv(),
  });
}

function remoteRefs(fixture) {
  const text = git(fixture.remote, ['for-each-ref', '--format=%(refname) %(objectname)']);
  const refs = new Map();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const split = line.indexOf(' ');
    refs.set(line.slice(0, split), line.slice(split + 1));
  }
  return refs;
}

test('parseArgs and validateRemote accept documented flags and reject bad input', () => {
  assert.deepEqual(parseArgs([]), {
    repo: null,
    manifest: null,
    remote: 'origin',
    apply: false,
    help: false,
  });
  assert.deepEqual(
    parseArgs(['--repo', '/tmp/repo', '--manifest', 'manifest.json', '--remote', 'upstream', '--apply']),
    {
      repo: '/tmp/repo',
      manifest: 'manifest.json',
      remote: 'upstream',
      apply: true,
      help: false,
    },
  );
  assert.equal(parseArgs(['-h']).help, true);
  assert.equal(parseArgs(['--apply', '--apply']).apply, true);

  assert.throws(
    () => parseArgs(['--nope']),
    (error) => error instanceof UsageError && error.message === 'unknown argument: --nope',
  );
  for (const argv of [
    ['--repo'],
    ['--repo', '--manifest', 'm.json'],
    ['--manifest', ''],
    ['--remote', '--apply'],
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error) => error instanceof UsageError && /needs a value$/.test(error.message),
      argv.join(' '),
    );
  }
  assert.doesNotThrow(() => validateRemote('origin'));
  for (const remote of ['', '-origin', 'has space', 'origin/name']) {
    assert.throws(() => validateRemote(remote), UsageError, remote);
  }
});

test('pure helpers name archive tags and build explicit no-force/lease push args', () => {
  const head = 'a'.repeat(40);
  const tagRef = archiveTagRef('impl/example', head);
  assert.equal(tagRef, `${ARCHIVE_REF_PREFIX}impl/example-${head}`);
  assert.equal(tagRef, `refs/tags/aps-archived/impl/example-${head}`);

  assert.deepEqual(buildArchivePushArgs('origin', head, tagRef), [
    'push',
    'origin',
    `${head}:${tagRef}`,
  ]);
  const deleteArgs = buildDeletePushArgs('origin', 'impl/example', head);
  assert.deepEqual(deleteArgs, [
    'push',
    `--force-with-lease=refs/heads/impl/example:${head}`,
    'origin',
    ':refs/heads/impl/example',
  ]);
  assert.equal(deleteArgs.includes('--force'), false);
  assert.equal(deleteArgs.some((arg) => arg.includes('*')), false);

  assert.deepEqual(
    [...parseRemoteRefs(`${head}\trefs/heads/impl/example\n`).entries()],
    [['refs/heads/impl/example', head]],
  );
  const checkedOut = parseCheckedOutBranches(
    [
      'worktree /tmp/one',
      'HEAD abcdef',
      'branch refs/heads/main',
      '',
      'worktree /tmp/two',
      'HEAD 123456',
      'branch refs/heads/impl/example',
      'bare',
      '',
    ].join('\n'),
  );
  assert.deepEqual([...checkedOut], ['main', 'impl/example']);
});

test('validateRows rejects ineligible classes, main, malformed refs/heads, and duplicates', () => {
  const head = 'b'.repeat(40);
  const good = validateRows([
    { branch: 'aps/good', head, class: 'merged-content' },
    { branch: 'impl/also-good', head, class: 'superseded/dropped' },
  ]);
  assert.equal(good.refusals.length, 0);
  assert.deepEqual(good.rows, [
    { branch: 'aps/good', head, class: 'merged-content' },
    { branch: 'impl/also-good', head, class: 'superseded/dropped' },
  ]);

  const bad = validateRows([
    { branch: 'impl/prove-github-scope', head, class: 'unique work' },
    { branch: 'aps/unknown', head, class: 'unknown' },
    { branch: 'main', head, class: 'merged-content' },
    { branch: 'aps/bad ref', head, class: 'merged-content' },
    { branch: 'aps/wild*', head, class: 'merged-content' },
    { branch: 'aps/short', head: 'abc', class: 'merged-content' },
    { branch: 'aps/upper', head: 'A'.repeat(40), class: 'merged-content' },
    { branch: 'aps/missing-head', class: 'merged-content' },
    null,
  ]);
  assert.equal(bad.rows.length, 0);
  const reasons = bad.refusals.map((entry) => entry.reason).join('\n');
  assert.match(reasons, /class "unique work" is never eligible/);
  assert.match(reasons, /class "unknown" is never eligible/);
  assert.match(reasons, /branch must be under aps\/ or impl\//);
  assert.match(reasons, /branch contains an invalid ref character/);
  assert.match(reasons, /head must be a 40-character lowercase hex SHA/);
  assert.match(reasons, /row needs string branch, head, and class fields/);
  assert.match(reasons, /row must be an object/);

  const duplicate = validateRows([
    { branch: 'aps/dup', head, class: 'merged-content' },
    { branch: 'aps/dup', head, class: 'merged-content' },
  ]);
  assert.equal(duplicate.rows.length, 1);
  assert.equal(duplicate.refusals.length, 1);
  assert.match(duplicate.refusals[0].reason, /duplicate branch row/);
});

test('CLI help exits 0 and usage, manifest, repo, and remote setup errors exit 2', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: node scripts\/archive-branches\.mjs/);
  assert.match(help.stdout, /--apply/);
  assert.match(help.stdout, /Exit codes: 0/);

  const missing = runCli([]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--repo and --manifest are required/);

  const unknown = runCli(['--nope']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument: --nope/);

  const fixture = initFixture();
  const goodManifest = writeManifest(fixture.root, [
    { branch: 'aps/never', head: 'c'.repeat(40), class: 'merged-content' },
  ]);
  const badJson = path.join(fixture.root, 'bad.json');
  writeFileSync(badJson, '{not json');
  const nonArray = path.join(fixture.root, 'non-array.json');
  writeFileSync(nonArray, JSON.stringify({ branch: 'aps/x' }));

  const badJsonResult = runCli([
    '--repo',
    fixture.repo,
    '--manifest',
    badJson,
  ]);
  assert.equal(badJsonResult.status, 2);
  assert.match(badJsonResult.stderr, /invalid manifest JSON/);

  const nonArrayResult = runCli([
    '--repo',
    fixture.repo,
    '--manifest',
    nonArray,
  ]);
  assert.equal(nonArrayResult.status, 2);
  assert.match(nonArrayResult.stderr, /manifest must be a JSON array/);

  const missingFileResult = runCli([
    '--repo',
    fixture.repo,
    '--manifest',
    path.join(fixture.root, 'absent.json'),
  ]);
  assert.equal(missingFileResult.status, 2);
  assert.match(missingFileResult.stderr, /cannot read manifest/);

  const badRepo = runCli([
    '--repo',
    path.join(fixture.root, 'not-a-repo'),
    '--manifest',
    goodManifest,
  ]);
  assert.equal(badRepo.status, 2);
  assert.match(badRepo.stderr, /not a readable git worktree/);

  const badRemote = runCli([
    '--repo',
    fixture.repo,
    '--manifest',
    goodManifest,
    '--remote',
    'missing',
  ]);
  assert.equal(badRemote.status, 2);
  assert.match(badRemote.stderr, /remote "missing" is not configured/);
});

test('dry run prints the plan and mutates no remote or local refs', () => {
  const fixture = initFixture(['aps/dry-one', 'impl/dry-two']);
  const rows = [
    { branch: 'aps/dry-one', head: fixture.heads['aps/dry-one'], class: 'merged-content' },
    {
      branch: 'impl/dry-two',
      head: fixture.heads['impl/dry-two'],
      class: 'superseded/dropped',
    },
  ];
  const manifest = writeManifest(fixture.root, rows);
  const beforeRemote = remoteRefs(fixture);
  const beforeLocal = git(fixture.repo, ['for-each-ref', '--format=%(refname) %(objectname)']);

  const result = runCli(['--repo', fixture.repo, '--manifest', manifest]);
  assert.equal(result.status, 0, result.stderr);
  for (const row of rows) {
    const tagRef = archiveTagRef(row.branch, row.head);
    assert.match(result.stdout, new RegExp(`would archive refs/heads/${row.branch.replace('/', '\\/')}`));
    assert.ok(result.stdout.includes(tagRef), tagRef);
    assert.ok(result.stdout.includes(`would delete refs/heads/${row.branch}`), row.branch);
  }
  assert.deepEqual(remoteRefs(fixture), beforeRemote);
  assert.equal(
    git(fixture.repo, ['for-each-ref', '--format=%(refname) %(objectname)']),
    beforeLocal,
  );
});

test('--apply archives the reviewed tip then deletes the branch, and reruns are idempotent', () => {
  const fixture = initFixture(['aps/merged-one', 'impl/merged-two']);
  const rows = [
    { branch: 'aps/merged-one', head: fixture.heads['aps/merged-one'], class: 'merged-content' },
    {
      branch: 'impl/merged-two',
      head: fixture.heads['impl/merged-two'],
      class: 'superseded/dropped',
    },
  ];
  const manifest = writeManifest(fixture.root, rows);

  const result = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(result.status, 0, result.stderr);
  for (const row of rows) {
    const tagRef = archiveTagRef(row.branch, row.head);
    assert.match(result.stdout, new RegExp(`archived refs/heads/${row.branch.replace('/', '\\/')}`));
    assert.match(result.stdout, new RegExp(`deleted refs/heads/${row.branch.replace('/', '\\/')}`));
    const refs = remoteRefs(fixture);
    assert.equal(refs.has(`refs/heads/${row.branch}`), false, `${row.branch} should be deleted`);
    assert.equal(refs.get(tagRef), row.head, `${tagRef} should point at the archived tip`);
    assert.equal(
      git(fixture.remote, ['show', `${tagRef}:${branchFileName(row.branch)}`]),
      row.branch,
      'archive tag should preserve the branch content',
    );
  }
  assert.equal(remoteRefs(fixture).get('refs/heads/main'), fixture.mainHead);

  const afterApply = remoteRefs(fixture);
  for (const extra of [[], ['--apply']]) {
    const rerun = runCli(['--repo', fixture.repo, '--manifest', manifest, ...extra]);
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.match(rerun.stdout, /complete aps\/merged-one/);
    assert.match(rerun.stdout, /complete impl\/merged-two/);
    assert.deepEqual(remoteRefs(fixture), afterApply);
  }
});

test('a pre-existing matching archive tag is reused to delete without re-pushing with --apply', () => {
  const fixture = initFixture(['aps/tag-then-delete']);
  const head = fixture.heads['aps/tag-then-delete'];
  const tagRef = archiveTagRef('aps/tag-then-delete', head);
  git(fixture.repo, ['update-ref', tagRef, head]);
  git(fixture.repo, ['push', 'origin', tagRef]);
  const manifest = writeManifest(fixture.root, [
    { branch: 'aps/tag-then-delete', head, class: 'merged-content' },
  ]);
  const before = remoteRefs(fixture);
  assert.equal(before.get(tagRef), head);

  const dry = runCli(['--repo', fixture.repo, '--manifest', manifest]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would delete refs\/heads\/aps\/tag-then-delete/);
  assert.doesNotMatch(dry.stdout, /would archive/);
  assert.deepEqual(remoteRefs(fixture), before);

  const applied = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  const refs = remoteRefs(fixture);
  assert.equal(refs.has('refs/heads/aps/tag-then-delete'), false);
  assert.equal(refs.get(tagRef), head);
});

test('preflight refuses a moved remote head and aborts every row with zero mutations', () => {
  const fixture = initFixture(['aps/good-unmoved', 'impl/moving']);
  const originalHead = fixture.heads['impl/moving'];
  git(fixture.repo, ['checkout', 'impl/moving']);
  writeFileSync(path.join(fixture.repo, 'moved.txt'), 'moved\n');
  git(fixture.repo, ['add', 'moved.txt']);
  git(fixture.repo, ['commit', '-m', 'move branch']);
  git(fixture.repo, ['push', 'origin', 'impl/moving']);
  git(fixture.repo, ['checkout', 'main']);
  const movedHead = git(fixture.repo, ['rev-parse', 'impl/moving']);

  const manifest = writeManifest(fixture.root, [
    { branch: 'aps/good-unmoved', head: fixture.heads['aps/good-unmoved'], class: 'merged-content' },
    { branch: 'impl/moving', head: originalHead, class: 'merged-content' },
  ]);
  const before = remoteRefs(fixture);

  const result = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /remote refs\/heads\/impl\/moving is at/);
  assert.ok(result.stderr.includes(movedHead));
  assert.ok(result.stderr.includes(originalHead));
  assert.deepEqual(remoteRefs(fixture), before);
  assert.equal(before.get('refs/heads/aps/good-unmoved'), fixture.heads['aps/good-unmoved']);
});

test('preflight refuses missing branches and conflicting archive tags with zero mutations', () => {
  const fixture = initFixture(['aps/present', 'impl/conflict']);
  const conflictHead = fixture.heads['impl/conflict'];
  const conflictTag = archiveTagRef('impl/conflict', conflictHead);
  git(fixture.repo, ['update-ref', conflictTag, fixture.mainHead]);
  git(fixture.repo, ['push', 'origin', conflictTag]);
  const manifest = writeManifest(fixture.root, [
    { branch: 'aps/present', head: fixture.heads['aps/present'], class: 'merged-content' },
    { branch: 'impl/missing', head: 'd'.repeat(40), class: 'merged-content' },
    { branch: 'impl/conflict', head: conflictHead, class: 'merged-content' },
  ]);
  const before = remoteRefs(fixture);

  const result = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /branch refs\/heads\/impl\/missing is missing/);
  assert.match(result.stderr, /archive tag refs\/tags\/aps-archived\/impl\/conflict-/);
  assert.match(result.stderr, /points at/);
  assert.deepEqual(remoteRefs(fixture), before);
});

test('preflight refuses a candidate branch checked out in a worktree', () => {
  const fixture = initFixture(['impl/checked-out']);
  const worktree = path.join(fixture.root, 'linked-worktree');
  git(fixture.repo, ['worktree', 'add', worktree, 'impl/checked-out']);
  const head = fixture.heads['impl/checked-out'];
  const manifest = writeManifest(fixture.root, [
    { branch: 'impl/checked-out', head, class: 'merged-content' },
  ]);
  const before = remoteRefs(fixture);

  const result = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /branch is checked out in a worktree/);
  assert.deepEqual(remoteRefs(fixture), before);
});

test('ineligible and malformed rows refuse before any branch is touched', () => {
  const fixture = initFixture(['impl/prove-github-scope', 'aps/also-present']);
  const scopeHead = fixture.heads['impl/prove-github-scope'];
  const presentHead = fixture.heads['aps/also-present'];
  const manifest = writeManifest(fixture.root, [
    { branch: 'impl/prove-github-scope', head: scopeHead, class: 'unique work' },
    { branch: 'aps/unknown-row', head: presentHead, class: 'unknown' },
    { branch: 'main', head: fixture.mainHead, class: 'merged-content' },
    { branch: 'aps/bad-head', head: 'not-a-sha', class: 'merged-content' },
    { branch: 'aps/also-present', head: presentHead, class: 'merged-content' },
    { branch: 'aps/also-present', head: presentHead, class: 'merged-content' },
  ]);
  const before = remoteRefs(fixture);

  const result = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /class "unique work" is never eligible/);
  assert.match(result.stderr, /class "unknown" is never eligible/);
  assert.match(result.stderr, /branch must be under aps\/ or impl\//);
  assert.match(result.stderr, /head must be a 40-character lowercase hex SHA/);
  assert.match(result.stderr, /duplicate branch row/);
  assert.deepEqual(remoteRefs(fixture), before);
  assert.equal(before.get('refs/heads/impl/prove-github-scope'), scopeHead);
});

test('archive push failure prevents deletion and a later run completes', posixOnly, () => {
  const fixture = initFixture(['impl/tag-reject']);
  writeHook(
    fixture.remote,
    'update',
    [
      'case "$1" in',
      '  refs/tags/*) echo "tag updates rejected" >&2; exit 1 ;;',
      'esac',
      'exit 0',
    ].join('\n'),
  );
  const head = fixture.heads['impl/tag-reject'];
  const tagRef = archiveTagRef('impl/tag-reject', head);
  const manifest = writeManifest(fixture.root, [
    { branch: 'impl/tag-reject', head, class: 'merged-content' },
  ]);

  const failed = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /archive push failed/);
  const refs = remoteRefs(fixture);
  assert.equal(refs.get('refs/heads/impl/tag-reject'), head);
  assert.equal(refs.has(tagRef), false);

  writeHook(fixture.remote, 'update', 'exit 0');
  const retried = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(retried.status, 0, retried.stderr);
  const after = remoteRefs(fixture);
  assert.equal(after.has('refs/heads/impl/tag-reject'), false);
  assert.equal(after.get(tagRef), head);
});

test('delete failure keeps the verified archive and a rerun deletes the branch', posixOnly, () => {
  const fixture = initFixture(['impl/delete-reject']);
  writeHook(
    fixture.remote,
    'update',
    [
      'case "$1" in',
      '  refs/heads/*)',
      '    if [ "$3" = "0000000000000000000000000000000000000000" ]; then',
      '      echo "delete rejected" >&2; exit 1',
      '    fi',
      '    ;;',
      'esac',
      'exit 0',
    ].join('\n'),
  );
  const head = fixture.heads['impl/delete-reject'];
  const tagRef = archiveTagRef('impl/delete-reject', head);
  const manifest = writeManifest(fixture.root, [
    { branch: 'impl/delete-reject', head, class: 'merged-content' },
  ]);

  const failed = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /delete failed/);
  const refs = remoteRefs(fixture);
  assert.equal(refs.get('refs/heads/impl/delete-reject'), head);
  assert.equal(refs.get(tagRef), head, 'archive tag must remain after a failed delete');

  writeHook(fixture.remote, 'update', 'exit 0');
  const retried = runCli(['--repo', fixture.repo, '--manifest', manifest, '--apply']);
  assert.equal(retried.status, 0, retried.stderr);
  const after = remoteRefs(fixture);
  assert.equal(after.has('refs/heads/impl/delete-reject'), false);
  assert.equal(after.get(tagRef), head);
});

test('archive verification mismatch prevents the delete push (injected git)', async () => {
  const root = makeRoot('verify');
  const head = 'e'.repeat(40);
  const other = 'f'.repeat(40);
  const tagRef = archiveTagRef('impl/verify-fail', head);
  const manifest = writeManifest(root, [
    { branch: 'impl/verify-fail', head, class: 'merged-content' },
  ]);
  const calls = [];
  const out = [];
  const err = [];

  const fakeGit = async (_repo, args) => {
    calls.push(args);
    if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return 'true\n';
    if (args[0] === 'remote' && args[1] === 'get-url') return 'https://example.invalid/repo.git\n';
    if (args[0] === 'worktree' && args[1] === 'list') return '';
    if (args[0] === 'cat-file' && args[1] === '-e') return '';
    if (args[0] === 'ls-remote' && args[1] === '--refs' && args[2] === 'origin') {
      if (args.length === 5) {
        return `${head}\trefs/heads/impl/verify-fail\n`;
      }
      return `${other}\t${tagRef}\n`;
    }
    if (args[0] === 'push') return '';
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };

  const code = await main(['--repo', root, '--manifest', manifest, '--apply'], {
    git: fakeGit,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });

  assert.equal(code, 1);
  assert.equal(out.length, 0);
  assert.match(err.join('\n'), /archive verification failed/);
  assert.ok(calls.some((args) => args[0] === 'push' && args[1] === 'origin'));
  assert.equal(
    calls.some((args) => args.some((arg) => arg.startsWith('--force-with-lease='))),
    false,
    'the branch must not be deleted after an archive verification failure',
  );
});

test('archive push rejection prevents the delete push (injected git)', async () => {
  const root = makeRoot('push-fail');
  const head = '1'.repeat(40);
  const tagRef = archiveTagRef('aps/push-fail', head);
  const manifest = writeManifest(root, [
    { branch: 'aps/push-fail', head, class: 'superseded/dropped' },
  ]);
  const calls = [];
  const err = [];
  let preflightLookups = 0;

  const fakeGit = async (_repo, args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return 'true\n';
    if (args[0] === 'remote' && args[1] === 'get-url') return 'url\n';
    if (args[0] === 'worktree') return '';
    if (args[0] === 'cat-file') return '';
    if (args[0] === 'ls-remote') {
      preflightLookups += 1;
      return `${head}\trefs/heads/aps/push-fail\n`;
    }
    if (args[0] === 'push') {
      const error = new Error('remote rejected');
      error.stderr = 'remote rejected tag\n';
      throw error;
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };

  const code = await main(['--repo', root, '--manifest', manifest, '--apply'], {
    git: fakeGit,
    out: () => {},
    err: (line) => err.push(line),
  });

  assert.equal(code, 1);
  assert.equal(preflightLookups, 1);
  assert.match(err.join('\n'), /archive push failed: remote rejected tag/);
  assert.equal(
    calls.some((args) => args.some((arg) => arg.startsWith('--force-with-lease='))),
    false,
  );
  assert.ok(tagRef.endsWith(head));
});

test('package.json wires archive:branches to the script', () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['archive:branches'], 'node scripts/archive-branches.mjs');
});
