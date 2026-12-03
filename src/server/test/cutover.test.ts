import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runProcess } from './run-process.js';
import { tmpDir } from './tmp.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const script = path.join(repoRoot, 'deploy/cutover-vps.sh');
const TEST_TIMEOUT = 30_000;
const AUTH_TOKEN = 'fixture-operator-token-0123456789abcdef';

function seedAuthToken(dir: string, token = AUTH_TOKEN): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'auth-token');
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

interface Fixture {
  root: string;
  home: string;
  oldClone: string;
  newClone: string;
  bin: string;
  state: string;
  env: NodeJS.ProcessEnv;
}

interface FixtureOptions {
  oldActive?: boolean;
  newActive?: boolean;
  workingRequests?: boolean;
  failBuild?: boolean;
  failMv?: boolean;
  failNewEnable?: boolean;
  pruner?: 'real' | 'stub' | 'none';
}

function writeExecutable(file: string, body: string): void {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function createEnv(home: string, bin: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    NODE_PATH: path.join(repoRoot, 'node_modules'),
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith('APS_') || key.startsWith('SBOX_')) delete env[key];
    if (key === 'XDG_CONFIG_HOME' || key === 'XDG_STATE_HOME') delete env[key];
  }
  // The fixture runs the real migrate script; a closed probe port keeps a live
  // brain on the developer's default 7391 from changing this suite's outcome.
  env.APS_PORT = '1';
  return env;
}

function markUnits(state: string, units: Array<'old' | 'new'>): void {
  for (const unit of units) {
    writeFileSync(path.join(state, `${unit}.active`), '');
    writeFileSync(path.join(state, `${unit}.enabled`), '');
  }
}

function writeSystemctlMock(bin: string, state: string): void {
  const statePath = shellQuote(state);
  writeExecutable(
    path.join(bin, 'systemctl'),
    [
      '#!/usr/bin/env bash',
      `state=${statePath}`,
      'printf \'%s\\n\' "$*" >> "$state/systemctl.log"',
      'unit=""',
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    sandbox-harness|sandbox-harness.service) unit=old ;;',
      '    agent-process-segments|agent-process-segments.service) unit=new ;;',
      '  esac',
      'done',
      'case "$*" in',
      '  *show-environment*) exit 0 ;;',
      '  *" stop "*)',
      '    case "$unit" in old) rm -f "$state/old.active" ;; new) rm -f "$state/new.active" ;; esac',
      '    exit 0 ;;',
      '  *"disable "*)',
      '    case "$unit" in old) rm -f "$state/old.enabled" ;; new) rm -f "$state/new.enabled" ;; esac',
      '    exit 0 ;;',
      '  *" enable --now "*)',
      '    if [ "$unit" = new ] && [ -f "$state/fail-new-enable" ]; then exit 1; fi',
      '    touch "$state/$unit.active" "$state/$unit.enabled"',
      '    exit 0 ;;',
      '  *daemon-reload*) exit 0 ;;',
      '  *is-active*)',
      '    quiet=0',
      '    [[ "$*" == *--quiet* ]] && quiet=1',
      '    if [ "$unit" = old ] && [ -f "$state/old.active" ]; then',
      '      [ "$quiet" -eq 1 ] || echo active',
      '      exit 0',
      '    fi',
      '    if [ "$unit" = new ] && [ -f "$state/new.active" ]; then',
      '      [ "$quiet" -eq 1 ] || echo active',
      '      exit 0',
      '    fi',
      '    exit 3 ;;',
      '  *is-enabled*)',
      '    if [ "$unit" = old ] && [ -f "$state/old.enabled" ]; then exit 0; fi',
      '    if [ "$unit" = new ] && [ -f "$state/new.enabled" ]; then exit 0; fi',
      '    exit 1 ;;',
      '  *show*)',
      '    if [[ "$*" == *LoadState* ]]; then echo loaded; exit 0; fi',
      '    if [[ "$*" == *MainPID* ]]; then',
      '      if [ -f "$state/main-pid" ]; then cat "$state/main-pid"; else echo 0; fi',
      '      exit 0',
      '    fi',
      '    if [[ "$*" == *Environment* ]] && [ "$unit" = new ] && [ -f "$state/unit-env" ]; then',
      '      cat "$state/unit-env"',
      '      exit 0',
      '    fi',
      '    exit 0 ;;',
      '  *) exit 0 ;;',
      'esac',
      '',
    ].join('\n'),
  );
}

function writeCurlMock(bin: string, state: string): void {
  const statePath = shellQuote(state);
  writeExecutable(
    path.join(bin, 'curl'),
    [
      '#!/usr/bin/env bash',
      `state=${statePath}`,
      'method=GET',
      'url=""',
      'payload=""',
      'header=""',
      'status_only=0',
      'output=""',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    -X) method="$2"; shift 2 ;;',
      '    -d|--data|--data-raw) payload="$2"; shift 2 ;;',
      '    -w) status_only=1; shift 2 ;;',
      '    -o|--output) output="$2"; shift 2 ;;',
      '    -H) header="$2"; shift 2 ;;',
      '    --max-time) shift 2 ;;',
      '    -*) shift ;;',
      '    *) url="$1"; shift ;;',
      '  esac',
      'done',
      'log_header="$header"',
      '[ -n "$log_header" ] || log_header=none',
      'printf \'%s %s %s %s\\n\' "$method" "$url" "$payload" "$log_header" >> "$state/curl.log"',
      'case "$header" in',
      '  @*)',
      '    hfile=$(printf \'%s\' "$header" | sed \'s/^@//\')',
      '    printf \'%s\\n\' "$hfile" >> "$state/curl.header.paths"',
      '    if [ -f "$hfile" ]; then',
      '      cp -p "$hfile" "$state/curl.header.snapshot"',
      '      stat -c \'%a\' "$hfile" > "$state/curl.header.mode"',
      '    else',
      '      printf \'missing\\n\' > "$state/curl.header.snapshot"',
      '    fi',
      '    ;;',
      'esac',
      'status=200',
      'body=""',
      'case "$url" in',
      '  */api/auth/status)',
      '    if [ -f "$state/auth-preauth" ]; then status=404; body=\'{"error":"not_found"}\';',
      '    elif [ -f "$state/auth-off" ]; then body=\'{"authenticated":true}\';',
      '    elif [ -f "$state/auth-malformed" ]; then body=\'{}\';',
      '    else body=\'{"authenticated":false}\'; fi ;;',
      '  */api/config)',
      '    if [ "$method" = PATCH ]; then',
      '      printf \'%s\\n\' "$payload" >> "$state/config-patches.log"',
      '    fi',
      '    body=$(cat "$state/config.json" 2>/dev/null || printf \'{"master":{"enabled":true},"path":"mock"}\') ;;',
      '  */api/requests)',
      '    if [ -f "$state/requests-working" ]; then',
      '      body=\'[{"agentStatus":"working"}]\'',
      '    elif [ -f "$state/requests-one" ]; then',
      '      body=\'[{"agentStatus":"idle"}]\'',
      '    else',
      '      body=\'[]\'',
      '    fi ;;',
      '  */api/requests/*) body=\'{}\' ;;',
      '  */api/models) body=\'{"harness":"opencode","source":"probe"}\' ;;',
      '  */api/notifications/status) body=\'{"enabled":true}\' ;;',
      '  */) body=\'<html><title>Agent Process Segments</title></html>\' ;;',
      '  */health)',
      '    if [ ! -f "$state/old.active" ] && [ ! -f "$state/new.active" ]; then exit 7; fi',
      '    body=\'{"ok":true}\' ;;',
      '  *) status=22 ;;',
      'esac',
      'case "$url" in',
      '  */api/auth/*) : ;;',
      '  */api/*) if [ -f "$state/reject-token" ]; then status=401; body=\'{"error":"unauthorized"}\'; fi ;;',
      'esac',
      'if [ -n "$output" ] && [ "$output" != "/dev/null" ]; then printf \'%s\' "$body" > "$output"; fi',
      'if [ "$status_only" -eq 1 ]; then printf \'%s\' "$status"; else printf \'%s\' "$body"; fi',
      'exit 0',
      '',
    ].join('\n'),
  );
}

