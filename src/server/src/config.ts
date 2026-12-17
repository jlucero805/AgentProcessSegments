import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HARNESS_IDS, isHarnessId, type HarnessId } from './domain/harness.js';
import {
  DEFAULT_TURN_TIMEOUT_MS,
  MAX_TURN_TIMEOUT_MS,
  MIN_TURN_TIMEOUT_MS,
} from './domain/request.js';
import { readEnv, readNonBlankEnv, readNonEmptyEnv } from './env.js';
import { normalizeHostEntry } from './http/host.js';

export type { HarnessId };

const IMPLICIT_DEFAULT_MODELS: Record<HarnessId, string | null> = {
  claude: null,
  // OpenCode's own default is a slow free tier; prefer the configured fast model.
  opencode: 'opencode-go/deepseek-v4.1-flash',
};

function parseHarness(raw: string | undefined): HarnessId {
  if (raw === undefined || raw === '') return 'claude';
  if (!isHarnessId(raw)) {
    throw new Error(
      `unknown APS_HARNESS "${raw}"; expected one of ${HARNESS_IDS.join(', ')}`,
    );
  }
  return raw;
}

/**
 * The brain-wide turn ceiling. A malformed or out-of-range value is a startup
 * error instead of a silent fallback, so an operator who mistypes a unit sees it
 * immediately rather than after a ten-minute surprise.
 */
export function parseTurnTimeoutMs(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_TURN_TIMEOUT_MS;
  const value = Number(raw);
  if (
    !Number.isInteger(value) ||
    value < MIN_TURN_TIMEOUT_MS ||
    value > MAX_TURN_TIMEOUT_MS
  ) {
    throw new Error(
      `invalid APS_TURN_TIMEOUT_MS "${raw}": expected an integer number of milliseconds ` +
        `between ${MIN_TURN_TIMEOUT_MS} and ${MAX_TURN_TIMEOUT_MS}`,
    );
  }
  return value;
}

/**
 * The brain listen port. An unset value uses the documented default; a blank,
 * malformed, or out-of-range value fails startup naming `APS_PORT` instead of
 * binding an ephemeral port or surfacing a late Fastify listen error.
 */
export function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 7391;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isFinite(value) || value < 1 || value > 65_535) {
    throw new Error(
      `invalid APS_PORT "${raw}": expected an integer between 1 and 65535`,
    );
  }
  return value;
}

/** Quiet window before a master turn may preempt an attached request TUI. */
export function parseTerminalIdleMs(raw: string | undefined): number {
  if (raw === undefined) return 60_000;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1_000 || value > 3_600_000) {
    throw new Error(
      `invalid APS_TERMINAL_IDLE_MS "${raw}": expected an integer number of milliseconds ` +
        'between 1000 and 3600000',
    );
  }
  return value;
}

/** Opt-in flags accept `1` or `true`; an unset, blank, or other value is off. */
function parseEnabledFlag(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

/**
 * Exact browser origins that may call the API and WebSocket routes. Entries are
 * canonicalized through `URL` so matching is a simple string compare; a path,
 * query, hash, credential, or non-http(s) scheme is a configuration mistake.
 */
export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const origins: string[] = [];
  for (const entry of raw.split(',')) {
    const value = entry.trim();
    if (value === '') continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(
        `invalid APS_ALLOWED_ORIGINS entry "${value}": expected an origin like https://host[:port]`,
      );
    }
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.hostname === '' ||
      url.username !== '' ||
      url.password !== '' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      throw new Error(
        `invalid APS_ALLOWED_ORIGINS entry "${value}": expected an origin like https://host[:port]`,
      );
    }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  return origins;
}

/**
 * Explicit exact `Host` names from `APS_ALLOWED_HOSTS`. A bare host matches any
 * port; a `host:port` entry matches that port exactly. Malformed input is a
 * startup error so a typo cannot silently narrow the allowlist.
 */
export function parseAllowedHosts(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const hosts: string[] = [];
  for (const entry of raw.split(',')) {
    const value = entry.trim();
    if (value === '') continue;
    const normalized = normalizeHostEntry(value);
    if (normalized === null) {
      throw new Error(
        `invalid APS_ALLOWED_HOSTS entry "${value}": expected an exact host or host:port`,
      );
    }
    if (!hosts.includes(normalized)) hosts.push(normalized);
  }
  return hosts;
}

