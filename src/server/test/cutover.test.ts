import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runProcess } from './run-process.js';
import { modeOf, tmpDir } from './tmp.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const script = path.join(repoRoot, 'deploy/cutover-vps.sh');
const TEST_TIMEOUT = 30_000;
const AUTH_TOKEN = 'cutover-test-token-0123456789';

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
  terminalActive?: boolean;
  failTerminalEnable?: boolean;
  failTerminalReload?: boolean;
  terminalUnit?: 'include' | 'omit';
  layout?: 'custom' | 'default';
  pruner?: 'real' | 'stub' | 'none';
}

const TERMINAL_UNIT_NAME = 'agent-process-segments-terminal.service';

function terminalUnitFile(fixture: Fixture): string {
  return path.join(fixture.home, '.config/systemd/user', TERMINAL_UNIT_NAME);
}

function terminalUnitText(): string {
  return readFileSync(path.join(repoRoot, 'deploy', TERMINAL_UNIT_NAME), 'utf8');
}

function writeInstalledTerminalUnit(fixture: Fixture, content: string): void {
  const file = terminalUnitFile(fixture);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function terminalIsActive(fixture: Fixture): boolean {
  return existsSync(path.join(fixture.state, 'terminal.active'));
}

function terminalIsEnabled(fixture: Fixture): boolean {
  return existsSync(path.join(fixture.state, 'terminal.enabled'));
}

function stopFakeBrain(fixture: Fixture): void {
  const file = path.join(fixture.state, 'brain-pid');
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // The process may already have exited or never started.
  }
}