function writeNpmMock(bin: string, state: string): void {
  const statePath = shellQuote(state);
  writeExecutable(
    path.join(bin, 'npm'),
    [
      '#!/usr/bin/env bash',
      `state=${statePath}`,
      'if [ -f "$state/fail-build" ]; then',
      '  printf \'%s\\n\' failed-build > src/server/dist/marker.txt',
      '  printf \'%s\\n\' failed-build > src/web/dist/marker.txt',
      '  exit 1',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
  );
}

function writeMvMock(bin: string, state: string): void {
  const statePath = shellQuote(state);
  writeExecutable(
    path.join(bin, 'mv'),
    [
      '#!/usr/bin/env bash',
      `state=${statePath}`,
      'if [ -f "$state/fail-mv" ]; then',
      '  echo "simulated mv failure" >&2',
      '  exit 1',
      'fi',
      'exec /bin/mv "$@"',
      '',
    ].join('\n'),
  );
}

function writePruner(clone: string, state: string, kind: 'real' | 'stub' | 'none'): void {
  if (kind === 'none') return;
  const target = path.join(clone, 'scripts', 'prune-cutover-runs.mjs');
  if (kind === 'real') {
    cpSync(path.join(repoRoot, 'scripts/prune-cutover-runs.mjs'), target);
    return;
  }
  writeFileSync(
    target,
    [
      '#!/usr/bin/env node',
      "import { appendFileSync } from 'node:fs';",
      `const log = ${JSON.stringify(path.join(state, 'prune.log'))};`,
      "appendFileSync(log, `${process.argv.slice(2).join(' ')}\\n`);",
      "process.stdout.write(`stub prune ${process.argv.slice(2).join(' ')}\\n`);",
      '',
    ].join('\n'),
  );
}

function writeSystemdRunMock(bin: string, state: string): void {
  const statePath = shellQuote(state);
  writeExecutable(
    path.join(bin, 'systemd-run'),
    [
      '#!/usr/bin/env bash',
      `state=${statePath}`,
      'printf \'%s\\n\' "$*" >> "$state/systemd-run.log"',
      'exit 0',
      '',
    ].join('\n'),
  );
}

function initCommit(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'fixture'],
    { cwd: dir },
  );
}

function gitHead(dir: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function createFixture(options: FixtureOptions = {}): Fixture {
  const root = tmpDir('cutover-test');
  const home = path.join(root, 'home');
  const oldClone = path.join(root, 'oldclone');
  const newClone = path.join(root, 'newclone');
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'mock-state');

  mkdirSync(path.join(home, '.sandbox-harness', 'requests', 'req-1'), { recursive: true });
  mkdirSync(path.join(home, '.config', 'sandbox-harness'), { recursive: true });
  mkdirSync(path.join(home, '.local', 'state', 'sandbox-harness'), { recursive: true });
  seedAuthToken(path.join(home, '.sandbox-harness'));
  mkdirSync(bin, { recursive: true });
  mkdirSync(oldClone, { recursive: true });
  mkdirSync(state, { recursive: true });

  writeFileSync(
    path.join(home, '.sandbox-harness', 'requests', 'req-1', 'transcript.json'),
    '{"fixture":"request"}\n',
  );
  writeFileSync(
    path.join(home, '.config', 'sandbox-harness', 'config.json'),
    JSON.stringify({ master: { enabled: true } }),
  );
  writeFileSync(
    path.join(home, '.config', 'sandbox-harness', 'process.json'),
    JSON.stringify({ version: 1, segments: [] }),
  );
  writeFileSync(path.join(home, '.local', 'state', 'sandbox-harness', 'errors.log'), '');

  const db = new Database(path.join(oldClone, 'sandbox-harness.sqlite'));
  db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO requests (id) VALUES (?)').run('req-1');
  db.close();

  mkdirSync(path.join(oldClone, 'deploy'), { recursive: true });
  mkdirSync(path.join(oldClone, 'scripts'), { recursive: true });
  cpSync(
    path.join(repoRoot, 'deploy/agent-process-segments.service'),
    path.join(oldClone, 'deploy/agent-process-segments.service'),
  );
  cpSync(
    path.join(repoRoot, 'scripts/migrate-paths.mjs'),
    path.join(oldClone, 'scripts/migrate-paths.mjs'),
  );
  writePruner(oldClone, state, options.pruner ?? 'real');
  writeFileSync(
    path.join(oldClone, '.gitignore'),
    'node_modules/\nsrc/server/dist/\nsrc/web/dist/\n*.sqlite*\n',
  );
  symlinkSync(path.join(repoRoot, 'node_modules'), path.join(oldClone, 'node_modules'), 'dir');

  initCommit(oldClone);
  execFileSync('git', ['init', '--bare', path.join(root, 'origin.git')], { stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', path.join(root, 'origin.git')], {
    cwd: oldClone,
  });
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: oldClone, stdio: 'ignore' });

  mkdirSync(path.join(oldClone, 'src', 'server', 'dist'), { recursive: true });
  mkdirSync(path.join(oldClone, 'src', 'web', 'dist'), { recursive: true });
  writeFileSync(path.join(oldClone, 'src', 'server', 'dist', 'marker.txt'), 'prebuild-server\n');
  writeFileSync(path.join(oldClone, 'src', 'web', 'dist', 'marker.txt'), 'prebuild-web\n');

  const unitDir = path.join(home, '.config', 'systemd', 'user');
  mkdirSync(path.join(unitDir, 'sandbox-harness.service.d'), { recursive: true });
  writeFileSync(
    path.join(unitDir, 'sandbox-harness.service'),
    [
      '[Unit]',
      'Description=Sandbox Harness brain',
      '',
      '[Service]',
      'WorkingDirectory=%h/sandbox-harness',
      '',
    ].join('\n'),
  );
  writeFileSync(
    path.join(unitDir, 'sandbox-harness.service.d', 'harness.conf'),
    [
      '[Service]',
      'Environment=SBOX_HARNESS=opencode',
      `Environment=SBOX_HARNESS_BIN=${path.join(bin, 'opencode')}`,
      '',
    ].join('\n'),
  );

  writeExecutable(path.join(bin, 'opencode'), '#!/bin/sh\nexit 0\n');
  writeSystemctlMock(bin, state);
  writeCurlMock(bin, state);
  writeNpmMock(bin, state);
  writeMvMock(bin, state);
  writeSystemdRunMock(bin, state);

  if (options.oldActive) markUnits(state, ['old']);
  if (options.newActive) markUnits(state, ['new']);
  if (options.workingRequests) writeFileSync(path.join(state, 'requests-working'), '');
  if (options.failBuild) writeFileSync(path.join(state, 'fail-build'), '');
  if (options.failMv) writeFileSync(path.join(state, 'fail-mv'), '');
  if (options.failNewEnable) writeFileSync(path.join(state, 'fail-new-enable'), '');

  return {
    root,
    home,
    oldClone,
    newClone,
    bin,
    state,
    env: createEnv(home, bin),
  };
}