/**
 * The Host entries every deployment trusts: loopback, the concrete bind host,
 * hostnames already configured as browser origins, and the explicit
 * `APS_ALLOWED_HOSTS` entries. The set is additive and deduplicated; wildcard
 * binds are skipped because clients never use `0.0.0.0` or `::` as a name.
 */
export function defaultAllowedHosts(
  host: string,
  allowedOrigins: readonly string[],
  extra: readonly string[] = [],
): string[] {
  const hosts: string[] = [];
  const add = (value: string | undefined): void => {
    if (value === undefined) return;
    const normalized = normalizeHostEntry(value);
    if (normalized !== null && !hosts.includes(normalized)) hosts.push(normalized);
  };

  add('localhost');
  add('127.0.0.1');
  add('::1');

  const bind = normalizeHostEntry(host);
  if (bind !== null && bind !== '0.0.0.0' && bind !== '::') add(bind);

  for (const origin of allowedOrigins) {
    try {
      add(new URL(origin).hostname);
    } catch {
      // parseAllowedOrigins already validated the list; a stray value cannot
      // create a Host entry.
    }
  }

  for (const entry of extra) add(entry);
  return hosts;
}

const LOOPBACK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '0:0:0:0:0:0:0:1',
]);

/** True for the host names and literals that keep the brain on this machine. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase().replace(/^\[|\]$/g, ''));
}

const LOOPBACK_ADDRESSES = new Set([
  '127.0.0.1',
  '::1',
  '0:0:0:0:0:0:0:1',
  '::ffff:127.0.0.1',
]);

/** True for a loopback socket peer, including an IPv4-mapped IPv6 address. */
export function isLoopbackAddress(address: string): boolean {
  return LOOPBACK_ADDRESSES.has(address.trim().toLowerCase());
}

/**
 * Refuse a bind that would expose the brain without an authenticated boundary in
 * front of it. The orchestration layer does not authenticate operators; the
 * harnesses and the tunnel/SSO do. A non-loopback bind therefore needs the
 * explicit remote-bind opt-in.
 */
export function assertLoopbackBind(host: string, allowRemoteBind: boolean): void {
  if (allowRemoteBind || isLoopbackHost(host)) return;
  throw new Error(
    `refusing to bind ${host}: keep APS_HOST=127.0.0.1, or set ` +
      'APS_ALLOW_REMOTE_BIND=1 only when an authenticated tunnel or SSO fronts the port.',
  );
}

export interface Config {
  host: string;
  port: number;
  /** Extra browser origins allowed to call the API and WebSocket routes. */
  allowedOrigins: string[];
  /** Exact `Host` names accepted before routing; every request is checked. */
  allowedHosts: string[];
  /** Opt-in escape hatch for a non-loopback bind; a tunnel/SSO is the gate. */
  allowRemoteBind: boolean;
  dbPath: string;
  webDir: string;
  docsDir: string;
  dataDir: string;
  pluginsDir: string;
  brainUrl: string;
  /** Opt-in heartbeat file that `migrate-paths` can read without the HTTP port. */
  brainLock: boolean;
  harness: HarnessId;
  /** One binary per adapter, so a mixed-harness brain can find both CLIs. */
  harnessBins: Record<HarnessId, string>;
  configPath: string;
  processPath: string;
  errorLogPath: string;
  errorLogMaxBytes: number;
  /** Hard ceiling for one agent turn; a cell override wins over this default. */
  turnTimeoutMs: number;
  /** Default model per adapter; APS_DEFAULT_MODEL only overrides the default adapter. */
  defaultModels: Record<HarnessId, string | null>;
  terminalEnabled: boolean;
  terminalCwd: string;
  /** Quiet window before a master turn may preempt an attached request TUI. */
  terminalIdleMs: number;
  /** Default true; APS_TERMINAL_DAEMON=0 opts into the legacy in-process PTY. */
  terminalDaemon: boolean;
  terminalSocket: string;
  /** Legacy default paths still in use; `app.ts` warns and points at the migration. */
  legacyPaths: string[];
}

interface PathChoice {
  path: string;
  legacy: boolean;
}

function preferExisting(canonical: string, legacy: string): PathChoice {
  if (existsSync(canonical)) return { path: canonical, legacy: false };
  if (existsSync(legacy)) return { path: legacy, legacy: true };
  return { path: canonical, legacy: false };
}