function writeExecutable(file: string, body: string): void {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

function writeAuthToken(dataDir: string, token = AUTH_TOKEN): string {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'auth-token');
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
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
    FIXTURE_AUTH_TOKEN: AUTH_TOKEN,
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

function markUnits(state: string, units: Array<'old' | 'new' | 'terminal'>): void {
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
      '    agent-process-segments-terminal|agent-process-segments-terminal.service) unit=terminal ;;',
      '    sandbox-harness|sandbox-harness.service) unit=old ;;',
      '    agent-process-segments|agent-process-segments.service) unit=new ;;',
      '  esac',
      'done',
      'case "$*" in',
      '  *show-environment*) exit 0 ;;',
      '  *" stop "*)',
      '    if [ -n "$unit" ]; then rm -f "$state/$unit.active"; fi',
      '    exit 0 ;;',
      '  *"disable "*)',
      '    if [ -n "$unit" ]; then rm -f "$state/$unit.enabled"; fi',
      '    exit 0 ;;',
      '  *" enable --now "*)',
      '    if [ "$unit" = new ] && [ -f "$state/fail-new-enable" ]; then exit 1; fi',
      '    if [ "$unit" = terminal ] && [ -f "$state/fail-terminal-enable" ]; then exit 1; fi',
      '    if [ -n "$unit" ]; then touch "$state/$unit.active" "$state/$unit.enabled"; fi',
      '    exit 0 ;;',
      '  *daemon-reload*)',
      '    if [ -f "$state/fail-terminal-reload" ] && [ ! -f "$state/reload-failed" ]; then',
      '      touch "$state/reload-failed"',
      '      exit 1',
      '    fi',
      '    exit 0 ;;',
      '  *is-active*)',
      '    quiet=0',
      '    [[ "$*" == *--quiet* ]] && quiet=1',
      '    if [ -n "$unit" ] && [ -f "$state/$unit.active" ]; then',
      '      [ "$quiet" -eq 1 ] || echo active',
      '      exit 0',
      '    fi',
      '    exit 3 ;;',
      '  *is-enabled*)',
      '    if [ -n "$unit" ] && [ -f "$state/$unit.enabled" ]; then exit 0; fi',
      '    exit 1 ;;',
      '  *show*)',
      '    if [[ "$*" == *LoadState* ]]; then echo loaded; exit 0; fi',
      '    if [[ "$*" == *MainPID* ]]; then',
      '      if [ -f "$state/brain-pid" ] && [ -d "/proc/$(cat "$state/brain-pid")" ]; then',
      '        cat "$state/brain-pid"',
      '        exit 0',
      '      fi',
      '      new_clone="$(cat "$state/new-clone")"',
      '      ( cd "$new_clone" && exec env -i APS_HARNESS=opencode /bin/sleep 60 ) >/dev/null 2>&1 &',
      '      echo $! > "$state/brain-pid"',
      '      cat "$state/brain-pid"',
      '      exit 0',
      '    fi',
      '    if [[ "$*" == *" -p Environment"* ]] && [ "$unit" = new ]; then',
      '      printf \'NODE_ENV=production APS_DB=%s/agent-process-segments.sqlite APS_DATA_DIR=%s\\n\' "$(cat "$state/new-clone")" "$(cat "$state/new-data")"',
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
      'body=""',
      'output=""',
      'status_only=0',
      'headers=()',
      'printf \'%s\\n\' "$@" >> "$state/curl.argv"',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    -X) method="$2"; shift 2 ;;',
      '    -d|--data|--data-raw) body="$2"; shift 2 ;;',
      '    -H|--header) headers+=("$2"); shift 2 ;;',
      '    -w) status_only=1; shift 2 ;;',
      '    -o|--output) output="$2"; shift 2 ;;',
      '    --max-time) shift 2 ;;',
      '    -*) shift ;;',
      '    *) url="$1"; shift ;;',
      '  esac',
      'done',
      'count=$(( $(cat "$state/curl-count" 2>/dev/null || echo 0) + 1 ))',
      'printf \'%s\' "$count" > "$state/curl-count"',
      'auth_copy=""',
      'for header in "${headers[@]}"; do',
      '  case "$header" in',
      '    @*)',
      '      header_file="${header#@}"',
      '      if [ -f "$header_file" ]; then',
      '        auth_copy="$state/curl-header-$count"',
      '        cp -p "$header_file" "$auth_copy"',
      '        printf \'%s\\n\' "$header_file" >> "$state/curl-header-paths"',
      '      fi',
      '      ;;',
      '  esac',
      'done',
      'printf \'%s %s %s\\n\' "$method" "$url" "$auth_copy" >> "$state/curl.headers"',
      'printf \'%s %s %s\\n\' "$method" "$url" "$body" >> "$state/curl.log"',
      'case "$url" in',
      '  */api/auth/status)',
      '    if [ -f "$state/auth-preauth" ]; then',
      '      auth_status=404',
      '      auth_body=\'{"error":"not_found"}\'',
      '    elif [ -f "$state/auth-off" ]; then',
      '      auth_status=200',
      '      auth_body=\'{"authenticated":true}\'',
      '    else',
      '      auth_status=200',
      '      auth_body=\'{"authenticated":false}\'',
      '    fi',
      '    if [ "$status_only" -eq 1 ]; then',
      '      if [ -n "$output" ]; then printf \'%s\' "$auth_body" > "$output"; fi',
      '      printf \'%s\' "$auth_status"',
      '    else',
      '      printf \'%s\' "$auth_body"',
      '    fi',
      '    exit 0',
      '    ;;',
      '  *)',
      '    if [[ "$url" == */api || "$url" == */api/* ]] && [ -z "$auth_copy" ] && [ ! -f "$state/auth-preauth" ] && [ ! -f "$state/auth-off" ]; then',
      '      printf \'missing auth header for %s\\n\' "$url" >&2',
      '      exit 22',
      '    fi',
      '    ;;',
      'esac',
      'if [ -f "$state/reject-stale-token" ]; then',
      '  auth_value=""',
      '  if [ -n "$auth_copy" ]; then auth_value="$(cat "$auth_copy")"; fi',
      '  case "$url" in',
      '    */api/auth/status|*/health) ;;',
      '    *)',
      '      if [ "$auth_value" != "Authorization: Bearer $FIXTURE_AUTH_TOKEN" ]; then',
      '        auth_body=\'{"error":"unauthorized"}\'',
      '        if [ "$status_only" -eq 1 ]; then',
      '          if [ -n "$output" ]; then printf \'%s\' "$auth_body" > "$output"; fi',
      '          printf \'%s\' 401',
      '        else',
      '          printf \'%s\' "$auth_body"',
      '        fi',
      '        exit 0',
      '      fi',
      '      ;;',
      '  esac',
      'fi',
      'emit() {',
      '  emit_body="$1"',
      '  emit_status="${2:-200}"',
      '  if [ "$status_only" -eq 1 ]; then',
      '    if [ -n "$output" ]; then printf \'%s\' "$emit_body" > "$output"; fi',
      '    printf \'%s\' "$emit_status"',
      '  else',
      '    printf \'%s\' "$emit_body"',
      '  fi',
      '}',
      'case "$url" in',
      '  */api/config)',
      '    if [ "$method" = PATCH ]; then',
      '      printf \'%s\\n\' "$body" >> "$state/config-patches.log"',
      '      emit \'\'',
      '      exit 0',
      '    fi',
      '    emit \'{"master":{"enabled":true},"path":"mock"}\'',
      '    exit 0',
      '    ;;',
      '  */api/requests)',
      '    if [ -f "$state/requests-working" ]; then',
      '      emit \'[{"agentStatus":"working"}]\'',
      '    else',
      '      emit \'[{"id":"req-1","agentStatus":"idle"}]\'',
      '    fi',
      '    exit 0',
      '    ;;',
      '  */api/requests/*) emit \'{}\'; exit 0 ;;',
      '  */api/models) emit \'{"harness":"opencode","source":"probe"}\'; exit 0 ;;',
      '  */health)',
      '    if [ -f "$state/old.active" ] || [ -f "$state/new.active" ]; then',
      '      emit \'{"ok":true}\'',
      '      exit 0',
      '    fi',
      '    exit 7',
      '    ;;',
      '  *"://"*"/") emit \'<html><head><title>Agent Process Segments</title></head></html>\'; exit 0 ;;',
      '  *) exit 22 ;;',
      'esac',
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
  const defaultLayout = options.layout === 'default';
  const oldClone = defaultLayout
    ? path.join(home, 'sandbox-harness')
    : path.join(root, 'oldclone');
  const newClone = defaultLayout
    ? path.join(home, 'agent-process-segments')
    : path.join(root, 'newclone');
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'mock-state');

  mkdirSync(path.join(home, '.sandbox-harness', 'requests', 'req-1'), { recursive: true });
  mkdirSync(path.join(home, '.config', 'sandbox-harness'), { recursive: true });
  mkdirSync(path.join(home, '.local', 'state', 'sandbox-harness'), { recursive: true });
  writeAuthToken(path.join(home, '.sandbox-harness'));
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
  if (options.terminalUnit !== 'omit') {
    cpSync(
      path.join(repoRoot, `deploy/${TERMINAL_UNIT_NAME}`),
      path.join(oldClone, 'deploy', TERMINAL_UNIT_NAME),
    );
  }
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
  if (options.terminalActive) markUnits(state, ['terminal']);
  if (options.failTerminalEnable) writeFileSync(path.join(state, 'fail-terminal-enable'), '');
  if (options.failTerminalReload) writeFileSync(path.join(state, 'fail-terminal-reload'), '');
  writeFileSync(path.join(state, 'new-clone'), `${newClone}\n`);
  writeFileSync(path.join(state, 'new-data'), `${path.join(home, '.agent-process-segments')}\n`);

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
  const defaultLayout = options.layout === 'default';
  const oldClone = defaultLayout
    ? path.join(home, 'sandbox-harness')
    : path.join(root, 'oldclone');
  const newClone = defaultLayout
    ? path.join(home, 'agent-process-segments')
    : path.join(root, 'newclone');
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'mock-state');

  mkdirSync(path.join(home, '.agent-process-segments', 'requests', 'req-1'), { recursive: true });
  mkdirSync(path.join(home, '.config', 'agent-process-segments'), { recursive: true });
  mkdirSync(path.join(home, '.local', 'state', 'agent-process-segments'), { recursive: true });
  writeAuthToken(path.join(home, '.agent-process-segments'));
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
  if (options.terminalUnit !== 'omit') {
    cpSync(
      path.join(repoRoot, `deploy/${TERMINAL_UNIT_NAME}`),
      path.join(newClone, 'deploy', TERMINAL_UNIT_NAME),
    );
  }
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
  if (options.terminalActive) markUnits(state, ['terminal']);
  if (options.failTerminalEnable) writeFileSync(path.join(state, 'fail-terminal-enable'), '');
  if (options.failTerminalReload) writeFileSync(path.join(state, 'fail-terminal-reload'), '');
  writeFileSync(path.join(state, 'new-clone'), `${newClone}\n`);
  writeFileSync(path.join(state, 'new-data'), `${path.join(home, '.agent-process-segments')}\n`);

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

