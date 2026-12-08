import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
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
const script = path.join(repoRoot, 'deploy/upgrade-vps.sh');
const AUTH_TOKEN = 'upgrade-test-token-0123456789';

const SYSTEMCTL_STUB = String.raw`#!/usr/bin/env bash
root="$FIXTURE_ROOT"
printf "%s\n" "$*" >>"$root/systemctl.calls"
extra=""
if [[ -f "$root/unit-extra-env" ]]; then extra="$(cat "$root/unit-extra-env")"; fi
case "$*" in
  *show-environment*) exit 0 ;;
  *"-p LoadState"*) echo loaded; exit 0 ;;
  *"-p WorkingDirectory"*) printf "%s\n" "$FIXTURE_CLONE"; exit 0 ;;
  *"-p ActiveEnterTimestamp"*) date -u "+%a %Y-%m-%d %H:%M:%S UTC"; exit 0 ;;
  *"-p MainPID"*) echo 0; exit 0 ;;
  *"-p Environment"*)
    printf "NODE_ENV=production APS_HOST=127.0.0.1 APS_PORT=7391 APS_DB=%s/agent-process-segments.sqlite APS_DATA_DIR=%s/.agent-process-segments APS_WEB_DIR=%s/src/web/dist %s\n" \
      "$FIXTURE_CLONE" "$FIXTURE_HOME" "$FIXTURE_CLONE" "$extra"
    exit 0 ;;
  *is-active*agent-process-segments-terminal*)
    if [[ -f "$root/terminal-active" ]]; then echo active; else echo inactive; fi
    exit 0 ;;
  *is-active*) echo active; exit 0 ;;
  *daemon-reload*) exit 0 ;;
  *enable*--now*agent-process-segments-terminal*)
    if [[ -f "$root/fail-terminal-install" ]]; then exit 1; fi
    touch "$root/terminal-active"
    exit 0 ;;
  *restart*agent-process-segments-terminal*) printf "terminal\n" >>"$root/terminal-restarts"; exit 0 ;;
  *start*agent-process-segments-terminal*)
    if [[ -f "$root/fail-terminal-install" ]]; then exit 1; fi
    touch "$root/terminal-active"
    exit 0 ;;
  *stop*agent-process-segments-terminal*) rm -f "$root/terminal-active"; exit 0 ;;
  *restart*)
    echo $(( $(cat "$root/restarts" 2>/dev/null || echo 0) + 1 )) >"$root/restarts"
    if [[ -f "$root/create-token-on-restart" ]]; then
      mkdir -p "$FIXTURE_HOME/.agent-process-segments"
      printf "%s\n" "$FIXTURE_AUTH_TOKEN" >"$FIXTURE_HOME/.agent-process-segments/auth-token"
      chmod 600 "$FIXTURE_HOME/.agent-process-segments/auth-token"
    fi
    exit 0 ;;
  *) exit 0 ;;
esac
`;

const SYSTEMD_RUN_STUB = String.raw`#!/usr/bin/env bash
root="$FIXTURE_ROOT"
printf "%s\n" "$*" >>"$root/systemd-run.calls"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --property=EnvironmentFile=*)
      envfile=${'${1#--property=EnvironmentFile=}'}
      cp -p "$envfile" "$root/systemd-run-env"
      printf "%s\n" "$envfile" >"$root/systemd-run-env-path"
      shift ;;
    --unit=*|--property=*|--setenv=*|--working-directory=*) shift ;;
    --unit|--property|--setenv|--working-directory) shift 2 ;;
    --collect|--user) shift ;;
    *) break ;;
  esac
done
# Simulate state changing between the parent preflight and the detached run.
if [[ -f "$root/refuse-detached-preflight" ]]; then
  printf 'drift\n' >"$FIXTURE_CLONE/untracked-drift.txt"
fi
if [[ -f "$root/break-detached-pruner" ]]; then
  for pruner in "$FIXTURE_HOME"/.aps-cutover/upgrades/*/prune-cutover-runs.mjs; do
    [[ -f "$pruner" ]] || continue
    printf '#!/usr/bin/env node\nprocess.exit(1);\n' >"$pruner"
  done
fi
if [[ -f "$root/fail-detached-launch" ]]; then
  exit 1
fi
exec "$@"
`;

const CURL_STUB = String.raw`#!/usr/bin/env bash
root="$FIXTURE_ROOT"
method=GET
status_only=0
data=""
url=""
output=""
headers=()
printf "%s\n" "$@" >>"$root/curl.argv"
while [[ $# -gt 0 ]]; do
  case "$1" in
    -X) method="$2"; shift 2 ;;
    -d) data="$2"; shift 2 ;;
    -w) status_only=1; shift 2 ;;
    -o) output="$2"; shift 2 ;;
    -H) headers+=("$2"); shift 2 ;;
    --max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
path="$(printf "%s" "$url" | sed -E "s#^[a-z]+://[^/]+##")"
count=$(( $(cat "$root/curl-count" 2>/dev/null || echo 0) + 1 ))
printf "%s" "$count" >"$root/curl-count"
auth_copy=""
for header in ${'${headers[@]}'}; do
  case "$header" in
    @*)
      header_file=${'${header#@}'}
      if [[ -f "$header_file" ]]; then
        auth_copy="$root/curl-header-$count"
        cp -p "$header_file" "$auth_copy"
        printf "%s\n" "$header_file" >>"$root/curl-header-paths"
      fi
      ;;
  esac
done
auth_value=""
if [[ -n "$auth_copy" ]]; then auth_value="$(cat "$auth_copy")"; fi
printf "%s %s %s\n" "$method" "$path" "$auth_copy" >>"$root/curl.headers"
printf "%s %s %s\n" "$method" "$path" "$data" >>"$root/curl.calls"
if [[ "$path" == "/api" || "$path" == /api/* ]]; then
  if [[ "$path" != "/api/auth/status" && -z "$auth_copy" && ! -f "$root/auth-preauth" && ! -f "$root/auth-off" ]]; then
    printf "missing auth header for %s\n" "$path" >&2
    exit 22
  fi
fi
restarts="$(cat "$root/restarts" 2>/dev/null || echo 0)"
if [[ -f "$root/fail-health-once" && "$restarts" -eq 1 ]]; then unhealthy=1; else unhealthy=0; fi
status=200
body=""
case "$path" in
  /health)
    if [[ "$unhealthy" -eq 1 ]]; then status=503; body='{"ok":false}'; else body='{"ok":true}'; fi ;;
  /api/auth/status)
    if [[ -f "$root/auth-preauth" ]]; then
      status=404
      body='{"error":"not_found"}'
    elif [[ -f "$root/auth-off" ]]; then
      body='{"authenticated":true}'
    else
      body='{"authenticated":false}'
    fi ;;
  /api/config)
    if [[ "$method" == "PATCH" ]]; then
      printf "%s\n" "$data" >>"$root/config.patches"
      body="$(cat "$root/config.json")"
    else
      body="$(cat "$root/config.json")"
    fi ;;
  /api/requests) body='[]' ;;
  /api/requests/*) body='{"id":"fixture"}' ;;
  /api/models) body='{"harness":"opencode","source":"probe"}' ;;
  /api/notifications/status) body='{"enabled":true}' ;;
  *) status=404; body='{"error":"not_found"}' ;;
esac
if [[ -f "$root/reject-stale-token" && "$path" != "/api/auth/status" && "$path" != "/health" ]]; then
  if [[ "$auth_value" != "Authorization: Bearer $FIXTURE_AUTH_TOKEN" ]]; then
    status=401
    body='{"error":"unauthorized"}'
  fi
fi
if [[ "$status_only" -eq 1 ]]; then
  if [[ -n "$output" ]]; then printf "%s" "$body" >"$output"; fi
  printf "%s" "$status"
else
  printf "%s" "$body"
fi
`;

const NPM_STUB = String.raw`#!/usr/bin/env bash
root="$FIXTURE_ROOT"
nodeenv="$NODE_ENV"
if [[ -z "$nodeenv" ]]; then nodeenv=unset; fi
printf "%s NODE_ENV=%s\n" "$*" "$nodeenv" >>"$root/npm.calls"
if [[ "$1" == "ci" ]]; then
  case " $* " in
    *" --include=dev "*) ;;
    *) printf "missing --include=dev\n" >&2; exit 1 ;;
  esac
  rm -rf node_modules
  mkdir -p node_modules
  printf "new\n" >node_modules/marker.txt
  exit 0
fi
if [[ "$1" == "run" && "$2" == "build" ]]; then
  if [[ -f "$root/fail-build" ]]; then printf "build failed\n" >&2; exit 1; fi
  mkdir -p src/server/dist src/web/dist
  printf "built server\n" >src/server/dist/app.js
  printf "built web\n" >src/web/dist/index.html
  exit 0
fi
exit 0
`;