function resolvePath(
  env: NodeJS.ProcessEnv,
  name: string,
  canonical: string,
  legacy: string,
): PathChoice {
  const explicit = readNonEmptyEnv(env, name);
  if (explicit !== undefined) return { path: explicit, legacy: false };
  return preferExisting(canonical, legacy);
}

/** Env names that are filesystem paths in `Config`; a blank value is a mistake. */
const PATH_ENV_NAMES = [
  'DATA_DIR',
  'CONFIG',
  'PROCESS',
  'ERROR_LOG',
  'DB',
  'WEB_DIR',
  'DOCS_DIR',
  'PLUGINS_DIR',
  'TERMINAL_CWD',
  'TERMINAL_SOCKET',
  'HARNESS_BIN',
  'CLAUDE_BIN',
  'OPENCODE_BIN',
] as const;

/** Path env names without an APS/SBOX alias. A blank value is a mistake too. */
const BASE_PATH_ENV_NAMES = ['XDG_CONFIG_HOME', 'XDG_STATE_HOME'] as const;

/**
 * Names of blank path overrides, sorted for a stable startup message. Both
 * APS/SBOX prefixes are reported because either is the variable the operator
 * meant to set, and the XDG base directories are reported by their exact names.
 * Only the blank check reads the value; it never reaches a log.
 */
export function blankPathEnvNames(env: NodeJS.ProcessEnv): string[] {
  const names: string[] = [];
  for (const name of PATH_ENV_NAMES) {
    for (const prefix of ['APS_', 'SBOX_']) {
      const key = `${prefix}${name}`;
      const value = env[key];
      if (value !== undefined && value.trim() === '') names.push(key);
    }
  }
  for (const key of BASE_PATH_ENV_NAMES) {
    const value = env[key];
    if (value !== undefined && value.trim() === '') names.push(key);
  }
  return names.sort();
}

