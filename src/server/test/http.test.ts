import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectProcessGone, PROCESS_GONE_TIMEOUT_MS } from './process-gone.js';
import { tmpDir } from './tmp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CellDraftStore } from '../src/cells/drafts.js';
import {
  HarnessModelCatalog,
  HARDCODED_MODELS,
  OPENCODE_FALLBACK_MODELS,
} from '../src/clarify/models.js';
import { MASTER_SESSION_ID } from '../src/clarify/engine.js';
import { buildServer } from '../src/http/server.js';
import {
  MAX_TERMINAL_FRAME_BYTES,
  MAX_TERMINAL_INPUT_CHARS,
  MAX_TERMINAL_PREATTACH_BYTES,
} from '../src/http/websocket.js';
import type { TerminalBackend, TerminalSessionInfo } from '../src/terminal/types.js';
import { SessionBusyError, type HarnessTerminalService } from '../src/terminal/harness-service.js';
import { MasterEventRepository } from '../src/master/events.js';
import { MasterScheduler } from '../src/master/scheduler.js';
import { MasterService } from '../src/master/service.js';
import { defaultProcess } from '../src/process/defaults.js';
import { ProcessStore } from '../src/process/store.js';
import { SettingsStore } from '../src/settings.js';
import { SkillCatalog } from '../src/skills/catalog.js';
import { SummaryRepository } from '../src/summary/repository.js';
import { SummaryScheduler } from '../src/summary/scheduler.js';
import { SummaryService } from '../src/summary/service.js';
import { BudgetAlertRepository } from '../src/usage/budget-alerts.js';
import { SpendCapOverrideRepository } from '../src/usage/spend-cap-overrides.js';
import { BudgetAlertDeliveryRepository } from '../src/usage/budget-deliveries.js';
import { NotificationEventDeliveryRepository } from '../src/notifications/event-deliveries.js';
import { NotificationService, type FetchLike } from '../src/notifications/service.js';
import type { EmailSendLike } from '../src/usage/budget-email.js';
import { BudgetService } from '../src/usage/budgets.js';
import { SpendCapEnforcer } from '../src/usage/spend-cap-enforcer.js';
import { recordUsagePruneState } from '../src/usage/prune-state.js';
import {
  createHarness,
  initLine,
  resultLine,
  settle,
  textLine,
  type ConfigOverrides,
  type Harness,
} from './helpers.js';
import { budgetPeriod, type SpendPause } from '../src/domain/budget.js';
import { masterSessionId, summarySessionId } from '../src/domain/sessions.js';
import type { ErrorSink } from '../src/logging/errors.js';

// Node exposes a global WebSocket but @types/node 22 does not declare it, and the
// test tsconfig uses lib ES2022, so declare only the members the socket test uses.
interface BrowserSocket {
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close' | 'error', listener: () => void): void;
  close(code?: number, reason?: string): void;
}
declare const WebSocket: { new (url: string): BrowserSocket };

interface Open {
  h: Harness;
  app: FastifyInstance;
  base: string;
  notifications: NotificationService;
  budgets: BudgetService;
  admission: (cellId: string | null) => SpendPause | null;
}

let open: Open | null = null;

// Integration tests that build the whole app or spawn a script need more than
// Vitest's 5 s default under the loaded server-stress run.
const TEST_TIMEOUT = 30_000;