const JOURNALCTL_STUB = '#!/usr/bin/env bash\nexit 0\n';

interface Fixture {
  root: string;
  home: string;
  clone: string;
  v1: string;
  v2: string;
  env: NodeJS.ProcessEnv;
}

interface FixtureOptions {
  lockfileChanges?: boolean;
  terminalUnitV1?: string;
  terminalUnitV2?: string;
  terminalActive?: boolean;
  clonePath?: string;
}

const TERMINAL_UNIT_NAME = 'agent-process-segments-terminal.service';
const TERMINAL_DROPIN_NAME = 'zz-aps-upgrade-paths.conf';

function terminalUnitText(version: string): string {
  return `[Unit]\nDescription=fixture terminal ${version}\n\n[Service]\nExecStart=/bin/true\n`;
}

function installedTerminalUnit(fixture: Fixture): string {
  return path.join(fixture.home, '.config/systemd/user', TERMINAL_UNIT_NAME);
}

function writeInstalledTerminalUnit(fixture: Fixture, content: string): void {
  const file = installedTerminalUnit(fixture);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function installedTerminalDropin(fixture: Fixture): string {
  return path.join(
    fixture.home,
    '.config/systemd/user',
    `${TERMINAL_UNIT_NAME}.d`,
    TERMINAL_DROPIN_NAME,
  );
}

function terminalDropinText(
  fixture: Fixture,
  values: { clone?: string; dataDir?: string; cwd?: string; socket?: string } = {},
): string {
  const clone = values.clone ?? fixture.clone;
  const dataDir = values.dataDir ?? path.join(fixture.home, '.agent-process-segments');
  const cwd = values.cwd ?? clone;
  const socket = values.socket ?? path.join(dataDir, 'terminal.sock');
  return `[Service]\nWorkingDirectory=${clone}\nEnvironment="APS_DATA_DIR=${dataDir}"\nEnvironment="APS_TERMINAL_CWD=${cwd}"\nEnvironment="APS_TERMINAL_SOCKET=${socket}"\n`;
}

function writeInstalledTerminalDropin(fixture: Fixture, content: string): void {
  const file = installedTerminalDropin(fixture);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function terminalCalls(fixture: Fixture): string[] {
  return calls(fixture, 'systemctl.calls')
    .split('\n')
    .filter((line) => line.includes(TERMINAL_UNIT_NAME));
}

function writeExecutable(file: string, body: string): void {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

function writeAuthToken(
  home: string,
  dataDir = path.join(home, '.agent-process-segments'),
  token = AUTH_TOKEN,
): string {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'auth-token');
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args],
    { cwd, encoding: 'utf8' },
  ).trim();
}

function head(cwd: string): string {
  return git(cwd, ['rev-parse', 'HEAD']);
}