function createMigratedFixture(options: FixtureOptions = {}): Fixture {
  const root = tmpDir('cutover-test');
  const home = path.join(root, 'home');
  const oldClone = path.join(root, 'oldclone');
  const newClone = path.join(root, 'newclone');
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'mock-state');

  mkdirSync(path.join(home, '.agent-process-segments', 'requests', 'req-1'), { recursive: true });
  mkdirSync(path.join(home, '.config', 'agent-process-segments'), { recursive: true });
  mkdirSync(path.join(home, '.local', 'state', 'agent-process-segments'), { recursive: true });
  seedAuthToken(path.join(home, '.agent-process-segments'));
  mkdirSync(bin, { recursive: true });
  mkdirSync(newClone, { recursive: true });
  mkdirSync(state, { recursive: true });

  writeFileSync(
    path.join(home, '.agent-process-segments', 'requests', 'req-1', 'transcript.json'),
    '{"fixture":"request"}\n',
  );
  writeFileSync(
    path.join(home, '.config', 'agent-process-segments', 'config.json'),
    JSON.stringify({ master: { enabled: true } }),
  );
  writeFileSync(
    path.join(home, '.config', 'agent-process-segments', 'process.json'),
    JSON.stringify({ version: 1, segments: [] }),
  );
  writeFileSync(path.join(home, '.local', 'state', 'agent-process-segments', 'errors.log'), '');

  const db = new Database(path.join(newClone, 'agent-process-segments.sqlite'));
  db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO requests (id) VALUES (?)').run('req-1');
  db.close();

  mkdirSync(path.join(newClone, 'deploy'), { recursive: true });
  mkdirSync(path.join(newClone, 'scripts'), { recursive: true });
  cpSync(
    path.join(repoRoot, 'deploy/agent-process-segments.service'),
    path.join(newClone, 'deploy/agent-process-segments.service'),
  );
  cpSync(
    path.join(repoRoot, 'scripts/migrate-paths.mjs'),
    path.join(newClone, 'scripts/migrate-paths.mjs'),
  );
  writePruner(newClone, state, options.pruner ?? 'real');
  writeFileSync(
    path.join(newClone, '.gitignore'),
    'node_modules/\nsrc/server/dist/\nsrc/web/dist/\n*.sqlite*\n',
  );
  symlinkSync(path.join(repoRoot, 'node_modules'), path.join(newClone, 'node_modules'), 'dir');
  initCommit(newClone);

  writeExecutable(path.join(bin, 'opencode'), '#!/bin/sh\nexit 0\n');
  writeSystemctlMock(bin, state);
  writeCurlMock(bin, state);
  writeSystemdRunMock(bin, state);
  markUnits(state, ['new']);

  return {
    root,
    home,
    oldClone,
    newClone,
    bin,
    state,
    env: createEnv(home, bin),
  };
}

function runCutover(fixture: Fixture, args: string[], signal?: AbortSignal, umask?: string) {
  const bashArgs =
    umask === undefined
      ? [script, ...args]
      : ['-c', `umask ${umask}; exec bash "$@"`, 'bash', script, ...args];
  return runProcess('bash', bashArgs, { env: fixture.env, signal });
}

function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

function liveArgs(fixture: Fixture, runDir: string, extra: string[] = []): string[] {
  return [
    '--run',
    '--run-dir',
    runDir,
    '--home',
    fixture.home,
    '--old-clone',
    fixture.oldClone,
    '--new-clone',
    fixture.newClone,
    ...extra,
  ];
}

function readState(runDir: string): string {
  return readFileSync(path.join(runDir, 'state'), 'utf8').trim();
}

function readRunLog(runDir: string): string {
  return readFileSync(path.join(runDir, 'cutover.log'), 'utf8');
}

function readLines(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean);
}

function curlCalls(fixture: Fixture): Array<{ method: string; path: string; header: string }> {
  return readLines(path.join(fixture.state, 'curl.log')).map((line) => {
    const parts = line.split(' ');
    const url = parts[1] ?? '';
    let path = url;
    try {
      path = new URL(url).pathname;
    } catch {
      // A malformed URL still records the last token as the header.
    }
    return {
      method: parts[0] ?? '',
      path,
      header: parts[parts.length - 1] ?? '',
    };
  });
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function latestRunDir(home: string): string {
  return readlinkSync(path.join(home, '.aps-cutover', 'latest'));
}

function makeRun(
  home: string,
  name: string,
  state: string | null,
  ageDays = 40,
): string {
  const dir = path.join(home, '.aps-cutover', 'runs', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'cutover.log'), 'old log\n');
  if (state !== null) writeFileSync(path.join(dir, 'state'), `${state}\n`);
  const seconds = Date.now() / 1000 - ageDays * 86_400;
  utimesSync(dir, seconds, seconds);
  return dir;
}

function systemctlCalls(fixture: Fixture): string {
  return readLines(path.join(fixture.state, 'systemctl.log')).join('\n');
}