function topLevelArgs(fixture: Fixture, extra: string[] = []): string[] {
  return [
    '--home',
    fixture.home,
    '--old-clone',
    fixture.oldClone,
    '--new-clone',
    fixture.newClone,
    ...extra,
  ];
}

function runTopLevel(
  fixture: Fixture,
  extra: string[] = [],
  signal?: AbortSignal,
) {
  return runProcess('bash', [script, ...topLevelArgs(fixture, extra)], {
    env: fixture.env,
    signal,
  });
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

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

interface CurlCall {
  method: string;
  path: string;
  snapshot: string;
}

function curlCalls(fixture: Fixture): CurlCall[] {
  return readLines(path.join(fixture.state, 'curl.headers')).map((line) => {
    const [method, callPath, snapshot] = line.split(' ');
    return { method: method ?? '', path: callPath ?? '', snapshot: snapshot || '-' };
  });
}

function headerPaths(fixture: Fixture): string[] {
  return readLines(path.join(fixture.state, 'curl-header-paths'));
}

function expectApiCallsAuthenticated(fixture: Fixture): void {
  const rows = curlCalls(fixture);
  expect(rows.some((row) => row.path.includes('/api/'))).toBe(true);
  for (const row of rows) {
    const path = row.path.replace(/^[a-z]+:\/\/[^/]+/, '');
    const protectedPath = path === '/api' || path.startsWith('/api/');
    if (!protectedPath || path === '/api/auth/status') {
      expect(row.snapshot, `${row.method} ${path}`).toBe('-');
      continue;
    }
    expect(row.snapshot, `${row.method} ${path}`).not.toBe('-');
    expect(readFileSync(row.snapshot, 'utf8')).toBe(`Authorization: Bearer ${AUTH_TOKEN}\n`);
    expect(modeOf(row.snapshot)).toBe(0o600);
  }
}

function expectNoTokenInDeployArgs(fixture: Fixture): void {
  expect(readFileSync(path.join(fixture.state, 'curl.argv'), 'utf8')).not.toContain(AUTH_TOKEN);
  const systemdRun = path.join(fixture.state, 'systemd-run.log');
  if (existsSync(systemdRun)) {
    expect(readFileSync(systemdRun, 'utf8')).not.toContain(AUTH_TOKEN);
  }
}

function expectHeaderFilesRemoved(fixture: Fixture): void {
  const paths = headerPaths(fixture);
  expect(paths.length).toBeGreaterThan(0);
  for (const header of paths) expect(existsSync(header), header).toBe(false);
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
  }, TEST_TIMEOUT);

  it('fails before a protected probe when auth is on and no token exists', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });
    const tokenPath = path.join(fixture.home, '.sandbox-harness', 'auth-token');
    rmSync(tokenPath, { force: true });

    const result = await runCutover(fixture, liveArgs(fixture, path.join(fixture.root, 'run')), signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain('APS_AUTH_TOKEN');
    expect(output).toContain(tokenPath);
    expect(output).not.toContain(AUTH_TOKEN);
    expect(readLines(path.join(fixture.state, 'curl.log')).join('\n')).not.toContain('/api/config');
  }, TEST_TIMEOUT);

  it('rejects a malformed token file without printing its value', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });
    const tokenPath = path.join(fixture.home, '.sandbox-harness', 'auth-token');
    writeFileSync(tokenPath, 'short-token\n', { mode: 0o600 });
    chmodSync(tokenPath, 0o600);

    const result = await runCutover(fixture, liveArgs(fixture, path.join(fixture.root, 'run')), signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain('invalid auth token file');
    expect(output).toContain(tokenPath);
    expect(output).not.toContain('short-token');
    expect(readLines(path.join(fixture.state, 'curl.log')).join('\n')).not.toContain('/api/config');
  }, TEST_TIMEOUT);

  it('fails before a protected probe when the brain rejects a stale token', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });
    const tokenPath = path.join(fixture.home, '.sandbox-harness', 'auth-token');
    const stale = 'stale-token-0123456789';
    writeFileSync(tokenPath, `${stale}\n`, { mode: 0o600 });
    chmodSync(tokenPath, 0o600);
    writeFileSync(path.join(fixture.state, 'reject-stale-token'), '');

    const result = await runCutover(fixture, liveArgs(fixture, path.join(fixture.root, 'run')), signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain('401');
    expect(output).toContain('APS_AUTH_TOKEN');
    expect(output).toContain(tokenPath);
    expect(output).not.toContain(stale);
  }, TEST_TIMEOUT);

  it('plans against a pre-auth old unit without a token', async ({ signal }) => {
    const fixture = createFixture({ oldActive: true });
    const tokenPath = path.join(fixture.home, '.sandbox-harness', 'auth-token');
    rmSync(tokenPath, { force: true });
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
        '--no-prune',
      ],
      signal,
    );
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output).toContain('dry run complete; nothing was changed');
    expectNoTokenInDeployArgs(fixture);
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

  it('fails a direct --run before creating the run directory when the pruner is missing', async ({ signal }) => {
    const fixture = createFixture({ pruner: 'none' });
    const runDir = path.join(fixture.root, 'run');
    const result = await runCutover(fixture, liveArgs(fixture, runDir), signal);
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain('cutover pruner not found');
    expect(existsSync(runDir)).toBe(false);
  }, TEST_TIMEOUT);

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
  }, TEST_TIMEOUT);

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
      expectApiCallsAuthenticated(fixture);
      expectNoTokenInDeployArgs(fixture);
      expectHeaderFilesRemoved(fixture);
      expect(output).not.toContain(AUTH_TOKEN);
      expect(readRunLog(runDir)).not.toContain(AUTH_TOKEN);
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

  it(
    'plans a missing terminal unit without writing it on --dry-run',
    async ({ signal }) => {
      const fixture = createFixture({ layout: 'default' });
      const result = await runTopLevel(fixture, ['--dry-run', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(
        'plan: terminal unit agent-process-segments-terminal.service: install and enable (missing)',
      );
      expect(existsSync(terminalUnitFile(fixture))).toBe(false);
      const calls = systemctlCalls(fixture);
      expect(calls).not.toContain('daemon-reload');
      expect(calls).not.toContain('enable');
    },
    TEST_TIMEOUT,
  );

  it(
    'plans an already-migrated terminal repair without writing it on --dry-run',
    async ({ signal }) => {
      const fixture = createMigratedFixture({ layout: 'default' });
      const result = await runTopLevel(fixture, ['--dry-run', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain('already migrated');
      expect(output).toContain(
        'plan: terminal unit agent-process-segments-terminal.service: install and enable (missing)',
      );
      expect(output).toContain('dry run complete; nothing was changed');
      expect(existsSync(terminalUnitFile(fixture))).toBe(false);
      const calls = systemctlCalls(fixture);
      expect(calls).not.toContain('daemon-reload');
      expect(calls).not.toContain('enable');
      expect(calls).not.toContain(' restart ');
      expect(calls).not.toContain(' stop agent-process-segments-terminal');
      expect(terminalIsActive(fixture)).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'plans no terminal action when the target tree omits the unit',
    async ({ signal }) => {
      const fixture = createFixture({ layout: 'default', terminalUnit: 'omit' });
      const result = await runTopLevel(fixture, ['--dry-run', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(
        'plan: terminal unit agent-process-segments-terminal.service: not in target; no action',
      );
      expect(existsSync(terminalUnitFile(fixture))).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'skips the terminal unit on a non-default layout',
    async ({ signal }) => {
      const fixture = createFixture();
      const result = await runTopLevel(fixture, ['--dry-run', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(
        'plan: terminal unit agent-process-segments-terminal.service: skipped (the new clone is',
      );
      expect(output).toContain('install the terminal unit manually with a drop-in');
      expect(existsSync(terminalUnitFile(fixture))).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'skips the terminal unit when the old unit disables it',
    async ({ signal }) => {
      const fixture = createFixture({ layout: 'default' });
      writeFileSync(
        path.join(
          fixture.home,
          '.config/systemd/user/sandbox-harness.service.d/terminal.conf',
        ),
        '[Service]\nEnvironment=APS_TERMINAL=0\n',
      );
      const result = await runTopLevel(fixture, ['--dry-run', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(
        'plan: terminal unit agent-process-segments-terminal.service: skipped (the brain sets APS_TERMINAL=0)',
      );
      expect(output).toContain('install the terminal unit manually with a drop-in');
      expect(existsSync(terminalUnitFile(fixture))).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'skips the terminal unit when the old unit disables the daemon backend',
    async ({ signal }) => {
      const fixture = createFixture({ layout: 'default' });
      writeFileSync(
        path.join(
          fixture.home,
          '.config/systemd/user/sandbox-harness.service.d/terminal.conf',
        ),
        '[Service]\nEnvironment=APS_TERMINAL_DAEMON=0\n',
      );
      const result = await runTopLevel(fixture, ['--dry-run', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(
        'plan: terminal unit agent-process-segments-terminal.service: skipped (the brain sets APS_TERMINAL_DAEMON=0)',
      );
      expect(output).toContain('install the terminal unit manually with a drop-in');
      expect(existsSync(terminalUnitFile(fixture))).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'prints the manual hint when a custom layout skips the terminal unit',
    async ({ signal }) => {
      const fixture = createMigratedFixture();

      const result = await runTopLevel(fixture, [], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(
        'WARNING: terminal unit agent-process-segments-terminal.service skipped (the new clone is',
      );
      expect(output).toContain('install the terminal unit manually with a drop-in');
      expect(existsSync(terminalUnitFile(fixture))).toBe(false);
    },
    TEST_TIMEOUT,
  );

  it(
    'installs and starts a missing terminal unit during a pre-daemon cutover',
    async ({ signal }) => {
      const fixture = createFixture({ layout: 'default' });
      const runDir = path.join(fixture.root, 'run');
      try {
        const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal);
        const output = `${result.stdout}${result.stderr}`;

        expect(result.status).toBe(0);
        expect(readState(runDir)).toBe('success');
        expect(readFileSync(terminalUnitFile(fixture), 'utf8')).toBe(terminalUnitText());
        expect(modeOf(terminalUnitFile(fixture))).toBe(0o644);
        expect(terminalIsActive(fixture)).toBe(true);
        expect(terminalIsEnabled(fixture)).toBe(true);
        expect(output).toContain('terminal unit installed:');
        expect(output).toContain(
          'terminal unit agent-process-segments-terminal.service enabled and started',
        );
        const calls = systemctlCalls(fixture);
        expect(calls).toContain('--user daemon-reload');
        expect(calls).toContain('--user enable --now agent-process-segments-terminal');
        expect(calls).not.toContain(' restart ');
        expect(calls).not.toContain(' stop agent-process-segments-terminal');
      } finally {
        stopFakeBrain(fixture);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'warns and keeps the cutover successful when the terminal unit cannot be enabled',
    async ({ signal }) => {
      const fixture = createFixture({ layout: 'default', failTerminalEnable: true });
      const runDir = path.join(fixture.root, 'run');
      try {
        const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal);
        const output = `${result.stdout}${result.stderr}`;

        expect(result.status).toBe(0);
        expect(readState(runDir)).toBe('success');
        expect(output).toContain(
          'WARNING: systemctl --user enable --now agent-process-segments-terminal failed',
        );
        expect(output).toContain('install the terminal unit manually');
        expect(existsSync(terminalUnitFile(fixture))).toBe(true);
        expect(terminalIsActive(fixture)).toBe(false);
      } finally {
        stopFakeBrain(fixture);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'warns with the manual hint when daemon-reload fails after installing the unit',
    async ({ signal }) => {
      const fixture = createMigratedFixture({
        layout: 'default',
        failTerminalReload: true,
      });

      const result = await runTopLevel(fixture, [], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(
        'WARNING: systemctl --user daemon-reload failed after installing agent-process-segments-terminal.service',
      );
      expect(output).toContain('install the terminal unit manually');
      expect(existsSync(terminalUnitFile(fixture))).toBe(true);
      expect(terminalIsActive(fixture)).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    'leaves a current active terminal unit alone on an already-migrated rerun',
    async ({ signal }) => {
      const fixture = createMigratedFixture({ layout: 'default', terminalActive: true });
      writeInstalledTerminalUnit(fixture, terminalUnitText());

      const result = await runTopLevel(fixture, [], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(
        'terminal unit agent-process-segments-terminal.service already current; leaving the active daemon running',
      );
      expect(readFileSync(terminalUnitFile(fixture), 'utf8')).toBe(terminalUnitText());
      expect(terminalIsActive(fixture)).toBe(true);
      const calls = systemctlCalls(fixture);
      expect(calls).not.toContain('daemon-reload');
      expect(calls).not.toContain('enable');
      expect(calls).not.toContain(' restart ');
      expect(calls).not.toContain(' stop agent-process-segments-terminal');
    },
    TEST_TIMEOUT,
  );

  it(
    'replaces a changed terminal unit without restarting an active daemon',
    async ({ signal }) => {
      const fixture = createMigratedFixture({ layout: 'default', terminalActive: true });
      writeInstalledTerminalUnit(fixture, '[Service]\nExecStart=/bin/false\n');

      const result = await runTopLevel(fixture, [], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(readFileSync(terminalUnitFile(fixture), 'utf8')).toBe(terminalUnitText());
      expect(terminalIsActive(fixture)).toBe(true);
      expect(output).toContain(
        'the active daemon was left running and uses the previous unit until its next start',
      );
      const calls = systemctlCalls(fixture);
      expect(calls).toContain('--user enable --now agent-process-segments-terminal');
      expect(calls).not.toContain(' restart ');
      expect(calls).not.toContain(' stop agent-process-segments-terminal');
    },
    TEST_TIMEOUT,
  );

  it(
    'starts a changed terminal unit when the daemon was inactive',
    async ({ signal }) => {
      const fixture = createMigratedFixture({ layout: 'default' });
      writeInstalledTerminalUnit(fixture, '[Service]\nExecStart=/bin/false\n');

      const result = await runTopLevel(fixture, [], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(readFileSync(terminalUnitFile(fixture), 'utf8')).toBe(terminalUnitText());
      expect(terminalIsActive(fixture)).toBe(true);
      expect(terminalIsEnabled(fixture)).toBe(true);
      expect(output).toContain(
        'terminal unit agent-process-segments-terminal.service enabled and started',
      );
    },
    TEST_TIMEOUT,
  );

  it(
    'installs a missing terminal unit on the top-level already-migrated rerun',
    async ({ signal }) => {
      const fixture = createMigratedFixture({ layout: 'default' });

      const result = await runTopLevel(fixture, [], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain('already migrated');
      expect(readFileSync(terminalUnitFile(fixture), 'utf8')).toBe(terminalUnitText());
      expect(terminalIsActive(fixture)).toBe(true);
      expect(terminalIsEnabled(fixture)).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    'installs a missing terminal unit on the internal already-migrated rerun',
    async ({ signal }) => {
      const fixture = createMigratedFixture({ layout: 'default' });
      const runDir = path.join(fixture.root, 'run');

      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal);

      expect(result.status).toBe(0);
      expect(readState(runDir)).toBe('success');
      expect(readFileSync(terminalUnitFile(fixture), 'utf8')).toBe(terminalUnitText());
      expect(terminalIsActive(fixture)).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    'removes a terminal unit installed by a cutover that rolls back',
    async ({ signal }) => {
      const fixture = createFixture({ layout: 'default', failNewEnable: true });
      const runDir = path.join(fixture.root, 'run');

      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal);

      expect(result.status).not.toBe(0);
      expect(readState(runDir)).toBe('rolled-back');
      expect(existsSync(terminalUnitFile(fixture))).toBe(false);
      expect(terminalIsActive(fixture)).toBe(false);
      const log = readRunLog(runDir);
      expect(log).toContain('stopped agent-process-segments-terminal.service (started by this cutover)');
      expect(log).toContain(
        'removed agent-process-segments-terminal.service because this cutover installed it',
      );
      expect(systemctlCalls(fixture)).not.toContain(' restart ');
    },
    TEST_TIMEOUT,
  );

  it(
    'restores a replaced terminal unit on rollback without stopping an active daemon',
    async ({ signal }) => {
      const fixture = createFixture({
        layout: 'default',
        failNewEnable: true,
        terminalActive: true,
      });
      const previous = '[Service]\nExecStart=/bin/false\n';
      writeInstalledTerminalUnit(fixture, previous);
      const runDir = path.join(fixture.root, 'run');

      const result = await runCutover(fixture, liveArgs(fixture, runDir, ['--no-prune']), signal);

      expect(result.status).not.toBe(0);
      expect(readState(runDir)).toBe('rolled-back');
      expect(readFileSync(terminalUnitFile(fixture), 'utf8')).toBe(previous);
      expect(terminalIsActive(fixture)).toBe(true);
      const log = readRunLog(runDir);
      expect(log).toContain('restored the previous agent-process-segments-terminal.service');
      const calls = systemctlCalls(fixture);
      expect(calls).not.toContain(' stop agent-process-segments-terminal');
      expect(calls).not.toContain(' restart ');
    },
    TEST_TIMEOUT,
  );
});