/** One startup warning for blank path overrides, or `null` when there is nothing to report. */
export function blankPathWarning(names: string[]): string | null {
  if (names.length === 0) return null;
  return (
    `ignoring blank path environment variables: ${names.join(', ')}. ` +
    'Set a non-empty value or unset them; the built-in default or legacy location is in use.'
  );
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  home = os.homedir(),
): Config {
  const xdgConfig =
    readNonBlankEnv(env, 'XDG_CONFIG_HOME') ?? path.join(home, '.config');
  const xdgState =
    readNonBlankEnv(env, 'XDG_STATE_HOME') ??
    path.join(home, '.local', 'state');

  const data = resolvePath(
    env,
    'DATA_DIR',
    path.join(home, '.agent-process-segments'),
    path.join(home, '.sandbox-harness'),
  );
  const config = resolvePath(
    env,
    'CONFIG',
    path.join(xdgConfig, 'agent-process-segments', 'config.json'),
    path.join(xdgConfig, 'sandbox-harness', 'config.json'),
  );
  const process = resolvePath(
    env,
    'PROCESS',
    path.join(xdgConfig, 'agent-process-segments', 'process.json'),
    path.join(xdgConfig, 'sandbox-harness', 'process.json'),
  );
  const errorLog = resolvePath(
    env,
    'ERROR_LOG',
    path.join(xdgState, 'agent-process-segments', 'errors.log'),
    path.join(xdgState, 'sandbox-harness', 'errors.log'),
  );
  const db = resolvePath(
    env,
    'DB',
    path.join(cwd, 'agent-process-segments.sqlite'),
    path.join(cwd, 'sandbox-harness.sqlite'),
  );

  const legacyPaths = [data, config, process, errorLog, db]
    .filter((choice) => choice.legacy)
    .map((choice) => choice.path);

  const port = parsePort(readEnv(env, 'PORT'));
  const host = readEnv(env, 'HOST') ?? '127.0.0.1';
  const allowedOrigins = parseAllowedOrigins(readEnv(env, 'ALLOWED_ORIGINS'));
  const allowedHosts = defaultAllowedHosts(
    host,
    allowedOrigins,
    parseAllowedHosts(readEnv(env, 'ALLOWED_HOSTS')),
  );
  const harness = parseHarness(readEnv(env, 'HARNESS'));
  // Adapter-specific binaries win. APS_HARNESS_BIN (and its SBOX_* alias) is the
  // legacy fallback for the default adapter only, never for the other adapter.
  const legacyBin = readNonEmptyEnv(env, 'HARNESS_BIN');
  const harnessBins: Record<HarnessId, string> = {
    claude:
      readNonEmptyEnv(env, 'CLAUDE_BIN') ??
      (harness === 'claude' ? legacyBin : undefined) ??
      'claude',
    opencode:
      readNonEmptyEnv(env, 'OPENCODE_BIN') ??
      (harness === 'opencode' ? legacyBin : undefined) ??
      'opencode',
  };

  const explicitDefault = readEnv(env, 'DEFAULT_MODEL');
  const defaultModels: Record<HarnessId, string | null> = {
    claude:
      harness === 'claude'
        ? explicitDefault === undefined
          ? IMPLICIT_DEFAULT_MODELS.claude
          : explicitDefault === ''
            ? null
            : explicitDefault
        : IMPLICIT_DEFAULT_MODELS.claude,
    opencode:
      harness === 'opencode'
        ? explicitDefault === undefined
          ? IMPLICIT_DEFAULT_MODELS.opencode
          : explicitDefault === ''
            ? null
            : explicitDefault
        : IMPLICIT_DEFAULT_MODELS.opencode,
  };

  return {
    host,
    port,
    allowedOrigins,
    allowedHosts,
    allowRemoteBind: parseEnabledFlag(readEnv(env, 'ALLOW_REMOTE_BIND')),
    dbPath: db.path,
    webDir: readNonEmptyEnv(env, 'WEB_DIR') ?? path.join(cwd, 'src', 'web', 'dist'),
    // The in-app Help surface reads the repo's Markdown and screenshots.
    docsDir: readNonEmptyEnv(env, 'DOCS_DIR') ?? path.join(cwd, 'docs'),
    dataDir: data.path,
    pluginsDir:
      readNonEmptyEnv(env, 'PLUGINS_DIR') ?? path.join(data.path, 'plugins'),
    brainUrl: readEnv(env, 'BRAIN_URL') ?? `http://127.0.0.1:${port}`,
    brainLock: parseEnabledFlag(readEnv(env, 'BRAIN_LOCK')),
    harness,
    harnessBins,
    configPath: config.path,
    processPath: process.path,
    errorLogPath: errorLog.path,
    errorLogMaxBytes: (() => {
      const value = Number(readEnv(env, 'ERROR_LOG_MAX_BYTES') ?? 2 * 1024 * 1024);
      return Number.isFinite(value) && value > 0 ? value : 2 * 1024 * 1024;
    })(),
    // A live but silent CLI must not hold a request open forever. Thirty minutes
    // clears a full gate plus a review/rebase sequence; a cell can raise its own
    // ceiling, and APS_TURN_TIMEOUT_MS sets the brain-wide default.
    turnTimeoutMs: parseTurnTimeoutMs(readEnv(env, 'TURN_TIMEOUT_MS')),
    defaultModels,
    // The browser terminal is a direct shell, separate from agent sessions.
    // Disable with APS_TERMINAL=0 when the brain is exposed beyond loopback.
    terminalEnabled: readEnv(env, 'TERMINAL') !== '0',
    terminalCwd: readNonEmptyEnv(env, 'TERMINAL_CWD') ?? cwd,
    terminalIdleMs: parseTerminalIdleMs(readEnv(env, 'TERMINAL_IDLE_MS')),
    // Detached PTYs are the default. The in-process path stays behind an explicit
    // opt-out so a missing daemon is visible instead of silently non-persistent.
    terminalDaemon: readEnv(env, 'TERMINAL_DAEMON') !== '0',
    terminalSocket:
      readNonEmptyEnv(env, 'TERMINAL_SOCKET') ?? path.join(data.path, 'terminal.sock'),
    legacyPaths,
  };
}

export function legacyPathWarning(paths: string[]): string | null {
  if (paths.length === 0) return null;
  return (
    `using legacy Sandbox Harness paths: ${paths.join(', ')}. ` +
    'Run `npm run migrate:paths` to move them to the new names.'
  );
}

export function requestsDir(dataDir: string): string {
  return path.join(dataDir, 'requests');
}

export function requestDir(config: Config, id: string): string {
  return path.join(requestsDir(config.dataDir), id);
}