describe('deploy/cutover-vps.sh', () => {
  it('prints a complete plan without changing the fixture', async ({ signal }) => {
    const fixture = createFixture();
    const before = readdirSync(path.join(fixture.home, '.sandbox-harness', 'requests'));
    const result = await runProcess(
      'bash',
      [
        script,
        '--dry-run',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      { env: fixture.env, signal },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(0);
    expect(output).toContain('would pause master');
    expect(output).toContain('would move the clone');
    expect(output).toContain('would move data directory');
    expect(output).toContain('would repair registered git worktrees');
    expect(output).toContain('would install agent-process-segments');
    expect(output).toContain('plan: would prune cutover runs');
    expect(output).toContain('nothing to prune');
    expect(output).toContain('dry run complete; nothing was changed');
    expect(output).not.toContain(`WARNING: ${path.join(fixture.home, '.aps-cutover')}`);
    expect(existsSync(fixture.newClone)).toBe(false);
    expect(existsSync(path.join(fixture.home, '.agent-process-segments'))).toBe(false);
    expect(existsSync(path.join(fixture.home, '.config', 'agent-process-segments'))).toBe(false);
    expect(existsSync(path.join(fixture.home, '.aps-cutover'))).toBe(false);
    expect(readdirSync(path.join(fixture.home, '.sandbox-harness', 'requests'))).toEqual(before);
  });

  it('refuses to split when both the old and new data directories exist', async ({ signal }) => {
    const fixture = createFixture();
    mkdirSync(path.join(fixture.home, '.agent-process-segments'), { recursive: true });
    const result = await runProcess(
      'bash',
      [
        script,
        '--dry-run',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      { env: fixture.env, signal },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain('exists at both');
    expect(existsSync(path.join(fixture.home, '.sandbox-harness'))).toBe(true);
  });

  it('exits 0 without changes when the host is already migrated', async ({ signal }) => {
    const fixture = createMigratedFixture();
    const config = path.join(fixture.home, '.config', 'agent-process-segments', 'config.json');
    const configBefore = readFileSync(config, 'utf8');
    const headBefore = gitHead(fixture.newClone);

    const result = await runProcess(
      'bash',
      [
        script,
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      { env: fixture.env, signal },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(0);
    expect(output).toContain('already migrated');
    expect(output).not.toContain('Refusing to run a live cutover');
    expect(existsSync(fixture.oldClone)).toBe(false);
    expect(existsSync(path.join(fixture.home, '.sandbox-harness'))).toBe(false);
    expect(readFileSync(config, 'utf8')).toBe(configBefore);
    expect(gitHead(fixture.newClone)).toBe(headBefore);
  });

  it('refuses when the new unit is active but legacy paths remain', async ({ signal }) => {
    const fixture = createFixture();
    markUnits(fixture.state, ['new']);
    const result = await runProcess(
      'bash',
      [
        script,
        '--dry-run',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      { env: fixture.env, signal },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain('both sandbox-harness and agent-process-segments are active');
    expect(existsSync(fixture.oldClone)).toBe(true);
  });

  it('shows usage for --help', async ({ signal }) => {
    const result = await runProcess('bash', [script, '--help'], { signal });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: deploy/cutover-vps.sh');
    expect(result.stdout).toContain('--detach');
    expect(result.stdout).toContain('--allow-busy');
    expect(result.stdout).toContain('--keep-runs');
    expect(result.stdout).toContain('--keep-days');
    expect(result.stdout).toContain('--no-prune');
    expect(result.stdout).toContain('default 10');
    expect(result.stdout).toContain('default 30');
  });

  it('prints the prune plan during a dry run without changing runs', async ({ signal }) => {
    const fixture = createFixture();
    const keep = makeRun(fixture.home, '20260102T000000Z', 'success');
    const drop = makeRun(fixture.home, '20260101T000000Z', 'failed');
    const result = await runProcess(
      'bash',
      [
        script,
        '--dry-run',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
        '--keep-runs',
        '0',
        '--keep-days',
        '0',
      ],
      { env: fixture.env, signal },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(0);
    expect(output).toContain('plan: would prune cutover runs');
    expect(output).toContain('keep   20260102T000000Z');
    expect(output).toContain('prune  20260101T000000Z');
    expect(output).toContain('dry run: nothing removed');
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(drop)).toBe(true);
    expect(existsSync(path.join(fixture.home, '.aps-cutover', 'latest'))).toBe(false);
  });

  it('forwards prune options to the detached run and logs the pre-launch plan', async ({ signal }) => {
    const fixture = createFixture({ pruner: 'stub' });
    const older = makeRun(fixture.home, '20260101T000000Z', 'success');
    const result = await runProcess(
      'bash',
      [
        script,
        '--detach',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
        '--keep-runs',
        '3',
        '--keep-days',
        '7',
      ],
      { env: fixture.env, signal },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(0);
    const runDir = latestRunDir(fixture.home);
    expect(readState(runDir)).toBe('launched');
    expect(readRunLog(runDir)).toContain('prune before launch');
    expect(readRunLog(runDir)).toContain('--keep-runs 3 --keep-days 7');
    expect(readRunLog(runDir)).toContain('stub prune');
    expect(output).toContain('stub prune');
    const pruneCalls = readLines(path.join(fixture.state, 'prune.log')).join('\n');
    expect(pruneCalls).toContain(`--root ${path.join(fixture.home, '.aps-cutover')}`);
    expect(pruneCalls).toContain('--keep-runs 3 --keep-days 7');
    const launch = readLines(path.join(fixture.state, 'systemd-run.log')).join('\n');
    expect(launch).toContain('--run --run-dir');
    expect(launch).toContain('--keep-runs 3 --keep-days 7');
    expect(existsSync(older)).toBe(true);
  });

  it('skips pruning when --no-prune is set', async ({ signal }) => {
    const fixture = createFixture({ pruner: 'stub' });
    const older = makeRun(fixture.home, '20260101T000000Z', 'success');
    const result = await runProcess(
      'bash',
      [
        script,
        '--detach',
        '--no-prune',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      { env: fixture.env, signal },
    );
    expect(result.status).toBe(0);
    const runDir = latestRunDir(fixture.home);
    expect(readState(runDir)).toBe('launched');
    expect(readRunLog(runDir)).toContain('pruning skipped (--no-prune)');
    expect(readLines(path.join(fixture.state, 'prune.log'))).toEqual([]);
    expect(readLines(path.join(fixture.state, 'systemd-run.log')).join('\n')).toContain(
      '--no-prune',
    );
    expect(existsSync(older)).toBe(true);
  });

  it('fails closed when the pruner is missing', async ({ signal }) => {
    const fixture = createFixture({ pruner: 'none' });
    const result = await runProcess(
      'bash',
      [
        script,
        '--detach',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      { env: fixture.env, signal },
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain('cutover pruner not found');
    expect(output).toContain('--no-prune');
    expect(existsSync(path.join(fixture.home, '.aps-cutover', 'runs'))).toBe(false);
  });

  it('allows --no-prune without the pruner', async ({ signal }) => {
    const fixture = createFixture({ pruner: 'none' });
    const result = await runProcess(
      'bash',
      [
        script,
        '--detach',
        '--no-prune',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      { env: fixture.env, signal },
    );
    expect(result.status).toBe(0);
    const runDir = latestRunDir(fixture.home);
    expect(readState(runDir)).toBe('launched');
    expect(readRunLog(runDir)).toContain('pruning skipped (--no-prune)');
  });

  it('fails a direct --run before creating the run directory when the pruner is missing', async ({ signal }) => {
    const fixture = createFixture({ pruner: 'none' });
    const runDir = path.join(fixture.root, 'run');
    const result = await runCutover(fixture, liveArgs(fixture, runDir), signal);
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain('cutover pruner not found');
    expect(existsSync(runDir)).toBe(false);
  });

  it('prunes older runs after an already-migrated success', async ({ signal }) => {
    const fixture = createMigratedFixture();
    const oldSuccess = makeRun(fixture.home, '20260101T000000Z', 'success');
    const oldFailed = makeRun(fixture.home, '20260102T000000Z', 'failed');
    const runDir = path.join(fixture.home, '.aps-cutover', 'runs', '20260103T000000Z');
    const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--keep-runs', '1', '--keep-days', '0']), signal);
    expect(result.status).toBe(0);
    expect(readState(runDir)).toBe('success');
    expect(latestRunDir(fixture.home)).toBe(runDir);
    expect(existsSync(runDir)).toBe(true);
    expect(existsSync(oldSuccess)).toBe(false);
    expect(existsSync(oldFailed)).toBe(false);
    expect(readRunLog(runDir)).toContain('prune success (--keep-runs 1 --keep-days 0)');
  });

  it.skipIf(process.platform === 'win32')(
    'creates the detached run directory and its ancestors owner-only under a permissive umask',
    async ({ signal }) => {
      const fixture = createFixture();

      const result = await runCutover(
        fixture,
        [
          '--detach',
          '--home',
          fixture.home,
          '--old-clone',
          fixture.oldClone,
          '--new-clone',
          fixture.newClone,
        ],
        signal,
        '000',
      );

      expect(result.status).toBe(0);
      expect(modeOf(latestRunDir(fixture.home))).toBe(0o700);
      expect(modeOf(path.join(fixture.home, '.aps-cutover'))).toBe(0o700);
      expect(modeOf(path.join(fixture.home, '.aps-cutover', 'runs'))).toBe(0o700);
    },
    TEST_TIMEOUT,
  );

  it.skipIf(process.platform === 'win32')(
    'tightens a pre-existing run directory without chmodding its ancestors',
    async ({ signal }) => {
      const fixture = createMigratedFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      const runsDir = path.join(cutoverRoot, 'runs');
      const runDir = path.join(runsDir, '20260103T000000Z');
      mkdirSync(runDir, { recursive: true });
      chmodSync(cutoverRoot, 0o755);
      chmodSync(runsDir, 0o755);
      chmodSync(runDir, 0o755);

      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal);

      expect(result.status).toBe(0);
      expect(readState(runDir)).toBe('success');
      expect(modeOf(runDir)).toBe(0o700);
      expect(modeOf(cutoverRoot)).toBe(0o755);
      expect(modeOf(runsDir)).toBe(0o755);
    },
    TEST_TIMEOUT,
  );

  it.skipIf(process.platform === 'win32')(
    'creates a missing cutover root owner-only when the run directory is outside it',
    async ({ signal }) => {
      const fixture = createMigratedFixture();
      const runDir = path.join(fixture.root, 'external-run');

      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal, '000');

      expect(result.status).toBe(0);
      expect(modeOf(runDir)).toBe(0o700);
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      expect(modeOf(cutoverRoot)).toBe(0o700);
      expect(existsSync(path.join(cutoverRoot, 'runs'))).toBe(false);
      expect(latestRunDir(fixture.home)).toBe(runDir);
    },
    TEST_TIMEOUT,
  );

  it.skipIf(process.platform === 'win32')(
    'warns about a permissive cutover root without changing it',
    async ({ signal }) => {
      const fixture = createMigratedFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      mkdirSync(cutoverRoot, { recursive: true });
      chmodSync(cutoverRoot, 0o755);
      const runDir = path.join(cutoverRoot, 'runs', '20260103T000000Z');

      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(readState(runDir)).toBe('success');
      expect(modeOf(cutoverRoot)).toBe(0o755);
      expect(output).toContain(`${cutoverRoot} is mode 755, expected 700`);
      expect(output).toContain('npm run repair:runs -- --apply');
      expect(output).toContain('npm run repair:upgrades -- --apply');
      const log = readRunLog(runDir);
      expect(log).toContain(`${cutoverRoot} is mode 755, expected 700`);
      expect(log).toContain('npm run repair:runs -- --apply');
    },
    TEST_TIMEOUT,
  );

  it.skipIf(process.platform === 'win32')(
    'warns about a permissive cutover root during a dry run without changing it',
    async ({ signal }) => {
      const fixture = createMigratedFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      mkdirSync(cutoverRoot, { recursive: true });
      chmodSync(cutoverRoot, 0o755);

      const result = await runProcess(
        'bash',
        [
          script,
          '--dry-run',
          '--home',
          fixture.home,
          '--old-clone',
          fixture.oldClone,
          '--new-clone',
          fixture.newClone,
          '--no-prune',
        ],
        { env: fixture.env, signal },
      );
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(`${cutoverRoot} is mode 755, expected 700`);
      expect(modeOf(cutoverRoot)).toBe(0o755);
    },
    TEST_TIMEOUT,
  );

  it.skipIf(process.platform === 'win32')(
    'does not warn when the cutover root is already owner-only',
    async ({ signal }) => {
      const fixture = createMigratedFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      mkdirSync(cutoverRoot, { recursive: true });
      chmodSync(cutoverRoot, 0o700);
      const runDir = path.join(cutoverRoot, 'runs', '20260103T000000Z');

      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(readState(runDir)).toBe('success');
      expect(output).not.toContain(`WARNING: ${cutoverRoot}`);
      expect(readRunLog(runDir)).not.toContain(`WARNING: ${cutoverRoot}`);
    },
    TEST_TIMEOUT,
  );

  it.skipIf(process.platform === 'win32')(
    'reports a symlinked cutover root without following it',
    async ({ signal }) => {
      const fixture = createMigratedFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      const target = path.join(fixture.root, 'relocated-cutover');
      mkdirSync(target, { recursive: true });
      chmodSync(target, 0o755);
      symlinkSync(target, cutoverRoot);
      const runDir = path.join(fixture.root, 'external-run');

      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(readState(runDir)).toBe('success');
      expect(modeOf(target)).toBe(0o755);
      expect(readlinkSync(cutoverRoot)).toBe(target);
      expect(output).toContain(`${cutoverRoot} is a symlink`);
      expect(output).not.toContain('is mode 755, expected 700');
      expect(readRunLog(runDir)).toContain(`${cutoverRoot} is a symlink`);
    },
    TEST_TIMEOUT,
  );

  it.skipIf(process.platform === 'win32')(
    'does not warn when the cutover root is not a directory',
    async ({ signal }) => {
      const fixture = createMigratedFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      writeFileSync(cutoverRoot, 'not a directory\n');

      const result = await runProcess(
        'bash',
        [
          script,
          '--dry-run',
          '--home',
          fixture.home,
          '--old-clone',
          fixture.oldClone,
          '--new-clone',
          fixture.newClone,
          '--no-prune',
        ],
        { env: fixture.env, signal },
      );
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(readFileSync(cutoverRoot, 'utf8')).toBe('not a directory\n');
      expect(output).not.toContain(`WARNING: ${cutoverRoot}`);
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps latest and the rollback point after a failed cutover',
    async ({ signal }) => {
      const fixture = createFixture({ failBuild: true });
      const oldSuccess = makeRun(fixture.home, '20260101T000000Z', 'success');
      const oldFailed = makeRun(fixture.home, '20260102T000000Z', 'failed');
      const runDir = path.join(fixture.home, '.aps-cutover', 'runs', '20260103T000000Z');
      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--keep-runs', '0', '--keep-days', '0']), signal);
      expect(result.status).not.toBe(0);
      expect(readState(runDir)).toBe('failed');
      if (process.platform !== 'win32') expect(modeOf(runDir)).toBe(0o700);
      expect(latestRunDir(fixture.home)).toBe(runDir);
      expect(existsSync(runDir)).toBe(true);
      expect(existsSync(oldSuccess)).toBe(true);
      expect(existsSync(oldFailed)).toBe(false);
      const log = readRunLog(runDir);
      // The build runs in a redirected subshell that inherits the ERR trap; the
      // top-level shell must be the only one that rolls back and prunes.
      expect(log.match(/failed at line/g) ?? []).toHaveLength(1);
      expect(occurrences(log, 'rolling back')).toBe(1);
      expect(occurrences(log, 'prune failed (--keep-runs 0 --keep-days 0)')).toBe(1);
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps latest and the rollback point after a rolled-back cutover',
    async ({ signal }) => {
      const fixture = createFixture({ failMv: true });
      const oldSuccess = makeRun(fixture.home, '20260101T000000Z', 'success');
      const oldFailed = makeRun(fixture.home, '20260102T000000Z', 'failed');
      const runDir = path.join(fixture.home, '.aps-cutover', 'runs', '20260103T000000Z');
      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--keep-runs', '0', '--keep-days', '0']), signal);
      expect(result.status).not.toBe(0);
      expect(readState(runDir)).toBe('rolled-back');
      if (process.platform !== 'win32') expect(modeOf(runDir)).toBe(0o700);
      expect(latestRunDir(fixture.home)).toBe(runDir);
      expect(existsSync(runDir)).toBe(true);
      expect(existsSync(oldSuccess)).toBe(true);
      expect(existsSync(oldFailed)).toBe(false);
      expect(readRunLog(runDir)).toContain('prune rolled-back (--keep-runs 0 --keep-days 0)');
    },
    TEST_TIMEOUT,
  );

  it(
    'restores the master and reports failed when the drain times out',
    async ({ signal }) => {
      const fixture = createFixture({ oldActive: true, workingRequests: true });
      const runDir = path.join(fixture.root, 'run');
      const config = path.join(fixture.home, '.config', 'sandbox-harness', 'config.json');
      const configBefore = readFileSync(config, 'utf8');
      const headBefore = gitHead(fixture.oldClone);

      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--wait-seconds', '1']), signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).not.toBe(0);
      expect(output).toContain('timed out waiting for 1 working turn(s) to drain');
      expect(readState(runDir)).toBe('failed');
      expect(readRunLog(runDir)).toContain('rolling back');
      expect(readRunLog(runDir)).toContain('rollback finished');
      expect(readLines(path.join(fixture.state, 'config-patches.log'))).toEqual([
        '{"master":{"enabled":false}}',
        '{"master":{"enabled":true}}',
      ]);

      const calls = systemctlCalls(fixture);
      expect(calls).not.toContain(' stop ');
      expect(calls).not.toContain(' disable ');
      expect(readFileSync(config, 'utf8')).toBe(configBefore);
      expect(gitHead(fixture.oldClone)).toBe(headBefore);
      expect(existsSync(path.join(fixture.home, '.sandbox-harness'))).toBe(true);
      expect(existsSync(fixture.newClone)).toBe(false);
      expect(existsSync(path.join(fixture.home, '.agent-process-segments'))).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'restores the pre-build dist directories when the build fails before stopping',
    async ({ signal }) => {
      const fixture = createFixture({ failBuild: true });
      const runDir = path.join(fixture.root, 'run');
      const headBefore = gitHead(fixture.oldClone);
      const serverMarker = path.join(fixture.oldClone, 'src', 'server', 'dist', 'marker.txt');
      const webMarker = path.join(fixture.oldClone, 'src', 'web', 'dist', 'marker.txt');
      const serverBefore = readFileSync(serverMarker, 'utf8');
      const webBefore = readFileSync(webMarker, 'utf8');

      const result = await runCutover(fixture, liveArgs(fixture, runDir), signal);

      expect(result.status).not.toBe(0);
      expect(readState(runDir)).toBe('failed');
      const log = readRunLog(runDir);
      // One failure, one rollback: the inherited ERR trap must not run it twice.
      expect(log.match(/failed at line/g) ?? []).toHaveLength(1);
      expect(occurrences(log, 'rolling back')).toBe(1);
      expect(occurrences(log, 'restored the pre-build dist directories')).toBe(1);
      expect(occurrences(log, 'rollback finished')).toBe(1);
      expect(readFileSync(serverMarker, 'utf8')).toBe(serverBefore);
      expect(readFileSync(webMarker, 'utf8')).toBe(webBefore);
      expect(systemctlCalls(fixture)).not.toContain(' stop ');
      expect(existsSync(path.join(fixture.home, '.sandbox-harness'))).toBe(true);
      expect(existsSync(fixture.newClone)).toBe(false);
      expect(existsSync(path.join(fixture.home, '.agent-process-segments'))).toBe(false);
      expect(gitHead(fixture.oldClone)).toBe(headBefore);
    },
    TEST_TIMEOUT,
  );

  it(
    'restores the old unit when the clone move fails after the stop',
    async ({ signal }) => {
      const fixture = createFixture({ failMv: true });
      const runDir = path.join(fixture.root, 'run');
      const config = path.join(fixture.home, '.config', 'sandbox-harness', 'config.json');
      const configBefore = readFileSync(config, 'utf8');
      const headBefore = gitHead(fixture.oldClone);
      const oldData = path.join(fixture.home, '.sandbox-harness');
      const oldConfig = path.join(fixture.home, '.config', 'sandbox-harness');
      const oldState = path.join(fixture.home, '.local', 'state', 'sandbox-harness');
      const oldDb = path.join(fixture.oldClone, 'sandbox-harness.sqlite');
      const requestMarker = path.join(oldData, 'requests', 'req-1', 'transcript.json');
      const rollbackConf = path.join(
        fixture.home,
        '.config',
        'systemd',
        'user',
        'sandbox-harness.service.d',
        'zz-rollback.conf',
      );

      const result = await runCutover(fixture, liveArgs(fixture, runDir), signal);
      const log = readRunLog(runDir);

      expect(result.status).not.toBe(0);
      expect(readState(runDir)).toBe('rolled-back');
      expect(log).toContain('failed at line');
      expect(log).toContain('rolling back');
      expect(log).toContain('rollback finished');

      const calls = systemctlCalls(fixture);
      expect(calls).toContain('stop sandbox-harness');
      expect(calls).toContain('enable --now sandbox-harness');
      expect(calls).not.toContain('enable --now agent-process-segments');

      expect(existsSync(fixture.oldClone)).toBe(true);
      expect(existsSync(fixture.newClone)).toBe(false);
      expect(existsSync(oldData)).toBe(true);
      expect(existsSync(oldConfig)).toBe(true);
      expect(existsSync(oldState)).toBe(true);
      expect(existsSync(oldDb)).toBe(true);
      expect(existsSync(requestMarker)).toBe(true);
      expect(existsSync(path.join(fixture.home, '.agent-process-segments'))).toBe(false);
      expect(existsSync(path.join(fixture.home, '.config', 'agent-process-segments'))).toBe(false);
      expect(existsSync(path.join(fixture.home, '.local', 'state', 'agent-process-segments'))).toBe(
        false,
      );
      expect(existsSync(rollbackConf)).toBe(false);
      expect(readFileSync(config, 'utf8')).toBe(configBefore);
      expect(gitHead(fixture.oldClone)).toBe(headBefore);
      expect(existsSync(path.join(fixture.state, 'old.active'))).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    'keeps migrated data in place and restores the old unit when the new unit fails to start',
    async ({ signal }) => {
      const fixture = createFixture({ failNewEnable: true });
      const runDir = path.join(fixture.root, 'run');
      const oldConfig = path.join(fixture.home, '.config', 'sandbox-harness', 'config.json');
      const oldProcess = path.join(fixture.home, '.config', 'sandbox-harness', 'process.json');
      const configBefore = readFileSync(oldConfig, 'utf8');
      const processBefore = readFileSync(oldProcess, 'utf8');
      const requestBefore = readFileSync(
        path.join(fixture.home, '.sandbox-harness', 'requests', 'req-1', 'transcript.json'),
        'utf8',
      );

      const result = await runCutover(fixture, liveArgs(fixture, runDir), signal);
      const log = readRunLog(runDir);

      expect(result.status).not.toBe(0);
      expect(readState(runDir)).toBe('rolled-back');
      expect(log).toContain('failed at line');
      expect(log).toContain('rolling back');
      expect(log).toContain('rollback finished');

      const calls = systemctlCalls(fixture);
      expect(calls).toContain('stop sandbox-harness');
      expect(calls).toContain('enable --now agent-process-segments');
      expect(calls).toContain('stop agent-process-segments');
      expect(calls).toContain('disable agent-process-segments');
      expect(calls).toContain('enable --now sandbox-harness');

      expect(existsSync(fixture.oldClone)).toBe(false);
      expect(existsSync(fixture.newClone)).toBe(true);
      expect(existsSync(path.join(fixture.home, '.sandbox-harness'))).toBe(false);
      expect(existsSync(path.join(fixture.home, '.config', 'sandbox-harness'))).toBe(false);
      expect(existsSync(path.join(fixture.home, '.local', 'state', 'sandbox-harness'))).toBe(false);

      const newData = path.join(fixture.home, '.agent-process-segments');
      const newConfig = path.join(fixture.home, '.config', 'agent-process-segments');
      const newState = path.join(fixture.home, '.local', 'state', 'agent-process-segments');
      const newDb = path.join(fixture.newClone, 'agent-process-segments.sqlite');
      const newConfigFile = path.join(newConfig, 'config.json');
      const newProcessFile = path.join(newConfig, 'process.json');
      const newErrorLog = path.join(newState, 'errors.log');
      const newRequest = path.join(newData, 'requests', 'req-1', 'transcript.json');

      expect(existsSync(newData)).toBe(true);
      expect(existsSync(newConfig)).toBe(true);
      expect(existsSync(newState)).toBe(true);
      expect(existsSync(newDb)).toBe(true);
      expect(readFileSync(newConfigFile, 'utf8')).toBe(configBefore);
      expect(readFileSync(newProcessFile, 'utf8')).toBe(processBefore);
      expect(readFileSync(newRequest, 'utf8')).toBe(requestBefore);

      const db = new Database(newDb, { readonly: true });
      expect(db.prepare('SELECT count(*) AS count FROM requests').get()).toEqual({ count: 1 });
      db.close();

      const rollbackConf = path.join(
        fixture.home,
        '.config',
        'systemd',
        'user',
        'sandbox-harness.service.d',
        'zz-rollback.conf',
      );
      const conf = readFileSync(rollbackConf, 'utf8');
      expect(conf).toContain(`WorkingDirectory=${fixture.newClone}`);
      expect(conf).toContain(`Environment=SBOX_DB=${newDb}`);
      expect(conf).toContain(`Environment=SBOX_DATA_DIR=${newData}`);
      expect(conf).toContain(`Environment=SBOX_CONFIG=${newConfigFile}`);
      expect(conf).toContain(`Environment=SBOX_PROCESS=${newProcessFile}`);
      expect(conf).toContain(`Environment=SBOX_ERROR_LOG=${newErrorLog}`);

      expect(
        existsSync(path.join(runDir, 'backup', 'systemd', 'sandbox-harness.service')),
      ).toBe(true);
      expect(
        existsSync(
          path.join(runDir, 'backup', 'systemd', 'sandbox-harness.service.d', 'harness.conf'),
        ),
      ).toBe(true);
      expect(existsSync(path.join(fixture.state, 'old.active'))).toBe(true);
      expect(existsSync(path.join(fixture.state, 'new.active'))).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it('authenticates every protected API call and keeps health unauthenticated', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });

    const result = await runCutover(
      fixture,
      [
        '--dry-run',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      signal,
    );
    expect(result.status).toBe(0);

    const apiCalls = curlCalls(fixture);
    expect(apiCalls.length).toBeGreaterThan(0);
    for (const call of apiCalls) {
      if (call.path.startsWith('/api/') && !call.path.startsWith('/api/auth/')) {
        expect(call.header).toMatch(/^@/);
      } else {
        expect(call.header).toBe('none');
      }
    }
    expect(readFileSync(path.join(fixture.state, 'curl.header.snapshot'), 'utf8')).toBe(
      `Authorization: Bearer ${AUTH_TOKEN}\n`,
    );
    expect(readFileSync(path.join(fixture.state, 'curl.header.mode'), 'utf8').trim()).toBe('600');
    for (const headerPath of readLines(path.join(fixture.state, 'curl.header.paths'))) {
      expect(existsSync(headerPath)).toBe(false);
    }
    expect(`${result.stdout}${result.stderr}`).not.toContain(AUTH_TOKEN);
  }, TEST_TIMEOUT);

  it('fails before a protected call when auth is on and no token exists', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });
    rmSync(path.join(fixture.home, '.sandbox-harness', 'auth-token'));

    const result = await runCutover(
      fixture,
      [
        '--dry-run',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      signal,
    );
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain('APS_AUTH_TOKEN');
    expect(output).toContain(path.join(fixture.home, '.sandbox-harness', 'auth-token'));
    expect(output).not.toContain(AUTH_TOKEN);
    const paths = curlCalls(fixture).map((call) => call.path);
    expect(paths).toContain('/api/auth/status');
    expect(paths).not.toContain('/api/config');
  }, TEST_TIMEOUT);

  it('proceeds without a header when auth is off', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });
    rmSync(path.join(fixture.home, '.sandbox-harness', 'auth-token'));
    writeFileSync(path.join(fixture.state, 'auth-off'), '');

    const result = await runCutover(
      fixture,
      [
        '--dry-run',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      signal,
    );
    expect(result.status).toBe(0);
    for (const call of curlCalls(fixture)) {
      if (call.path.startsWith('/api/') && !call.path.startsWith('/api/auth/')) {
        expect(call.header).toBe('none');
      }
    }
  }, TEST_TIMEOUT);

  it('allows a pre-auth build without a token', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });
    rmSync(path.join(fixture.home, '.sandbox-harness', 'auth-token'));
    writeFileSync(path.join(fixture.state, 'auth-preauth'), '');

    const result = await runCutover(
      fixture,
      [
        '--dry-run',
        '--home',
        fixture.home,
        '--old-clone',
        fixture.oldClone,
        '--new-clone',
        fixture.newClone,
      ],
      signal,
    );
    expect(result.status).toBe(0);
    for (const call of curlCalls(fixture)) {
      if (call.path.startsWith('/api/') && !call.path.startsWith('/api/auth/')) {
        expect(call.header).toBe('none');
      }
    }
  }, TEST_TIMEOUT);

  it('moves the token from the legacy data dir to the canonical dir and re-reads it', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });
    const runDir = path.join(fixture.root, 'run');
    const fake = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: fixture.oldClone,
      env: { ...fixture.env, APS_HARNESS: 'opencode' },
      stdio: 'ignore',
    });
    writeFileSync(path.join(fixture.state, 'main-pid'), `${fake.pid}\n`);
    writeFileSync(path.join(fixture.state, 'requests-one'), '');
    writeFileSync(
      path.join(fixture.state, 'unit-env'),
      `APS_DB=${path.join(fixture.newClone, 'agent-process-segments.sqlite')} APS_DATA_DIR=${path.join(fixture.home, '.agent-process-segments')}\n`,
    );

    try {
      const result = await runCutover(fixture, liveArgs(fixture, runDir), signal);
      expect(result.status).toBe(0);

      expect(existsSync(path.join(fixture.home, '.sandbox-harness', 'auth-token'))).toBe(false);
      expect(
        readFileSync(path.join(fixture.home, '.agent-process-segments', 'auth-token'), 'utf8'),
      ).toBe(`${AUTH_TOKEN}\n`);
      for (const call of curlCalls(fixture)) {
        if (call.path.startsWith('/api/') && !call.path.startsWith('/api/auth/')) {
          expect(call.header).toMatch(/^@/);
        }
      }
      for (const headerPath of readLines(path.join(fixture.state, 'curl.header.paths'))) {
        expect(existsSync(headerPath)).toBe(false);
      }
      expect(readRunLog(runDir)).not.toContain(AUTH_TOKEN);
    } finally {
      fake.kill('SIGKILL');
    }
  }, TEST_TIMEOUT);

  it('reads and unlinks an internal auth token file', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });
    rmSync(path.join(fixture.home, '.sandbox-harness', 'auth-token'));
    const forwarded = path.join(fixture.root, 'forwarded-token');
    writeFileSync(forwarded, `${AUTH_TOKEN}\n`, { mode: 0o600 });
    chmodSync(forwarded, 0o600);
    const runDir = path.join(fixture.root, 'run');
    const fake = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: fixture.oldClone,
      env: { ...fixture.env, APS_HARNESS: 'opencode' },
      stdio: 'ignore',
    });
    writeFileSync(path.join(fixture.state, 'main-pid'), `${fake.pid}\n`);
    writeFileSync(path.join(fixture.state, 'requests-one'), '');
    writeFileSync(
      path.join(fixture.state, 'unit-env'),
      `APS_DB=${path.join(fixture.newClone, 'agent-process-segments.sqlite')} APS_DATA_DIR=${path.join(fixture.home, '.agent-process-segments')}\n`,
    );

    try {
      const result = await runCutover(
        fixture,
        [...liveArgs(fixture, runDir), '--auth-token-file', forwarded],
        signal,
      );
      expect(result.status).toBe(0);
      expect(existsSync(forwarded)).toBe(false);
      for (const call of curlCalls(fixture)) {
        if (call.path.startsWith('/api/') && !call.path.startsWith('/api/auth/')) {
          expect(call.header).toMatch(/^@/);
        }
      }
      expect(readRunLog(runDir)).not.toContain(AUTH_TOKEN);
    } finally {
      fake.kill('SIGKILL');
    }
  }, TEST_TIMEOUT);
});