async function makeApp(
  config: ConfigOverrides = {},
  script?: (text: string) => string[],
  send?: FetchLike,
  sendEmail?: EmailSendLike,
  errors?: ErrorSink,
  settingsText?: string,
  terminal?: TerminalBackend,
  harnessTerminals?: HarnessTerminalService,
): Promise<Open> {
  let admission: ((cellId: string | null) => SpendPause | null) | null = null;
  let enforcement: SpendCapEnforcer | null = null;
  const h = createHarness(
    script,
    undefined,
    (cellId) => admission?.(cellId) ?? null,
    undefined,
    config,
    () => enforcement?.check(),
  );
  if (settingsText !== undefined) writeFileSync(h.config.configPath, settingsText);
  const settings = new SettingsStore(h.config.configPath);
  const process = new ProcessStore(h.config.processPath, () => defaultProcess(settings.get().master));
  const skills = new SkillCatalog({ home: h.config.dataDir, cwd: h.config.dataDir, env: {} });
  const masterEvents = new MasterEventRepository(h.db);
  const master = new MasterScheduler(
    new MasterService({
      repo: h.repo,
      cells: h.cells,
      engine: h.engine,
      settings,
      events: masterEvents,
      process,
      spendCap: (cellId) => admission?.(cellId) ?? null,
    }),
    settings,
    h.cells,
  );
  const summaries = new SummaryRepository(h.db);
  const summary = new SummaryScheduler({
    service: new SummaryService({
      repo: h.repo,
      cells: h.cells,
      engine: h.engine,
      settings,
      events: masterEvents,
      summaries,
    }),
    settings,
    cells: h.cells,
    summaries,
    spendCap: (cellId) => admission?.(cellId) ?? null,
  });
  const budgetAlerts = new BudgetAlertRepository(h.db);
  const notifications = new NotificationService({
    deliveries: new BudgetAlertDeliveryRepository(h.db),
    events: new NotificationEventDeliveryRepository(h.db),
    alerts: budgetAlerts,
    cells: h.cells,
    settings,
    send: send ?? (async () => new Response(null, { status: 204 })),
    ...(sendEmail ? { sendEmail } : {}),
  });
  const budgets = new BudgetService({
    usage: h.usage,
    cells: h.cells,
    settings,
    alerts: budgetAlerts,
    onEvaluated: () => enforcement?.check(),
    overrides: new SpendCapOverrideRepository(h.db),
  });
  admission = (cellId) => budgets.admission(cellId);
  enforcement = new SpendCapEnforcer({
    engine: h.engine,
    admission: (cellId) => admission?.(cellId) ?? null,
    ...(errors ? { errors } : {}),
  });
  const app = await buildServer({
    repo: h.repo,
    cells: h.cells,
    drafts: new CellDraftStore(),
    kb: h.kb,
    engine: h.engine,
    models: new HarnessModelCatalog({
      claude: { probeModels: async () => null, fallbackModels: HARDCODED_MODELS },
      opencode: { probeModels: async () => null, fallbackModels: OPENCODE_FALLBACK_MODELS },
    }),
    usage: h.usage,
    pricing: h.pricing,
    plugins: h.plugins,
    settings,
    budgets,
    notifications,
    master,
    masterEvents,
    summary,
    summaries,
    process,
    skills,
    config: h.config,
    ...(errors ? { errorLog: errors } : {}),
    ...(terminal ? { terminal } : {}),
    ...(harnessTerminals ? { harnessTerminals } : {}),
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  open = {
    h,
    app,
    base: `http://127.0.0.1:${port}`,
    notifications,
    budgets,
    admission: (cellId) => budgets.admission(cellId),
  };
  return open;
}

interface FakeTerminal {
  backend: TerminalBackend;
  attach: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
}

function fakeTerminal(): FakeTerminal {
  const session: TerminalSessionInfo = {
    id: 'fake-session',
    pid: 1,
    shell: '/bin/sh',
    cwd: '/',
    createdAt: 0,
    lastActivityAt: 0,
    attached: 1,
    alive: true,
    exitCode: null,
  };
  const write = vi.fn();
  const detach = vi.fn();
  const attach = vi.fn(
    async (
      _id: string,
      listener: Parameters<TerminalBackend['attach']>[1],
      _options?: Parameters<TerminalBackend['attach']>[2],
    ) => {
      listener({ t: 'ready', session });
      return { write, focus: () => {}, resize: () => {}, detach };
    },
  );
  const backend: TerminalBackend = {
    status: async () => ({
      available: true,
      cwd: '/',
      sessions: 1,
      alive: 1,
      exited: 0,
      persistent: false,
    }),
    list: async () => [session],
    create: async () => session,
    ensure: async () => ({ session, created: false, sessions: [session] }),
    ensureHarness: async () => ({ session, created: false, sessions: [session] }),
    listHarness: async () => [],
    stopHarness: async () => true,
    attach,
    close: async () => true,
    closeIfUnattached: async () => 'closed',
    dispose: async () => {},
  };
  return { backend, attach, write, detach };
}

type DeferredTerminalAction =
  | { kind: 'write'; data: string }
  | { kind: 'resize'; cols: number; rows: number }
  | { kind: 'focus'; cols?: number; rows?: number };

interface DeferredTerminal extends FakeTerminal {
  actions: DeferredTerminalAction[];
  started: Promise<void>;
  release: () => void;
}

/**
 * A terminal whose attach stays pending until the test calls `release`, so frames
 * sent through the websocket arrive before the attachment exists.
 */
function deferredTerminal(): DeferredTerminal {
  const session: TerminalSessionInfo = {
    id: 'fake-session',
    pid: 1,
    shell: '/bin/sh',
    cwd: '/',
    createdAt: 0,
    lastActivityAt: 0,
    attached: 1,
    alive: true,
    exitCode: null,
  };
  const actions: DeferredTerminalAction[] = [];
  const write = vi.fn((data: string) => {
    actions.push({ kind: 'write', data });
  });
  const resize = vi.fn((cols: number, rows: number) => {
    actions.push({ kind: 'resize', cols, rows });
  });
  const focus = vi.fn((cols?: number, rows?: number) => {
    actions.push({ kind: 'focus', cols, rows });
  });
  const detach = vi.fn();
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const attach = vi.fn(
    async (
      _id: string,
      listener: Parameters<TerminalBackend['attach']>[1],
      _options?: Parameters<TerminalBackend['attach']>[2],
    ) => {
      signalStarted();
      await gate;
      listener({ t: 'ready', session });
      return { write, focus, resize, detach };
    },
  );

  const backend: TerminalBackend = {
    status: async () => ({
      available: true,
      cwd: '/',
      sessions: 1,
      alive: 1,
      exited: 0,
      persistent: false,
    }),
    list: async () => [session],
    create: async () => session,
    ensure: async () => ({ session, created: false, sessions: [session] }),
    ensureHarness: async () => ({ session, created: false, sessions: [session] }),
    listHarness: async () => [],
    stopHarness: async () => true,
    attach,
    close: async () => true,
    closeIfUnattached: async () => 'closed',
    dispose: async () => {},
  };
  return { backend, attach, write, detach, actions, started, release };
}

async function openDeferredTerminal(fake: DeferredTerminal): Promise<{
  frames: Array<Record<string, unknown>>;
  ws: Awaited<ReturnType<FastifyInstance['injectWS']>>;
}> {
  const current = await makeApp(
    {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    fake.backend,
  );
  const frames: Array<Record<string, unknown>> = [];
  const ws = await current.app.injectWS(
    '/ws/terminal?sessionId=fake-session&cols=80&rows=24',
    { headers: { host: '127.0.0.1' } },
    {
      onInit: (client) => {
        client.on('error', () => {
          // The close path can terminate the connection abruptly.
        });
        client.on('message', (raw: Buffer) => {
          frames.push(JSON.parse(raw.toString()) as Record<string, unknown>);
        });
      },
    },
  );
  await fake.started;
  return { frames, ws };
}

/** Let already-sent in-process websocket frames reach the server, without a timer. */
async function flushSocketFrames(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function openFakeTerminal(fake: FakeTerminal): Promise<{
  frames: Array<Record<string, unknown>>;
  ws: Awaited<ReturnType<FastifyInstance['injectWS']>>;
}> {
  const current = await makeApp(
    {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    fake.backend,
  );
  const frames: Array<Record<string, unknown>> = [];
  const ws = await current.app.injectWS(
    '/ws/terminal?sessionId=fake-session&cols=80&rows=24',
    { headers: { host: '127.0.0.1' } },
    {
      onInit: (client) => {
        client.on('error', () => {
          // The payload-cap path can terminate the connection abruptly.
        });
        client.on('message', (raw: Buffer) => {
          frames.push(JSON.parse(raw.toString()) as Record<string, unknown>);
        });
      },
    },
  );
  await vi.waitFor(() => expect(frames.some((frame) => frame.t === 'ready')).toBe(true));
  return { frames, ws };
}

// Test responses are arbitrary JSON fixtures; each assertion narrows inline.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- fixture JSON is untyped by design
type JsonBody = any;

async function call(
  method: string,
  url: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; headers: Headers; json: () => JsonBody; text: string }> {
  if (!open) throw new Error('no server');
  const requestHeaders: Record<string, string> = { ...(headers ?? {}) };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  const response = await fetch(`${open.base}${url}`, {
    method,
    headers: Object.keys(requestHeaders).length === 0 ? undefined : requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: () => (text === '' ? null : JSON.parse(text)),
  };
}

// Undici's `fetch` ignores an explicit Host header, so Host-specific cases go
// through Fastify inject. It runs the same onRequest hook and accepts a raw Host.
async function injectCall(
  method: string,
  url: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: () => JsonBody; text: string }> {
  if (!open) throw new Error('no server');
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let payload: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }
  const response = await open.app.inject({ method, url, headers, payload });
  const text = response.body;
  return {
    status: response.statusCode,
    text,
    json: () => (text === '' ? null : JSON.parse(text)),
  };
}

function gitRepo(): string {
  const dir = tmpDir('http-git');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync(
    'git',
    ['-C', dir, '-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'],
    { cwd: dir },
  );
  return dir;
}

function branchTip(repo: string, branch: string): string | null {
  try {
    return execFileSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

function seedDelivery(
  status: 'pending' | 'delivered' | 'failed',
  alertAtPercent = 80,
) {
  if (!open) throw new Error('no server');
  const now = Date.now();
  const alerts = new BudgetAlertRepository(open.h.db);
  const deliveries = new BudgetAlertDeliveryRepository(open.h.db);
  const alert = alerts.upsert(
    {
      scope: 'overall',
      scopeId: '',
      periodStart: budgetPeriod(now).start,
      threshold: 'warning',
      alertAtPercent,
      budgetUsd: 100,
      spendUsd: 85,
      unknownCostTurns: 0,
    },
    now,
  );
  const row = deliveries.enqueue({
    alertId: alert.id,
    channel: 'webhook',
    format: 'json',
    destinationHash: 'hash-fixture-a',
    now,
  });
  if (status === 'failed') {
    deliveries.markDelivering(row.id, now);
    deliveries.markFailed(row.id, now, 'HTTP 503');
  } else if (status === 'delivered') {
    deliveries.markDelivered(row.id, now);
  }
  return { alert, row, alerts, deliveries };
}

let eventSeed = 0;

function seedEvent(status: 'pending' | 'delivered' | 'failed' = 'failed') {
  if (!open) throw new Error('no server');
  const now = Date.now();
  const events = new NotificationEventDeliveryRepository(open.h.db);
  const requestId = `req-event-${++eventSeed}`;
  const row = events.enqueue({
    dedupeKey: `turn:${requestId}:engine.exit:process_exited_with_code_1:1`,
    kind: 'turn.failed',
    cellId: null,
    channel: 'webhook',
    format: 'json',
    destinationHash: 'event-hash-fixture',
    payloadJson: JSON.stringify({
      turnId: `turn-${requestId}`,
      requestId,
      requestTitle: 'Fix the parser',
      state: 'dispatch',
      cellId: null,
      harness: 'opencode',
      model: null,
      source: 'engine.exit',
      reason: 'process exited with code 1',
      occurredAt: now,
    }),
    now,
  });
  if (status === 'failed') {
    events.markDelivering(row.id, now);
    events.markFailed(row.id, now, 'HTTP 503');
  } else if (status === 'delivered') {
    events.markDelivered(row.id, now);
  }
  return { row, events };
}

afterEach(async () => {
  if (open) {
    await open.app.close();
    open.h.db.close();
    open = null;
  }
});

describe('http api', () => {
  it('reports health', async () => {
    await makeApp();
    const response = await call('GET', '/health');
    expect(response.status).toBe(200);
    expect(response.json()).toEqual({ ok: true });
  }, TEST_TIMEOUT);

  it('serves the help manifest, an article, and screenshot assets', async () => {
    const docsDir = path.resolve(fileURLToPath(new URL('../../../docs', import.meta.url)));
    const server = await makeApp({ docsDir });

    const manifest = await call('GET', '/api/docs');
    expect(manifest.status).toBe(200);
    const pages = manifest.json().pages as Array<{ slug: string; title: string; group: string }>;
    expect(pages[0]).toMatchObject({ slug: 'getting-started', group: 'Getting started' });
    expect(pages.map((page) => page.slug)).toContain('07-process-segments');

    const article = await call('GET', '/api/docs/07-process-segments');
    expect(article.status).toBe(200);
    expect(article.json()).toMatchObject({
      slug: '07-process-segments',
      title: 'Process segments',
      group: 'Guides',
    });
    expect(article.json().markdown).toContain('# Process segments');
    expect(article.json().updatedAt).toBeGreaterThan(0);

    const image = await fetch(`${server.base}/api/docs/assets/board.png`);
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect((await image.arrayBuffer()).byteLength).toBeGreaterThan(0);

    expect((await call('GET', '/api/docs/nope')).status).toBe(404);
    expect((await call('GET', '/api/docs/assets/nope.png')).status).toBe(404);
  }, TEST_TIMEOUT);

  it('rejects docs asset traversal and absolute paths', async () => {
    const docsDir = path.resolve(fileURLToPath(new URL('../../../docs', import.meta.url)));
    const server = await makeApp({ docsDir });

    for (const pathname of [
      '/api/docs/assets/%2e%2e%2fREADME.md',
      '/api/docs/assets/..%2f..%2fREADME.md',
      '/api/docs/assets/%2Fetc%2Fpasswd',
      '/api/docs/assets/%2e%2e/%2e%2e/src/server/src/config.ts',
    ]) {
      const response = await fetch(`${server.base}${pathname}`);
      expect({ pathname, status: response.status }).toEqual({ pathname, status: 404 });
    }

    expect((await call('GET', '/api/docs/..%2fREADME.md')).status).toBe(404);
  }, TEST_TIMEOUT);

  it('returns an empty manifest when the docs directory is missing', async () => {
    await makeApp();
    const manifest = await call('GET', '/api/docs');
    expect(manifest.status).toBe(200);
    expect(manifest.json()).toEqual({ pages: [] });
  }, TEST_TIMEOUT);

  it('reports terminal availability and manages visible sessions', async () => {
    const { h } = await makeApp();
    const status = await call('GET', '/api/terminal');
    expect(status.status).toBe(200);
    expect(status.json()).toMatchObject({
      available: true,
      cwd: h.config.terminalCwd,
      sessions: 0,
      alive: 0,
      exited: 0,
      persistent: false,
    });
    expect(status.json()).not.toHaveProperty('unavailableReason');

    const created = await call('POST', '/api/terminals', { cols: 80, rows: 24 });
    expect(created.status).toBe(201);
    expect(created.json().alive).toBe(true);
    expect((await call('GET', '/api/terminal')).json()).toMatchObject({
      sessions: 1,
      alive: 1,
      exited: 0,
    });
    const list = await call('GET', '/api/terminals');
    expect(list.json()).toHaveLength(1);

    const closed = await call('DELETE', `/api/terminals/${created.json().id}`);
    expect(closed.status).toBe(204);
    expect((await call('GET', '/api/terminal')).json()).toMatchObject({
      sessions: 0,
      alive: 0,
      exited: 0,
    });
    expect((await call('GET', '/api/terminals')).json()).toEqual([]);
    expect((await call('DELETE', '/api/terminals/ghost')).status).toBe(404);
  }, TEST_TIMEOUT);

  it('reports a deliberately disabled terminal with its reason', async () => {
    await makeApp({ terminalEnabled: false });

    const status = await call('GET', '/api/terminal');
    expect(status.status).toBe(200);
    expect(status.json()).toMatchObject({
      available: false,
      persistent: false,
      unavailableReason: 'disabled',
    });
  }, TEST_TIMEOUT);

  it('ensures one terminal for concurrent auto-opens and guards orphan cleanup', async () => {
    await makeApp();
    const [first, second] = await Promise.all([
      call('POST', '/api/terminals/ensure', { cols: 80, rows: 24 }),
      call('POST', '/api/terminals/ensure', { cols: 80, rows: 24 }),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.json().session.id).toBe(second.json().session.id);
    expect([first.json().created, second.json().created].filter(Boolean)).toHaveLength(1);
    expect((await call('GET', '/api/terminals')).json()).toHaveLength(1);

    const id = first.json().session.id as string;
    expect((await call('DELETE', `/api/terminals/${id}?onlyIfUnattached=1`)).status).toBe(204);
    expect((await call('DELETE', '/api/terminals/ghost?onlyIfUnattached=1')).status).toBe(404);
  }, TEST_TIMEOUT);

  it('keeps explicit terminal creation non-idempotent', async () => {
    await makeApp();
    const first = await call('POST', '/api/terminals', {});
    const second = await call('POST', '/api/terminals', {});
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.json().id).not.toBe(second.json().id);
  }, TEST_TIMEOUT);

  it('refuses creation with an actionable error when all four sessions are live', async () => {
    await makeApp();
    const ids: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const created = await call('POST', '/api/terminals', {});
      expect(created.status).toBe(201);
      ids.push(created.json().id as string);
    }

    const refused = await call('POST', '/api/terminals', {});
    expect(refused.status).toBe(400);
    expect(refused.json()).toEqual({
      error: 'terminal',
      message: 'all 4 terminal sessions are running; close a terminal tab before opening another',
    });

    const list = await call('GET', '/api/terminals');
    expect(list.json().map((session: { id: string }) => session.id).sort()).toEqual(
      [...ids].sort(),
    );
    expect(list.json().every((session: { alive: boolean }) => session.alive)).toBe(true);
  }, TEST_TIMEOUT);

  it('closes terminal sessions when the app shuts down', async () => {
    const current = await makeApp();
    const created = await call('POST', '/api/terminals', {});
    const pid = created.json().pid as number;

    await current.app.close();
    current.h.db.close();
    open = null;

    await expectProcessGone(pid);
  }, PROCESS_GONE_TIMEOUT_MS + 10_000);

  it('reports an unavailable daemon without hanging and refuses terminal work', async () => {
    const socket = path.join(tmpDir('terminal-daemon'), 'missing.sock');
    await makeApp({ terminalDaemon: true, terminalSocket: socket });

    const status = await call('GET', '/api/terminal');
    expect(status.status).toBe(200);
    expect(status.json()).toMatchObject({
      available: false,
      persistent: false,
      unavailableReason: 'daemon-unavailable',
    });

    const created = await call('POST', '/api/terminals', { cols: 80, rows: 24 });
    expect(created.status).toBe(503);
    expect(created.json()).toMatchObject({ error: 'terminal_unavailable' });
    expect((await call('GET', '/api/terminals')).status).toBe(503);
  }, TEST_TIMEOUT);

  it('rejects a foreign Origin before the API handler runs', async () => {
    await makeApp();
    const foreign = { origin: 'https://evil.example' };

    const listed = await call('GET', '/api/requests', undefined, foreign);
    expect(listed.status).toBe(403);
    expect(listed.json()).toEqual({
      error: 'forbidden_origin',
      message: 'cross-origin request rejected',
    });

    expect((await call('POST', '/api/terminals', {}, foreign)).status).toBe(403);
    expect((await call('GET', '/api/terminals')).json()).toEqual([]);

    const created = await call('POST', '/api/terminals', {});
    const id = created.json().id as string;
    expect((await call('DELETE', `/api/terminals/${id}`, undefined, foreign)).status).toBe(403);
    expect((await call('GET', '/api/terminals')).json()).toHaveLength(1);
    await call('DELETE', `/api/terminals/${id}`);
  }, TEST_TIMEOUT);

  it('accepts the real origin, the dev proxy origin, and no Origin', async () => {
    await makeApp();
    const base = new URL(open!.base);

    expect((await call('GET', '/api/requests', undefined, { origin: base.origin })).status).toBe(200);
    expect(
      (await call('GET', '/api/requests', undefined, { origin: 'http://127.0.0.1:5173' })).status,
    ).toBe(200);
    expect((await call('GET', '/api/requests')).status).toBe(200);
    expect((await call('GET', '/api/requests', undefined, { origin: 'null' })).status).toBe(403);
    // Health is not part of the browser-exposed surface.
    expect(
      (await call('GET', '/health', undefined, { origin: 'https://evil.example' })).status,
    ).toBe(200);
  }, TEST_TIMEOUT);

  it('accepts an allowlisted origin even when the Host does not match', async () => {
    await makeApp({ allowedOrigins: ['https://allowed.example'] });

    expect(
      (await call('GET', '/api/requests', undefined, { origin: 'https://allowed.example' })).status,
    ).toBe(200);
    expect(
      (await call('GET', '/api/requests', undefined, { origin: 'https://other.example' })).status,
    ).toBe(403);
  }, TEST_TIMEOUT);

  it('rejects a foreign Host on every route before routing', async () => {
    await makeApp({ allowedHosts: ['brain.example'] });
    const foreign = { host: 'evil.example' };

    for (const [method, url] of [
      ['GET', '/api/requests'],
      ['GET', '/health'],
      ['GET', '/'],
      ['GET', '/assets/app.js'],
      ['GET', '/some/spa/route'],
    ] as const) {
      const response = await injectCall(method, url, { headers: foreign });
      expect({ method, url, status: response.status }).toEqual({ method, url, status: 403 });
      expect(response.json()).toEqual({
        error: 'forbidden_host',
        message: 'host not allowed',
      });
    }

    expect(
      (await injectCall('GET', '/api/requests', { headers: { host: 'brain.example' } })).status,
    ).toBe(200);
    expect(
      (await injectCall('GET', '/api/requests', { headers: { host: 'brain.example:7391' } }))
        .status,
    ).toBe(200);
  }, TEST_TIMEOUT);

  it('rejects a foreign Host on mutations without side effects', async () => {
    await makeApp();
    const foreign = { host: 'evil.example' };
    const before = (await call('GET', '/api/requests')).json().length;

    expect(
      (await injectCall('POST', '/api/requests', { body: { title: 'x' }, headers: foreign }))
        .status,
    ).toBe(403);
    expect((await call('GET', '/api/requests')).json()).toHaveLength(before);

    expect(
      (await injectCall('POST', '/api/terminals', { body: {}, headers: foreign })).status,
    ).toBe(403);
    expect((await call('GET', '/api/terminals')).json()).toEqual([]);

    const created = await call('POST', '/api/terminals', {});
    const id = created.json().id as string;
    expect((await injectCall('DELETE', `/api/terminals/${id}`, { headers: foreign })).status).toBe(
      403,
    );
    expect((await call('GET', '/api/terminals')).json()).toHaveLength(1);
    await call('DELETE', `/api/terminals/${id}`);
  }, TEST_TIMEOUT);

  it('ignores forwarded Host headers', async () => {
    await makeApp();

    expect(
      (
        await injectCall('GET', '/api/requests', {
          headers: { host: '127.0.0.1:7391', 'x-forwarded-host': 'evil.example' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await injectCall('GET', '/api/requests', {
          headers: {
            host: 'evil.example',
            'x-forwarded-host': '127.0.0.1:7391',
            forwarded: 'host=127.0.0.1:7391',
          },
        })
      ).status,
    ).toBe(403);
  }, TEST_TIMEOUT);

  it('rejects the DNS-rebinding shape before the Origin check', async () => {
    await makeApp();

    const rebound = await injectCall('GET', '/api/requests', {
      headers: { origin: 'http://evil.example', host: 'evil.example' },
    });
    expect(rebound.status).toBe(403);
    expect(rebound.json()).toEqual({ error: 'forbidden_host', message: 'host not allowed' });

    expect(
      (await call('GET', '/api/requests', undefined, { origin: 'http://127.0.0.1:5173' })).status,
    ).toBe(200);
  }, TEST_TIMEOUT);

  it('rejects a foreign-Host WebSocket upgrade before it attaches', async () => {
    const current = await makeApp();
    const created = await call('POST', '/api/terminals', {});
    const id = created.json().id as string;

    await expect(
      current.app.injectWS(`/ws/terminal?sessionId=${id}`, {
        headers: { host: 'evil.example' },
      }),
    ).rejects.toThrow(/403/);
    expect((await call('GET', '/api/terminals')).json()[0].attached).toBe(0);
    await call('DELETE', `/api/terminals/${id}`);
  }, TEST_TIMEOUT);

  it('rejects a foreign-origin WebSocket upgrade before it attaches', async () => {
    const current = await makeApp();
    const host = new URL(current.base).host;
    const foreign = { origin: 'https://evil.example', host };

    const created = await call('POST', '/api/terminals', {});
    const id = created.json().id as string;
    await expect(
      current.app.injectWS(`/ws/terminal?sessionId=${id}`, { headers: foreign }),
    ).rejects.toThrow(/403/);
    expect((await call('GET', '/api/terminals')).json()[0].attached).toBe(0);
    await call('DELETE', `/api/terminals/${id}`);
  }, TEST_TIMEOUT);

  it('no longer exposes the /ws echo route', async () => {
    const current = await makeApp();
    const host = new URL(current.base).host;
    const origin = `http://${host}`;

    const response = await call('GET', '/ws');
    expect(response.status).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });

    await expect(
      current.app.injectWS('/ws', { headers: { origin, host } }),
    ).rejects.toThrow(/404/);
  }, TEST_TIMEOUT);

  it('accepts same-origin terminal WebSocket upgrades', async () => {
    const current = await makeApp();
    const host = new URL(current.base).host;
    const origin = `http://${host}`;

    const created = await call('POST', '/api/terminals', { cols: 80, rows: 24 });
    const id = created.json().id as string;
    const frames: Array<Record<string, unknown>> = [];
    const terminal = await current.app.injectWS(
      `/ws/terminal?sessionId=${id}&cols=80&rows=24`,
      { headers: { origin, host } },
      {
        onInit: (socket) =>
          socket.on('message', (data: { toString(): string }) =>
            frames.push(JSON.parse(data.toString()) as Record<string, unknown>),
          ),
      },
    );
    await vi.waitFor(() => expect(frames.some((frame) => frame['t'] === 'ready')).toBe(true));
    terminal.terminate();
    await call('DELETE', `/api/terminals/${id}`);
  }, TEST_TIMEOUT);

  it('accepts a real-network terminal WebSocket upgrade', async () => {
    await makeApp();
    const created = await call('POST', '/api/terminals', { cols: 80, rows: 24 });
    expect(created.status).toBe(201);
    const sessionId = created.json().id as string;
    if (!open) throw new Error('no server');

    const frames: Array<Record<string, unknown>> = [];
    // Node's WebSocket sends no Origin header, which the origin hook allows as a
    // non-browser client; the injectWS tests above cover browser origin checks.
    const socket = new WebSocket(
      `${open.base.replace(/^http:/, 'ws:')}/ws/terminal?sessionId=${sessionId}&cols=80&rows=24`,
    );
    const closed = new Promise<void>((resolve) => {
      socket.addEventListener('close', () => resolve());
    });
    socket.addEventListener('error', () => {
      // A failed upgrade surfaces as a missing 'ready' frame below.
    });
    socket.addEventListener('message', (event) => {
      frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
    });

    await vi.waitFor(
      () => expect(frames.some((frame) => frame['t'] === 'ready')).toBe(true),
      { timeout: 3000 },
    );
    expect(frames.find((frame) => frame['t'] === 'ready')).toMatchObject({
      session: { id: sessionId },
    });

    socket.close();
    await closed;
    await vi.waitFor(
      async () => {
        const list = (await call('GET', '/api/terminals')).json() as Array<{
          id: string;
          attached: number;
        }>;
        expect(list.find((session) => session.id === sessionId)?.attached).toBe(0);
      },
      { timeout: 3000 },
    );

    expect((await call('DELETE', `/api/terminals/${sessionId}`)).status).toBe(204);
  }, TEST_TIMEOUT);

  it('refuses unattached-only cleanup while a terminal socket is attached', async () => {
    const current = await makeApp();
    const host = new URL(current.base).host;
    const origin = `http://${host}`;
    const created = await call('POST', '/api/terminals', { cols: 80, rows: 24 });
    const id = created.json().id as string;
    const frames: Array<Record<string, unknown>> = [];
    const terminal = await current.app.injectWS(
      `/ws/terminal?sessionId=${id}&cols=80&rows=24`,
      { headers: { origin, host } },
      {
        onInit: (socket) =>
          socket.on('message', (data: { toString(): string }) =>
            frames.push(JSON.parse(data.toString()) as Record<string, unknown>),
          ),
      },
    );

    await vi.waitFor(() => expect(frames.some((frame) => frame['t'] === 'ready')).toBe(true));
    expect(
      (await call('DELETE', `/api/terminals/${id}?onlyIfUnattached=1`)).status,
    ).toBe(409);
    expect((await call('GET', '/api/terminal')).json()).toMatchObject({ alive: 1, exited: 0 });

    terminal.terminate();
    expect((await call('DELETE', `/api/terminals/${id}`)).status).toBe(204);
  }, TEST_TIMEOUT);

  it('closes a stale terminal attach with 1008 without touching another session', async () => {
    const fake = fakeTerminal();
    const current = await makeApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ...fake.backend, attach: async () => null },
    );
    const frames: Array<Record<string, unknown>> = [];
    let closed: { code: number; reason: string } | null = null;
    await current.app.injectWS(
      '/ws/terminal?sessionId=stale-id&cols=80&rows=24',
      { headers: { host: '127.0.0.1' } },
      {
        onInit: (socket) => {
          socket.on('error', () => {});
          socket.on('message', (data: { toString(): string }) =>
            frames.push(JSON.parse(data.toString()) as Record<string, unknown>),
          );
          socket.on('close', (code: number, reason: Buffer) => {
            closed = { code, reason: reason.toString() };
          });
        },
      },
    );

    await vi.waitFor(() =>
      expect(frames).toContainEqual({
        t: 'error',
        message: 'terminal session not found',
      }),
    );
    await vi.waitFor(() => expect(closed).toMatchObject({ code: 1008 }));
    expect(fake.attach).not.toHaveBeenCalled();
    expect((await call('GET', '/api/terminals')).json()).toEqual([
      expect.objectContaining({ id: 'fake-session', attached: 1 }),
    ]);
  }, TEST_TIMEOUT);

  it('attaches a websocket, replays, accepts input, and detaches without killing the shell', async () => {
    await makeApp();
    const created = await call('POST', '/api/terminals', { cols: 80, rows: 24 });
    expect(created.status).toBe(201);
    const sessionId = created.json().id as string;
    if (!open) throw new Error('no server');

    const frames: Array<Record<string, unknown>> = [];
    const ws = await open.app.injectWS(
      `/ws/terminal?sessionId=${sessionId}&cols=80&rows=24`,
      { headers: { host: '127.0.0.1' } },
      {
        onInit: (client) => {
          client.on('message', (raw: Buffer) => {
            frames.push(JSON.parse(raw.toString()) as Record<string, unknown>);
          });
        },
      },
    );

    const waitUntil = async (check: () => boolean | Promise<boolean>): Promise<void> => {
      await vi.waitFor(async () => {
        expect(await check()).toBe(true);
      }, { timeout: 3000 });
    };

    await waitUntil(() => frames.length > 0);
    expect(frames[0]).toMatchObject({ t: 'ready', session: { id: sessionId } });
    const bufferIndex = frames.findIndex((frame) => frame.t === 'buffer');
    if (bufferIndex !== -1) expect(bufferIndex).toBeGreaterThan(0);

    ws.send(JSON.stringify({ type: 'input', data: 'printf "WS_OK\\n"\n' }));
    await waitUntil(() =>
      frames.some((frame) => frame.t === 'data' && String(frame.data).includes('WS_OK')),
    );

    ws.terminate();
    await waitUntil(async () => {
      const list = (await call('GET', '/api/terminals')).json() as Array<{
        attached: number;
        alive: boolean;
      }>;
      return list[0]?.attached === 0 && list[0]?.alive === true;
    });

    expect((await call('DELETE', `/api/terminals/${sessionId}`)).status).toBe(204);
  }, TEST_TIMEOUT);

  it('rejects an inbound frame above the WebSocket payload cap without writing', async () => {
    const fake = fakeTerminal();
    const { ws } = await openFakeTerminal(fake);

    const closed = new Promise<void>((resolve) => {
      ws.on('close', () => resolve());
    });
    ws.send('x'.repeat(MAX_TERMINAL_FRAME_BYTES + 1));
    await closed;

    expect(fake.write).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(fake.detach).toHaveBeenCalled());
  }, TEST_TIMEOUT);

  it('closes a terminal socket when decoded input exceeds the character cap', async () => {
    const fake = fakeTerminal();
    const { ws } = await openFakeTerminal(fake);

    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on('close', (code: number, reason: Buffer) =>
        resolve({ code, reason: reason.toString() }),
      );
    });
    ws.send(
      JSON.stringify({
        type: 'input',
        data: 'x'.repeat(MAX_TERMINAL_INPUT_CHARS + 1),
      }),
    );
    const result = await closed;

    expect(result).toEqual({ code: 1009, reason: 'terminal input too large' });
    expect(fake.write).not.toHaveBeenCalled();
    expect(fake.detach).toHaveBeenCalled();
  }, TEST_TIMEOUT);

  it('ignores non-string terminal input and keeps the socket usable', async () => {
    const fake = fakeTerminal();
    const { ws } = await openFakeTerminal(fake);

    ws.send(JSON.stringify({ type: 'input', data: 42 }));
    ws.send(JSON.stringify({ type: 'input', data: 'ok' }));

    await vi.waitFor(() => expect(fake.write).toHaveBeenCalledWith('ok'));
    expect(fake.write).toHaveBeenCalledTimes(1);
    ws.terminate();
  }, TEST_TIMEOUT);

  it('writes a normal large paste below the input cap', async () => {
    const fake = fakeTerminal();
    const { ws } = await openFakeTerminal(fake);
    const data = 'p'.repeat(128 * 1024);

    ws.send(JSON.stringify({ type: 'input', data }));

    await vi.waitFor(() => expect(fake.write).toHaveBeenCalledWith(data));
    expect(fake.write).toHaveBeenCalledTimes(1);
    ws.terminate();
  }, TEST_TIMEOUT);

  it('buffers input sent before the terminal attach resolves', async () => {
    const fake = deferredTerminal();
    const { ws } = await openDeferredTerminal(fake);

    ws.send(JSON.stringify({ type: 'input', data: 'EARLY_INPUT' }));
    await flushSocketFrames();
    expect(fake.write).not.toHaveBeenCalled();

    fake.release();
    await vi.waitFor(() => expect(fake.write).toHaveBeenCalledWith('EARLY_INPUT'));
    expect(fake.write).toHaveBeenCalledTimes(1);

    ws.terminate();
    await vi.waitFor(() => expect(fake.detach).toHaveBeenCalledTimes(1));
  }, TEST_TIMEOUT);

  it('flushes pre-attach frames in arrival order', async () => {
    const fake = deferredTerminal();
    const { ws } = await openDeferredTerminal(fake);

    ws.send(JSON.stringify({ type: 'input', data: 'first' }));
    ws.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }));
    ws.send(JSON.stringify({ type: 'focus', cols: 120, rows: 40 }));
    ws.send(JSON.stringify({ type: 'input', data: 'second' }));
    await flushSocketFrames();
    expect(fake.actions).toEqual([]);

    fake.release();
    await vi.waitFor(() => expect(fake.actions).toHaveLength(4));
    expect(fake.actions).toEqual([
      { kind: 'write', data: 'first' },
      { kind: 'resize', cols: 100, rows: 30 },
      { kind: 'focus', cols: 120, rows: 40 },
      { kind: 'write', data: 'second' },
    ]);

    ws.terminate();
    await vi.waitFor(() => expect(fake.detach).toHaveBeenCalledTimes(1));
  }, TEST_TIMEOUT);

  it('ignores malformed frames while the terminal attach is pending', async () => {
    const fake = deferredTerminal();
    const { ws } = await openDeferredTerminal(fake);

    ws.send('not json');
    ws.send(JSON.stringify({ type: 'input', data: 42 }));
    ws.send(JSON.stringify({ type: 'unknown' }));
    ws.send(JSON.stringify({ type: 'input', data: 'after-malformed' }));
    await flushSocketFrames();
    expect(fake.actions).toEqual([]);

    fake.release();
    await vi.waitFor(() =>
      expect(fake.write).toHaveBeenCalledWith('after-malformed'),
    );
    expect(fake.actions).toEqual([{ kind: 'write', data: 'after-malformed' }]);

    ws.terminate();
    await vi.waitFor(() => expect(fake.detach).toHaveBeenCalledTimes(1));
  }, TEST_TIMEOUT);

  it('closes on oversized input received before the terminal attach resolves', async () => {
    const fake = deferredTerminal();
    const { ws } = await openDeferredTerminal(fake);

    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on('close', (code: number, reason: Buffer) =>
        resolve({ code, reason: reason.toString() }),
      );
    });
    ws.send(
      JSON.stringify({
        type: 'input',
        data: 'x'.repeat(MAX_TERMINAL_INPUT_CHARS + 1),
      }),
    );
    const result = await closed;

    expect(result).toEqual({ code: 1009, reason: 'terminal input too large' });
    expect(fake.write).not.toHaveBeenCalled();
    fake.release();
    await vi.waitFor(() => expect(fake.detach).toHaveBeenCalledTimes(1));
  }, TEST_TIMEOUT);

  it('bounds frames buffered before the terminal attach resolves', async () => {
    const fake = deferredTerminal();
    const { ws } = await openDeferredTerminal(fake);
    const frame = JSON.stringify({
      type: 'input',
      data: 'x'.repeat(MAX_TERMINAL_INPUT_CHARS),
    });
    const framesToOverflow =
      Math.floor(MAX_TERMINAL_PREATTACH_BYTES / Buffer.byteLength(frame)) + 1;

    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on('close', (code: number, reason: Buffer) =>
        resolve({ code, reason: reason.toString() }),
      );
    });
    for (let index = 0; index < framesToOverflow; index += 1) ws.send(frame);
    const result = await closed;

    expect(result).toEqual({
      code: 1009,
      reason: 'terminal pre-attach backlog exceeded',
    });
    expect(fake.write).not.toHaveBeenCalled();
    fake.release();
    await vi.waitFor(() => expect(fake.detach).toHaveBeenCalledTimes(1));
  }, TEST_TIMEOUT);

  it('drops buffered frames when the socket closes before attach resolves', async () => {
    const fake = deferredTerminal();
    const { ws } = await openDeferredTerminal(fake);

    const closed = new Promise<void>((resolve) => {
      ws.on('close', () => resolve());
    });
    ws.send(JSON.stringify({ type: 'input', data: 'LOST' }));
    ws.terminate();
    await closed;
    fake.release();

    await vi.waitFor(() => expect(fake.detach).toHaveBeenCalledTimes(1));
    expect(fake.write).not.toHaveBeenCalled();
  }, TEST_TIMEOUT);

  it('gives resize ownership to the focused terminal websocket', async () => {
    await makeApp();
    if (!open) throw new Error('no server');
    const server = open;
    const created = await call('POST', '/api/terminals', { cols: 80, rows: 24 });
    const sessionId = created.json().id as string;

    const framesA: Array<Record<string, unknown>> = [];
    const framesB: Array<Record<string, unknown>> = [];
    let marker = 0;

    const openTerminal = async (url: string, frames: Array<Record<string, unknown>>) =>
      server.app.injectWS(url, { headers: { host: '127.0.0.1' } }, {
        onInit: (client) => {
          client.on('message', (raw: Buffer) => {
            frames.push(JSON.parse(raw.toString()) as Record<string, unknown>);
          });
        },
      });

    const waitForReady = async (frames: Array<Record<string, unknown>>): Promise<void> => {
      await vi.waitFor(
        () => expect(frames.some((frame) => frame.t === 'ready')).toBe(true),
        { timeout: 3000 },
      );
    };

    const expectSize = async (
      ws: { send: (data: string) => void },
      frames: Array<Record<string, unknown>>,
      cols: number,
      rows: number,
    ): Promise<void> => {
      marker += 1;
      const tag = `HTTP_SIZE_${marker}`;
      ws.send(
        JSON.stringify({
          type: 'input',
          data: `printf "${tag}:%s\\n" "$(stty size)"\n`,
        }),
      );
      await vi.waitFor(
        () => {
          const output = frames
            .filter((frame) => frame.t === 'data')
            .map((frame) => String(frame.data))
            .join('');
          expect(output).toContain(`${tag}:${rows} ${cols}`);
        },
        { timeout: 3000 },
      );
    };

    const first = await openTerminal(
      `/ws/terminal?sessionId=${sessionId}&cols=80&rows=24`,
      framesA,
    );
    await waitForReady(framesA);
    first.send(JSON.stringify({ type: 'focus', cols: 80, rows: 24 }));
    await expectSize(first, framesA, 80, 24);

    const second = await openTerminal(
      `/ws/terminal?sessionId=${sessionId}&cols=120&rows=40`,
      framesB,
    );
    await waitForReady(framesB);
    second.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
    await expectSize(second, framesB, 80, 24);

    second.send(JSON.stringify({ type: 'focus', cols: 120, rows: 40 }));
    await expectSize(second, framesB, 120, 40);

    first.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }));
    await expectSize(first, framesA, 120, 40);

    first.terminate();
    second.terminate();
    expect((await call('DELETE', `/api/terminals/${sessionId}`)).status).toBe(204);
  }, TEST_TIMEOUT);

  it('creates, reads, and lists requests', async () => {
    await makeApp();

    const created = await call('POST', '/api/requests', { title: 'First', body: 'body text' });
    expect(created.status).toBe(201);
    const request = created.json() as { id: string; state: string };
    expect(request.state).toBe('clarify');

    const fetched = await call('GET', `/api/requests/${request.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.json().title).toBe('First');

    const listed = await call('GET', '/api/requests?view=intake');
    expect(listed.json()).toHaveLength(1);
  }, TEST_TIMEOUT);

  it('still allows manual requests with the same title', async () => {
    await makeApp();

    const first = await call('POST', '/api/requests', { title: 'Add login checks' });
    const second = await call('POST', '/api/requests', { title: 'Add login checks' });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect((await call('GET', '/api/requests')).json()).toHaveLength(2);
  }, TEST_TIMEOUT);

  it('returns an existing open request when an agent asks for a near-identical follow-up', async () => {
    const { h } = await makeApp();
    const cell = h.cells.create('Alpha');
    const existing = h.repo.create({ title: 'Add login checks', cellId: cell.id });
    const before = h.repo.require(existing.id).updatedAt;

    const matched = await call('POST', '/api/requests', {
      title: 'add `login` checks!',
      cellId: cell.id,
      dedupeOpen: true,
      sourceRequestId: 'source-1',
    });

    expect(matched.status).toBe(200);
    expect(matched.json()).toMatchObject({
      id: existing.id,
      title: 'Add login checks',
    });
    const request = matched.json() as { context: string };
    expect(request.context).toContain('source-1');
    expect(request.context).toContain('add `login` checks!');
    expect(h.repo.require(existing.id).updatedAt).toBe(before);
    expect((await call('GET', '/api/requests')).json()).toHaveLength(1);

    const repeat = await call('POST', '/api/requests', {
      title: 'Add login checks',
      cellId: cell.id,
      dedupeOpen: true,
      sourceRequestId: 'source-1',
    });
    expect(repeat.status).toBe(200);
    expect((h.repo.require(existing.id).context ?? '').match(/source-1/g)).toHaveLength(1);
  }, TEST_TIMEOUT);

  it('scopes agent follow-up dedupe to open same-cell same-repo work', async () => {
    const { h } = await makeApp();
    const cell = h.cells.create('Alpha');
    const otherCell = h.cells.create('Other');
    const closed = h.repo.create({ title: 'Fix login race', cellId: cell.id });
    h.db.prepare("UPDATE requests SET state = 'done' WHERE id = ?").run(closed.id);
    h.repo.create({ title: 'Fix login race', cellId: otherCell.id });
    h.repo.create({
      title: 'Fix login race',
      cellId: cell.id,
      targetRepo: 'https://github.com/example/repo',
    });

    const created = await call('POST', '/api/requests', {
      title: 'fix login race',
      cellId: cell.id,
      dedupeOpen: true,
      sourceRequestId: 'source-1',
    });

    expect(created.status).toBe(201);
    expect(created.json().title).toBe('fix login race');
  }, TEST_TIMEOUT);

  it('excludes the sourcing request from agent follow-up dedupe', async () => {
    const { h } = await makeApp();
    const source = h.repo.create({ title: 'Add login checks' });

    const created = await call('POST', '/api/requests', {
      title: 'Add login checks',
      dedupeOpen: true,
      sourceRequestId: source.id,
    });

    expect(created.status).toBe(201);
    expect(created.json().id).not.toBe(source.id);
  }, TEST_TIMEOUT);

  it('rejects a request pointed at a missing cell', async () => {
    const { h } = await makeApp();
    const cell = h.cells.create('Alpha');

    const missing = await call('POST', '/api/requests', { title: 'x', cellId: 'ghost' });
    expect(missing.status).toBe(404);
    expect(missing.json().error).toBe('not_found');

    const created = await call('POST', '/api/requests', { title: 'x', cellId: cell.id });
    expect(created.status).toBe(201);
    expect(created.json().cellId).toBe(cell.id);

    const badPatch = await call('PATCH', `/api/requests/${created.json().id}`, {
      cellId: 'ghost',
    });
    expect(badPatch.status).toBe(404);
  }, TEST_TIMEOUT);

  it('starts workflow turns without holding the response open when detach=1', async () => {
    const { h } = await makeApp({}, () => []);
    const startRequest = h.repo.create({ title: 'Detached start' });
    const dispatchRequest = h.repo.create({ title: 'Detached dispatch' });

    const started = await call(
      'POST',
      `/api/requests/${startRequest.id}/clarify/start?detach=1`,
    );
    expect(started.status).toBe(200);
    expect(started.json()).toEqual({ started: true });
    expect(h.engine.hasLive(startRequest.id)).toBe(true);

    const dispatched = await call(
      'POST',
      `/api/requests/${dispatchRequest.id}/dispatch?detach=1`,
    );
    expect(dispatched.status).toBe(200);
    expect(dispatched.json()).toEqual({ started: true });
    expect(h.repo.require(dispatchRequest.id).state).toBe('dispatch');

    await call('POST', `/api/requests/${startRequest.id}/drop`);
    await call('POST', `/api/requests/${dispatchRequest.id}/drop`);
  }, TEST_TIMEOUT);

  it('maps validation, missing, and illegal transitions to the documented codes', async () => {
    await makeApp();

    const invalid = await call('POST', '/api/requests', { title: '' });
    expect(invalid.status).toBe(400);
    expect(invalid.json().error).toBe('invalid');

    const missing = await call('GET', '/api/requests/nope');
    expect(missing.status).toBe(404);
    expect(missing.json().error).toBe('not_found');

    const created = await call('POST', '/api/requests', { title: 'x' });
    const { id } = created.json() as { id: string };

    const illegal = await call('POST', `/api/requests/${id}/transition`, { to: 'done' });
    expect(illegal.status).toBe(409);
    expect(illegal.json().error).toBe('illegal_transition');
  }, TEST_TIMEOUT);

  it('patches fields and clears unchecked on seen', async () => {
    const { h } = await makeApp();
    const request = h.repo.create({ title: 'Patch me' });
    h.repo.setUnchecked(request.id, true);

    const patched = await call('PATCH', `/api/requests/${request.id}`, {
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      skills: ['tdd'],
      kbDigest: false,
    });
    expect(patched.status).toBe(200);
    expect(patched.json()).toMatchObject({ model: 'claude-opus-5-5', effort: 'xhigh', kbDigest: false });
    expect(patched.json().skills).toEqual(['tdd']);

    const seen = await call('POST', `/api/requests/${request.id}/seen`);
    expect(seen.json().unchecked).toBe(false);
  }, TEST_TIMEOUT);

  it('reads and patches master settings through the API', async () => {
    const { h } = await makeApp();
    const before = await call('GET', '/api/config');
    expect(before.status).toBe(200);
    expect(before.json()).toMatchObject({
      path: h.config.configPath,
      master: { intervalMinutes: 5, idleMinutes: 10, enabled: true },
      usage: { retentionDays: 90 },
      retention: { masterEventsDays: 90, cellSummariesDays: 90, requestArtifactsDays: 30, budgetAlertsDays: 400, notificationEventsDays: 400, spendCapOverridesDays: 400 },
    });

    const patched = await call('PATCH', '/api/config', {
      master: { intervalMinutes: 7, enabled: false },
    });
    expect(patched.status).toBe(200);
    expect(patched.json().master).toMatchObject({
      intervalMinutes: 7,
      enabled: false,
      idleMinutes: 10,
    });

    const after = await call('GET', '/api/config');
    expect(after.json().master.intervalMinutes).toBe(7);

    const bad = await call('PATCH', '/api/config', { master: { intervalMinutes: 0 } });
    expect(bad.status).toBe(400);

    const usagePatch = await call('PATCH', '/api/config', {
      usage: { retentionDays: 30 },
    });
    expect(usagePatch.status).toBe(200);
    expect(usagePatch.json().usage).toEqual({ retentionDays: 30 });

    const afterUsage = await call('GET', '/api/config');
    expect(afterUsage.json()).toMatchObject({
      master: { intervalMinutes: 7 },
      usage: { retentionDays: 30 },
    });

    const badUsage = await call('PATCH', '/api/config', {
      usage: { retentionDays: -1 },
    });
    expect(badUsage.status).toBe(400);

    const retentionPatch = await call('PATCH', '/api/config', {
      retention: { masterEventsDays: 30 },
    });
    expect(retentionPatch.status).toBe(200);
    expect(retentionPatch.json().retention).toEqual({
      masterEventsDays: 30,
      cellSummariesDays: 90,
      requestArtifactsDays: 30,
      budgetAlertsDays: 400,
      notificationEventsDays: 400,
      spendCapOverridesDays: 400,
    });

    const afterRetention = await call('GET', '/api/config');
    expect(afterRetention.json()).toMatchObject({
      master: { intervalMinutes: 7 },
      usage: { retentionDays: 30 },
      retention: { masterEventsDays: 30, cellSummariesDays: 90, requestArtifactsDays: 30, budgetAlertsDays: 400, notificationEventsDays: 400, spendCapOverridesDays: 400 },
    });

    const summaryRetentionPatch = await call('PATCH', '/api/config', {
      retention: { cellSummariesDays: 30 },
    });
    expect(summaryRetentionPatch.status).toBe(200);
    expect(summaryRetentionPatch.json().retention).toEqual({
      masterEventsDays: 30,
      cellSummariesDays: 30,
      requestArtifactsDays: 30,
      budgetAlertsDays: 400,
      notificationEventsDays: 400,
      spendCapOverridesDays: 400,
    });

    const artifactPatch = await call('PATCH', '/api/config', {
      retention: { requestArtifactsDays: 7 },
    });
    expect(artifactPatch.status).toBe(200);
    expect(artifactPatch.json().retention).toEqual({
      masterEventsDays: 30,
      cellSummariesDays: 30,
      requestArtifactsDays: 7,
      budgetAlertsDays: 400,
      notificationEventsDays: 400,
      spendCapOverridesDays: 400,
    });

    const afterArtifact = await call('GET', '/api/config');
    expect(afterArtifact.json().retention).toEqual({
      masterEventsDays: 30,
      cellSummariesDays: 30,
      requestArtifactsDays: 7,
      budgetAlertsDays: 400,
      notificationEventsDays: 400,
      spendCapOverridesDays: 400,
    });

    const budgetAlertsPatch = await call('PATCH', '/api/config', {
      retention: { budgetAlertsDays: 30 },
    });
    expect(budgetAlertsPatch.status).toBe(200);
    expect(budgetAlertsPatch.json().retention).toEqual({
      masterEventsDays: 30,
      cellSummariesDays: 30,
      requestArtifactsDays: 7,
      budgetAlertsDays: 30,
      notificationEventsDays: 400,
      spendCapOverridesDays: 400,
    });

    const notificationEventsPatch = await call('PATCH', '/api/config', {
      retention: { notificationEventsDays: 30 },
    });
    expect(notificationEventsPatch.status).toBe(200);
    expect(notificationEventsPatch.json().retention).toEqual({
      masterEventsDays: 30,
      cellSummariesDays: 30,
      requestArtifactsDays: 7,
      budgetAlertsDays: 30,
      notificationEventsDays: 30,
      spendCapOverridesDays: 400,
    });

    const spendCapOverridesPatch = await call('PATCH', '/api/config', {
      retention: { spendCapOverridesDays: 60 },
    });
    expect(spendCapOverridesPatch.status).toBe(200);
    expect(spendCapOverridesPatch.json().retention).toEqual({
      masterEventsDays: 30,
      cellSummariesDays: 30,
      requestArtifactsDays: 7,
      budgetAlertsDays: 30,
      notificationEventsDays: 30,
      spendCapOverridesDays: 60,
    });

    const afterSpendCapOverrides = await call('GET', '/api/config');
    expect(afterSpendCapOverrides.json().retention).toEqual({
      masterEventsDays: 30,
      cellSummariesDays: 30,
      requestArtifactsDays: 7,
      budgetAlertsDays: 30,
      notificationEventsDays: 30,
      spendCapOverridesDays: 60,
    });

    const badRetention = await call('PATCH', '/api/config', {
      retention: { masterEventsDays: 1.5 },
    });
    expect(badRetention.status).toBe(400);

    const badCellSummaries = await call('PATCH', '/api/config', {
      retention: { cellSummariesDays: -1 },
    });
    expect(badCellSummaries.status).toBe(400);

    const badArtifacts = await call('PATCH', '/api/config', {
      retention: { requestArtifactsDays: 3651 },
    });
    expect(badArtifacts.status).toBe(400);

    const badBudgetAlerts = await call('PATCH', '/api/config', {
      retention: { budgetAlertsDays: -1 },
    });
    expect(badBudgetAlerts.status).toBe(400);

    for (const bad of [-1, 1.5, 3651, 'x']) {
      const response = await call('PATCH', '/api/config', {
        retention: { notificationEventsDays: bad },
      });
      expect(response.status).toBe(400);
    }

    for (const bad of [-1, 1.5, 3651, 'x']) {
      const response = await call('PATCH', '/api/config', {
        retention: { spendCapOverridesDays: bad },
      });
      expect(response.status).toBe(400);
    }
    const finalConfig = await call('GET', '/api/config');
    expect(finalConfig.json().retention.spendCapOverridesDays).toBe(60);
  }, TEST_TIMEOUT);

  it('reports recovered settings warnings until the next save', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { h } = await makeApp(
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        JSON.stringify({ budget: { alertAtPercent: 0 } }),
      );

      const before = await call('GET', '/api/config');
      expect(before.status).toBe(200);
      expect(before.json()).toMatchObject({ path: h.config.configPath });
      expect(before.json().preservedPath).toBeNull();
      expect(before.json().warnings).toEqual([
        { block: 'budget', message: expect.any(String) },
      ]);
      expect(before.json().budget).toEqual({
        monthlyUsd: null,
        alertAtPercent: 80,
        pauseOnExceeded: false,
        pauseOnUnknownCost: false,
      });

      const rejected = await call('PATCH', '/api/config', {
        budget: { alertAtPercent: 0 },
      });
      expect(rejected.status).toBe(400);
      const still = await call('GET', '/api/config');
      expect(still.json().warnings).toHaveLength(1);

      const saved = await call('PATCH', '/api/config', {
        master: { intervalMinutes: 7 },
      });
      expect(saved.status).toBe(200);
      expect(saved.json().warnings).toEqual([]);
      const after = await call('GET', '/api/config');
      expect(after.json().warnings).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('reports one whole-file warning when the settings file is not JSON', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await makeApp({}, undefined, undefined, undefined, undefined, '{not json');
      const response = await call('GET', '/api/config');
      expect(response.status).toBe(200);
      expect(response.json().warnings).toEqual([
        { block: null, message: expect.stringContaining('JSON') },
      ]);
    } finally {
      warn.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('reports the preserved settings path after a save replaces an unusable file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const original =
        '{"notifications":{"webhook":{"enabled":true,"url":"https://hooks.example.test/x",' +
        '"format":"json","secret":"super-secret-sentinel"}},"budget":{"alertAtPercent":0';
      const { h } = await makeApp({}, undefined, undefined, undefined, undefined, original);

      const before = await call('GET', '/api/config');
      expect(before.status).toBe(200);
      expect(before.json().preservedPath).toBeNull();
      expect(before.json().preservedCopies).toEqual([]);
      expect(JSON.stringify(before.json())).not.toContain('super-secret-sentinel');

      const saved = await call('PATCH', '/api/config', { master: { intervalMinutes: 7 } });
      expect(saved.status).toBe(200);
      const preservedPath = saved.json().preservedPath as string;
      expect(typeof preservedPath).toBe('string');
      expect(preservedPath).not.toBe(h.config.configPath);
      expect(preservedPath.startsWith(`${h.config.configPath}.invalid-`)).toBe(true);
      expect(saved.json().preservedCopies).toEqual([preservedPath]);
      expect(readFileSync(preservedPath, 'utf8')).toBe(original);
      expect(JSON.stringify(saved.json())).not.toContain('super-secret-sentinel');

      const after = await call('GET', '/api/config');
      expect(after.json().preservedPath).toBe(preservedPath);
      expect(after.json().preservedCopies).toEqual([preservedPath]);
      expect(JSON.stringify(after.json())).not.toContain('super-secret-sentinel');

      // Later saves in the same process reuse the same copy and keep naming it.
      const again = await call('PATCH', '/api/config', { master: { intervalMinutes: 8 } });
      expect(again.json().preservedPath).toBe(preservedPath);
      expect(again.json().preservedCopies).toEqual([preservedPath]);
      const copies = readdirSync(path.dirname(h.config.configPath)).filter((name) =>
        name.startsWith(`${path.basename(h.config.configPath)}.invalid-`),
      );
      expect(copies).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('lists existing preserved settings copies before any save in this process', async () => {
    const { h } = await makeApp();
    const base = `${h.config.configPath}.invalid-2026-01-01T00-00-00-000Z`;
    writeFileSync(`${base}-2`, 'older-preserved-secret');
    writeFileSync(base, 'base-preserved-secret');
    writeFileSync(`${base}-10`, 'newer-preserved-secret');

    const response = await call('GET', '/api/config');
    expect(response.status).toBe(200);
    expect(response.json().preservedPath).toBeNull();
    expect(response.json().preservedCopies).toEqual([`${base}-10`, `${base}-2`, base]);
    expect(response.json().preservedCopies).not.toContain(h.config.configPath);
    expect(JSON.stringify(response.json())).not.toContain('preserved-secret');
  }, TEST_TIMEOUT);

  it('reads and patches budget settings and exposes budget status', async () => {
    await makeApp();
    const before = await call('GET', '/api/config');
    expect(before.json().budget).toEqual({
      monthlyUsd: null,
      alertAtPercent: 80,
      pauseOnExceeded: false,
      pauseOnUnknownCost: false,
    });

    const patched = await call('PATCH', '/api/config', {
      budget: { monthlyUsd: 250.5, alertAtPercent: 90 },
    });
    expect(patched.status).toBe(200);
    expect(patched.json().budget).toEqual({
      monthlyUsd: 250.5,
      alertAtPercent: 90,
      pauseOnExceeded: false,
      pauseOnUnknownCost: false,
    });

    const budgets = await call('GET', '/api/budgets');
    expect(budgets.status).toBe(200);
    expect(budgets.json()).not.toHaveProperty('usageAvailable');
    expect(budgets.json()).toMatchObject({
      alertAtPercent: 90,
      alerts: [],
    });
    expect(budgets.json().statuses).toHaveLength(1);
    expect(budgets.json().statuses[0]).toMatchObject({
      scope: 'overall',
      budgetUsd: 250.5,
      spendUsd: 0,
      state: 'ok',
    });

    for (const budget of [
      { monthlyUsd: 0 },
      { monthlyUsd: -1 },
      { monthlyUsd: 1_000_001 },
      { alertAtPercent: 0 },
      { alertAtPercent: 101 },
      { alertAtPercent: 80.5 },
    ]) {
      const bad = await call('PATCH', '/api/config', { budget });
      expect(bad.status).toBe(400);
    }

    const missing = await call('POST', '/api/budgets/alerts/ghost/ack');
    expect(missing.status).toBe(404);
  }, TEST_TIMEOUT);

  it('returns 409 before a turn when a cell hard cap is exceeded', async () => {
    await makeApp();
    const cell = await call('POST', '/api/cells', {
      name: 'Capped',
      monthlyBudgetUsd: 1,
      pauseOnExceeded: true,
    });
    expect(cell.status).toBe(201);
    const cellId = (cell.json() as { id: string }).id;
    const request = await call('POST', '/api/requests', { title: 'Blocked', cellId });
    const requestId = (request.json() as { id: string }).id;
    open?.h.usage.record({
      turnId: 'cap-turn',
      sessionId: 'cap-session',
      scope: 'request',
      cellId,
      requestId,
      model: null,
      effort: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: 2,
      createdAt: Date.now(),
    });

    const budgets = await call('GET', '/api/budgets');
    expect((budgets.json() as { pauses: unknown[] }).pauses).toHaveLength(1);

    const refused = await call('POST', `/api/requests/${requestId}/clarify/start`);
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({
      error: 'spend_cap',
      scope: 'cell',
      cellId,
      budgetUsd: 1,
      spendUsd: 2,
    });
    const after = open!.h.repo.require(requestId);
    expect(after.clarifyStarted).toBe(false);
    expect(after.agentStatus).toBe('none');
    expect(after.state).toBe('clarify');
  }, TEST_TIMEOUT);


  it('stops a live sibling when a completed turn crosses the overall cap', async () => {
    await makeApp(
      {},
      (text) =>
        text.includes('slow work')
          ? []
          : [initLine('fast-session'), resultLine('ok', { input_tokens: 10, output_tokens: 5 }, 1)],
    );
    const patched = await call('PATCH', '/api/config', {
      budget: { monthlyUsd: 1, alertAtPercent: 80, pauseOnExceeded: true },
    });
    expect(patched.status).toBe(200);
    const h = open!.h;
    const first = await call('POST', '/api/requests', { title: 'Slow' });
    const second = await call('POST', '/api/requests', { title: 'Fast' });
    const firstId = (first.json() as { id: string }).id;
    const secondId = (second.json() as { id: string }).id;

    const slow = await h.engine.send(firstId, 'slow work');
    await settle();
    const slowProcess = h.harness.process;
    const fast = await h.engine.send(secondId, 'fast work');
    await fast.promise;
    await settle();

    expect(fast.stoppedBy).toBeNull();
    expect(slow.stoppedBy).toMatchObject({ scope: 'overall' });
    expect(slow.events.some((event) => event.t === 'paused')).toBe(true);
    expect(slowProcess?.killed).toBe(true);
    expect(h.repo.require(firstId).agentStatus).toBe('idle');

    const refused = await call('POST', `/api/requests/${firstId}/clarify/send`, {
      text: 'continue',
    });
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({ error: 'spend_cap', scope: 'overall' });
  }, TEST_TIMEOUT);

  it('keeps a live turn running while an active override covers its cap', async () => {
    await makeApp(
      {},
      (text) =>
        text.includes('slow work')
          ? []
          : [initLine('fast-session'), resultLine('ok', { input_tokens: 10, output_tokens: 5 }, 2)],
    );
    const patched = await call('PATCH', '/api/config', {
      budget: { monthlyUsd: 1, alertAtPercent: 80, pauseOnExceeded: true },
    });
    expect(patched.status).toBe(200);

    const granted = await call('POST', '/api/budgets/overrides', {
      scope: 'overall',
      minutes: 60,
    });
    expect(granted.status).toBe(201);
    const overrideId = (granted.json() as { override: { id: string } }).override.id;

    const h = open!.h;
    const first = await call('POST', '/api/requests', { title: 'Slow' });
    const second = await call('POST', '/api/requests', { title: 'Fast' });
    const firstId = (first.json() as { id: string }).id;
    const secondId = (second.json() as { id: string }).id;

    const slow = await h.engine.send(firstId, 'slow work');
    await settle();
    const slowProcess = h.harness.process;

    const fast = await h.engine.send(secondId, 'fast work');
    await fast.promise;
    await settle();

    expect(fast.stoppedBy).toBeNull();
    expect(slow.stoppedBy).toBeNull();
    expect(slowProcess?.killed).toBe(false);
    expect(h.engine.liveTurns().map((turn) => turn.id)).toContain(firstId);
    expect(slow.events).toEqual([]);
    expect(h.engine.transcript(firstId).some((message) => message.text.startsWith('⏸'))).toBe(false);
    expect(h.repo.require(firstId).agentStatus).toBe('working');

    const budgets = await call('GET', '/api/budgets');
    const body = budgets.json() as {
      statuses: Array<{ scope: string; paused: boolean; overrideId: string | null }>;
      pauses: unknown[];
      overrides: Array<{ id: string }>;
    };
    expect(body.statuses[0]).toMatchObject({
      scope: 'overall',
      paused: true,
      overrideId,
    });
    expect(body.pauses).toHaveLength(1);
    expect(body.overrides).toContainEqual(expect.objectContaining({ id: overrideId }));

    const revoked = await call('DELETE', `/api/budgets/overrides/${overrideId}`);
    expect(revoked.status).toBe(200);
    await slow.promise;
    await settle();

    expect(slow.stoppedBy).toMatchObject({ scope: 'overall' });
    expect(slowProcess?.killed).toBe(true);
    expect(h.repo.require(firstId).agentStatus).toBe('idle');
    expect(
      h.engine.transcript(firstId).filter((message) => message.text.startsWith('⏸')),
    ).toHaveLength(1);
    expect(slow.events.map((event) => event.t)).toEqual(['paused', 'done']);
  }, TEST_TIMEOUT);

  it('stops a live turn when its covering override expires at the next evaluation', async () => {
    await makeApp({}, () => []);
    const start = Date.UTC(2026, 10, 15, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const patched = await call('PATCH', '/api/config', {
        budget: { monthlyUsd: 1, alertAtPercent: 80, pauseOnExceeded: true },
      });
      expect(patched.status).toBe(200);

      const granted = await call('POST', '/api/budgets/overrides', {
        scope: 'overall',
        minutes: 1,
      });
      expect(granted.status).toBe(201);
      const override = (granted.json() as { override: { id: string; expiresAt: number } })
        .override;
      expect(override.expiresAt).toBe(start + 60_000);

      const h = open!.h;
      h.usage.record({
        turnId: 'expiry-spend',
        sessionId: 'expiry-session',
        scope: 'request',
        cellId: null,
        requestId: null,
        model: null,
        effort: null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheReadReported: true,
        cacheWriteReported: true,
        reasoningTokens: 0,
        costUsd: 2,
        createdAt: start,
      });

      const request = await call('POST', '/api/requests', { title: 'Live' });
      const requestId = (request.json() as { id: string }).id;
      const turn = await h.engine.send(requestId, 'work');
      await settle();
      const proc = h.harness.process;

      // The 60-second budget timer calls evaluate() with no argument.
      open!.budgets.evaluate();
      expect(turn.stoppedBy).toBeNull();
      expect(proc?.killed).toBe(false);
      expect(h.engine.liveTurns().map((live) => live.id)).toContain(requestId);
      expect(turn.events).toEqual([]);
      expect(
        h.engine.transcript(requestId).some((message) => message.text.startsWith('⏸')),
      ).toBe(false);
      expect(h.repo.require(requestId).agentStatus).toBe('working');

      const covered = (await call('GET', '/api/budgets')).json() as {
        statuses: Array<{ scope: string; paused: boolean; overrideId: string | null }>;
        overrides: Array<{ id: string }>;
      };
      expect(covered.statuses[0]).toMatchObject({
        scope: 'overall',
        paused: true,
        overrideId: override.id,
      });
      expect(covered.overrides).toContainEqual(expect.objectContaining({ id: override.id }));

      clock.mockReturnValue(start + 60_000);
      open!.budgets.evaluate();

      // Cancellation runs synchronously from evaluation. Assert before awaiting
      // the turn so a missed stop fails here instead of hanging on the promise.
      expect(turn.stoppedBy).toMatchObject({ scope: 'overall' });
      expect(proc?.killed).toBe(true);

      await turn.promise;
      await settle();

      expect(h.repo.require(requestId).agentStatus).toBe('idle');
      expect(
        h.engine.transcript(requestId).filter((message) => message.text.startsWith('⏸')),
      ).toHaveLength(1);
      expect(turn.events.map((event) => event.t)).toEqual(['paused', 'done']);

      const expired = (await call('GET', '/api/budgets')).json() as {
        statuses: Array<{ scope: string; paused: boolean; overrideId: string | null }>;
        pauses: unknown[];
        overrides: Array<{ id: string }>;
      };
      expect(expired.statuses[0]).toMatchObject({
        scope: 'overall',
        paused: true,
        overrideId: null,
      });
      expect(expired.pauses).toHaveLength(1);
      expect(expired.overrides).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('stops a live turn when a cell patch enables its cap', async () => {
    await makeApp({}, () => []);
    const cell = await call('POST', '/api/cells', {
      name: 'Capped',
      monthlyBudgetUsd: 1,
    });
    const cellId = (cell.json() as { id: string }).id;
    const request = await call('POST', '/api/requests', { title: 'Live', cellId });
    const requestId = (request.json() as { id: string }).id;
    open?.h.usage.record({
      turnId: 'cell-spend',
      sessionId: 'cell-session',
      scope: 'request',
      cellId,
      requestId,
      model: null,
      effort: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: 2,
      createdAt: Date.now(),
    });

    const turn = await open!.h.engine.send(requestId, 'work');
    await settle();
    const proc = open!.h.harness.process;

    const patched = await call('PATCH', `/api/cells/${cellId}`, { pauseOnExceeded: true });
    expect(patched.status).toBe(200);
    await turn.promise;
    await settle();

    expect(turn.stoppedBy).toMatchObject({ scope: 'cell', cellId });
    expect(proc?.killed).toBe(true);
    expect(open!.h.repo.require(requestId).agentStatus).toBe('idle');
    expect(open!.h.engine.transcript(requestId).some((message) => message.text.startsWith('⏸'))).toBe(
      true,
    );
  }, TEST_TIMEOUT);

  it('stops a live turn when its spend-cap override is revoked', async () => {
    await makeApp({}, () => []);
    const cell = await call('POST', '/api/cells', {
      name: 'Snoozed',
      monthlyBudgetUsd: 1,
      pauseOnExceeded: true,
    });
    const cellId = (cell.json() as { id: string }).id;
    const request = await call('POST', '/api/requests', { title: 'Live', cellId });
    const requestId = (request.json() as { id: string }).id;
    open?.h.usage.record({
      turnId: 'snooze-spend',
      sessionId: 'snooze-session',
      scope: 'request',
      cellId,
      requestId,
      model: null,
      effort: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: 2,
      createdAt: Date.now(),
    });

    const granted = await call('POST', '/api/budgets/overrides', {
      scope: 'cell',
      cellId,
      minutes: 60,
    });
    expect(granted.status).toBe(201);
    const overrideId = (granted.json() as { override: { id: string } }).override.id;

    const turn = await open!.h.engine.send(requestId, 'work');
    await settle();
    const proc = open!.h.harness.process;

    const revoked = await call('DELETE', `/api/budgets/overrides/${overrideId}`);
    expect(revoked.status).toBe(200);
    await turn.promise;
    await settle();

    expect(turn.stoppedBy).toMatchObject({ scope: 'cell', cellId });
    expect(proc?.killed).toBe(true);
    expect(open!.h.repo.require(requestId).agentStatus).toBe('idle');
    expect(open!.h.engine.transcript(requestId).some((message) => message.text.startsWith('⏸'))).toBe(
      true,
    );
  }, TEST_TIMEOUT);

  it('does not evaluate budgets when granting an override but does on revoke', async () => {
    await makeApp();
    const cell = await call('POST', '/api/cells', {
      name: 'Evaluation seam',
      monthlyBudgetUsd: 1,
      pauseOnExceeded: true,
    });
    const cellId = (cell.json() as { id: string }).id;
    // Cell creation is a policy edit and evaluates intentionally; only the
    // override routes are under test here.
    const evaluate = vi.spyOn(open!.budgets, 'evaluate');

    const granted = await call('POST', '/api/budgets/overrides', {
      scope: 'cell',
      cellId,
      minutes: 60,
    });
    expect(granted.status).toBe(201);
    expect(evaluate).not.toHaveBeenCalled();

    const overrideId = (granted.json() as { override: { id: string } }).override.id;
    const revoked = await call('DELETE', `/api/budgets/overrides/${overrideId}`);
    expect(revoked.status).toBe(200);
    expect(evaluate).toHaveBeenCalledTimes(1);
  }, TEST_TIMEOUT);

  it('refuses a new turn with an unknown-cost reason when the cap is strict', async () => {
    await makeApp();
    const cell = await call('POST', '/api/cells', {
      name: 'Strict',
      monthlyBudgetUsd: 100,
      pauseOnExceeded: true,
      pauseOnUnknownCost: true,
    });
    const cellId = (cell.json() as { id: string }).id;
    const request = await call('POST', '/api/requests', { title: 'Blocked', cellId });
    const requestId = (request.json() as { id: string }).id;
    open?.h.usage.record({
      turnId: 'unknown-turn',
      sessionId: 'unknown-session',
      scope: 'request',
      cellId,
      requestId,
      model: 'unknown-model',
      effort: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: null,
      createdAt: Date.now(),
    });

    const budgets = await call('GET', '/api/budgets');
    const body = budgets.json() as {
      pauses: Array<{ reason: string; unpricedTurns: number }>;
    };
    expect(body.pauses).toMatchObject([
      { reason: 'unknown_cost', unpricedTurns: 1 },
    ]);

    const refused = await call('POST', `/api/requests/${requestId}/clarify/start`);
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({
      error: 'spend_cap',
      reason: 'unknown_cost',
      scope: 'cell',
      cellId,
      budgetUsd: 100,
      spendUsd: 0,
      unpricedTurns: 1,
    });
    const after = open!.h.repo.require(requestId);
    expect(after.clarifyStarted).toBe(false);
    expect(after.agentStatus).toBe('none');
    expect(after.state).toBe('clarify');
  }, TEST_TIMEOUT);

  it('refuses manual master and summary runs when the overall cap is exceeded', async () => {
    await makeApp();
    const cell = await call('POST', '/api/cells', { name: 'Capped' });
    const cellId = (cell.json() as { id: string }).id;
    const patched = await call('PATCH', '/api/config', {
      budget: { monthlyUsd: 1, alertAtPercent: 80, pauseOnExceeded: true },
    });
    expect(patched.json()).toMatchObject({
      budget: { monthlyUsd: 1, pauseOnExceeded: true },
    });
    open?.h.usage.record({
      turnId: 'cap-overall',
      sessionId: 'cap-session',
      scope: 'master',
      cellId,
      requestId: null,
      model: null,
      effort: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: 2,
      createdAt: Date.now(),
    });

    const master = await call('POST', `/api/master/run?cellId=${cellId}`);
    expect(master.status).toBe(409);
    expect(master.json()).toMatchObject({ error: 'spend_cap', scope: 'overall' });

    const summary = await call('POST', `/api/summaries/run?cellId=${cellId}`);
    expect(summary.status).toBe(409);
    expect(summary.json()).toMatchObject({ error: 'spend_cap', scope: 'overall' });
  }, TEST_TIMEOUT);

  it('persists the cell pause and strict flags through create and patch', async () => {
    await makeApp();
    const created = await call('POST', '/api/cells', {
      name: 'Capped',
      monthlyBudgetUsd: 10,
      pauseOnExceeded: true,
      pauseOnUnknownCost: true,
    });
    expect(created.json()).toMatchObject({
      monthlyBudgetUsd: 10,
      pauseOnExceeded: true,
      pauseOnUnknownCost: true,
    });
    const id = (created.json() as { id: string }).id;

    const off = await call('PATCH', `/api/cells/${id}`, {
      pauseOnExceeded: false,
      pauseOnUnknownCost: false,
    });
    expect(off.json()).toMatchObject({
      pauseOnExceeded: false,
      pauseOnUnknownCost: false,
    });
    const on = await call('PATCH', `/api/cells/${id}`, {
      pauseOnExceeded: true,
      pauseOnUnknownCost: true,
    });
    expect(on.json()).toMatchObject({
      pauseOnExceeded: true,
      pauseOnUnknownCost: true,
    });

    const patched = await call('PATCH', '/api/config', {
      budget: {
        monthlyUsd: 100,
        alertAtPercent: 80,
        pauseOnExceeded: true,
        pauseOnUnknownCost: true,
      },
    });
    expect(patched.json()).toMatchObject({
      budget: { pauseOnUnknownCost: true },
    });
    const config = await call('GET', '/api/config');
    expect(config.json()).toMatchObject({
      budget: { pauseOnUnknownCost: true },
    });
  }, TEST_TIMEOUT);

  it('grants, extends, and revokes a spend cap override through HTTP', async () => {
    const { h } = (await makeApp())!;
    const cell = await call('POST', '/api/cells', {
      name: 'Capped',
      monthlyBudgetUsd: 1,
      pauseOnExceeded: true,
    });
    const cellId = (cell.json() as { id: string }).id;
    const request = await call('POST', '/api/requests', { title: 'Capped work', cellId });
    const requestId = (request.json() as { id: string }).id;
    h.usage.record({
      turnId: 'cap-override-turn',
      sessionId: 'cap-override-session',
      scope: 'request',
      cellId,
      requestId,
      model: null,
      effort: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: 2,
      createdAt: Date.now(),
    });

    const refused = await call('POST', `/api/requests/${requestId}/clarify/start`);
    expect(refused.status).toBe(409);
    expect(open!.admission(cellId)).toMatchObject({ scope: 'cell' });

    for (const body of [
      { scope: 'cell', cellId, minutes: 0 },
      { scope: 'overall', cellId, minutes: 60 },
      { scope: 'cell', minutes: 60 },
      { scope: 'cell', cellId, minutes: 60, note: 'x'.repeat(281) },
    ]) {
      const bad = await call('POST', '/api/budgets/overrides', body);
      expect(bad.status).toBe(400);
    }

    const unconfigured = await call('POST', '/api/budgets/overrides', {
      scope: 'overall',
      minutes: 60,
    });
    expect(unconfigured.status).toBe(409);
    expect(unconfigured.json()).toMatchObject({ error: 'cap_not_configured' });

    const granted = await call('POST', '/api/budgets/overrides', {
      scope: 'cell',
      cellId,
      minutes: 60,
      note: 'release review',
    });
    expect(granted.status).toBe(201);
    const override = granted.json().override as {
      id: string;
      expiresAt: number;
    };
    expect(granted.json()).toMatchObject({
      created: true,
      override: {
        scope: 'cell',
        cellId,
        cellName: 'Capped',
        note: 'release review',
      },
    });
    expect(open!.admission(cellId)).toBeNull();

    const extended = await call('POST', '/api/budgets/overrides', {
      scope: 'cell',
      cellId,
      minutes: 120,
    });
    expect(extended.status).toBe(200);
    expect(extended.json()).toMatchObject({
      created: false,
      override: { id: override.id },
    });
    expect(extended.json().override.expiresAt as number).toBeGreaterThan(
      override.expiresAt,
    );

    const budgets = await call('GET', '/api/budgets');
    expect(budgets.json()).toMatchObject({
      overrides: [expect.objectContaining({ id: override.id })],
    });
    expect(budgets.json().statuses[0]).toMatchObject({
      scope: 'cell',
      cellId,
      paused: true,
      overrideId: override.id,
    });

    const revoked = await call('DELETE', `/api/budgets/overrides/${override.id}`);
    expect(revoked.status).toBe(200);
    expect(revoked.json().override.revokedAt).toEqual(expect.any(Number));
    expect(open!.admission(cellId)).toMatchObject({ scope: 'cell' });

    expect((await call('DELETE', `/api/budgets/overrides/${override.id}`)).status).toBe(200);
    expect((await call('DELETE', '/api/budgets/overrides/ghost')).status).toBe(404);

    const after = await call('POST', `/api/requests/${requestId}/clarify/start`);
    expect(after.status).toBe(409);
    const state = h.repo.require(requestId);
    expect(state.clarifyStarted).toBe(false);
    expect(state.agentStatus).toBe('none');
  }, TEST_TIMEOUT);

  it('returns spend cap override history with states, filters, and validation', async () => {
    const { h } = await makeApp();
    const empty = await call('GET', '/api/budgets/overrides/history');
    expect(empty.status).toBe(200);
    expect(empty.json()).toEqual({ overrides: [], total: 0, limit: 20, offset: 0 });

    const cell = await call('POST', '/api/cells', {
      name: 'History Alpha',
      monthlyBudgetUsd: 1,
      pauseOnExceeded: true,
    });
    const cellId = (cell.json() as { id: string }).id;
    const other = await call('POST', '/api/cells', {
      name: 'History Beta',
      monthlyBudgetUsd: 1,
      pauseOnExceeded: true,
    });
    const otherId = (other.json() as { id: string }).id;

    const granted = await call('POST', '/api/budgets/overrides', {
      scope: 'cell',
      cellId,
      minutes: 60,
      note: 'active window',
    });
    const activeId = (granted.json() as { override: { id: string } }).override.id;
    const extended = await call('POST', '/api/budgets/overrides', {
      scope: 'cell',
      cellId,
      minutes: 120,
    });
    expect(extended.status).toBe(200);

    const revokedGrant = await call('POST', '/api/budgets/overrides', {
      scope: 'cell',
      cellId: otherId,
      minutes: 60,
      note: 'ended early',
    });
    const revokedId = (revokedGrant.json() as { override: { id: string } }).override.id;
    expect((await call('DELETE', `/api/budgets/overrides/${revokedId}`)).status).toBe(200);

    const now = Date.now();
    const period = budgetPeriod(now);
    const periodDate = new Date(period.start);
    const priorStart = Date.UTC(
      periodDate.getUTCFullYear(),
      periodDate.getUTCMonth() - 1,
      1,
    );
    const repo = new SpendCapOverrideRepository(h.db);
    const expired = repo.grant(
      {
        scope: 'overall',
        scopeId: '',
        periodStart: priorStart,
        expiresAt: priorStart + 1000,
        note: 'prior month',
      },
      now - 1000,
    );

    const history = await call('GET', '/api/budgets/overrides/history');
    expect(history.status).toBe(200);
    const body = history.json() as {
      overrides: Array<{
        id: string;
        state: string;
        cellName: string | null;
        extensionCount: number;
        lastExtendedAt: number | null;
      }>;
      total: number;
      limit: number;
      offset: number;
    };
    expect(body).toMatchObject({ total: 3, limit: 20, offset: 0 });
    expect(body.overrides.find((item) => item.id === activeId)).toMatchObject({
      state: 'active',
      cellName: 'History Alpha',
      extensionCount: 1,
      lastExtendedAt: expect.any(Number),
    });
    expect(body.overrides.find((item) => item.id === revokedId)).toMatchObject({
      state: 'revoked',
      cellName: 'History Beta',
      extensionCount: 0,
      lastExtendedAt: null,
    });
    expect(body.overrides.find((item) => item.id === expired.record.id)).toMatchObject({
      state: 'expired',
      cellName: null,
      extensionCount: 0,
      lastExtendedAt: null,
    });

    const revokedHistory = await call(
      'GET',
      '/api/budgets/overrides/history?state=revoked',
    );
    expect(revokedHistory.json()).toMatchObject({
      total: 1,
      overrides: [expect.objectContaining({ id: revokedId })],
    });
    const cellHistory = await call(
      'GET',
      `/api/budgets/overrides/history?scope=cell&cellId=${encodeURIComponent(otherId)}`,
    );
    expect(cellHistory.json()).toMatchObject({
      total: 1,
      overrides: [expect.objectContaining({ id: revokedId })],
    });
    const currentHistory = await call(
      'GET',
      `/api/budgets/overrides/history?from=${period.start}`,
    );
    expect(currentHistory.json().total).toBe(2);
    const page = await call('GET', '/api/budgets/overrides/history?limit=1&offset=2');
    expect(page.json()).toMatchObject({ total: 3, limit: 1, offset: 2 });
    expect(page.json().overrides).toHaveLength(1);

    for (const query of [
      'scope=team',
      'state=gone',
      'scope=overall&cellId=abc',
      'from=20&to=10',
      'limit=0',
      'limit=101',
      'offset=-1',
    ]) {
      const bad = await call('GET', `/api/budgets/overrides/history?${query}`);
      expect(bad.status).toBe(400);
      expect(bad.json()).toMatchObject({ error: 'invalid' });
    }

    const budgets = await call('GET', '/api/budgets');
    expect(budgets.json()).toMatchObject({
      overrides: [expect.objectContaining({ id: activeId })],
    });
  }, TEST_TIMEOUT);

  it('patches, redacts, and reloads webhook settings', async () => {
    const { h } = await makeApp();

    const before = await call('GET', '/api/config');
    expect(before.json().notifications.webhook).toEqual({
      enabled: false,
      url: null,
      format: 'json',
      secret: null,
      secretSet: false,
    });

    const patched = await call('PATCH', '/api/config', {
      notifications: {
        webhook: {
          enabled: true,
          url: 'https://hooks.example.test/budget',
          format: 'slack',
          secret: '0123456789abcdef',
        },
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.json().notifications.webhook).toEqual({
      enabled: true,
      url: 'https://hooks.example.test/budget',
      format: 'slack',
      secret: null,
      secretSet: true,
    });
    expect(patched.text).not.toContain('0123456789abcdef');

    const reloaded = new SettingsStore(h.config.configPath).get();
    expect(reloaded.notifications.webhook).toEqual({
      enabled: true,
      url: 'https://hooks.example.test/budget',
      format: 'slack',
      secret: '0123456789abcdef',
    });
    expect(reloaded.budget).toEqual({
      monthlyUsd: null,
      alertAtPercent: 80,
      pauseOnExceeded: false,
      pauseOnUnknownCost: false,
    });
    expect(readFileSync(h.config.configPath, 'utf8')).toContain('0123456789abcdef');

    for (const webhook of [
      { enabled: true, url: null },
      { url: 'http://example.com/hook' },
      { url: 'https://example.com/hook#frag' },
      { format: 'teams' },
      { secret: 'short' },
    ]) {
      const bad = await call('PATCH', '/api/config', { notifications: { webhook } });
      expect(bad.status).toBe(400);
    }
    const after = await call('GET', '/api/config');
    expect(after.json().notifications.webhook.url).toBe('https://hooks.example.test/budget');
    expect(after.json().notifications.webhook.secretSet).toBe(true);
  }, TEST_TIMEOUT);

  it('reports webhook and email delivery status', async () => {
    await makeApp();
    const status = await call('GET', '/api/notifications/status');
    expect(status.status).toBe(200);
    expect(status.json()).toEqual({
      webhook: {
        enabled: false,
        configured: false,
        format: 'json',
        pending: 0,
        failed: 0,
        lastDeliveryAt: null,
        lastDeliveryStatus: null,
        lastError: null,
      },
      email: {
        enabled: false,
        configured: false,
        pending: 0,
        failed: 0,
        lastDeliveryAt: null,
        lastDeliveryStatus: null,
        lastError: null,
      },
      slack: {
        enabled: false,
        configured: false,
        pending: 0,
        failed: 0,
        lastDeliveryAt: null,
        lastDeliveryStatus: null,
        lastError: null,
        destinations: [],
      },
      discord: {
        enabled: false,
        configured: false,
        pending: 0,
        failed: 0,
        lastDeliveryAt: null,
        lastDeliveryStatus: null,
        lastError: null,
        destinations: [],
      },
      events: {
        pending: 0,
        failed: 0,
        lastDeliveryAt: null,
        lastDeliveryStatus: null,
        lastError: null,
        byKind: {
          'turn.failed': { pending: 0, failed: 0 },
          'master.error': { pending: 0, failed: 0 },
          'summary.failed': { pending: 0, failed: 0 },
          'spend.override': { pending: 0, failed: 0 },
        },
      },
    });
  }, TEST_TIMEOUT);

  it('patches and reloads event notification routes', async () => {
    const { h } = await makeApp();

    const before = await call('GET', '/api/config');
    expect(before.json().notifications.events).toEqual({
      failedTurns: { webhook: false, email: false },
      masterErrors: { webhook: false, email: false },
      summaryFailures: { webhook: false, email: false },
      spendOverrides: { webhook: false, email: false },
      coalesceMinutes: 60,
      routes: [],
    });

    const patched = await call('PATCH', '/api/config', {
      notifications: {
        events: {
          failedTurns: { webhook: true },
          summaryFailures: { email: true },
          spendOverrides: { email: true },
          coalesceMinutes: 30,
          routes: [{ kind: 'turn.failed', channel: 'webhook', cellId: 'cell-a' }],
        },
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.json().notifications.events).toEqual({
      failedTurns: { webhook: true, email: false },
      masterErrors: { webhook: false, email: false },
      summaryFailures: { webhook: false, email: true },
      spendOverrides: { webhook: false, email: true },
      coalesceMinutes: 30,
      routes: [{ kind: 'turn.failed', channel: 'webhook', cellId: 'cell-a' }],
    });

    const further = await call('PATCH', '/api/config', {
      notifications: { events: { masterErrors: { email: true } } },
    });
    expect(further.json().notifications.events).toEqual({
      failedTurns: { webhook: true, email: false },
      masterErrors: { webhook: false, email: true },
      summaryFailures: { webhook: false, email: true },
      spendOverrides: { webhook: false, email: true },
      coalesceMinutes: 30,
      routes: [{ kind: 'turn.failed', channel: 'webhook', cellId: 'cell-a' }],
    });
    expect(new SettingsStore(h.config.configPath).get().notifications.events).toEqual(
      further.json().notifications.events,
    );

    const bad = await call('PATCH', '/api/config', {
      notifications: { events: { failedTurns: { webhook: 'yes' } } },
    });
    expect(bad.status).toBe(400);
    expect(
      (await call('GET', '/api/config')).json().notifications.events.failedTurns.webhook,
    ).toBe(true);

    const badWindow = await call('PATCH', '/api/config', {
      notifications: { events: { coalesceMinutes: 0 } },
    });
    expect(badWindow.status).toBe(400);

    const duplicate = await call('PATCH', '/api/config', {
      notifications: {
        events: {
          routes: [
            { kind: 'turn.failed', channel: 'webhook', cellId: 'cell-a' },
            { kind: 'turn.failed', channel: 'webhook', cellId: 'cell-a' },
          ],
        },
      },
    });
    expect(duplicate.status).toBe(400);
  }, TEST_TIMEOUT);

  it('patches, redacts, and reloads email settings', async () => {
    const { h } = await makeApp();

    const before = await call('GET', '/api/config');
    expect(before.json().notifications.email).toEqual({
      enabled: false,
      host: null,
      port: 587,
      secure: false,
      username: null,
      password: null,
      passwordSet: false,
      from: null,
      to: [],
    });

    const patched = await call('PATCH', '/api/config', {
      notifications: {
        email: {
          enabled: true,
          host: 'smtp.example.test',
          port: 587,
          secure: false,
          username: 'aps',
          password: 'super-secret',
          from: 'APS <alerts@example.test>',
          to: ['ops@example.test'],
        },
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.json().notifications.email).toEqual({
      enabled: true,
      host: 'smtp.example.test',
      port: 587,
      secure: false,
      username: 'aps',
      password: null,
      passwordSet: true,
      from: 'APS <alerts@example.test>',
      to: ['ops@example.test'],
    });
    expect(patched.text).not.toContain('super-secret');

    const reloaded = new SettingsStore(h.config.configPath).get();
    expect(reloaded.notifications.email.password).toBe('super-secret');
    expect(readFileSync(h.config.configPath, 'utf8')).toContain('super-secret');

    for (const email of [
      { enabled: true, host: null },
      { port: 0 },
      { from: 'nope' },
      { to: ['Ops@example.test', 'ops@example.test'] },
      { password: null },
    ]) {
      const bad = await call('PATCH', '/api/config', { notifications: { email } });
      expect(bad.status).toBe(400);
    }
    const after = await call('GET', '/api/config');
    expect(after.json().notifications.email.host).toBe('smtp.example.test');
    expect(after.json().notifications.email.passwordSet).toBe(true);
  }, TEST_TIMEOUT);

  it('sends an email test event with the configured sender', async () => {
    let calls = 0;
    const sent: Array<{ subject: string; to: string[] }> = [];
    await makeApp({}, undefined, undefined, async (_email, message) => {
      calls += 1;
      sent.push({ subject: message.subject, to: message.to });
    });
    await call('PATCH', '/api/config', {
      notifications: {
        email: {
          host: 'smtp.example.test',
          from: 'alerts@example.test',
          to: ['ops@example.test'],
        },
      },
    });

    const result = await call('POST', '/api/notifications/email/test');
    expect(result.status).toBe(200);
    expect(result.json()).toMatchObject({ ok: true });
    expect(calls).toBe(1);
    expect(sent[0]).toEqual({
      subject: '[APS] Test budget alert',
      to: ['ops@example.test'],
    });
  }, TEST_TIMEOUT);

  it('returns 502 when the email test is rejected and 400 without settings', async () => {
    await makeApp({}, undefined, undefined, async () => {
      throw new Error('smtp down');
    });
    const missing = await call('POST', '/api/notifications/email/test');
    expect(missing.status).toBe(400);

    await call('PATCH', '/api/config', {
      notifications: {
        email: {
          host: 'smtp.example.test',
          from: 'alerts@example.test',
          to: ['ops@example.test'],
        },
      },
    });
    const result = await call('POST', '/api/notifications/email/test');
    expect(result.status).toBe(502);
    expect(result.json()).toMatchObject({ ok: false, error: 'smtp error' });
  }, TEST_TIMEOUT);

  it('sends a webhook test event with the configured sender', async () => {
    let calls = 0;
    await makeApp({}, undefined, async () => {
      calls += 1;
      return new Response(null, { status: 204 });
    });
    await call('PATCH', '/api/config', {
      notifications: {
        webhook: { enabled: false, url: 'https://hooks.example.test/budget' },
      },
    });

    const result = await call('POST', '/api/notifications/webhook/test');
    expect(result.status).toBe(200);
    expect(result.json()).toMatchObject({ ok: true, status: 204 });
    expect(calls).toBe(1);
  }, TEST_TIMEOUT);

  it('returns 502 when the webhook test is rejected', async () => {
    await makeApp({}, undefined, async () => new Response(null, { status: 500 }));
    await call('PATCH', '/api/config', {
      notifications: { webhook: { url: 'https://hooks.example.test/budget' } },
    });

    const result = await call('POST', '/api/notifications/webhook/test');
    expect(result.status).toBe(502);
    expect(result.json()).toMatchObject({ ok: false, status: 500, error: 'HTTP 500' });
  }, TEST_TIMEOUT);

  it('rejects a webhook test without a URL', async () => {
    await makeApp();
    const result = await call('POST', '/api/notifications/webhook/test');
    expect(result.status).toBe(400);
  }, TEST_TIMEOUT);

  it('lists delivery history with snapshotted alerts and no secrets', async () => {
    await makeApp();
    const { row } = seedDelivery('failed');

    const response = await call('GET', '/api/notifications/deliveries');

    expect(response.status).toBe(200);
    expect(response.json()).toMatchObject({
      total: 1,
      limit: 25,
      offset: 0,
      deliveries: [
        {
          id: row.id,
          channel: 'webhook',
          format: 'json',
          status: 'failed',
          attempts: 1,
          lastError: 'HTTP 503',
          canResend: false,
          alert: {
            scope: 'overall',
            cellId: null,
            cellName: null,
            threshold: 'warning',
            alertAtPercent: 80,
            budgetUsd: 100,
            spendUsd: 85,
            unknownCostTurns: 0,
          },
        },
      ],
    });
    expect(response.text).not.toContain('hash-fixture-a');
    expect(response.text).not.toContain('hooks.example.test');
  }, TEST_TIMEOUT);

  it('keeps delivery history after the alert is deleted and blocks resend', async () => {
    await makeApp();
    const { alert, row } = seedDelivery('failed');

    open!.h.db.prepare('DELETE FROM budget_alerts WHERE id = ?').run(alert.id);

    const history = await call('GET', '/api/notifications/deliveries');
    expect(history.status).toBe(200);
    expect(history.json()).toMatchObject({
      total: 1,
      deliveries: [
        {
          id: row.id,
          status: 'failed',
          canResend: false,
          alert: {
            scope: 'overall',
            cellId: null,
            cellName: null,
            threshold: 'warning',
            alertAtPercent: 80,
            budgetUsd: 100,
            spendUsd: 85,
          },
        },
      ],
    });

    const resend = await call(
      'POST',
      `/api/notifications/deliveries/${row.id}/resend`,
    );
    expect(resend.status).toBe(409);
    expect(resend.json()).toMatchObject({ error: 'alert_deleted' });
  }, TEST_TIMEOUT);

  it('filters delivery history and rejects invalid queries', async () => {
    await makeApp();
    seedDelivery('failed');

    const filtered = await call(
      'GET',
      '/api/notifications/deliveries?channel=webhook&status=failed&limit=1&offset=0',
    );
    expect(filtered.status).toBe(200);
    expect(filtered.json().deliveries).toHaveLength(1);

    for (const query of [
      'channel=teams',
      'status=nope',
      'limit=0',
      'offset=-1',
      'from=5&to=5',
    ]) {
      const bad = await call('GET', `/api/notifications/deliveries?${query}`);
      expect(bad.status).toBe(400);
      expect(bad.json()).toMatchObject({ error: 'invalid' });
    }
  }, TEST_TIMEOUT);

  it('lists operational event history with safe fields and filters', async () => {
    await makeApp();
    const { row } = seedEvent('failed');
    seedDelivery('failed');

    const events = await call('GET', '/api/notifications/deliveries?source=event');
    expect(events.status).toBe(200);
    expect(events.json()).toMatchObject({
      total: 1,
      deliveries: [
        {
          id: row.id,
          source: 'event',
          channel: 'webhook',
          status: 'failed',
          lastError: 'HTTP 503',
          canResend: false,
          event: {
            kind: 'turn.failed',
            title: 'Turn failed: Fix the parser',
            text: 'Turn failed for "Fix the parser" in dispatch: process exited with code 1.',
            source: 'engine.exit',
            reason: 'process exited with code 1',
            cellId: null,
            cellName: null,
            turnId: expect.stringMatching(/^turn-req-event-/),
            segment: null,
          },
        },
      ],
    });
    expect(events.text).not.toContain('event-hash-fixture');
    expect(events.text).not.toContain('hooks.example.test');
    expect(events.text).not.toContain('payload_json');

    const byKind = await call('GET', '/api/notifications/deliveries?kind=turn.failed');
    expect(byKind.status).toBe(200);
    expect(byKind.json()).toMatchObject({ total: 1 });
    const summaryKind = await call('GET', '/api/notifications/deliveries?kind=summary.failed');
    expect(summaryKind.status).toBe(200);
    expect(summaryKind.json()).toMatchObject({ total: 0 });
    const budget = await call('GET', '/api/notifications/deliveries?source=budget');
    expect(budget.status).toBe(200);
    expect(budget.json().deliveries[0]).toMatchObject({ source: 'budget' });

    for (const query of [
      'source=event&kind=turn.failed',
      'alertId=a1&kind=turn.failed',
      'alertId=a1&source=event',
    ]) {
      const bad = await call('GET', `/api/notifications/deliveries?${query}`);
      expect(bad.status).toBe(400);
      expect(bad.json()).toMatchObject({ error: 'invalid' });
    }
  }, TEST_TIMEOUT);

  it('guards and resends operational event rows', async () => {
    await makeApp();
    const { row } = seedEvent('failed');
    const delivered = seedEvent('delivered');

    const blocked = await call('POST', `/api/notifications/deliveries/${row.id}/resend`);
    expect(blocked.status).toBe(409);
    expect(blocked.json()).toMatchObject({ error: 'event_disabled' });

    await call('PATCH', '/api/config', {
      notifications: {
        webhook: { enabled: true, url: 'https://hooks.example.test/events' },
        events: { failedTurns: { webhook: true } },
      },
    });
    const resent = await call('POST', `/api/notifications/deliveries/${row.id}/resend`);
    expect(resent.status).toBe(200);
    expect(resent.json()).toMatchObject({
      id: row.id,
      source: 'event',
      status: 'pending',
      attempts: 0,
      canResend: false,
    });

    const refused = await call(
      'POST',
      `/api/notifications/deliveries/${delivered.row.id}/resend`,
    );
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({ error: 'already_delivered' });
  }, TEST_TIMEOUT);

  it('resends a failed delivery, refuses a delivered one, and 404s unknown ids', async () => {
    await makeApp();
    await call('PATCH', '/api/config', {
      notifications: { webhook: { enabled: true, url: 'https://hooks.example.test/budget' } },
    });
    const failed = seedDelivery('failed');

    const resent = await call(
      'POST',
      `/api/notifications/deliveries/${failed.row.id}/resend`,
    );
    expect(resent.status).toBe(200);
    expect(resent.json()).toMatchObject({
      id: failed.row.id,
      status: 'pending',
      attempts: 0,
      canResend: false,
    });
    await open?.notifications.flush();

    const delivered = seedDelivery('delivered', 70);
    const refused = await call(
      'POST',
      `/api/notifications/deliveries/${delivered.row.id}/resend`,
    );
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({ error: 'already_delivered' });

    const missing = await call('POST', '/api/notifications/deliveries/missing/resend');
    expect(missing.status).toBe(404);
    expect(missing.json()).toMatchObject({ error: 'not_found' });
  }, TEST_TIMEOUT);

  it('returns a sanitized 500 when a resend fails internally', async () => {
    await makeApp();
    const failed = seedDelivery('failed');
    vi.spyOn(open!.notifications, 'resend').mockReturnValue({
      ok: false,
      reason: 'internal',
    });

    const response = await call(
      'POST',
      `/api/notifications/deliveries/${failed.row.id}/resend`,
    );

    expect(response.status).toBe(500);
    expect(response.json()).toEqual({ error: 'internal', message: 'resend failed' });
  }, TEST_TIMEOUT);

  it('patches, redacts, and reloads chat bot settings', async () => {
    const { h } = await makeApp();
    const token = 'xoxb-0123456789abcdef';
    const before = await call('GET', '/api/config');
    expect(before.json().notifications.slack).toEqual({
      enabled: false,
      botToken: null,
      botTokenSet: false,
      destinations: [],
      defaultChannelId: null,
      routes: [],
    });

    const patched = await call('PATCH', '/api/config', {
      notifications: {
        slack: {
          enabled: true,
          botToken: token,
          destinations: [{ channelId: 'C0123456789', label: 'Ops' }],
          defaultChannelId: 'C0123456789',
          routes: [],
        },
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.json().notifications.slack).toEqual({
      enabled: true,
      botToken: null,
      botTokenSet: true,
      destinations: [{ channelId: 'C0123456789', label: 'Ops' }],
      defaultChannelId: 'C0123456789',
      routes: [],
    });
    expect(patched.text).not.toContain(token);
    expect(new SettingsStore(h.config.configPath).get().notifications.slack.botToken).toBe(
      token,
    );

    const partial = await call('PATCH', '/api/config', {
      notifications: { slack: { routes: [{ cellId: 'cell-a', channelId: 'C0123456789' }] } },
    });
    expect(partial.status).toBe(200);
    expect(partial.json().notifications.slack.botTokenSet).toBe(true);
    expect(partial.json().notifications.slack.routes).toHaveLength(1);

    for (const slack of [
      { botToken: 'short' },
      { destinations: [{ channelId: 'ops', label: null }] },
      {
        destinations: [
          { channelId: 'C0123456789', label: null },
          { channelId: 'C0123456789', label: 'Dup' },
        ],
      },
      { defaultChannelId: 'C1111111111' },
      { routes: [{ cellId: 'cell-a', channelId: 'C1111111111' }] },
    ]) {
      const bad = await call('PATCH', '/api/config', { notifications: { slack } });
      expect(bad.status).toBe(400);
    }

    const discordBad = await call('PATCH', '/api/config', {
      notifications: {
        discord: {
          enabled: true,
          botToken: 'discord-0123456789abcdef',
          destinations: [{ channelId: 'C0123456789', label: null }],
          defaultChannelId: 'C0123456789',
          routes: [],
        },
      },
    });
    expect(discordBad.status).toBe(400);

    const after = await call('GET', '/api/config');
    expect(after.json().notifications.slack.botTokenSet).toBe(true);
    expect(after.json().notifications.slack.destinations).toEqual([
      { channelId: 'C0123456789', label: 'Ops' },
    ]);
  }, TEST_TIMEOUT);

  it('rejects enabling a chat provider without its required settings', async () => {
    await makeApp();
    const noToken = await call('PATCH', '/api/config', {
      notifications: {
        slack: {
          enabled: true,
          destinations: [{ channelId: 'C0123456789', label: null }],
          defaultChannelId: 'C0123456789',
          routes: [],
        },
      },
    });
    expect(noToken.status).toBe(400);

    const noRoute = await call('PATCH', '/api/config', {
      notifications: {
        slack: {
          enabled: true,
          botToken: 'xoxb-0123456789abcdef',
          destinations: [{ channelId: 'C0123456789', label: null }],
          defaultChannelId: null,
          routes: [],
        },
      },
    });
    expect(noRoute.status).toBe(400);
  }, TEST_TIMEOUT);

  it('sends Slack and Discord test messages only to configured destinations', async () => {
    const sent: string[] = [];
    await makeApp({}, undefined, async (url) => {
      sent.push(url);
      return url.includes('slack.com')
        ? new Response(JSON.stringify({ ok: true }), { status: 200 })
        : new Response(null, { status: 204 });
    });
    await call('PATCH', '/api/config', {
      notifications: {
        slack: {
          enabled: false,
          botToken: 'xoxb-0123456789abcdef',
          destinations: [{ channelId: 'C0123456789', label: 'Ops' }],
          defaultChannelId: 'C0123456789',
          routes: [],
        },
        discord: {
          enabled: false,
          botToken: 'discord-0123456789abcdef',
          destinations: [{ channelId: '123456789012345678', label: 'Ops' }],
          defaultChannelId: '123456789012345678',
          routes: [],
        },
      },
    });

    const slack = await call('POST', '/api/notifications/slack/test');
    expect(slack.status).toBe(200);
    expect(slack.json()).toMatchObject({ ok: true, status: 200 });
    const discord = await call('POST', '/api/notifications/discord/test', {
      channelId: '123456789012345678',
    });
    expect(discord.status).toBe(200);
    expect(discord.json()).toMatchObject({ ok: true, status: 204 });
    expect(sent.some((url) => url.includes('slack.com'))).toBe(true);
    expect(sent.some((url) => url.includes('discord.com'))).toBe(true);

    const unknown = await call('POST', '/api/notifications/slack/test', {
      channelId: 'C1111111111',
    });
    expect(unknown.status).toBe(400);
  }, TEST_TIMEOUT);

  it('returns 502 when a chat test is rejected and 400 without a token', async () => {
    await makeApp({}, undefined, async () => new Response(null, { status: 500 }));
    await call('PATCH', '/api/config', {
      notifications: {
        slack: {
          enabled: false,
          botToken: 'xoxb-0123456789abcdef',
          destinations: [{ channelId: 'C0123456789', label: 'Ops' }],
          defaultChannelId: 'C0123456789',
          routes: [],
        },
      },
    });
    const rejected = await call('POST', '/api/notifications/slack/test');
    expect(rejected.status).toBe(502);
    expect(rejected.json()).toMatchObject({ ok: false, status: 500, error: 'HTTP 500' });

    const missing = await makeApp();
    const noToken = await call('POST', '/api/notifications/discord/test');
    expect(noToken.status).toBe(400);
    void missing;
  }, TEST_TIMEOUT);

  it('acknowledges a budget alert over HTTP', async () => {
    const { h } = await makeApp();
    h.usage.record({
      turnId: 'turn-budget',
      sessionId: 'session-budget',
      scope: 'request',
      cellId: null,
      requestId: null,
      model: null,
      effort: null,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: 90,
      createdAt: Date.now(),
    });
    await call('PATCH', '/api/config', {
      budget: { monthlyUsd: 100, alertAtPercent: 80 },
    });
    await call('POST', '/api/cells', { name: 'Budgeted', monthlyBudgetUsd: 100 });

    const budgets = await call('GET', '/api/budgets');
    expect(budgets.json().alerts).toHaveLength(1);
    const alert = budgets.json().alerts[0] as { id: string; threshold: string };
    expect(alert.threshold).toBe('warning');

    const acknowledged = await call('POST', `/api/budgets/alerts/${alert.id}/ack`);
    expect(acknowledged.status).toBe(200);
    expect(acknowledged.json().acknowledgedAt).toEqual(expect.any(Number));

    const again = await call('POST', `/api/budgets/alerts/${alert.id}/ack`);
    expect(again.status).toBe(200);
    expect(again.json().acknowledgedAt).toBe(acknowledged.json().acknowledgedAt);
    expect((await call('GET', '/api/budgets')).json().alerts).toEqual([]);
  }, TEST_TIMEOUT);

  it('reads and patches process segments through the API', async () => {
    await makeApp();

    const before = await call('GET', '/api/process');
    expect(before.status).toBe(200);
    expect(before.json().segments).toHaveLength(6);
    expect(before.json().path).toContain('process.json');
    const segments = before.json().segments as Array<{ id: string; enabled: boolean }>;
    const intake = segments.find((segment) => segment.id === 'intake');
    expect(intake).toBeDefined();
    intake!.enabled = true;
    const finalize = segments.find((segment) => segment.id === 'finalize');
    expect(finalize).toBeDefined();
    finalize!.enabled = true;

    const patched = await call('PATCH', '/api/process', { segments });
    expect(patched.status).toBe(200);
    expect(patched.json().segments.find((segment: { id: string }) => segment.id === 'intake').enabled).toBe(
      true,
    );
    expect(
      patched.json().segments.find((segment: { id: string }) => segment.id === 'finalize').enabled,
    ).toBe(true);

    const after = await call('GET', '/api/process');
    expect(after.json().segments.find((segment: { id: string }) => segment.id === 'intake').enabled).toBe(
      true,
    );
    expect(
      after.json().segments.find((segment: { id: string }) => segment.id === 'finalize').enabled,
    ).toBe(true);

    const bad = await call('PATCH', '/api/process', {
      segments: [{ id: 'intake' }, { id: 'intake' }],
    });
    expect(bad.status).toBe(400);
  }, TEST_TIMEOUT);

  it('re-reads an externally edited process file through GET /api/process', async () => {
    const { h } = await makeApp();

    const before = await call('GET', '/api/process');
    expect(before.status).toBe(200);
    const segments = before.json().segments as Array<{
      id: string;
      enabled: boolean;
    }>;
    const plan = segments.find((segment) => segment.id === 'plan');
    expect(plan).toBeDefined();
    plan!.enabled = true;
    writeFileSync(h.config.processPath, JSON.stringify({ version: 1, segments }));

    const after = await call('GET', '/api/process');
    expect(after.status).toBe(200);
    expect(
      after.json().segments.find((segment: { id: string }) => segment.id === 'plan').enabled,
    ).toBe(true);
    expect(after.json().path).toBe(h.config.processPath);
    expect(after.json().preservedPath).toBeNull();
    expect(after.json().preservedCopies).toEqual([]);
  }, TEST_TIMEOUT);

  it('reports the preserved process path after a save replaces an unusable file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { h } = await makeApp();
      const original = '{"version":1,"segments":[{"prompt":"PROCESS-SENTINEL"';
      writeFileSync(h.config.processPath, original);

      const before = await call('GET', '/api/process');
      expect(before.status).toBe(200);
      expect(before.json().preservedPath).toBeNull();
      expect(before.json().preservedCopies).toEqual([]);
      expect(JSON.stringify(before.json())).not.toContain('PROCESS-SENTINEL');

      const segments = before.json().segments;
      const patched = await call('PATCH', '/api/process', { segments });
      expect(patched.status).toBe(200);
      const preservedPath = patched.json().preservedPath as string;
      expect(typeof preservedPath).toBe('string');
      expect(preservedPath).not.toBe(h.config.processPath);
      expect(preservedPath.startsWith(`${h.config.processPath}.invalid-`)).toBe(true);
      expect(patched.json().preservedCopies).toEqual([preservedPath]);
      expect(readFileSync(preservedPath, 'utf8')).toBe(original);
      expect(JSON.stringify(patched.json())).not.toContain('PROCESS-SENTINEL');

      const after = await call('GET', '/api/process');
      expect(after.json().preservedPath).toBe(preservedPath);
      expect(after.json().preservedCopies).toEqual([preservedPath]);
      expect(JSON.stringify(after.json())).not.toContain('PROCESS-SENTINEL');

      // Later saves in the same process reuse the same copy and keep naming it.
      const again = await call('PATCH', '/api/process', { segments });
      expect(again.json().preservedPath).toBe(preservedPath);
      expect(again.json().preservedCopies).toEqual([preservedPath]);
    } finally {
      warn.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('lists existing preserved process copies before any save in this process', async () => {
    const { h } = await makeApp();
    const base = `${h.config.processPath}.invalid-2026-01-01T00-00-00-000Z`;
    writeFileSync(`${base}-2`, 'older-preserved-process-secret');
    writeFileSync(base, 'base-preserved-process-secret');
    writeFileSync(`${base}-10`, 'newer-preserved-process-secret');

    const response = await call('GET', '/api/process');
    expect(response.status).toBe(200);
    expect(response.json().preservedPath).toBeNull();
    expect(response.json().preservedCopies).toEqual([`${base}-10`, `${base}-2`, base]);
    expect(response.json().preservedCopies).not.toContain(h.config.processPath);
    expect(JSON.stringify(response.json())).not.toContain('preserved-process-secret');
  }, TEST_TIMEOUT);

  it('reports master status, runs a cell cycle, and lists events', async () => {
    const { h } = await makeApp();
    const cell = h.cells.create('Alpha');
    const status = await call('GET', '/api/master/status');
    expect(status.status).toBe(200);
    expect(status.json()).toMatchObject({ enabled: true, running: false, intervalMinutes: 5 });

    const missing = await call('POST', '/api/master/run');
    expect(missing.status).toBe(400);

    const run = await call('POST', `/api/master/run?cellId=${cell.id}`);
    expect(run.status).toBe(200);
    expect(run.json()).toMatchObject({ prodded: 0, reviewed: 0, dispatch: 0 });

    const events = await call('GET', '/api/master/events?limit=10');
    expect(events.status).toBe(200);
    expect(Array.isArray(events.json())).toBe(true);
  }, TEST_TIMEOUT);

  it('serves scorecard settings, runs a report, and lists history', async () => {
    const { h } = await makeApp({}, () => [
      initLine('scorecard-session'),
      textLine('# Scorecard\n\nQuiet window.'),
      resultLine(),
    ]);

    const config = await call('GET', '/api/config');
    expect(config.status).toBe(200);
    expect(config.json().summary).toMatchObject({
      enabled: true,
      intervalMinutes: 360,
      windowMinutes: 360,
    });

    const patched = await call('PATCH', '/api/config', {
      summary: { intervalMinutes: 120, windowMinutes: 60 },
    });
    expect(patched.status).toBe(200);
    expect(patched.json().summary).toMatchObject({ intervalMinutes: 120, windowMinutes: 60 });
    expect(patched.json().master.intervalMinutes).toBe(5);

    const empty = await call('PATCH', '/api/config', {});
    expect(empty.status).toBe(400);

    const cell = h.cells.create('Alpha');
    const status = await call('GET', `/api/summaries/status?cellId=${cell.id}`);
    expect(status.status).toBe(200);
    expect(status.json()).toMatchObject({
      enabled: true,
      intervalMinutes: 120,
      windowMinutes: 60,
      running: false,
      lastRunAt: null,
    });

    const run = await call('POST', `/api/summaries/run?cellId=${cell.id}`);
    expect(run.status).toBe(200);
    expect(run.json().cellId).toBe(cell.id);
    expect(run.json().content).toContain('Quiet window');
    expect(run.json().stats.cell.name).toBe('Alpha');

    const latest = await call('GET', `/api/summaries/latest?cellId=${cell.id}`);
    expect(latest.status).toBe(200);
    expect(latest.json().id).toBe(run.json().id);

    const list = await call('GET', `/api/summaries?cellId=${cell.id}&limit=5`);
    expect(list.status).toBe(200);
    expect(list.json()).toHaveLength(1);

    const all = await call('GET', '/api/summaries');
    expect(all.status).toBe(200);
    expect(all.json()).toHaveLength(1);

    expect((await call('GET', '/api/summaries/latest')).status).toBe(400);
    expect((await call('GET', '/api/summaries/latest?cellId=missing')).status).toBe(404);
    expect((await call('GET', '/api/summaries?limit=0')).status).toBe(400);
  }, TEST_TIMEOUT);

  it('filters summary history by generation time and keyset cursor', async () => {
    const { h } = await makeApp();
    const alpha = h.cells.create('Alpha');
    const beta = h.cells.create('Beta');
    const insert = (id: string, cellId: string, createdAt: number) =>
      h.db
        .prepare(
          `INSERT INTO cell_summaries
             (id, cell_id, window_start, window_end, window_minutes, content, stats_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, cellId, createdAt - 360_000, createdAt, 6, `report-${id}`, '{}', createdAt);

    insert('a', alpha.id, 1_000);
    insert('b', alpha.id, 2_000);
    insert('c', alpha.id, 2_000);
    insert('d', alpha.id, 3_000);
    insert('e', beta.id, 3_000);

    const inRange = await call('GET', `/api/summaries?cellId=${alpha.id}&since=2000`);
    expect(inRange.status).toBe(200);
    expect(inRange.json().map((row: { id: string }) => row.id)).toEqual(['d', 'c', 'b']);

    const older = await call(
      'GET',
      `/api/summaries?cellId=${alpha.id}&since=2000&before=2000&beforeId=c`,
    );
    expect(older.status).toBe(200);
    expect(older.json().map((row: { id: string }) => row.id)).toEqual(['b']);

    const bounded = await call(
      'GET',
      `/api/summaries?cellId=${alpha.id}&since=1000&until=2000`,
    );
    expect(bounded.status).toBe(200);
    expect(bounded.json().map((row: { id: string }) => row.id)).toEqual(['c', 'b', 'a']);

    const boundedOlder = await call(
      'GET',
      `/api/summaries?cellId=${alpha.id}&until=2000&before=2000&beforeId=c`,
    );
    expect(boundedOlder.status).toBe(200);
    expect(boundedOlder.json().map((row: { id: string }) => row.id)).toEqual(['b', 'a']);

    const inverted = await call(
      'GET',
      `/api/summaries?cellId=${alpha.id}&since=3000&until=1000`,
    );
    expect(inverted.status).toBe(200);
    expect(inverted.json()).toEqual([]);

    const allForCell = await call('GET', `/api/summaries?cellId=${alpha.id}`);
    expect(allForCell.json().map((row: { id: string }) => row.id)).toEqual([
      'd',
      'c',
      'b',
      'a',
    ]);

    const allCells = await call('GET', '/api/summaries');
    expect(allCells.status).toBe(200);
    expect(allCells.json()).toHaveLength(5);

    expect((await call('GET', '/api/summaries?since=-1')).status).toBe(400);
    expect((await call('GET', '/api/summaries?since=1.5')).status).toBe(400);
    expect((await call('GET', '/api/summaries?until=-1')).status).toBe(400);
    expect((await call('GET', '/api/summaries?until=1.5')).status).toBe(400);
    expect((await call('GET', '/api/summaries?until=abc')).status).toBe(400);
    expect((await call('GET', '/api/summaries?before=abc')).status).toBe(400);
    expect((await call('GET', '/api/summaries?before=2000')).status).toBe(400);
    expect((await call('GET', '/api/summaries?beforeId=c')).status).toBe(400);
  }, TEST_TIMEOUT);

  it('returns each cell\'s newest report in one latest-per-cell feed', async () => {
    const { h } = await makeApp();
    const empty = await call('GET', '/api/summaries/latest-per-cell');
    expect(empty.status).toBe(200);
    expect(empty.json()).toEqual([]);

    const alpha = h.cells.create('Alpha');
    const beta = h.cells.create('Beta');
    const insert = (id: string, cellId: string, createdAt: number) =>
      h.db
        .prepare(
          `INSERT INTO cell_summaries
             (id, cell_id, window_start, window_end, window_minutes, content, stats_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, cellId, createdAt - 360_000, createdAt, 6, `report-${id}`, '{}', createdAt);

    insert('a', alpha.id, 1_000);
    insert('b', alpha.id, 2_000);
    insert('c', alpha.id, 2_000);
    insert('d', alpha.id, 3_000);
    insert('e', beta.id, 3_000);
    insert('f', beta.id, 1_000);
    insert('orphan', 'gone', 4_000);

    const inRange = await call('GET', '/api/summaries/latest-per-cell?since=2000');
    expect(inRange.status).toBe(200);
    const groups = inRange.json() as Array<{
      cell: { id: string; name: string };
      summary: { id: string; cellId: string };
      hasOlder: boolean;
    }>;
    expect(
      groups.map((group) => ({
        cell: group.cell,
        id: group.summary.id,
        cellId: group.summary.cellId,
        hasOlder: group.hasOlder,
      })),
    ).toEqual([
      {
        cell: { id: beta.id, name: 'Beta' },
        id: 'e',
        cellId: beta.id,
        hasOlder: false,
      },
      {
        cell: { id: alpha.id, name: 'Alpha' },
        id: 'd',
        cellId: alpha.id,
        hasOlder: true,
      },
    ]);

    const bounded = await call(
      'GET',
      `/api/summaries/latest-per-cell?since=1000&until=2000`,
    );
    expect(bounded.status).toBe(200);
    const boundedGroups = bounded.json() as Array<{
      cell: { id: string; name: string };
      summary: { id: string };
      hasOlder: boolean;
    }>;
    expect(
      boundedGroups.map((group) => ({
        cellId: group.cell.id,
        id: group.summary.id,
        hasOlder: group.hasOlder,
      })),
    ).toEqual([
      { cellId: alpha.id, id: 'c', hasOlder: true },
      { cellId: beta.id, id: 'f', hasOlder: false },
    ]);

    const inverted = await call(
      'GET',
      '/api/summaries/latest-per-cell?since=3000&until=1000',
    );
    expect(inverted.status).toBe(200);
    expect(inverted.json()).toEqual([]);

    const byDefault = await call('GET', '/api/summaries/latest-per-cell');
    expect(byDefault.status).toBe(200);
    expect(
      (byDefault.json() as Array<{ cell: { id: string }; summary: { id: string }; hasOlder: boolean }>).map(
        (group) => ({ cellId: group.cell.id, id: group.summary.id, hasOlder: group.hasOlder }),
      ),
    ).toEqual([
      { cellId: beta.id, id: 'e', hasOlder: true },
      { cellId: alpha.id, id: 'd', hasOlder: true },
    ]);

    const legacy = await call('GET', '/api/summaries');
    expect(Array.isArray(legacy.json())).toBe(true);
    expect(legacy.json()).toHaveLength(7);

    expect((await call('GET', '/api/summaries/latest-per-cell?since=-1')).status).toBe(400);
    expect((await call('GET', '/api/summaries/latest-per-cell?since=1.5')).status).toBe(400);
    expect((await call('GET', '/api/summaries/latest-per-cell?since=abc')).status).toBe(400);
    expect((await call('GET', '/api/summaries/latest-per-cell?until=-1')).status).toBe(400);
    expect((await call('GET', '/api/summaries/latest-per-cell?until=1.5')).status).toBe(400);
    expect((await call('GET', '/api/summaries/latest-per-cell?until=abc')).status).toBe(400);
  }, TEST_TIMEOUT);

  it('serves the flat cross-cell feed with a keyset cursor', async () => {
    const { h } = await makeApp();
    const alpha = h.cells.create('Alpha');
    const beta = h.cells.create('Beta');
    const insert = (id: string, cellId: string, createdAt: number) =>
      h.db
        .prepare(
          `INSERT INTO cell_summaries
             (id, cell_id, window_start, window_end, window_minutes, content, stats_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, cellId, createdAt - 360_000, createdAt, 6, `report-${id}`, '{}', createdAt);

    insert('a', alpha.id, 1_000);
    insert('b', alpha.id, 2_000);
    insert('c', alpha.id, 2_000);
    insert('d', alpha.id, 3_000);
    insert('e', beta.id, 3_000);

    const empty = await call('GET', '/api/summaries/feed?since=10000');
    expect(empty.status).toBe(200);
    expect(empty.json()).toEqual({ reports: [], hasMore: false, nextCursor: null });

    const inRange = await call('GET', '/api/summaries/feed?since=2000');
    expect(inRange.status).toBe(200);
    expect(inRange.json().reports.map((row: { id: string }) => row.id)).toEqual([
      'e',
      'd',
      'c',
      'b',
    ]);

    const untilRange = await call('GET', '/api/summaries/feed?until=2000');
    expect(untilRange.status).toBe(200);
    expect(untilRange.json().reports.map((row: { id: string }) => row.id)).toEqual([
      'c',
      'b',
      'a',
    ]);

    const first = await call('GET', '/api/summaries/feed?limit=2&since=1000');
    expect(first.status).toBe(200);
    expect(first.json().reports.map((row: { id: string }) => row.id)).toEqual(['e', 'd']);
    expect(first.json().reports.map((row: { cellId: string }) => row.cellId)).toEqual([
      beta.id,
      alpha.id,
    ]);
    expect(first.json().hasMore).toBe(true);
    expect(first.json().nextCursor).toEqual({ before: 3_000, beforeId: 'd' });

    const second = await call(
      'GET',
      '/api/summaries/feed?limit=2&since=1000&before=3000&beforeId=d',
    );
    expect(second.status).toBe(200);
    expect(second.json().reports.map((row: { id: string }) => row.id)).toEqual(['c', 'b']);
    expect(second.json().hasMore).toBe(true);
    expect(second.json().nextCursor).toEqual({ before: 2_000, beforeId: 'b' });

    const third = await call(
      'GET',
      '/api/summaries/feed?limit=2&since=1000&before=2000&beforeId=b',
    );
    expect(third.status).toBe(200);
    expect(third.json().reports.map((row: { id: string }) => row.id)).toEqual(['a']);
    expect(third.json().hasMore).toBe(false);
    expect(third.json().nextCursor).toBeNull();

    for (let index = 0; index < 26; index += 1) {
      insert(`z${index}`, alpha.id, 10_000 + index);
    }
    const defaulted = await call('GET', '/api/summaries/feed');
    expect(defaulted.status).toBe(200);
    expect(defaulted.json().reports).toHaveLength(25);
    expect(defaulted.json().hasMore).toBe(true);

    expect((await call('GET', '/api/summaries/feed?limit=0')).status).toBe(400);
    expect((await call('GET', '/api/summaries/feed?limit=51')).status).toBe(400);
    expect((await call('GET', '/api/summaries/feed?since=-1')).status).toBe(400);
    expect((await call('GET', '/api/summaries/feed?since=1.5')).status).toBe(400);
    expect((await call('GET', '/api/summaries/feed?until=-1')).status).toBe(400);
    expect((await call('GET', '/api/summaries/feed?until=1.5')).status).toBe(400);
    expect((await call('GET', '/api/summaries/feed?before=abc')).status).toBe(400);
    expect((await call('GET', '/api/summaries/feed?before=2000')).status).toBe(400);
    expect((await call('GET', '/api/summaries/feed?beforeId=c')).status).toBe(400);

    const list = await call('GET', '/api/summaries');
    expect(Array.isArray(list.json())).toBe(true);
  }, TEST_TIMEOUT);

  it('returns usage totals, filters, buckets, and validation errors', async () => {
    const { h } = await makeApp();
    const empty = await call('GET', '/api/usage');
    expect(empty.status).toBe(200);
    expect(empty.json()).toMatchObject({
      range: { from: null, to: null },
      totals: { turns: 0, totalTokens: 0, costUsd: null, unknownCostTurns: 0 },
      series: [],
      byModel: [],
      byCell: [],
      byRequest: [],
      coverage: { rolledThrough: null, retentionDays: 90, lastPrune: null },
    });

    const base = Date.UTC(2026, 0, 1, 10);
    const cell = h.cells.create('Metered cell');
    const request = h.repo.create({ title: 'Metered request', cellId: cell.id });
    h.usage.record({
      turnId: 'turn-1',
      sessionId: request.id,
      scope: 'request',
      cellId: cell.id,
      requestId: request.id,
      model: 'model-a',
      effort: 'high',
      inputTokens: 100,
      outputTokens: 25,
      cacheReadTokens: 5,
      cacheWriteTokens: 5,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: 0.01,
      segment: 'implement',
      createdAt: base,
    });
    h.usage.record({
      turnId: 'turn-2',
      sessionId: request.id,
      scope: 'request',
      cellId: cell.id,
      requestId: request.id,
      model: 'model-b',
      effort: null,
      inputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: false,
      cacheWriteReported: false,
      reasoningTokens: 2,
      costUsd: null,
      segment: 'review',
      createdAt: base + 2 * 60 * 60 * 1000,
    });

    const filtered = await call(
      'GET',
      `/api/usage?cellId=${cell.id}&from=${base}&to=${base + 24 * 60 * 60 * 1000}&bucket=hour`,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.json()).toMatchObject({
      totals: {
        turns: 2,
        totalTokens: 197,
        unknownCostTurns: 1,
        cacheReadReportedTurns: 1,
        cacheWriteReportedTurns: 1,
      },
      byModel: [{ key: 'model-a' }, { key: 'model-b' }],
      byCell: [{ key: cell.id, label: 'Metered cell' }],
      byRequest: [
        { key: request.id, label: 'Metered request', cellId: cell.id, cellLabel: 'Metered cell' },
      ],
    });
    expect(filtered.json().totals.costUsd).toBeCloseTo(0.01);
    expect(filtered.json().series).toHaveLength(24);
    expect(filtered.json().byModel[0].cacheReadReportedTurns).toBe(1);
    expect(filtered.json().byModel[0].cacheWriteReportedTurns).toBe(1);
    expect(filtered.json().byModel[1].cacheReadReportedTurns).toBe(0);
    expect(filtered.json().byModel[1].cacheWriteReportedTurns).toBe(0);

    const review = await call(
      'GET',
      `/api/usage?cellId=${cell.id}&segment=review&from=${base}&to=${base + 24 * 60 * 60 * 1000}`,
    );
    expect(review.status).toBe(200);
    expect(review.json().totals).toMatchObject({ turns: 1, totalTokens: 62, costUsd: null });
    expect(review.json().byModel.map((row: { key: string }) => row.key)).toEqual(['model-b']);

    const unattributed = await call(
      'GET',
      `/api/usage?cellId=${cell.id}&segment=unattributed`,
    );
    expect(unattributed.status).toBe(200);
    expect(unattributed.json().totals.turns).toBe(0);
    expect((await call('GET', '/api/usage?segment=bogus')).status).toBe(400);

    const unknown = await call('GET', '/api/usage?cellId=missing&requestId=missing');
    expect(unknown.status).toBe(200);
    expect(unknown.json().totals.turns).toBe(0);
    expect(unknown.json().series).toEqual([]);

    expect((await call('GET', '/api/usage?bucket=week')).status).toBe(400);
    expect((await call('GET', '/api/usage?limit=0')).status).toBe(400);
    expect((await call('GET', '/api/usage?from=10&to=5')).status).toBe(400);
    expect(
      (await call('GET', `/api/usage?from=0&to=${10_001 * 60 * 60 * 1000}&bucket=hour`)).status,
    ).toBe(400);

    // The retention window rides on the usage payload, read per request.
    recordUsagePruneState(h.db, { ranAt: base, deletedRows: 1234 });
    expect((await call('GET', '/api/usage')).json().coverage.lastPrune).toEqual({
      ranAt: base,
      deletedRows: 1234,
    });

    await call('PATCH', '/api/config', { usage: { retentionDays: 30 } });
    expect((await call('GET', '/api/usage')).json().coverage).toEqual({
      rolledThrough: null,
      retentionDays: 30,
      lastPrune: { ranAt: base, deletedRows: 1234 },
    });
    await call('PATCH', '/api/config', { usage: { retentionDays: 0 } });
    const disabled = (await call('GET', '/api/usage')).json().coverage;
    expect(disabled.retentionDays).toBe(0);
    expect(disabled.lastPrune).toEqual({ ranAt: base, deletedRows: 1234 });
  }, TEST_TIMEOUT);

  it('filters usage by model, including the unknown bucket', async () => {
    const { h } = await makeApp();
    const base = Date.UTC(2026, 0, 1, 10);
    const cell = h.cells.create('Model cell');
    const request = h.repo.create({ title: 'Model request', cellId: cell.id });

    h.usage.record({
      turnId: 'model-turn-a',
      sessionId: request.id,
      scope: 'request',
      cellId: cell.id,
      requestId: request.id,
      model: 'model-a',
      effort: 'high',
      inputTokens: 10,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: false,
      cacheWriteReported: false,
      reasoningTokens: 0,
      costUsd: 0.1,
      segment: 'implement',
      createdAt: base,
    });
    h.usage.record({
      turnId: 'model-turn-b',
      sessionId: request.id,
      scope: 'request',
      cellId: cell.id,
      requestId: request.id,
      model: 'model-b',
      effort: null,
      inputTokens: 20,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: false,
      cacheWriteReported: false,
      reasoningTokens: 0,
      costUsd: 0.2,
      segment: 'review',
      createdAt: base + 1,
    });
    h.usage.record({
      turnId: 'model-turn-unknown',
      sessionId: '__kb__',
      scope: 'kb',
      cellId: null,
      requestId: null,
      model: '',
      effort: null,
      inputTokens: 30,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: false,
      cacheWriteReported: false,
      reasoningTokens: 0,
      costUsd: 0.3,
      segment: null,
      createdAt: base + 2,
    });

    const all = await call('GET', '/api/usage');
    expect(all.status).toBe(200);
    expect(all.json().totals.turns).toBe(3);

    const modelA = await call('GET', '/api/usage?model=model-a');
    expect(modelA.status).toBe(200);
    expect(modelA.json().totals).toMatchObject({ turns: 1, totalTokens: 10 });
    expect(modelA.json().byModel).toMatchObject([{ key: 'model-a', turns: 1 }]);

    const unknown = await call('GET', '/api/usage?model=');
    expect(unknown.status).toBe(200);
    expect(unknown.json().totals).toMatchObject({ turns: 1, totalTokens: 30 });
    expect(unknown.json().byModel).toMatchObject([
      { key: '', label: 'Unknown model', turns: 1 },
    ]);

    const combined = await call(
      'GET',
      `/api/usage?model=model-a&cellId=${cell.id}&segment=implement`,
    );
    expect(combined.status).toBe(200);
    expect(combined.json().totals.turns).toBe(1);
    expect(combined.json().byRequest.map((row: { key: string }) => row.key)).toEqual([
      request.id,
    ]);

    const missing = await call('GET', '/api/usage?model=missing');
    expect(missing.status).toBe(200);
    expect(missing.json().totals.turns).toBe(0);
  }, TEST_TIMEOUT);

  it('scopes segment cycle time by model over HTTP', async () => {
    const { h } = await makeApp();
    const base = Date.UTC(2026, 0, 1, 10);
    const minute = 60 * 1000;
    const cell = h.cells.create('Cycle cell');
    const request = h.repo.create({ title: 'Cycle request', cellId: cell.id });

    h.usage.segments.enter(request.id, cell.id, 'implement', base);
    h.usage.segments.recordTurn({
      turnId: 'cycle-turn-a',
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      startedAt: base + minute,
      endedAt: base + 2 * minute,
    });
    h.usage.segments.recordTurn({
      turnId: 'cycle-turn-b',
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-b',
      startedAt: base + 3 * minute,
      endedAt: base + 4 * minute,
    });
    h.usage.segments.enter(request.id, cell.id, 'review', base + 5 * minute);
    const range = `from=${base}&to=${base + 10 * minute}`;

    const all = await call('GET', `/api/usage?${range}`);
    expect(all.status).toBe(200);
    const allRows = all.json().byCellSegment as Array<{
      segment: string;
      wallMs: number;
      activeMs: number;
    }>;
    expect(allRows.find((row) => row.segment === 'implement')).toMatchObject({
      wallMs: 5 * minute,
      activeMs: 2 * minute,
    });
    expect(allRows.find((row) => row.segment === 'review')).toMatchObject({
      wallMs: 5 * minute,
      activeMs: 0,
    });

    const modelA = await call('GET', `/api/usage?model=model-a&${range}`);
    expect(modelA.status).toBe(200);
    expect(modelA.json().byCellSegment).toMatchObject([
      { segment: 'implement', wallMs: 2.5 * minute, activeMs: minute },
    ]);

    const unknown = await call('GET', `/api/usage?model=&${range}`);
    expect(unknown.status).toBe(200);
    expect(unknown.json().byCellSegment).toMatchObject([
      { segment: 'review', wallMs: 5 * minute, activeMs: 0 },
    ]);
  }, TEST_TIMEOUT);

  it('manages effective-dated model pricing and estimates unreported usage', async () => {
    const { h } = await makeApp();
    const empty = await call('GET', '/api/pricing');
    expect(empty.status).toBe(200);
    expect(empty.json()).toEqual({ prices: [] });

    const base = Date.UTC(2026, 0, 1, 10);
    const input = {
      model: 'model-a',
      effectiveFrom: base,
      inputUsdPerMtok: 1,
      outputUsdPerMtok: 2,
      cacheReadUsdPerMtok: 0.5,
      cacheWriteUsdPerMtok: 3,
      reasoningUsdPerMtok: 4,
      source: 'https://example.com/pricing',
      note: 'list price',
    };

    expect((await call('POST', '/api/pricing', { ...input, inputUsdPerMtok: -1 })).status).toBe(400);
    expect((await call('POST', '/api/pricing', { ...input, source: '' })).status).toBe(400);
    expect((await call('POST', '/api/pricing', { ...input, effectiveFrom: 1.5 })).status).toBe(400);

    const created = await call('POST', '/api/pricing', input);
    expect(created.status).toBe(201);
    expect(created.json()).toMatchObject({
      model: 'model-a',
      effectiveFrom: base,
      inputUsdPerMtok: 1,
      source: 'https://example.com/pricing',
    });
    expect((await call('POST', '/api/pricing', input)).status).toBe(409);
    expect((await call('GET', '/api/pricing')).json().prices).toHaveLength(1);

    h.usage.record({
      turnId: 'turn-reported',
      sessionId: 'request-1',
      scope: 'request',
      cellId: null,
      requestId: null,
      model: 'model-a',
      effort: null,
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: 0.25,
      createdAt: base,
    });
    h.usage.record({
      turnId: 'turn-estimated',
      sessionId: 'request-1',
      scope: 'request',
      cellId: null,
      requestId: null,
      model: 'model-a',
      effort: null,
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: null,
      createdAt: base + 1,
    });

    const usage = await call('GET', '/api/usage');
    expect(usage.status).toBe(200);
    expect(usage.json().totals).toMatchObject({
      turns: 2,
      reportedCostTurns: 1,
      estimatedCostTurns: 1,
      unpricedTurns: 0,
      unknownCostTurns: 1,
    });
    expect(usage.json().totals.costUsd).toBeCloseTo(0.25);
    expect(usage.json().totals.estimatedCostUsd).toBeCloseTo(1);
    expect(usage.json().totals.totalCostUsd).toBeCloseTo(1.25);

    const id = created.json().id as string;
    expect((await call('DELETE', `/api/pricing/${id}`)).status).toBe(204);
    expect((await call('DELETE', `/api/pricing/${id}`)).status).toBe(404);
    expect((await call('GET', '/api/usage')).json().totals.estimatedCostUsd).toBeNull();
  }, TEST_TIMEOUT);

  it('creates a cell with its own process and can replace it', async () => {
    await makeApp();
    const configured = (await call('GET', '/api/process')).json().segments as Array<{
      id: string;
      enabled: boolean;
    }>;
    const intake = configured.find((segment) => segment.id === 'intake');
    if (!intake) throw new Error('missing intake');
    intake.enabled = true;

    const created = await call('POST', '/api/cells', {
      name: 'Strict repo',
      process: { version: 1, segments: configured },
      masterIntervalMinutes: 3,
      maxConcurrent: 2,
      model: 'cell-model',
      effort: 'high',
      monthlyBudgetUsd: 75.5,
      autocompactPercent: 60,
      turnTimeoutMs: 2_400_000,
    });
    expect(created.status).toBe(201);
    expect(created.json().masterIntervalMinutes).toBe(3);
    expect(created.json().maxConcurrent).toBe(2);
    expect(created.json().model).toBe('cell-model');
    expect(created.json().effort).toBe('high');
    expect(created.json().monthlyBudgetUsd).toBe(75.5);
    expect(created.json().autocompactPercent).toBe(60);
    expect(created.json().turnTimeoutMs).toBe(2_400_000);
    expect(
      created
        .json()
        .process.segments.find((segment: { id: string }) => segment.id === 'intake').enabled,
    ).toBe(true);

    const detail = await call('GET', `/api/cells/${created.json().id}`);
    expect(detail.json().process.segments).toHaveLength(6);

    const compacted = await call('PATCH', `/api/cells/${created.json().id}`, {
      autocompactPercent: 75,
    });
    expect(compacted.json().autocompactPercent).toBe(75);

    const invalid = await call('PATCH', `/api/cells/${created.json().id}`, {
      autocompactPercent: 100,
    });
    expect(invalid.status).toBe(400);

    const editedTimeout = await call('PATCH', `/api/cells/${created.json().id}`, {
      turnTimeoutMs: 3_600_000,
    });
    expect(editedTimeout.json().turnTimeoutMs).toBe(3_600_000);

    const inheritedTimeout = await call('PATCH', `/api/cells/${created.json().id}`, {
      turnTimeoutMs: null,
    });
    expect(inheritedTimeout.json().turnTimeoutMs).toBeNull();

    for (const turnTimeoutMs of [0, 999, 14_400_001, 1.5, 'soon']) {
      const badTimeout = await call('PATCH', `/api/cells/${created.json().id}`, {
        turnTimeoutMs,
      });
      expect(badTimeout.status).toBe(400);
    }

    const invalidCreate = await call('POST', '/api/cells', {
      name: 'Bad threshold',
      autocompactPercent: 0,
    });
    expect(invalidCreate.status).toBe(400);

    const invalidTimeoutCreate = await call('POST', '/api/cells', {
      name: 'Bad timeout',
      turnTimeoutMs: 0,
    });
    expect(invalidTimeoutCreate.status).toBe(400);

    const cleared = await call('PATCH', `/api/cells/${created.json().id}`, { process: null });
    expect(cleared.json().process).toBeNull();
  }, TEST_TIMEOUT);

  it('round-trips and validates a cell monthly budget', async () => {
    await makeApp();
    const created = await call('POST', '/api/cells', {
      name: 'Budgeted',
      monthlyBudgetUsd: 75.5,
    });
    expect(created.status).toBe(201);
    expect(created.json().monthlyBudgetUsd).toBe(75.5);

    const patched = await call('PATCH', `/api/cells/${created.json().id}`, {
      monthlyBudgetUsd: 50,
    });
    expect(patched.status).toBe(200);
    expect(patched.json().monthlyBudgetUsd).toBe(50);

    const cleared = await call('PATCH', `/api/cells/${created.json().id}`, {
      monthlyBudgetUsd: null,
    });
    expect(cleared.json().monthlyBudgetUsd).toBeNull();

    for (const monthlyBudgetUsd of [0, -1, 1_000_001, 'lots']) {
      const bad = await call('PATCH', `/api/cells/${created.json().id}`, { monthlyBudgetUsd });
      expect(bad.status).toBe(400);
    }
  }, TEST_TIMEOUT);

  it('toggles a cell master through the cells patch', async () => {
    await makeApp();
    const created = await call('POST', '/api/cells', { name: 'Mastered' });
    expect(created.json().masterEnabled).toBe(true);
    expect(created.json().autocompactPercent).toBe(80);
    expect(created.json().turnTimeoutMs).toBeNull();

    const patched = await call('PATCH', `/api/cells/${created.json().id}`, {
      masterEnabled: false,
    });
    expect(patched.status).toBe(200);
    expect(patched.json().masterEnabled).toBe(false);

    const listed = await call('GET', '/api/cells');
    expect(listed.json()[0].masterEnabled).toBe(false);
  }, TEST_TIMEOUT);

  it('serves the clarify snapshot and reports an idle stream', async () => {
    const { h } = await makeApp();
    const request = h.repo.create({ title: 'Snapshot' });

    const snapshot = await call('GET', `/api/requests/${request.id}/clarify`);
    expect(snapshot.status).toBe(200);
    expect(snapshot.json()).toEqual({ started: false, transcript: [], active: false });

    const idle = await call('GET', `/api/requests/${request.id}/clarify/stream`);
    expect(idle.json()).toEqual({ active: false });
  }, TEST_TIMEOUT);

  it('refuses a clarify send while a turn is live', async () => {
    const { h } = await makeApp({}, () => []);
    const request = h.repo.create({ title: 'Busy' });

    const turn = await h.engine.start(request.id);
    const refused = await call('POST', `/api/requests/${request.id}/clarify/send`, {
      text: 'discarded text',
    });
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({ error: 'turn_active' });

    h.harness.process?.emit(resultLine());
    await turn.promise;
    await settle();

    expect(h.harness.sessions).toHaveLength(1);
    expect(
      h.engine.transcript(request.id).some((message) => message.text === 'discarded text'),
    ).toBe(false);

    const accepted = call('POST', `/api/requests/${request.id}/clarify/send`, {
      text: 'retry now',
    });
    await settle();
    h.harness.process?.emit(resultLine());
    const response = await accepted;
    expect(response.status).toBe(200);
    expect(response.text).toContain('"t":"done"');
  }, TEST_TIMEOUT);

  it('creates cells, renames them, and detaches requests on delete', async () => {
    const { h } = await makeApp();

    const created = await call('POST', '/api/cells', { name: 'Floor 1' });
    expect(created.status).toBe(201);
    const cell = created.json() as { id: string; name: string };

    const request = h.repo.create({ title: 'In a cell', cellId: cell.id });

    const renamed = await call('PATCH', `/api/cells/${cell.id}`, { name: 'Floor One' });
    expect(renamed.json().name).toBe('Floor One');

    const removed = await call('DELETE', `/api/cells/${cell.id}`);
    expect(removed.status).toBe(204);
    expect(h.repo.require(request.id).cellId).toBeNull();

    const list = await call('GET', '/api/cells');
    expect(list.json()).toEqual([]);
  }, TEST_TIMEOUT);

  it('removes cell activity and reserved session directories on delete', async () => {
    const { h } = await makeApp();
    const cell = h.cells.create('Doomed');
    const other = h.cells.create('Other');
    const request = h.repo.create({ title: 'In a cell', cellId: cell.id });
    const events = new MasterEventRepository(h.db);
    events.record({
      cellId: cell.id,
      requestId: request.id,
      action: 'start',
      detail: request.title,
    });
    events.record({
      cellId: cell.id,
      requestId: request.id,
      action: 'followup',
      detail: 'Add metrics',
    });
    events.record({ cellId: other.id, requestId: null, action: 'cycle', detail: '{}' });

    const requests = path.join(h.config.dataDir, 'requests');
    const masterDir = path.join(requests, masterSessionId(cell.id));
    const summaryDir = path.join(requests, summarySessionId(cell.id));
    const otherDir = path.join(requests, masterSessionId(other.id));
    for (const dir of [masterDir, summaryDir, otherDir]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'session.json'), '{}');
      writeFileSync(path.join(dir, 'transcript.json'), '[]');
    }

    const removed = await call('DELETE', `/api/cells/${cell.id}`);
    expect(removed.status).toBe(204);

    expect(existsSync(masterDir)).toBe(false);
    expect(existsSync(summaryDir)).toBe(false);
    expect(existsSync(otherDir)).toBe(true);
    expect(events.list({ cellId: cell.id }).map((event) => event.action)).toEqual(['followup']);
    expect(events.hasEvent(request.id, 'followup', 'Add metrics')).toBe(true);
    expect(events.list({ cellId: other.id })).toHaveLength(1);
    expect(h.repo.require(request.id).cellId).toBeNull();
  }, TEST_TIMEOUT);

  it('reports session cleanup failures without failing the cell delete', async () => {
    const records: Array<{ source: string; context?: Record<string, unknown> }> = [];
    const errors: ErrorSink = {
      error(source, _error, context) {
        records.push({ source, ...(context ? { context } : {}) });
      },
    };
    const { h } = await makeApp({}, undefined, undefined, undefined, errors);
    const cell = h.cells.create('Broken cleanup');
    vi.spyOn(h.engine, 'discardSession').mockRejectedValue(new Error('cannot remove'));

    const removed = await call('DELETE', `/api/cells/${cell.id}`);
    expect(removed.status).toBe(204);
    expect(records).toEqual([
      {
        source: 'cells.cleanup',
        context: { cellId: cell.id, session: masterSessionId(cell.id) },
      },
      {
        source: 'cells.cleanup',
        context: { cellId: cell.id, session: summarySessionId(cell.id) },
      },
    ]);
  }, TEST_TIMEOUT);

  it('stores knowledge-base entries', async () => {
    await makeApp();
    const created = await call('POST', '/api/kb', {
      requestId: 'r1',
      title: 'Digest',
      content: 'what we learned',
    });
    expect(created.status).toBe(201);

    const list = await call('GET', '/api/kb');
    expect(list.json()).toHaveLength(1);
    expect(list.json()[0].content).toBe('what we learned');

    const search = await call('GET', '/api/kb?q=learned');
    expect(search.json()).toHaveLength(1);
    expect(search.json()[0].requestId).toBe('r1');

    const miss = await call('GET', '/api/kb?q=absent');
    expect(miss.json()).toEqual([]);
  }, TEST_TIMEOUT);

  it('indexes a digest and finishes the request', async () => {
    const { h } = await makeApp();
    const request = h.repo.create({ title: 'Ship it' });
    h.repo.transition(request.id, 'dispatch');
    h.repo.transition(request.id, 'review');
    h.repo.transition(request.id, 'finalize');

    const indexed = await call('POST', `/api/requests/${request.id}/index`, {
      digest: 'The decision we keep',
      index: true,
    });

    expect(indexed.status).toBe(200);
    expect(indexed.json().state).toBe('done');
    expect(indexed.json().digest).toBe('The decision we keep');
    expect(h.kb.getByRequest(request.id)?.content).toBe('The decision we keep');
  }, TEST_TIMEOUT);

  it('rejects indexing a non-finalize request without changing its digest or KB entry', async () => {
    const { h } = await makeApp();
    const request = h.repo.create({ title: 'Not ready' });
    h.repo.transition(request.id, 'dispatch');
    h.repo.transition(request.id, 'review');
    h.repo.edit(request.id, { digest: 'Old digest' });
    h.kb.store({ requestId: request.id, title: 'Old title', content: 'Old digest' });
    h.db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').run(1, request.id);

    const rejected = await call('POST', `/api/requests/${request.id}/index`, {
      digest: 'New digest',
      index: true,
    });

    expect(rejected.status).toBe(409);
    expect(rejected.json().error).toBe('illegal_transition');
    const unchanged = h.repo.require(request.id);
    expect(unchanged.state).toBe('review');
    expect(unchanged.digest).toBe('Old digest');
    expect(unchanged.updatedAt).toBe(1);
    expect(h.kb.getByRequest(request.id)).toMatchObject({
      title: 'Old title',
      content: 'Old digest',
    });
  }, TEST_TIMEOUT);

  it('rejects indexing an already-done request without replacing its KB entry', async () => {
    const { h } = await makeApp();
    const request = h.repo.create({ title: 'Already done' });
    h.repo.transition(request.id, 'dispatch');
    h.repo.transition(request.id, 'review');
    h.repo.transition(request.id, 'finalize');
    h.repo.transition(request.id, 'done');
    h.repo.edit(request.id, { digest: 'Old digest' });
    h.kb.store({ requestId: request.id, title: 'Old title', content: 'Old digest' });
    h.db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').run(1, request.id);

    const rejected = await call('POST', `/api/requests/${request.id}/index`, {
      digest: 'New digest',
      index: true,
    });

    expect(rejected.status).toBe(409);
    expect(rejected.json().error).toBe('illegal_transition');
    const unchanged = h.repo.require(request.id);
    expect(unchanged.state).toBe('done');
    expect(unchanged.digest).toBe('Old digest');
    expect(unchanged.updatedAt).toBe(1);
    expect(h.kb.getByRequest(request.id)).toMatchObject({
      title: 'Old title',
      content: 'Old digest',
    });
  }, TEST_TIMEOUT);

  it('rejects a digest-only index on a non-finalize request', async () => {
    const { h } = await makeApp();
    const request = h.repo.create({ title: 'Digest only' });
    h.repo.edit(request.id, { digest: 'Old digest' });
    h.db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').run(1, request.id);

    const rejected = await call('POST', `/api/requests/${request.id}/index`, {
      digest: 'New digest',
    });

    expect(rejected.status).toBe(409);
    expect(rejected.json().error).toBe('illegal_transition');
    const unchanged = h.repo.require(request.id);
    expect(unchanged.state).toBe('clarify');
    expect(unchanged.digest).toBe('Old digest');
    expect(unchanged.updatedAt).toBe(1);
    expect(h.kb.getByRequest(request.id)).toBeNull();
  }, TEST_TIMEOUT);

  it('retires a legacy branch when indexing closes a request', async () => {
    const { h } = await makeApp();
    const repo = gitRepo();
    const request = h.repo.create({ title: 'Index legacy work', targetRepo: repo });
    execFileSync('git', ['-C', repo, 'branch', `sbox/${request.id}`]);
    h.repo.setBranch(request.id, `sbox/${request.id}`);
    h.repo.transition(request.id, 'dispatch');
    h.repo.transition(request.id, 'review');
    h.repo.transition(request.id, 'finalize');

    const indexed = await call('POST', `/api/requests/${request.id}/index`, {
      digest: 'Keep the legacy work',
    });

    expect(indexed.status).toBe(200);
    expect(indexed.json().state).toBe('done');
    expect(branchTip(repo, `sbox/${request.id}`)).toBeNull();
    expect(branchTip(repo, `aps/${request.id}`)).not.toBeNull();
    expect(h.repo.require(request.id).branch).toBe(`aps/${request.id}`);
  }, TEST_TIMEOUT);

  it('indexes and closes the eligible Finalize requests in a cell', async () => {
    const { h } = await makeApp();
    const alpha = h.cells.create('Alpha');
    const beta = h.cells.create('Beta');

    const finalize = (
      title: string,
      cellId: string,
      fields: { digest?: string | null; kbDigest?: boolean } = {},
    ) => {
      const request = h.repo.create({ title, cellId });
      h.repo.transition(request.id, 'dispatch');
      h.repo.transition(request.id, 'review');
      h.repo.transition(request.id, 'finalize');
      h.repo.edit(request.id, fields);
      return request;
    };

    const ready = finalize('Ready', alpha.id, { digest: 'Keep this' });
    const optedOut = finalize('Opted out', alpha.id, { digest: 'Do not store', kbDigest: false });
    const missing = finalize('Missing digest', alpha.id);
    const working = finalize('Still working', alpha.id, { digest: 'In flight' });
    h.repo.setAgentStatus(working.id, 'working');
    const otherCell = finalize('Other cell', beta.id, { digest: 'Other digest' });

    const review = h.repo.create({ title: 'Still in review', cellId: alpha.id });
    h.repo.transition(review.id, 'dispatch');
    h.repo.transition(review.id, 'review');

    const response = await call('POST', '/api/requests/index-all', { cellId: alpha.id });

    expect(response.status).toBe(200);
    expect(response.json()).toMatchObject({ indexed: 1, closed: 2, failed: [] });
    expect(response.json().skipped).toEqual(
      expect.arrayContaining([
        { id: missing.id, title: 'Missing digest', reason: 'no_digest' },
        { id: working.id, title: 'Still working', reason: 'working' },
      ]),
    );
    expect(h.repo.require(ready.id).state).toBe('done');
    expect(h.repo.require(optedOut.id).state).toBe('done');
    expect(h.repo.require(missing.id).state).toBe('finalize');
    expect(h.repo.require(working.id).state).toBe('finalize');
    expect(h.repo.require(review.id).state).toBe('review');
    expect(h.repo.require(otherCell.id).state).toBe('finalize');
    expect(h.kb.getByRequest(ready.id)?.content).toBe('Keep this');
    expect(h.kb.getByRequest(optedOut.id)).toBeNull();
    expect(h.kb.getByRequest(missing.id)).toBeNull();
    expect(h.kb.getByRequest(working.id)).toBeNull();
    expect(h.kb.getByRequest(otherCell.id)).toBeNull();
  }, TEST_TIMEOUT);

  it('index-all scopes to all cells when cellId is omitted and rejects unknown cells', async () => {
    const { h } = await makeApp();
    const alpha = h.cells.create('Alpha');
    const beta = h.cells.create('Beta');

    const finalize = (title: string, cellId: string) => {
      const request = h.repo.create({ title, cellId });
      h.repo.transition(request.id, 'dispatch');
      h.repo.transition(request.id, 'review');
      h.repo.transition(request.id, 'finalize');
      h.repo.edit(request.id, { digest: `${title} digest` });
      return request;
    };

    const first = finalize('Alpha request', alpha.id);
    const second = finalize('Beta request', beta.id);

    const all = await call('POST', '/api/requests/index-all');
    expect(all.status).toBe(200);
    expect(all.json()).toMatchObject({ indexed: 2, closed: 2, skipped: [], failed: [] });
    expect(h.repo.require(first.id).state).toBe('done');
    expect(h.repo.require(second.id).state).toBe('done');

    const again = await call('POST', '/api/requests/index-all');
    expect(again.json()).toMatchObject({ indexed: 0, closed: 0, skipped: [], failed: [] });

    const unknown = await call('POST', '/api/requests/index-all', { cellId: 'not-a-cell' });
    expect(unknown.status).toBe(404);
  }, TEST_TIMEOUT);

  it('drops a request and disposes its session', async () => {
    const { h } = await makeApp();
    const request = h.repo.create({ title: 'Abandon' });

    const dropped = await call('POST', `/api/requests/${request.id}/drop`);
    expect(dropped.status).toBe(200);
    expect(dropped.json().state).toBe('dropped');
  }, TEST_TIMEOUT);

  it('retires a legacy branch when a request is dropped', async () => {
    const { h } = await makeApp();
    const repo = gitRepo();
    const request = h.repo.create({ title: 'Drop legacy work', targetRepo: repo });
    execFileSync('git', ['-C', repo, 'branch', `sbox/${request.id}`]);
    h.repo.setBranch(request.id, `sbox/${request.id}`);

    const dropped = await call('POST', `/api/requests/${request.id}/drop`);

    expect(dropped.status).toBe(200);
    expect(dropped.json().state).toBe('dropped');
    expect(branchTip(repo, `sbox/${request.id}`)).toBeNull();
    expect(branchTip(repo, `aps/${request.id}`)).not.toBeNull();
    expect(h.repo.require(request.id).branch).toBe(`aps/${request.id}`);
  }, TEST_TIMEOUT);

  it('lists plugins and commands and maps plugin errors', async () => {
    await makeApp();

    expect((await call('GET', '/api/plugins')).json()).toEqual([]);
    expect((await call('GET', '/api/commands')).json()).toEqual([]);
    expect((await call('GET', '/api/skills')).json()).toEqual([]);

    const bad = await call('POST', '/api/plugins', { url: 'javascript:alert(1)' });
    expect(bad.status).toBe(400);
    expect(bad.json().error).toBe('bad_source');

    const missing = await call('DELETE', '/api/plugins/ghost');
    expect(missing.status).toBe(404);
    expect(missing.json().error).toBe('not_found');
  }, TEST_TIMEOUT);

  it('falls back to the hardcoded model list when the CLI is absent', async () => {    await makeApp();
    const response = await call('GET', '/api/models');

    expect(response.status).toBe(200);
    const body = response.json() as {
      source: string;
      effortLevels: string[];
      models: unknown[];
      harness: string;
      supportsEffort: boolean;
    };
    expect(body.source).toBe('fallback');
    expect(body.effortLevels).toContain('xhigh');
    expect(body.models.length).toBeGreaterThan(0);
    expect(body.harness).toBe('claude');
    expect(body.supportsEffort).toBe(true);
  }, TEST_TIMEOUT);

  it('reports an OpenCode harness without effort support', async () => {
    await makeApp({
      harness: 'opencode',
      defaultModel: 'opencode-go/deepseek-v4.1-flash',
    });
    const response = await call('GET', '/api/models');

    expect(response.status).toBe(200);
    const body = response.json() as {
      source: string;
      harness: string;
      supportsEffort: boolean;
      defaultModel: string | null;
      models: Array<{ id: string; label: string }>;
    };
    expect(body.source).toBe('fallback');
    expect(body.harness).toBe('opencode');
    expect(body.supportsEffort).toBe(false);
    expect(body.defaultModel).toBe('opencode-go/deepseek-v4.1-flash');
    expect(body.models).toEqual(
      expect.arrayContaining([
        { id: 'opencode-go/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 1017' },
        { id: 'opencode-go/deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
      ]),
    );
    expect(body.models.some((model) => model.id.startsWith('claude-'))).toBe(false);
  }, TEST_TIMEOUT);

  it('applies a makeApp defaultModel override to the reported models', async () => {
    await makeApp({
      harness: 'opencode',
      defaultModel: 'test/opencode-override',
    });

    const active = await call('GET', '/api/models');
    expect(active.json()).toMatchObject({
      harness: 'opencode',
      defaultModel: 'test/opencode-override',
    });

    const claude = await call('GET', '/api/models?harness=claude');
    expect(claude.json()).toMatchObject({ harness: 'claude', defaultModel: null });
  }, TEST_TIMEOUT);

  it('uses a makeApp defaultModel override for real turns', async () => {
    const { h } = await makeApp({
      harness: 'opencode',
      defaultModel: 'test/opencode-override',
    });
    const request = h.repo.create({ title: 'Overridden default model' });

    await (await h.engine.start(request.id)).promise;
    await settle();

    expect(h.opencode.sessions[0]).toMatchObject({ model: 'test/opencode-override' });
    expect(h.harness.sessions).toHaveLength(0);
  }, TEST_TIMEOUT);

  it('honors explicit per-harness defaultModels overrides from makeApp', async () => {
    await makeApp({
      defaultModels: { claude: 'test/claude-model', opencode: 'test/opencode-model' },
    });

    const claude = await call('GET', '/api/models?harness=claude');
    expect(claude.json()).toMatchObject({
      harness: 'claude',
      defaultModel: 'test/claude-model',
    });

    const opencode = await call('GET', '/api/models?harness=opencode');
    expect(opencode.json()).toMatchObject({
      harness: 'opencode',
      defaultModel: 'test/opencode-model',
    });
  }, TEST_TIMEOUT);

  it('reports models for an explicit harness or a cell', async () => {
    await makeApp();
    const claude = await call('GET', '/api/models?harness=claude');
    expect(claude.json()).toMatchObject({
      harness: 'claude',
      supportsEffort: true,
      defaultModel: null,
    });

    const open = await call('GET', '/api/models?harness=opencode');
    expect(open.json()).toMatchObject({
      harness: 'opencode',
      supportsEffort: false,
      defaultModel: 'opencode-go/deepseek-v4.1-flash',
    });

    const created = await call('POST', '/api/cells', { name: 'Open cell', harness: 'opencode' });
    const byCell = await call('GET', `/api/models?cellId=${created.json().id}`);
    expect(byCell.json()).toMatchObject({ harness: 'opencode', supportsEffort: false });

    const inherited = await call('POST', '/api/cells', { name: 'Inherited cell' });
    const byInherited = await call('GET', `/api/models?cellId=${inherited.json().id}`);
    expect(byInherited.json()).toMatchObject({ harness: 'claude', supportsEffort: true });

    expect((await call('GET', '/api/models?harness=claude&cellId=x')).status).toBe(400);
    expect((await call('GET', '/api/models?harness=gemini')).status).toBe(400);
    expect((await call('GET', '/api/models?cellId=missing')).status).toBe(404);
  }, TEST_TIMEOUT);

  it('stores a request harness override and resolves models from it', async () => {
    const { h } = await makeApp();
    const cell = await call('POST', '/api/cells', { name: 'Claude cell', harness: 'claude' });
    const created = await call('POST', '/api/requests', {
      title: 'Override harness',
      cellId: cell.json().id,
      harness: 'opencode',
    });

    expect(created.status).toBe(201);
    expect(created.json().harness).toBe('opencode');

    const byRequest = await call('GET', `/api/models?requestId=${created.json().id}`);
    expect(byRequest.status).toBe(200);
    expect(byRequest.json()).toMatchObject({
      harness: 'opencode',
      supportsEffort: false,
      defaultModel: 'opencode-go/deepseek-v4.1-flash',
    });

    h.repo.edit(created.json().id, { harness: null });
    const inherited = await call('GET', `/api/models?requestId=${created.json().id}`);
    expect(inherited.json()).toMatchObject({ harness: 'claude', supportsEffort: true });

    expect((await call('GET', '/api/models?requestId=missing')).status).toBe(404);
    expect(
      (await call('GET', `/api/models?requestId=${created.json().id}&harness=claude`)).status,
    ).toBe(400);
    expect(
      (await call('PATCH', `/api/requests/${created.json().id}`, { harness: 'gemini' })).status,
    ).toBe(400);
  }, TEST_TIMEOUT);

  it('clears a request model when an edit changes the effective harness', async () => {
    const { h } = await makeApp();
    const claudeCell = await call('POST', '/api/cells', {
      name: 'Claude cell',
      harness: 'claude',
    });
    const openCell = await call('POST', '/api/cells', {
      name: 'Open cell',
      harness: 'opencode',
    });
    const created = await call('POST', '/api/requests', {
      title: 'Model reset',
      cellId: claudeCell.json().id,
    });
    h.repo.edit(created.json().id, { model: 'claude-opus-5-5' });

    const switched = await call('PATCH', `/api/requests/${created.json().id}`, {
      harness: 'opencode',
    });
    expect(switched.json()).toMatchObject({ harness: 'opencode', model: null });

    h.repo.edit(created.json().id, { model: 'claude-opus-5-5' });
    const replaced = await call('PATCH', `/api/requests/${created.json().id}`, {
      harness: 'claude',
      model: 'claude-sonnet-5-5',
    });
    expect(replaced.json()).toMatchObject({ harness: 'claude', model: 'claude-sonnet-5-5' });

    h.repo.edit(created.json().id, { model: 'claude-opus-5-5', harness: null });
    const moved = await call('PATCH', `/api/requests/${created.json().id}`, {
      cellId: openCell.json().id,
    });
    expect(moved.json()).toMatchObject({ cellId: openCell.json().id, model: null });
  }, TEST_TIMEOUT);

  it('validates a cell harness and clears incompatible model defaults', async () => {
    await makeApp();
    const created = await call('POST', '/api/cells', {
      name: 'Claude cell',
      harness: 'claude',
      model: 'claude-opus-5-5',
      effort: 'high',
    });
    expect(created.json()).toMatchObject({ harness: 'claude', model: 'claude-opus-5-5' });

    const switched = await call('PATCH', `/api/cells/${created.json().id}`, { harness: 'opencode' });
    expect(switched.json()).toMatchObject({ harness: 'opencode', model: null, effort: null });

    const explicit = await call('PATCH', `/api/cells/${created.json().id}`, {
      harness: 'opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      effort: 'low',
    });
    expect(explicit.json()).toMatchObject({
      model: 'opencode-go/deepseek-v4.1-flash',
      effort: 'low',
    });

    expect((await call('POST', '/api/cells', { name: 'Bad', harness: 'gemini' })).status).toBe(400);
  }, TEST_TIMEOUT);

  it('reports a live clarify turn and clears it when the turn finishes', async () => {
    const { h } = await makeApp({}, () => []);
    const request = h.repo.create({ title: 'Live snapshot' });

    const turn = await h.engine.start(request.id);
    const live = await call('GET', `/api/requests/${request.id}/clarify`);
    expect(live.status).toBe(200);
    expect(live.json()).toMatchObject({ started: true, active: true });

    h.harness.process?.emit(resultLine());
    await turn.promise;
    await settle();

    const after = await call('GET', `/api/requests/${request.id}/clarify`);
    expect(after.json().active).toBe(false);
  }, TEST_TIMEOUT);

  it('does not serve a global master chat', async () => {
    const { h } = await makeApp();
    h.engine.note(MASTER_SESSION_ID, 'Master cycle: 1 queued, 1 prodded');

    const snapshot = await call('GET', `/api/requests/${MASTER_SESSION_ID}/clarify`);
    expect(snapshot.status).toBe(404);

    const sent = await call('POST', `/api/requests/${MASTER_SESSION_ID}/clarify/send`, {
      text: 'what are you doing?',
    });
    expect(sent.status).toBe(404);
    expect(h.harness.sessions).toHaveLength(0);
  }, TEST_TIMEOUT);

  it('serves a separate master chat and status per cell', async () => {
    const { h } = await makeApp();
    const cell = h.cells.create('Alpha', null, 3);
    const session = `__master__:${cell.id}`;
    h.engine.note(session, 'Cell cycle: 1 prodded');

    const snapshot = await call('GET', `/api/requests/${session}/clarify`);
    expect(snapshot.status).toBe(200);
    expect(
      snapshot.json().transcript.some((message: { text: string }) =>
        message.text.includes('Cell cycle'),
      ),
    ).toBe(true);

    const sent = await call('POST', `/api/requests/${session}/clarify/send`, {
      text: 'what is this cell doing?',
    });
    expect(sent.status).toBe(200);
    expect(sent.text).toContain('"t":"done"');
    expect(h.harness.sessions[0]).toMatchObject({ scope: 'master', requestId: '' });

    const status = await call('GET', `/api/master/status?cellId=${cell.id}`);
    expect(status.json()).toMatchObject({ enabled: true, intervalMinutes: 3 });
  }, TEST_TIMEOUT);

  it('stores and patches transient cell drafts', async () => {
    await makeApp();
    const process = (await call('GET', '/api/process')).json();
    const id = 'draft-test';
    const created = await call('PUT', `/api/cell-drafts/${id}`, {
      name: 'Draft cell',
      process: { version: 1, segments: process.segments },
      masterIntervalMinutes: 5,
      maxConcurrent: 3,
      model: null,
      effort: null,
      autocompactPercent: 70,
      turnTimeoutMs: 2_700_000,
    });
    expect(created.status).toBe(200);
    expect(created.json().name).toBe('Draft cell');
    expect(created.json().harness).toBeNull();
    expect(created.json().autocompactPercent).toBe(70);
    expect(created.json().turnTimeoutMs).toBe(2_700_000);

    const withTimeout = await call('PATCH', `/api/cell-drafts/${id}`, {
      turnTimeoutMs: 3_600_000,
    });
    expect(withTimeout.json().turnTimeoutMs).toBe(3_600_000);
    expect(
      (await call('PATCH', `/api/cell-drafts/${id}`, { turnTimeoutMs: 0 })).status,
    ).toBe(400);

    const segments = created.json().process.segments as Array<{ id: string; enabled: boolean }>;
    const intake = segments.find((segment) => segment.id === 'intake');
    if (!intake) throw new Error('missing intake');
    intake.enabled = true;
    const patched = await call('PATCH', `/api/cell-drafts/${id}`, { segments });
    expect(patched.status).toBe(200);
    expect(
      patched.json().process.segments.find((segment: { id: string }) => segment.id === 'intake')
        .enabled,
    ).toBe(true);

    const targeted = await call('PATCH', `/api/cell-drafts/${id}`, {
      segmentUpdates: [
        { id: 'plan', prompt: 'Work in the AgentProcessSegments repository.' },
        { id: 'implement', followUps: { enabled: true } },
      ],
    });
    expect(targeted.status).toBe(200);
    const updatedSegments = targeted.json().process.segments as Array<{
      id: string;
      enabled: boolean;
      prompt: string;
      followUps: { enabled: boolean };
    }>;
    expect(updatedSegments.find((segment) => segment.id === 'plan')).toMatchObject({
      prompt: 'Work in the AgentProcessSegments repository.',
    });
    expect(updatedSegments.find((segment) => segment.id === 'implement')).toMatchObject({
      followUps: { enabled: true, marker: 'FOLLOW-UP:' },
    });
    expect(updatedSegments.find((segment) => segment.id === 'intake')?.enabled).toBe(true);

    const withHarness = await call('PATCH', `/api/cell-drafts/${id}`, { harness: 'opencode' });
    expect(withHarness.json().harness).toBe('opencode');

    const illegal = await call('PATCH', `/api/cell-drafts/${id}`, {
      segmentUpdates: [{ id: 'intake', advanceTo: 'dispatch' }],
    });
    expect(illegal.status).toBe(400);
    expect(illegal.json().issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: 'intake moves to plan by starting clarification' }),
      ]),
    );

    expect((await call('GET', `/api/cell-drafts/${id}`)).json().maxConcurrent).toBe(3);
    const compactedDraft = await call('PATCH', `/api/cell-drafts/${id}`, {
      autocompactPercent: 65,
    });
    expect(compactedDraft.json().autocompactPercent).toBe(65);
    expect((await call('DELETE', `/api/cell-drafts/${id}`)).status).toBe(204);
    expect((await call('GET', `/api/cell-drafts/${id}`)).status).toBe(404);
  }, TEST_TIMEOUT);

  it('serves a transient cell-setup chat', async () => {
    const { h } = await makeApp();
    const session = '__setup__:draft-1';
    const sent = await call('POST', `/api/requests/${session}/clarify/send`, {
      text: 'suggest defaults',
    });
    expect(sent.status).toBe(200);
    expect(sent.text).toContain('"t":"done"');
    expect(h.harness.sessions[0]).toMatchObject({
      scope: 'setup',
      requestId: '',
      draftId: 'draft-1',
    });
    const snapshot = await call('GET', `/api/requests/${session}/clarify`);
    expect(snapshot.json().started).toBe(true);
  }, TEST_TIMEOUT);

  it('stops a live turn over HTTP', async () => {
    const { h } = await makeApp({}, () => []);
    const request = h.repo.create({ title: 'Stop HTTP' });
    const turn = await h.engine.start(request.id);

    const stopped = await call('POST', `/api/requests/${request.id}/clarify/stop`);
    expect(stopped.status).toBe(200);
    expect(stopped.json()).toEqual({ stopped: true });

    await turn.promise;
    await settle();
    const snapshot = await call('GET', `/api/requests/${request.id}/clarify`);
    expect(snapshot.json().active).toBe(false);

    const again = await call('POST', `/api/requests/${request.id}/clarify/stop`);
    expect(again.json()).toEqual({ stopped: false });
  }, TEST_TIMEOUT);

  it('vends SPA assets added after boot and keeps missing assets as 404s', async () => {
    const dir = tmpDir('web');
    mkdirSync(path.join(dir, 'assets'));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><body>spa-index</body>');
    writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log("asset")');
    await makeApp({ webDir: dir });

    const index = await call('GET', '/');
    expect(index.status).toBe(200);
    expect(index.text).toContain('spa-index');

    const asset = await call('GET', '/assets/app.js');
    expect(asset.status).toBe(200);
    expect(asset.text).toContain('console.log');

    const deep = await call('GET', '/boards/abc');
    expect(deep.status).toBe(200);
    expect(deep.text).toContain('spa-index');

    const missing = await call('GET', '/assets/missing.js');
    expect(missing.status).toBe(404);
    expect(missing.json()).toEqual({ error: 'not_found' });
  }, TEST_TIMEOUT);

  it('returns the app JSON 404 for unknown routes without a web build', async () => {
    await makeApp({});

    for (const url of ['/api/nope', '/boards/abc']) {
      const response = await call('GET', url);
      expect(response.status).toBe(404);
      expect(response.json()).toEqual({ error: 'not_found' });
      expect(response.text).not.toContain('statusCode');
      expect(response.text).not.toContain('Route GET:');
    }
  }, TEST_TIMEOUT);

  it('uses the SPA fallback only while index.html exists', async () => {
    const dir = tmpDir('web');
    mkdirSync(path.join(dir, 'assets'));
    writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log("asset")');
    const records: string[] = [];
    const errors: ErrorSink = {
      error(source) {
        records.push(source);
      },
    };
    await makeApp({ webDir: dir }, undefined, undefined, undefined, errors);

    const partial = await call('GET', '/boards/abc');
    expect(partial.status).toBe(404);
    expect(partial.json()).toEqual({ error: 'not_found' });

    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><body>spa-index</body>');
    const late = await call('GET', '/boards/abc');
    expect(late.status).toBe(200);
    expect(late.text).toContain('spa-index');

    const missing = await call('GET', '/assets/missing.js');
    expect(missing.status).toBe(404);
    expect(missing.json()).toEqual({ error: 'not_found' });
    expect(records).not.toContain('http.request');
  }, TEST_TIMEOUT);

  it('does not escape webDir via encoded traversal paths', async () => {
    const dir = tmpDir('web');
    mkdirSync(path.join(dir, 'assets'));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><body>spa-index</body>');
    writeFileSync(path.join(dir, '..', 'outside-web-dir.txt'), 'outside-web-dir-sentinel');
    const records: string[] = [];
    const errors: ErrorSink = {
      error(source) {
        records.push(source);
      },
    };
    await makeApp({ webDir: dir }, undefined, undefined, undefined, errors);

    for (const url of [
      '/../outside-web-dir.txt',
      '/%2e%2e/outside-web-dir.txt',
      '/assets/..%2f..%2foutside-web-dir.txt',
      '/assets/%2e%2e/%2e%2e/outside-web-dir.txt',
      '/assets/..%5c..%5coutside-web-dir.txt',
    ]) {
      const response = await call('GET', url);
      // The only safe outcome is that the sentinel never leaves webDir. Some
      // encoded variants normalize before routing, so they may still reach the
      // SPA fallback; a rejected static path must return a client error, not 500.
      expect(response.text).not.toContain('outside-web-dir-sentinel');
      if (url.startsWith('/assets/')) {
        expect(response.status).not.toBe(500);
        expect(response.text).not.toContain('"internal"');
      }
    }

    const forbidden = await call('GET', '/assets/..%5c..%5coutside-web-dir.txt');
    expect(forbidden.status).toBe(403);
    expect(forbidden.json()).toEqual({ error: 'forbidden', message: 'Forbidden' });
    expect(records).not.toContain('http.request');
  }, TEST_TIMEOUT);

  it('still logs unexpected server errors with request context', async () => {
    const records: Array<{ source: string; context?: Record<string, unknown> }> = [];
    const errors: ErrorSink = {
      error(source, _error, context) {
        records.push({ source, ...(context ? { context } : {}) });
      },
    };
    const { h } = await makeApp({}, undefined, undefined, undefined, errors);
    vi.spyOn(h.repo, 'list').mockImplementation(() => {
      throw new Error('boom');
    });

    const response = await call('GET', '/api/requests');
    expect(response.status).toBe(500);
    expect(response.json()).toMatchObject({ error: 'internal', message: 'boom' });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      source: 'http.request',
      context: {
        requestId: expect.any(String),
        method: 'GET',
        url: '/api/requests',
      },
    });
  }, TEST_TIMEOUT);

  it('returns framework client errors as 4xx without logging them', async () => {
    const records: string[] = [];
    const errors: ErrorSink = {
      error(source) {
        records.push(source);
      },
    };
    await makeApp({}, undefined, undefined, undefined, errors);

    const response = await fetch(`${open?.base}/api/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'bad_request', message: 'Bad Request' });
    expect(records).toEqual([]);
  }, TEST_TIMEOUT);

  it('streams a clarify turn as NDJSON over a real socket', async () => {
    const { h } = await makeApp();
    const request = h.repo.create({ title: 'Stream me' });

    const response = await fetch(`${open?.base}/api/requests/${request.id}/clarify/start`, {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/x-ndjson');

    const body = await response.text();
    const events = body
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { t: string; text?: string });

    expect(events.map((event) => event.t)).toContain('text');
    expect(events.at(-1)?.t).toBe('done');
    expect(h.repo.require(request.id).agentStatus).toBe('idle');
  }, TEST_TIMEOUT);
});

describe('request harness terminal routes', () => {
  it('derives a request terminal server-side, reports status, and maps busy to 409', async () => {
    const session: TerminalSessionInfo = {
      id: 'harness-1',
      pid: 1,
      shell: 'opencode',
      cwd: '/tmp/request',
      createdAt: 1,
      lastActivityAt: 1,
      attached: 1,
      alive: true,
      exitCode: null,
      kind: 'harness',
      key: 'request:req',
    };
    const ensure = vi.fn(async () => ({ session, created: true, sessions: [session] }));
    const status = vi.fn(async () => ({
      available: true,
      owner: 'human' as const,
      session,
      agentStatus: 'idle' as const,
      branch: 'aps/req',
    }));
    const close = vi.fn(async () => true);
    const service = { ensure, status, close } as unknown as HarnessTerminalService;
    const { h } = await makeApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      service,
    );
    const request = h.repo.create({ title: 'Harness request' });

    const ensured = await call(
      'POST',
      `/api/requests/${request.id}/harness-terminal/ensure`,
      { cols: 90, rows: 30 },
    );
    expect(ensured.status).toBe(200);
    expect(ensured.json()).toMatchObject({ created: true, session: { id: 'harness-1' } });
    expect(ensure).toHaveBeenCalledWith(request.id, { cols: 90, rows: 30 });

    const state = await call('GET', `/api/requests/${request.id}/harness-terminal`);
    expect(state.status).toBe(200);
    expect(state.json()).toMatchObject({ owner: 'human', agentStatus: 'idle', branch: 'aps/req' });

    ensure.mockRejectedValueOnce(new SessionBusyError('master is working'));
    const busy = await call('POST', `/api/requests/${request.id}/harness-terminal/ensure`);
    expect(busy.status).toBe(409);
    expect(busy.json()).toMatchObject({ error: 'session_busy' });

    const closed = await call('DELETE', `/api/requests/${request.id}/harness-terminal`);
    expect(closed.status).toBe(200);
    expect(closed.json()).toEqual({ closed: true });
  }, TEST_TIMEOUT);
});

describe('request lane moves', () => {
  it('moves directly between lanes and back to intake', async () => {
    await makeApp();
    const created = (
      await call('POST', '/api/requests', { title: 'lane move probe' })
    ).json() as { id: string };

    const moved = await call('POST', `/api/requests/${created.id}/move`, { state: 'merge' });
    expect(moved.status).toBe(200);
    expect(moved.json()).toMatchObject({ state: 'merge' });

    const back = await call('POST', `/api/requests/${created.id}/move`, {
      state: 'clarify',
      clarifyStarted: false,
    });
    expect(back.status).toBe(200);
    expect(back.json()).toMatchObject({ state: 'clarify', clarifyStarted: false });
  }, TEST_TIMEOUT);
});