function writeFixtureTree(
  dir: string,
  version: string,
  lockfile: string,
  terminalUnit?: string,
): void {
  mkdirSync(path.join(dir, 'deploy'), { recursive: true });
  mkdirSync(path.join(dir, 'src/server/src/http'), { recursive: true });
  writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'fixture', private: true, scripts: { build: 'echo fixture' } }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(dir, 'package-lock.json'),
    `${JSON.stringify(
      {
        lockfileVersion: 3,
        packages:
          lockfile === 'v2'
            ? { 'node_modules/fixture-dep': { version: '1.0.0' } }
            : {},
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    path.join(dir, '.gitignore'),
    'node_modules/\ndist/\n*.sqlite\n*.sqlite-wal\n*.sqlite-shm\n',
  );
  writeFileSync(
    path.join(dir, 'deploy/agent-process-segments.service'),
    '[Service]\nWorkingDirectory=%h/agent-process-segments\n',
  );
  const terminalUnitPath = path.join(dir, 'deploy', TERMINAL_UNIT_NAME);
  if (terminalUnit === undefined) {
    rmSync(terminalUnitPath, { force: true });
  } else {
    writeFileSync(terminalUnitPath, terminalUnit);
  }
  writeFileSync(
    path.join(dir, 'src/server/src/http/server.ts'),
    "app.get('/api/notifications/status', async () => ({ ok: true }));\n",
  );
  writeFileSync(path.join(dir, 'src/server/src/version.ts'), `export const version = '${version}';\n`);
}

function createEnv(root: string, home: string, clone: string, bin: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    NODE_PATH: path.join(repoRoot, 'node_modules'),
    FIXTURE_ROOT: root,
    FIXTURE_HOME: home,
    FIXTURE_CLONE: clone,
    FIXTURE_AUTH_TOKEN: AUTH_TOKEN,
  };
  for (const key of [
    'NODE_ENV',
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
    'XDG_RUNTIME_DIR',
    'APS_DB',
    'APS_DATA_DIR',
    'APS_CONFIG',
    'APS_PROCESS',
    'APS_ERROR_LOG',
    'APS_AUTH',
    'APS_AUTH_TOKEN',
    'SBOX_DB',
    'SBOX_DATA_DIR',
    'SBOX_CONFIG',
    'SBOX_PROCESS',
    'SBOX_ERROR_LOG',
    'SBOX_AUTH',
    'SBOX_AUTH_TOKEN',
  ]) {
    delete env[key];
  }
  return env;
}

function createFixture(options: FixtureOptions = {}): Fixture {
  const root = tmpDir('upgrade-vps');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const origin = path.join(root, 'origin.git');
  const builder = path.join(root, 'builder');
  const clone =
    options.clonePath === undefined
      ? path.join(home, 'agent-process-segments')
      : path.resolve(root, options.clonePath);

  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.dirname(clone), { recursive: true });
  writeAuthToken(home);
  execFileSync('git', ['init', '--bare', '--initial-branch=main', origin]);

  mkdirSync(builder, { recursive: true });
  writeFixtureTree(builder, 'v1', 'v1', options.terminalUnitV1);
  git(builder, ['init', '-b', 'main']);
  git(builder, ['add', '.']);
  git(builder, ['commit', '-m', 'fixture v1']);
  git(builder, ['remote', 'add', 'origin', origin]);
  const v1 = head(builder);
  git(builder, ['push', '-u', 'origin', 'main']);

  writeFixtureTree(
    builder,
    'v2',
    options.lockfileChanges === false ? 'v1' : 'v2',
    options.terminalUnitV2,
  );
  git(builder, ['add', '.']);
  git(builder, ['commit', '-m', 'fixture v2']);
  const v2 = head(builder);
  git(builder, ['push', 'origin', 'main']);

  execFileSync('git', ['clone', '--quiet', origin, clone]);
  git(clone, ['reset', '--hard', v1]);

  // Runtime trees the real clone keeps out of git; the script must back these up itself.
  mkdirSync(path.join(clone, 'src/server/dist'), { recursive: true });
  writeFileSync(path.join(clone, 'src/server/dist/app.js'), 'old server\n');
  mkdirSync(path.join(clone, 'src/web/dist'), { recursive: true });
  writeFileSync(path.join(clone, 'src/web/dist/index.html'), 'old web\n');
  mkdirSync(path.join(clone, 'node_modules'), { recursive: true });
  writeFileSync(path.join(clone, 'node_modules/marker.txt'), 'old\n');

  const db = new Database(path.join(clone, 'agent-process-segments.sqlite'));
  db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO requests (id) VALUES (?)').run('one');
  db.close();

  writeExecutable(path.join(bin, 'systemctl'), SYSTEMCTL_STUB);
  writeExecutable(path.join(bin, 'systemd-run'), SYSTEMD_RUN_STUB);
  writeExecutable(path.join(bin, 'curl'), CURL_STUB);
  writeExecutable(path.join(bin, 'npm'), NPM_STUB);
  writeExecutable(path.join(bin, 'journalctl'), JOURNALCTL_STUB);
  if (options.terminalActive === true) {
    writeFileSync(path.join(root, 'terminal-active'), '1\n');
  }

  writeFileSync(
    path.join(root, 'config.json'),
    `${JSON.stringify(
      {
        master: { enabled: true, intervalMinutes: 5 },
        path: path.join(home, 'config.json'),
      },
      null,
      2,
    )}\n`,
  );

  return { root, home, clone, v1, v2, env: createEnv(root, home, clone, bin) };
}

function runScript(fixture: Fixture, args: string[], signal?: AbortSignal, umask?: string) {
  const argv = [script, '--home', fixture.home, '--clone', fixture.clone, ...args];
  const command =
    umask === undefined
      ? argv
      : ['-c', `umask ${umask}; exec bash "$@"`, 'bash', ...argv];
  return runProcess('bash', command, { env: fixture.env, signal });
}

function latestRun(fixture: Fixture): string {
  return realpathSync(path.join(fixture.home, '.aps-cutover', 'upgrades', 'latest'));
}

function upgradeRuns(fixture: Fixture): string[] {
  const dir = path.join(fixture.home, '.aps-cutover', 'upgrades');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^\d{8}T\d{6}Z$/.test(name))
    .sort();
}

function seedUpgradeRun(
  fixture: Fixture,
  name: string,
  options: { state?: string; ageDays?: number } = {},
): string {
  const dir = path.join(fixture.home, '.aps-cutover', 'upgrades', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'upgrade.log'), 'old run\n');
  writeFileSync(path.join(dir, 'state'), `${options.state ?? 'success'}\n`);
  const seconds = Date.now() / 1000 - (options.ageDays ?? 0) * 86_400;
  utimesSync(dir, seconds, seconds);
  return dir;
}

function seedSuccessfulRuns(fixture: Fixture, count: number, ageDays = 40): string[] {
  const names = Array.from({ length: count }, (_, index) => {
    const day = String(index + 1).padStart(2, '0');
    return `202501${day}T000000Z`;
  });
  for (const name of names) seedUpgradeRun(fixture, name, { state: 'success', ageDays });
  return names;
}

function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

function stateOf(fixture: Fixture): string {
  return readFileSync(path.join(latestRun(fixture), 'state'), 'utf8').trim();
}

function calls(fixture: Fixture, file: string): string {
  const full = path.join(fixture.root, file);
  return existsSync(full) ? readFileSync(full, 'utf8') : '';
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
  return calls(fixture, 'curl.headers')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [method, callPath, snapshot] = line.split(' ');
      return { method: method ?? '', path: callPath ?? '', snapshot: snapshot || '-' };
    });
}

function headerPaths(fixture: Fixture): string[] {
  return calls(fixture, 'curl-header-paths')
    .trim()
    .split('\n')
    .filter(Boolean);
}

function expectApiCallsAuthenticated(fixture: Fixture): void {
  const rows = curlCalls(fixture);
  expect(rows.some((row) => row.path.startsWith('/api/'))).toBe(true);
  for (const row of rows) {
    const protectedPath = row.path === '/api' || row.path.startsWith('/api/');
    if (!protectedPath || row.path === '/api/auth/status') {
      expect(row.snapshot, `${row.method} ${row.path}`).toBe('-');
      continue;
    }
    expect(row.snapshot, `${row.method} ${row.path}`).not.toBe('-');
    expect(readFileSync(row.snapshot, 'utf8')).toBe(`Authorization: Bearer ${AUTH_TOKEN}\n`);
    expect(modeOf(row.snapshot)).toBe(0o600);
  }
}

function expectNoTokenInDeployArgs(fixture: Fixture): void {
  expect(calls(fixture, 'curl.argv')).not.toContain(AUTH_TOKEN);
  expect(calls(fixture, 'systemd-run.calls')).not.toContain(AUTH_TOKEN);
}

function expectHeaderFilesRemoved(fixture: Fixture): void {
  const paths = headerPaths(fixture);
  expect(paths.length).toBeGreaterThan(0);
  for (const header of paths) expect(existsSync(header), header).toBe(false);
}

function patchBody(fixture: Fixture): unknown {
  return JSON.parse(readFileSync(path.join(latestRun(fixture), 'after.json'), 'utf8'));
}

describe('deploy/upgrade-vps.sh', () => {
  it('shows usage for --help', async ({ signal }) => {
    const result = await runProcess('bash', [script, '--help'], { signal });
    expect(result.status).toBe(0);
    for (const flag of [
      '--dry-run',
      '--detach',
      '--request-id',
      '--home',
      '--clone',
      '--unit',
      '--branch',
      '--to',
      '--wait-seconds',
      '--health-timeout',
      '--allow-busy',
      '--keep-runs',
      '--keep-days',
      '--no-prune',
    ]) {
      expect(result.stdout).toContain(flag);
    }
  });

  it('authenticates every protected probe from a private header file', async ({ signal }) => {
    const fixture = createFixture();
    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    const paths = curlCalls(fixture).map((row) => row.path);
    expect(paths).toContain('/health');
    expect(paths).toContain('/api/config');
    expect(paths).toContain('/api/models');
    expect(paths).toContain('/api/notifications/status');
    expectApiCallsAuthenticated(fixture);
    expectNoTokenInDeployArgs(fixture);
    expectHeaderFilesRemoved(fixture);
    expect(output).not.toContain(AUTH_TOKEN);
    expect(readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8')).not.toContain(
      AUTH_TOKEN,
    );
  }, 30_000);

  it('forwards an environment token to a detached run in a private EnvironmentFile', async ({
    signal,
  }) => {
    const fixture = createFixture();
    rmSync(path.join(fixture.home, '.agent-process-segments', 'auth-token'), { force: true });
    fixture.env.APS_AUTH_TOKEN = AUTH_TOKEN;

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expectApiCallsAuthenticated(fixture);
    expectHeaderFilesRemoved(fixture);
    const envPath = calls(fixture, 'systemd-run-env-path').trim();
    expect(envPath).not.toBe('');
    expect(existsSync(envPath)).toBe(false);
    const copied = path.join(fixture.root, 'systemd-run-env');
    expect(readFileSync(copied, 'utf8')).toBe(`APS_AUTH_TOKEN=${AUTH_TOKEN}\n`);
    expect(modeOf(copied)).toBe(0o600);
    expect(calls(fixture, 'systemd-run.calls')).not.toContain(AUTH_TOKEN);
  }, 30_000);

  it('fails before a protected probe when auth is on and no token exists', async ({ signal }) => {
    const fixture = createFixture();
    const tokenPath = path.join(fixture.home, '.agent-process-segments', 'auth-token');
    rmSync(tokenPath, { force: true });

    const result = await runScript(fixture, ['--dry-run'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain('APS_AUTH_TOKEN');
    expect(output).toContain(tokenPath);
    expect(output).not.toContain(AUTH_TOKEN);
    expect(calls(fixture, 'curl.calls')).not.toContain('/api/config');
    expect(calls(fixture, 'curl.calls')).not.toContain('/api/models');
  });

  it('rejects a malformed token file without printing its value', async ({ signal }) => {
    const fixture = createFixture();
    const tokenPath = path.join(fixture.home, '.agent-process-segments', 'auth-token');
    writeFileSync(tokenPath, 'short-token\n', { mode: 0o600 });
    chmodSync(tokenPath, 0o600);

    const result = await runScript(fixture, ['--dry-run'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain('invalid auth token file');
    expect(output).toContain(tokenPath);
    expect(output).not.toContain('short-token');
    expect(calls(fixture, 'curl.calls')).not.toContain('/api/config');
  });

  it('fails a dry run when the brain rejects a stale token', async ({ signal }) => {
    const fixture = createFixture();
    const tokenPath = path.join(fixture.home, '.agent-process-segments', 'auth-token');
    const stale = 'stale-token-0123456789';
    writeFileSync(tokenPath, `${stale}\n`, { mode: 0o600 });
    chmodSync(tokenPath, 0o600);
    writeFileSync(path.join(fixture.root, 'reject-stale-token'), '');

    const result = await runScript(fixture, ['--dry-run'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain('401');
    expect(output).toContain('APS_AUTH_TOKEN');
    expect(output).toContain(tokenPath);
    expect(output).not.toContain(stale);
  });

  it('redacts a unit-environment token from upgrade evidence', async ({ signal }) => {
    const fixture = createFixture();
    writeFileSync(
      path.join(fixture.root, 'unit-extra-env'),
      `APS_AUTH_TOKEN=${AUTH_TOKEN}\n`,
    );

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(output).not.toContain(AUTH_TOKEN);
    for (const name of ['before.json', 'after.json']) {
      const evidence = readFileSync(path.join(latestRun(fixture), name), 'utf8');
      expect(evidence).not.toContain(AUTH_TOKEN);
      expect(evidence).toContain('APS_AUTH_TOKEN=[REDACTED]');
    }
  }, 30_000);

  it('uses the token created by the new brain after a pre-auth start', async ({ signal }) => {
    const fixture = createFixture();
    const tokenPath = path.join(fixture.home, '.agent-process-segments', 'auth-token');
    rmSync(tokenPath, { force: true });
    writeFileSync(path.join(fixture.root, 'auth-preauth'), '');
    writeFileSync(path.join(fixture.root, 'create-token-on-restart'), '');

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    const rows = curlCalls(fixture);
    expect(rows.some((row) => row.path === '/api/config' && row.snapshot === '-')).toBe(true);
    expect(rows.some((row) => row.path === '/api/config' && row.snapshot !== '-')).toBe(true);
    expectNoTokenInDeployArgs(fixture);
    expectHeaderFilesRemoved(fixture);
    expect(output).not.toContain(AUTH_TOKEN);
  }, 30_000);

  it('rejects invalid retention counts before doing any work', async ({ signal }) => {
    const fixture = createFixture();
    for (const args of [
      ['--keep-runs'],
      ['--keep-runs', '-1'],
      ['--keep-runs', 'abc'],
      ['--keep-runs', '100001'],
      ['--keep-days'],
      ['--keep-days', '-1'],
      ['--keep-days', 'abc'],
      ['--keep-days', '100001'],
    ]) {
      const result = await runScript(fixture, args, signal);
      expect(result.status).toBe(2);
      expect(`${result.stdout}${result.stderr}`).toMatch(
        /needs a value|needs a non-negative integer|must be at most 100000/,
      );
    }
    expect(calls(fixture, 'npm.calls')).toBe('');
    expect(calls(fixture, 'restarts')).toBe('');
  });

  it('previews upgrade-run retention during a dry run without changing runs', async ({ signal }) => {
    const fixture = createFixture();
    const seeded = seedSuccessfulRuns(fixture, 4);
    const oldest = seeded[0];
    if (oldest === undefined) throw new Error('expected a seeded run');
    const before = upgradeRuns(fixture);

    const result = await runScript(fixture, [
      '--dry-run',
      '--keep-runs',
      '1',
      '--keep-days',
      '0',
    ], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output).toContain('plan: would prune upgrade runs (--keep-runs 1 --keep-days 0)');
    expect(output).toContain(oldest);
    expect(output).toContain('(dry run: nothing removed)');
    expect(upgradeRuns(fixture)).toEqual(before);
    expect(head(fixture.clone)).toBe(fixture.v1);
    expect(calls(fixture, 'npm.calls')).toBe('');
    expect(calls(fixture, 'restarts')).toBe('');
  }, 30_000);

  it('forwards custom retention settings and prunes old runs after success', async ({ signal }) => {
    const fixture = createFixture();
    const seeded = seedSuccessfulRuns(fixture, 7);

    const result = await runScript(fixture, [
      '--detach',
      '--health-timeout',
      '10',
      '--keep-runs',
      '3',
      '--keep-days',
      '0',
    ], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(calls(fixture, 'systemd-run.calls')).toContain('--keep-runs 3 --keep-days 0');
    expect(readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8')).toContain(
      'prune success (--keep-runs 3 --keep-days 0)',
    );
    const current = path.basename(latestRun(fixture));
    expect(upgradeRuns(fixture)).toEqual([...seeded.slice(5), current].sort());
    expect(output).toContain('pruned');
  }, 30_000);

  it('keeps runs modified inside the keep-days window', async ({ signal }) => {
    const fixture = createFixture();
    const recent = seedSuccessfulRuns(fixture, 2, 2);
    const old = Array.from({ length: 3 }, (_, index) => {
      const name = `2024010${index + 1}T000000Z`;
      seedUpgradeRun(fixture, name, { state: 'success', ageDays: 40 });
      return name;
    });

    const result = await runScript(fixture, [
      '--detach',
      '--health-timeout',
      '10',
      '--keep-runs',
      '0',
      '--keep-days',
      '30',
    ], signal);

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    const current = path.basename(latestRun(fixture));
    expect(upgradeRuns(fixture)).toEqual([...recent, current].sort());
    for (const name of old) expect(existsSync(path.join(fixture.home, '.aps-cutover', 'upgrades', name))).toBe(false);
  }, 30_000);

  it('prunes old runs after a failed upgrade', async ({ signal }) => {
    const fixture = createFixture();
    const seeded = seedSuccessfulRuns(fixture, 7);
    writeFileSync(path.join(fixture.root, 'fail-build'), '1\n');

    await runScript(fixture, [
      '--detach',
      '--health-timeout',
      '10',
      '--keep-runs',
      '1',
      '--keep-days',
      '0',
    ], signal);

    expect(stateOf(fixture)).toBe('failed');
    const newest = seeded.at(-1);
    if (newest === undefined) throw new Error('expected seeded runs');
    const current = path.basename(latestRun(fixture));
    expect(upgradeRuns(fixture)).toEqual([newest, current].sort());
    const log = readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8');
    expect(log.match(/prune failed \(/g)).toHaveLength(1);
  }, 30_000);

  it('prunes old runs after a rollback', async ({ signal }) => {
    const fixture = createFixture();
    const seeded = seedSuccessfulRuns(fixture, 7);
    writeFileSync(path.join(fixture.root, 'fail-health-once'), '1\n');

    await runScript(fixture, [
      '--detach',
      '--health-timeout',
      '3',
      '--keep-runs',
      '1',
      '--keep-days',
      '0',
    ], signal);

    expect(stateOf(fixture)).toBe('rolled_back');
    const newest = seeded.at(-1);
    if (newest === undefined) throw new Error('expected seeded runs');
    const current = path.basename(latestRun(fixture));
    expect(upgradeRuns(fixture)).toEqual([newest, current].sort());
  }, 30_000);

  it('skips pruning with --no-prune', async ({ signal }) => {
    const fixture = createFixture();
    const seeded = seedSuccessfulRuns(fixture, 7);

    const result = await runScript(fixture, [
      '--detach',
      '--health-timeout',
      '10',
      '--keep-runs',
      '0',
      '--keep-days',
      '0',
      '--no-prune',
    ], signal);

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    for (const name of seeded) {
      expect(existsSync(path.join(fixture.home, '.aps-cutover', 'upgrades', name))).toBe(true);
    }
    expect(readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8')).toContain(
      'pruning skipped (--no-prune)',
    );
  }, 30_000);

  it('prunes old runs when a detached preflight refuses', async ({ signal }) => {
    const fixture = createFixture();
    const seeded = seedSuccessfulRuns(fixture, 7);
    writeFileSync(path.join(fixture.root, 'refuse-detached-preflight'), '1\n');

    const result = await runScript(fixture, [
      '--detach',
      '--health-timeout',
      '10',
      '--keep-runs',
      '1',
      '--keep-days',
      '0',
    ], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(1);
    expect(output).toContain('the detached upgrade did not complete');
    expect(stateOf(fixture)).toBe('failed');
    const newest = seeded.at(-1);
    if (newest === undefined) throw new Error('expected seeded runs');
    const current = path.basename(latestRun(fixture));
    expect(upgradeRuns(fixture)).toEqual([newest, current].sort());
    const log = readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8');
    expect(log).toContain('REFUSED: clone has uncommitted changes');
    expect(log.match(/prune failed \(/g)).toHaveLength(1);
    expect(modeOf(latestRun(fixture))).toBe(0o700);
  }, 30_000);

  it('keeps every run when a refused detached preflight opts out of pruning', async ({ signal }) => {
    const fixture = createFixture();
    const seeded = seedSuccessfulRuns(fixture, 7);
    writeFileSync(path.join(fixture.root, 'refuse-detached-preflight'), '1\n');

    const result = await runScript(fixture, [
      '--detach',
      '--health-timeout',
      '10',
      '--keep-runs',
      '1',
      '--keep-days',
      '0',
      '--no-prune',
    ], signal);

    expect(result.status).toBe(1);
    expect(stateOf(fixture)).toBe('failed');
    const current = path.basename(latestRun(fixture));
    expect(upgradeRuns(fixture)).toEqual([...seeded, current].sort());
    expect(readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8')).toContain(
      'pruning skipped (--no-prune)',
    );
  }, 30_000);

  it('warns instead of failing when the pruner breaks on a refusal', async ({ signal }) => {
    const fixture = createFixture();
    const seeded = seedSuccessfulRuns(fixture, 7);
    writeFileSync(path.join(fixture.root, 'refuse-detached-preflight'), '1\n');
    writeFileSync(path.join(fixture.root, 'break-detached-pruner'), '1\n');

    const result = await runScript(fixture, [
      '--detach',
      '--health-timeout',
      '10',
      '--keep-runs',
      '1',
      '--keep-days',
      '0',
    ], signal);

    expect(result.status).toBe(1);
    expect(stateOf(fixture)).toBe('failed');
    const current = path.basename(latestRun(fixture));
    expect(upgradeRuns(fixture)).toEqual([...seeded, current].sort());
    const log = readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8');
    expect(log.match(/prune failed \(/g)).toHaveLength(1);
    expect(log).toContain('(exit 1); older run directories may remain');
    expect(log).not.toContain('upgrade pruner not found');
  }, 30_000);

  it('prunes old runs when the detached upgrade cannot start', async ({ signal }) => {
    const fixture = createFixture();
    const seeded = seedSuccessfulRuns(fixture, 7);
    writeFileSync(path.join(fixture.root, 'fail-detached-launch'), '1\n');

    const result = await runScript(fixture, ['--detach', '--keep-runs', '1', '--keep-days', '0'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(1);
    expect(output).toContain('the detached upgrade did not complete');
    expect(stateOf(fixture)).toBe('failed');
    const newest = seeded.at(-1);
    if (newest === undefined) throw new Error('expected seeded runs');
    const current = path.basename(latestRun(fixture));
    expect(upgradeRuns(fixture)).toEqual([newest, current].sort());
    const log = readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8');
    expect(log.match(/prune failed \(/g)).toHaveLength(1);
  }, 30_000);

  it('fails closed when the pruning helper is missing', async ({ signal }) => {
    const fixture = createFixture();
    const checkout = path.join(fixture.root, 'script-checkout');
    mkdirSync(path.join(checkout, 'deploy'), { recursive: true });
    copyFileSync(script, path.join(checkout, 'deploy', 'upgrade-vps.sh'));
    const copiedScript = path.join(checkout, 'deploy', 'upgrade-vps.sh');

    const result = await runProcess(
      'bash',
      [copiedScript, '--home', fixture.home, '--clone', fixture.clone, '--dry-run'],
      { env: fixture.env, signal },
    );
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(2);
    expect(output).toContain('upgrade pruner not found');
    expect(output).toContain('--no-prune');

    const noPrune = await runProcess(
      'bash',
      [copiedScript, '--home', fixture.home, '--clone', fixture.clone, '--dry-run', '--no-prune'],
      { env: fixture.env, signal },
    );
    expect(noPrune.status).toBe(0);
    expect(`${noPrune.stdout}${noPrune.stderr}`).toContain(
      'plan: would skip pruning upgrade runs (--no-prune)',
    );
  });

  it('prints the plan and changes nothing on --dry-run', async ({ signal }) => {
    const fixture = createFixture();
    const before = head(fixture.clone);

    const result = await runScript(fixture, ['--dry-run'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output).toContain('plan: old HEAD');
    expect(output).toContain('would run npm ci --include=dev');
    expect(output).toContain('would pause master.enabled=true');
    expect(output).toContain('dry run complete; nothing was changed');
    expect(output).not.toContain(`WARNING: ${path.join(fixture.home, '.aps-cutover')}`);
    expect(head(fixture.clone)).toBe(before);
    expect(calls(fixture, 'npm.calls')).toBe('');
    expect(calls(fixture, 'restarts')).toBe('');
    expect(existsSync(path.join(fixture.home, '.aps-cutover', 'upgrades'))).toBe(false);
  }, 30_000);

  it('plans a missing terminal unit without writing it on --dry-run', async ({ signal }) => {
    const fixture = createFixture({ terminalUnitV2: terminalUnitText('v2') });

    const result = await runScript(fixture, ['--dry-run'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output).toContain(
      'plan: terminal unit agent-process-segments-terminal.service: install and enable (missing)',
    );
    expect(existsSync(installedTerminalUnit(fixture))).toBe(false);
    const systemctl = calls(fixture, 'systemctl.calls');
    expect(systemctl).not.toContain('daemon-reload');
    expect(systemctl).not.toContain('enable');
    expect(calls(fixture, 'restarts')).toBe('');
  }, 30_000);

  it('installs and starts a missing terminal unit during an upgrade', async ({ signal }) => {
    const fixture = createFixture({ terminalUnitV2: terminalUnitText('v2') });

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(readFileSync(installedTerminalUnit(fixture), 'utf8')).toBe(terminalUnitText('v2'));
    expect(readFileSync(path.join(fixture.root, 'terminal-active'), 'utf8')).toBe('');
    expect(output).toContain('terminal unit installed:');
    expect(output).toContain(
      'terminal unit agent-process-segments-terminal.service enabled and started',
    );
    expect(calls(fixture, 'systemctl.calls')).toContain('daemon-reload');
    expect(calls(fixture, 'systemctl.calls')).toContain(
      '--user enable --now agent-process-segments-terminal',
    );
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
    expect(terminalCalls(fixture).some((line) => line.includes('stop'))).toBe(false);
    expect(calls(fixture, 'restarts').trim()).toBe('1');
  }, 30_000);

  it('installs a terminal unit and managed drop-in for a custom clone', async ({ signal }) => {
    const fixture = createFixture({
      clonePath: path.join('srv', 'agent-process-segments'),
      terminalUnitV2: terminalUnitText('v2'),
    });
    const dropin = installedTerminalDropin(fixture);
    const expectedDropin = terminalDropinText(fixture);

    const dry = await runScript(fixture, ['--dry-run'], signal);
    const dryOutput = `${dry.stdout}${dry.stderr}`;

    expect(dry.status).toBe(0);
    expect(dryOutput).toContain(`plan: terminal drop-in ${dropin}: create`);
    expect(dryOutput).toContain(`WorkingDirectory=${fixture.clone}`);
    expect(dryOutput).toContain(
      `APS_DATA_DIR=${path.join(fixture.home, '.agent-process-segments')}`,
    );
    expect(existsSync(installedTerminalUnit(fixture))).toBe(false);
    expect(existsSync(dropin)).toBe(false);
    expect(calls(fixture, 'systemctl.calls')).not.toContain('daemon-reload');

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(readFileSync(installedTerminalUnit(fixture), 'utf8')).toBe(terminalUnitText('v2'));
    expect(readFileSync(dropin, 'utf8')).toBe(expectedDropin);
    if (process.platform !== 'win32') expect(modeOf(dropin)).toBe(0o644);
    expect(output).toContain('terminal drop-in installed:');
    expect(output).toContain(
      'terminal unit agent-process-segments-terminal.service enabled and started',
    );
    expect(calls(fixture, 'systemctl.calls')).toContain('daemon-reload');
    expect(calls(fixture, 'systemctl.calls')).toContain(
      '--user enable --now agent-process-segments-terminal',
    );
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
    expect(terminalCalls(fixture).some((line) => line.includes('stop'))).toBe(false);
    expect(existsSync(path.join(fixture.root, 'terminal-active'))).toBe(true);
  }, 30_000);

  it('leaves an identical terminal unit and active daemon alone', async ({ signal }) => {
    const fixture = createFixture({
      terminalUnitV1: terminalUnitText('same'),
      terminalUnitV2: terminalUnitText('same'),
      terminalActive: true,
    });
    writeInstalledTerminalUnit(fixture, terminalUnitText('same'));

    const dry = await runScript(fixture, ['--dry-run'], signal);
    expect(`${dry.stdout}${dry.stderr}`).toContain(
      'plan: terminal unit agent-process-segments-terminal.service: already current; leave the active daemon running',
    );

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(output).toContain(
      'terminal unit agent-process-segments-terminal.service already current; leaving the active daemon running',
    );
    expect(calls(fixture, 'systemctl.calls')).not.toContain('daemon-reload');
    expect(calls(fixture, 'systemctl.calls')).not.toContain('enable');
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
    expect(terminalCalls(fixture).some((line) => line.includes('stop'))).toBe(false);
  }, 30_000);

  it('replaces a changed terminal unit without restarting an active daemon', async ({ signal }) => {
    const fixture = createFixture({
      terminalUnitV1: terminalUnitText('v1'),
      terminalUnitV2: terminalUnitText('v2'),
      terminalActive: true,
    });
    writeInstalledTerminalUnit(fixture, terminalUnitText('v1'));

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(readFileSync(installedTerminalUnit(fixture), 'utf8')).toBe(terminalUnitText('v2'));
    expect(output).toContain(
      'the active daemon was left running and uses the previous unit and drop-in until its next start',
    );
    expect(calls(fixture, 'systemctl.calls')).toContain('daemon-reload');
    expect(calls(fixture, 'systemctl.calls')).toContain(
      '--user enable --now agent-process-segments-terminal',
    );
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
    expect(terminalCalls(fixture).some((line) => line.includes('stop'))).toBe(false);
    expect(existsSync(path.join(fixture.root, 'terminal-active'))).toBe(true);
  }, 30_000);

  it('updates a changed terminal drop-in without restarting an active daemon', async ({ signal }) => {
    const fixture = createFixture({
      terminalUnitV1: terminalUnitText('same'),
      terminalUnitV2: terminalUnitText('same'),
      terminalActive: true,
    });
    const dataDir = path.join(fixture.root, 'custom-data');
    writeFileSync(path.join(fixture.root, 'unit-extra-env'), `APS_DATA_DIR=${dataDir}\n`);
    writeAuthToken(fixture.home, dataDir);
    writeInstalledTerminalUnit(fixture, terminalUnitText('same'));
    writeInstalledTerminalDropin(fixture, '[Service]\nWorkingDirectory=/stale\n');
    const dropin = installedTerminalDropin(fixture);
    const expectedDropin = terminalDropinText(fixture, { dataDir });

    const dry = await runScript(fixture, ['--dry-run'], signal);
    expect(`${dry.stdout}${dry.stderr}`).toContain(
      `plan: terminal drop-in ${dropin}: update`,
    );

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(readFileSync(dropin, 'utf8')).toBe(expectedDropin);
    expect(output).toContain('terminal unit agent-process-segments-terminal.service already current');
    expect(output).toContain('terminal drop-in installed:');
    expect(output).toContain(
      'the active daemon was left running and uses the previous unit and drop-in until its next start',
    );
    expect(calls(fixture, 'systemctl.calls')).toContain('daemon-reload');
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
    expect(terminalCalls(fixture).some((line) => line.includes('stop'))).toBe(false);
    expect(existsSync(path.join(fixture.root, 'terminal-active'))).toBe(true);
  }, 30_000);

  it('starts a changed terminal unit when the daemon was inactive', async ({ signal }) => {
    const fixture = createFixture({
      terminalUnitV1: terminalUnitText('v1'),
      terminalUnitV2: terminalUnitText('v2'),
    });
    writeInstalledTerminalUnit(fixture, terminalUnitText('v1'));

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(readFileSync(installedTerminalUnit(fixture), 'utf8')).toBe(terminalUnitText('v2'));
    expect(output).toContain(
      'terminal unit agent-process-segments-terminal.service enabled and started',
    );
    expect(existsSync(path.join(fixture.root, 'terminal-active'))).toBe(true);
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
  }, 30_000);

  it('warns and keeps upgrading when the terminal unit cannot be enabled', async ({ signal }) => {
    const fixture = createFixture({ terminalUnitV2: terminalUnitText('v2') });
    writeFileSync(path.join(fixture.root, 'fail-terminal-install'), '1\n');

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(output).toContain(
      'WARNING: systemctl --user enable --now agent-process-segments-terminal failed',
    );
    expect(output).toContain('install the terminal unit manually');
    expect(existsSync(installedTerminalUnit(fixture))).toBe(true);
    expect(existsSync(path.join(fixture.root, 'terminal-active'))).toBe(false);
  }, 30_000);

  it('restores a changed terminal unit and drop-in on rollback without touching an active daemon', async ({ signal }) => {
    const fixture = createFixture({
      terminalUnitV1: terminalUnitText('v1'),
      terminalUnitV2: terminalUnitText('v2'),
      terminalActive: true,
    });
    const dataDir = path.join(fixture.root, 'custom-data');
    const oldDropin = '[Service]\nWorkingDirectory=/stale\n';
    writeFileSync(path.join(fixture.root, 'unit-extra-env'), `APS_DATA_DIR=${dataDir}\n`);
    writeAuthToken(fixture.home, dataDir);
    writeInstalledTerminalUnit(fixture, terminalUnitText('v1'));
    writeInstalledTerminalDropin(fixture, oldDropin);
    writeFileSync(path.join(fixture.root, 'fail-health-once'), '1\n');

    const result = await runScript(fixture, ['--detach', '--health-timeout', '3'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(stateOf(fixture)).toBe('rolled_back');
    expect(output).toContain('restored the previous agent-process-segments-terminal.service');
    expect(output).toContain('restored the previous terminal drop-in');
    expect(readFileSync(installedTerminalUnit(fixture), 'utf8')).toBe(terminalUnitText('v1'));
    expect(readFileSync(installedTerminalDropin(fixture), 'utf8')).toBe(oldDropin);
    expect(terminalCalls(fixture).some((line) => line.includes('stop'))).toBe(false);
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
    expect(existsSync(path.join(fixture.root, 'terminal-active'))).toBe(true);
  }, 30_000);

  it('restores a changed terminal drop-in when the unit is already current', async ({ signal }) => {
    const fixture = createFixture({
      terminalUnitV1: terminalUnitText('same'),
      terminalUnitV2: terminalUnitText('same'),
      terminalActive: true,
    });
    const dataDir = path.join(fixture.root, 'custom-data');
    const oldDropin = '[Service]\nWorkingDirectory=/stale\n';
    writeFileSync(path.join(fixture.root, 'unit-extra-env'), `APS_DATA_DIR=${dataDir}\n`);
    writeAuthToken(fixture.home, dataDir);
    writeInstalledTerminalUnit(fixture, terminalUnitText('same'));
    writeInstalledTerminalDropin(fixture, oldDropin);
    writeFileSync(path.join(fixture.root, 'fail-health-once'), '1\n');

    const result = await runScript(fixture, ['--detach', '--health-timeout', '3'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(stateOf(fixture)).toBe('rolled_back');
    expect(output).toContain('restored the previous terminal drop-in');
    expect(readFileSync(installedTerminalUnit(fixture), 'utf8')).toBe(terminalUnitText('same'));
    expect(readFileSync(installedTerminalDropin(fixture), 'utf8')).toBe(oldDropin);
    expect(terminalCalls(fixture).some((line) => line.includes('stop'))).toBe(false);
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
    expect(existsSync(path.join(fixture.root, 'terminal-active'))).toBe(true);
  }, 30_000);

  it('removes a terminal unit and drop-in this run installed when it rolls back', async ({ signal }) => {
    const fixture = createFixture({ terminalUnitV2: terminalUnitText('v2') });
    const dataDir = path.join(fixture.root, 'custom-data');
    writeFileSync(path.join(fixture.root, 'unit-extra-env'), `APS_DATA_DIR=${dataDir}\n`);
    writeAuthToken(fixture.home, dataDir);
    writeFileSync(path.join(fixture.root, 'fail-health-once'), '1\n');

    const result = await runScript(fixture, ['--detach', '--health-timeout', '3'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(stateOf(fixture)).toBe('rolled_back');
    expect(output).toContain(
      'stopped agent-process-segments-terminal.service (started by this upgrade)',
    );
    expect(output).toContain(
      'removed agent-process-segments-terminal.service because this upgrade installed it',
    );
    expect(output).toContain('removed the terminal drop-in because this upgrade installed it');
    expect(existsSync(installedTerminalUnit(fixture))).toBe(false);
    expect(existsSync(installedTerminalDropin(fixture))).toBe(false);
    expect(existsSync(path.join(fixture.root, 'terminal-active'))).toBe(false);
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
  }, 30_000);

  it('reconciles a missing terminal unit when the clone is already up to date', async ({ signal }) => {
    const fixture = createFixture({
      terminalUnitV1: terminalUnitText('v1'),
      terminalUnitV2: terminalUnitText('v2'),
    });
    git(fixture.clone, ['reset', '--hard', fixture.v2]);

    const dry = await runScript(fixture, ['--dry-run'], signal);
    expect(`${dry.stdout}${dry.stderr}`).toContain(
      'plan: terminal unit agent-process-segments-terminal.service: install and enable (missing)',
    );
    expect(existsSync(installedTerminalUnit(fixture))).toBe(false);

    const result = await runScript(fixture, [], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output).toContain('already up to date');
    expect(readFileSync(installedTerminalUnit(fixture), 'utf8')).toBe(terminalUnitText('v2'));
    expect(calls(fixture, 'restarts')).toBe('');
    expect(existsSync(path.join(fixture.home, '.aps-cutover', 'upgrades'))).toBe(false);
  }, 30_000);

  it('skips the terminal unit when the brain opts out of the daemon', async ({ signal }) => {
    const fixture = createFixture({ terminalUnitV2: terminalUnitText('v2') });
    writeFileSync(path.join(fixture.root, 'unit-extra-env'), 'APS_TERMINAL_DAEMON=0\n');

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(output).toContain(
      'terminal unit agent-process-segments-terminal.service skipped (the brain sets APS_TERMINAL_DAEMON=0)',
    );
    expect(existsSync(installedTerminalUnit(fixture))).toBe(false);
    expect(calls(fixture, 'systemctl.calls')).not.toContain('daemon-reload');
    expect(calls(fixture, 'systemctl.calls')).not.toContain('enable');
  }, 30_000);

  it('installs a terminal unit and drop-in when the brain uses custom paths', async ({ signal }) => {
    const fixture = createFixture({ terminalUnitV2: terminalUnitText('v2') });
    const dataDir = path.join(fixture.root, 'custom-data');
    const cwd = path.join(fixture.root, 'custom-cwd');
    const socket = path.join(fixture.root, 'custom-terminal.sock');
    writeFileSync(
      path.join(fixture.root, 'unit-extra-env'),
      `APS_DATA_DIR=${dataDir}\nAPS_TERMINAL_CWD=${cwd}\nAPS_TERMINAL_SOCKET=${socket}\n`,
    );
    writeAuthToken(fixture.home, dataDir);
    const dropin = installedTerminalDropin(fixture);
    const expectedDropin = terminalDropinText(fixture, { dataDir, cwd, socket });

    const dry = await runScript(fixture, ['--dry-run'], signal);
    const dryOutput = `${dry.stdout}${dry.stderr}`;

    expect(dry.status).toBe(0);
    expect(dryOutput).toContain(`plan: terminal drop-in ${dropin}: create`);
    expect(dryOutput).toContain(`APS_TERMINAL_CWD=${cwd}`);
    expect(dryOutput).toContain(`APS_TERMINAL_SOCKET=${socket}`);
    expect(existsSync(dropin)).toBe(false);

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(readFileSync(dropin, 'utf8')).toBe(expectedDropin);
    expect(output).toContain('terminal drop-in installed:');
  }, 30_000);

  it('removes a stale managed drop-in when the layout is back to defaults', async ({ signal }) => {
    const fixture = createFixture({
      terminalUnitV1: terminalUnitText('same'),
      terminalUnitV2: terminalUnitText('same'),
      terminalActive: true,
    });
    writeInstalledTerminalUnit(fixture, terminalUnitText('same'));
    writeInstalledTerminalDropin(fixture, '[Service]\nWorkingDirectory=/stale\n');
    const dropin = installedTerminalDropin(fixture);

    const dry = await runScript(fixture, ['--dry-run'], signal);
    expect(`${dry.stdout}${dry.stderr}`).toContain(
      `plan: terminal drop-in ${dropin}: remove`,
    );
    expect(existsSync(dropin)).toBe(true);

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(output).toContain('terminal drop-in removed:');
    expect(existsSync(dropin)).toBe(false);
    expect(calls(fixture, 'systemctl.calls')).toContain('daemon-reload');
    expect(terminalCalls(fixture).some((line) => line.includes('restart'))).toBe(false);
    expect(terminalCalls(fixture).some((line) => line.includes('stop'))).toBe(false);
    expect(existsSync(path.join(fixture.root, 'terminal-active'))).toBe(true);
  }, 30_000);

  it('refuses a clone that is not a fast-forward', async ({ signal }) => {
    const fixture = createFixture();
    git(fixture.clone, ['commit', '--allow-empty', '-m', 'local work']);
    const before = head(fixture.clone);

    const result = await runScript(fixture, ['--dry-run'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain('not a fast-forward');
    expect(head(fixture.clone)).toBe(before);
    expect(calls(fixture, 'npm.calls')).toBe('');
    expect(calls(fixture, 'restarts')).toBe('');
  }, 30_000);

  it('refuses a dirty worktree', async ({ signal }) => {
    const fixture = createFixture();
    writeFileSync(path.join(fixture.clone, 'scratch.txt'), 'dirty\n');

    const result = await runScript(fixture, ['--dry-run'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toContain('uncommitted changes');
    expect(calls(fixture, 'npm.calls')).toBe('');
    expect(calls(fixture, 'restarts')).toBe('');
    expect(existsSync(path.join(fixture.home, '.aps-cutover', 'upgrades'))).toBe(false);
  }, 30_000);

  it('refuses a live run without --detach or --dry-run', async ({ signal }) => {
    const fixture = createFixture();

    const result = await runScript(fixture, [], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(2);
    expect(output).toContain('Refusing to restart agent-process-segments');
    expect(calls(fixture, 'restarts')).toBe('');
    expect(head(fixture.clone)).toBe(fixture.v1);
  }, 30_000);

  it('fast-forwards, installs, builds, restarts, and verifies', async ({ signal }) => {
    const fixture = createFixture();

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(head(fixture.clone)).toBe(fixture.v2);
    expect(output).toContain('new-code probe passed');

    const npm = calls(fixture, 'npm.calls').trim().split('\n');
    expect(npm[0]).toContain('ci --include=dev');
    expect(npm[0]).toContain('NODE_ENV=unset');
    expect(npm[1]).toContain('run build');

    expect(calls(fixture, 'systemd-run.calls')).toContain('--run --run-dir');
    expect(calls(fixture, 'systemd-run.calls')).toContain('--setenv=HOME=');
    expect(calls(fixture, 'restarts').trim()).toBe('1');

    const patches = calls(fixture, 'config.patches').trim().split('\n');
    expect(patches[0]).toBe('{"master":{"enabled":false}}');
    expect(patches[patches.length - 1]).toBe('{"master":{"enabled":true}}');

    const run = latestRun(fixture);
    for (const file of [
      'upgrade.log',
      'before.json',
      'after.json',
      'config-before.json',
      'config-after.json',
      'db-before.json',
      'db-backup.sqlite',
      'dist-backup/server',
      'dist-backup/web',
    ]) {
      expect(existsSync(path.join(run, file)), file).toBe(true);
    }
    expect(existsSync(path.join(run, 'node_modules.bak'))).toBe(false);

    if (process.platform !== 'win32') {
      expect(modeOf(run)).toBe(0o700);
      expect(modeOf(path.join(run, 'db-backup.sqlite'))).toBe(0o600);
    }
    const snapshot = new Database(path.join(run, 'db-backup.sqlite'), {
      readonly: true,
      fileMustExist: true,
    });
    const snapshotCount = snapshot.prepare('SELECT count(*) AS count FROM requests').get() as {
      count: number;
    };
    expect(snapshotCount.count).toBe(1);
    snapshot.close();

    const after = patchBody(fixture) as {
      head: string;
      http: { notificationsStatus: string };
      dbIntegrity: string;
    };
    expect(after.head).toBe(fixture.v2);
    expect(after.http.notificationsStatus).toBe('200');
    expect(after.dbIntegrity).toBe('ok');
    expect(readFileSync(path.join(fixture.clone, 'node_modules/marker.txt'), 'utf8').trim()).toBe(
      'new',
    );
  }, 30_000);

  it('reuses node_modules when the lockfile did not change', async ({ signal }) => {
    const fixture = createFixture({ lockfileChanges: false });

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);

    expect(result.status).toBe(0);
    expect(stateOf(fixture)).toBe('success');
    expect(head(fixture.clone)).toBe(fixture.v2);
    const npm = calls(fixture, 'npm.calls').trim().split('\n');
    expect(npm).toHaveLength(1);
    expect(npm[0]).toContain('run build');
    expect(npm[0]).not.toContain('ci');
    expect(calls(fixture, 'restarts').trim()).toBe('1');
  }, 30_000);

  it('exits 0 without changes when the clone is already up to date', async ({ signal }) => {
    const fixture = createFixture();
    git(fixture.clone, ['reset', '--hard', fixture.v2]);

    const result = await runScript(fixture, [], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output).toContain('already up to date');
    expect(calls(fixture, 'npm.calls')).toBe('');
    expect(calls(fixture, 'restarts')).toBe('');
    expect(existsSync(path.join(fixture.home, '.aps-cutover', 'upgrades'))).toBe(false);
  }, 30_000);

  it('rolls back in place when the build fails, without restarting', async ({ signal }) => {
    const fixture = createFixture();
    writeFileSync(path.join(fixture.root, 'fail-build'), '1\n');

    const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
    const output = `${result.stdout}${result.stderr}`;
    const log = readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8');

    expect(result.status).not.toBe(0);
    expect(stateOf(fixture)).toBe('failed');
    // The ERR trap is inherited by the redirected build subshell; only the
    // top-level shell may report and roll back.
    expect(log.match(/failed at line/g) ?? []).toHaveLength(1);
    expect(occurrences(log, 'rolling back')).toBe(1);
    expect(occurrences(log, 'before restarting anything')).toBe(1);
    expect(occurrences(log, 'backups kept in')).toBe(1);
    expect(output).toContain('before restarting anything');
    expect(head(fixture.clone)).toBe(fixture.v1);
    expect(readFileSync(path.join(fixture.clone, 'node_modules/marker.txt'), 'utf8').trim()).toBe(
      'old',
    );
    expect(readFileSync(path.join(fixture.clone, 'src/server/dist/app.js'), 'utf8').trim()).toBe(
      'old server',
    );
    expect(calls(fixture, 'restarts')).toBe('');
    expect(calls(fixture, 'config.patches').trim().split('\n')).toEqual([
      '{"master":{"enabled":false}}',
      '{"master":{"enabled":true}}',
    ]);
  }, 30_000);

  it('restarts the old build and marks rolled_back when the new build is unhealthy', async ({ signal }) => {
    const fixture = createFixture();
    writeFileSync(path.join(fixture.root, 'fail-health-once'), '1\n');

    const result = await runScript(fixture, ['--detach', '--health-timeout', '3'], signal);
    const output = `${result.stdout}${result.stderr}`;

    expect(stateOf(fixture)).toBe('rolled_back');
    expect(output).toContain('rolled back');
    expect(calls(fixture, 'restarts').trim()).toBe('2');
    expect(head(fixture.clone)).toBe(fixture.v1);

    const run = latestRun(fixture);
    expect(existsSync(path.join(run, 'db-backup.sqlite'))).toBe(true);
    expect(existsSync(path.join(run, 'dist-backup/server'))).toBe(true);
    expect(existsSync(path.join(run, 'node_modules.bak'))).toBe(true);
    expect(output).toContain('database snapshot:');
    if (process.platform !== 'win32') {
      expect(modeOf(run)).toBe(0o700);
      expect(modeOf(path.join(run, 'db-backup.sqlite'))).toBe(0o600);
    }
    const patches = calls(fixture, 'config.patches').trim().split('\n');
    expect(patches[patches.length - 1]).toBe('{"master":{"enabled":true}}');
    expectApiCallsAuthenticated(fixture);
    expectNoTokenInDeployArgs(fixture);
    expectHeaderFilesRemoved(fixture);
  }, 30_000);

  it.skipIf(process.platform === 'win32')(
    'keeps the run directory and snapshot owner-only under a permissive umask',
    async ({ signal }) => {
      const fixture = createFixture();

      const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal, '000');

      expect(result.status).toBe(0);
      expect(stateOf(fixture)).toBe('success');
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      const run = latestRun(fixture);
      expect(modeOf(cutoverRoot)).toBe(0o700);
      expect(modeOf(path.join(cutoverRoot, 'upgrades'))).toBe(0o700);
      expect(modeOf(run)).toBe(0o700);
      expect(modeOf(path.join(run, 'db-backup.sqlite'))).toBe(0o600);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'leaves a pre-existing cutover root at its mode',
    async ({ signal }) => {
      const fixture = createFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      const upgrades = path.join(cutoverRoot, 'upgrades');
      mkdirSync(upgrades, { recursive: true });
      chmodSync(cutoverRoot, 0o755);
      chmodSync(upgrades, 0o755);

      const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);

      expect(result.status).toBe(0);
      expect(stateOf(fixture)).toBe('success');
      expect(modeOf(cutoverRoot)).toBe(0o755);
      expect(modeOf(upgrades)).toBe(0o755);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'warns about a permissive cutover root without changing it',
    async ({ signal }) => {
      const fixture = createFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      mkdirSync(cutoverRoot, { recursive: true });
      chmodSync(cutoverRoot, 0o755);

      const result = await runScript(fixture, ['--detach', '--health-timeout', '10'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(stateOf(fixture)).toBe('success');
      expect(modeOf(cutoverRoot)).toBe(0o755);
      expect(output).toContain(`${cutoverRoot} is mode 755, expected 700`);
      expect(output).toContain('npm run repair:runs -- --apply');
      expect(output).toContain('npm run repair:upgrades -- --apply');
      const log = readFileSync(path.join(latestRun(fixture), 'upgrade.log'), 'utf8');
      expect(log).toContain(`${cutoverRoot} is mode 755, expected 700`);
      expect(log).toContain('npm run repair:runs -- --apply');
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'warns about a permissive cutover root during a dry run without changing it',
    async ({ signal }) => {
      const fixture = createFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      mkdirSync(cutoverRoot, { recursive: true });
      chmodSync(cutoverRoot, 0o755);

      const result = await runScript(fixture, ['--dry-run', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain(`${cutoverRoot} is mode 755, expected 700`);
      expect(modeOf(cutoverRoot)).toBe(0o755);
      expect(existsSync(path.join(cutoverRoot, 'upgrades'))).toBe(false);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'does not warn when the cutover root is already owner-only',
    async ({ signal }) => {
      const fixture = createFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      mkdirSync(cutoverRoot, { recursive: true });
      chmodSync(cutoverRoot, 0o700);

      const result = await runScript(fixture, ['--dry-run', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).not.toContain(`WARNING: ${cutoverRoot}`);
      expect(modeOf(cutoverRoot)).toBe(0o700);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'reports a symlinked cutover root without following it',
    async ({ signal }) => {
      const fixture = createFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      const target = path.join(fixture.root, 'relocated-cutover');
      mkdirSync(target, { recursive: true });
      chmodSync(target, 0o755);
      symlinkSync(target, cutoverRoot);
      const run = path.join(fixture.root, 'external-run');

      const result = await runScript(fixture, ['--run', '--run-dir', run, '--health-timeout', '10', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(readFileSync(path.join(run, 'state'), 'utf8').trim()).toBe('success');
      expect(modeOf(target)).toBe(0o755);
      expect(output).toContain(`${cutoverRoot} is a symlink`);
      expect(output).not.toContain('is mode 755, expected 700');
      expect(readFileSync(path.join(run, 'upgrade.log'), 'utf8')).toContain(
        `${cutoverRoot} is a symlink`,
      );
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'does not warn when the cutover root is not a directory',
    async ({ signal }) => {
      const fixture = createFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      writeFileSync(cutoverRoot, 'not a directory\n');

      const result = await runScript(fixture, ['--dry-run', '--no-prune'], signal);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(readFileSync(cutoverRoot, 'utf8')).toBe('not a directory\n');
      expect(output).not.toContain(`WARNING: ${cutoverRoot}`);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'creates a missing cutover root owner-only when the run directory is outside it',
    async ({ signal }) => {
      const fixture = createFixture();
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      const run = path.join(fixture.root, 'external-run');

      const result = await runScript(fixture, ['--run', '--run-dir', run, '--health-timeout', '10'], signal, '000');

      expect(result.status).toBe(0);
      expect(stateOf(fixture)).toBe('success');
      expect(modeOf(cutoverRoot)).toBe(0o700);
      expect(modeOf(path.join(cutoverRoot, 'upgrades'))).toBe(0o700);
      expect(modeOf(run)).toBe(0o700);
      expect(latestRun(fixture)).toBe(realpathSync(run));
      expect(existsSync(path.join(cutoverRoot, 'runs'))).toBe(false);
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'creates the cutover root owner-only when an external run is already up to date',
    async ({ signal }) => {
      const fixture = createFixture();
      git(fixture.clone, ['reset', '--hard', fixture.v2]);
      const cutoverRoot = path.join(fixture.home, '.aps-cutover');
      const run = path.join(fixture.root, 'external-run');

      const result = await runScript(fixture, ['--run', '--run-dir', run, '--health-timeout', '10'], signal, '000');
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain('already up to date');
      expect(output).not.toContain('rolling back');
      expect(stateOf(fixture)).toBe('success');
      expect(modeOf(cutoverRoot)).toBe(0o700);
      expect(modeOf(path.join(cutoverRoot, 'upgrades'))).toBe(0o700);
      expect(modeOf(run)).toBe(0o700);
      expect(latestRun(fixture)).toBe(realpathSync(run));
      expect(calls(fixture, 'npm.calls')).toBe('');
      expect(calls(fixture, 'restarts')).toBe('');
    },
    30_000,
  );
});
