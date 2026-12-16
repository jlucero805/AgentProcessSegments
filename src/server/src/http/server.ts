import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ZodError, z } from 'zod';
import { CellNotFoundError, type CellRepository } from '../cells/repository.js';
import type { Engine, LiveTurn } from '../clarify/engine.js';
import { KB_SESSION_ID, isMasterSession, isSetupSession, masterCellId } from '../clarify/engine.js';
import { isVirtualSessionId } from '../clarify/engine.js';
import type { HarnessModelCatalog } from '../clarify/models.js';
import { isLoopbackAddress, type Config } from '../config.js';
import { worktreePath } from '../clarify/worktree.js';
import { DocsService } from '../docs/service.js';
import { HARNESS_IDS, isHarnessId, resolveHarness, type HarnessId } from '../domain/harness.js';
import {
  BUDGET_SCOPES,
  DELIVERY_CHANNELS,
  DELIVERY_STATUSES,
  SPEND_CAP_OVERRIDE_STATES,
  emailDeliveryConfigured,
  type ResendBlockReason,
} from '../domain/budget.js';
import { EVENT_NOTIFICATION_KINDS } from '../domain/notifications.js';
import { cellSessionIds } from '../domain/sessions.js';
import {
  EFFORT_LEVELS,
  MAX_TURN_TIMEOUT_MS,
  MIN_TURN_TIMEOUT_MS,
  STATES,
  isTerminal,
  type ClarifyEvent,
  type IndexAllResult,
  type Request,
} from '../domain/request.js';
import type { KbRepository } from '../kb/repository.js';
import type { ErrorSink } from '../logging/errors.js';
import type { MasterEventRepository } from '../master/events.js';
import type { MasterScheduler } from '../master/scheduler.js';
import { PluginError, type PluginManager } from '../plugins/manager.js';
import { PriceConflictError, type PricingRepository } from '../pricing/repository.js';
import { processSchema, segmentSchema } from '../process/defaults.js';
import type { ProcessStore } from '../process/store.js';
import type { CellDraftStore } from '../cells/drafts.js';
import type { RequestRepository } from '../requests/repository.js';
import { RequestError } from '../requests/repository.js';
import { redactSettings, type SettingsStore } from '../settings.js';
import { SkillCatalog } from '../skills/catalog.js';
import type { SummaryRepository } from '../summary/repository.js';
import type { SummaryScheduler } from '../summary/scheduler.js';
import type { NotificationService } from '../notifications/service.js';
import type { BudgetService } from '../usage/budgets.js';
import { SpendCapError, SpendCapOverrideError } from '../usage/spend-cap.js';
import {
  createTerminalBackend,
  TerminalError,
  TerminalUnavailableError,
  type TerminalAttachment,
  type TerminalBackend,
} from '../terminal/service.js';
import {
  HandoffError,
  SessionBusyError,
  type HarnessTerminalService,
} from '../terminal/harness-service.js';
import {
  MAX_TERMINAL_FRAME_BYTES,
  MAX_TERMINAL_INPUT_CHARS,
  MAX_TERMINAL_PREATTACH_BYTES,
  createJsonSocketSender,
  startHeartbeat,
  type Heartbeat,
  type JsonSocketSender,
} from './websocket.js';
import type { UsageRepository } from '../usage/repository.js';
import { USAGE_BUCKETS, USAGE_BUCKET_MS, USAGE_SEGMENTS, USAGE_SOURCES } from '../usage/types.js';
import { errorMessage } from '../util/errors.js';
import { isAllowedHost } from './host.js';
import { isAllowedOrigin } from './origin.js';

export interface ServerDeps {
  repo: RequestRepository;
  cells: CellRepository;
  drafts: CellDraftStore;
  kb: KbRepository;
  engine: Engine;
  models: HarnessModelCatalog;
  usage: UsageRepository;
  pricing: PricingRepository;
  plugins: PluginManager;
  settings: SettingsStore;
  budgets: BudgetService;
  notifications: NotificationService;
  master: MasterScheduler;
  masterEvents: MasterEventRepository;
  summary: SummaryScheduler;
  summaries: SummaryRepository;
  process: ProcessStore;
  skills?: SkillCatalog;
  docs?: DocsService;
  errorLog?: ErrorSink;
  config: Config;
  /** Test seam; production builds the backend from config. */
  terminal?: TerminalBackend;
  /** Request harness terminal lifecycle; absent means the route reports unavailable. */
  harnessTerminals?: HarnessTerminalService;
  logger?: boolean;
}

type TerminalSocketAction =
  | { kind: 'write'; data: string }
  | { kind: 'resize'; cols: number; rows: number }
  | { kind: 'focus'; cols?: number; rows?: number };

const createSchema = z.object({
  title: z.string().min(1),
  body: z.string().optional(),
  targetRepo: z.string().nullable().optional(),
  cellId: z.string().nullable().optional(),
  harness: z.enum(HARNESS_IDS).nullable().optional(),
  dedupeOpen: z.boolean().optional(),
  sourceRequestId: z.string().min(1).nullable().optional(),
});

const editSchema = z.object({
  title: z.string().min(1).optional(),
  body: z.string().optional(),
  targetRepo: z.string().nullable().optional(),
  acceptanceCriteria: z.string().nullable().optional(),
  context: z.string().nullable().optional(),
  skills: z.array(z.string()).optional(),
  groomed: z.boolean().optional(),
  model: z.string().nullable().optional(),
  effort: z.enum(EFFORT_LEVELS).nullable().optional(),
  kbDigest: z.boolean().optional(),
  digest: z.string().nullable().optional(),
  cellId: z.string().nullable().optional(),
  harness: z.enum(HARNESS_IDS).nullable().optional(),
});

const listQuerySchema = z.object({
  view: z.literal('intake').optional(),
  state: z.enum(STATES).optional(),
  cellId: z.string().optional(),
});

const transitionSchema = z.object({ to: z.enum(STATES) });
const moveSchema = z.object({
  state: z.enum(STATES),
  clarifyStarted: z.boolean().optional(),
});
const sendSchema = z.object({ text: z.string().min(1) });
const indexSchema = z.object({
  digest: z.string().nullable().optional(),
  index: z.boolean().optional(),
});
const indexAllSchema = z.object({
  cellId: z.string().min(1).optional(),
});
const kbSchema = z.object({
  requestId: z.string().min(1),
  title: z.string().min(1),
  content: z.string(),
});
const kbQuerySchema = z.object({
  q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const pluginSchema = z.object({
  url: z.string().min(1),
  subdir: z.string().optional(),
  name: z.string().optional(),
});
/** Per-cell turn ceiling; null inherits the brain-wide `APS_TURN_TIMEOUT_MS`. */
const turnTimeoutSchema = z
  .number()
  .int()
  .min(MIN_TURN_TIMEOUT_MS)
  .max(MAX_TURN_TIMEOUT_MS)
  .nullable();
const cellSchema = z.object({
  name: z.string().min(1),
  process: processSchema.optional(),
  masterIntervalMinutes: z.number().int().min(1).max(24 * 60).nullable().optional(),
  maxConcurrent: z.number().int().min(1).max(50).optional(),
  harness: z.enum(HARNESS_IDS).nullable().optional(),
  model: z.string().nullable().optional(),
  effort: z.enum(EFFORT_LEVELS).nullable().optional(),
  monthlyBudgetUsd: z.number().positive().max(1_000_000).nullable().optional(),
  pauseOnExceeded: z.boolean().optional(),
  pauseOnUnknownCost: z.boolean().optional(),
  autocompactPercent: z.number().int().min(1).max(99).optional(),
  turnTimeoutMs: turnTimeoutSchema.optional(),
});
const cellDraftSchema = z.object({
  name: z.string().min(1),
  process: processSchema,
  masterIntervalMinutes: z.number().int().min(1).max(24 * 60).nullable(),
  maxConcurrent: z.number().int().min(1).max(50),
  harness: z.enum(HARNESS_IDS).nullable().optional(),
  model: z.string().nullable(),
  effort: z.enum(EFFORT_LEVELS).nullable(),
  autocompactPercent: z.number().int().min(1).max(99),
  turnTimeoutMs: turnTimeoutSchema.optional(),
});
const followUpUpdateSchema = z.object({
  enabled: z.boolean().optional(),
  marker: z.string().min(1).max(80).optional(),
});
const segmentUpdateSchema = segmentSchema
  .omit({ id: true, followUps: true })
  .partial()
  .extend({
    id: segmentSchema.shape.id,
    followUps: followUpUpdateSchema.optional(),
  });
const cellDraftPatchSchema = z
  .object({
    name: z.string().min(1).optional(),
    process: processSchema.optional(),
    segments: z.array(segmentSchema).optional(),
    segmentUpdates: z.array(segmentUpdateSchema).optional(),
    masterIntervalMinutes: z.number().int().min(1).max(24 * 60).nullable().optional(),
    maxConcurrent: z.number().int().min(1).max(50).optional(),
    harness: z.enum(HARNESS_IDS).nullable().optional(),
    model: z.string().nullable().optional(),
    effort: z.enum(EFFORT_LEVELS).nullable().optional(),
    autocompactPercent: z.number().int().min(1).max(99).optional(),
    turnTimeoutMs: turnTimeoutSchema.optional(),
  })
  .refine(
    (value) =>
      Object.values(value).some((field) => field !== undefined),
    { message: 'at least one draft field is required' },
  );
const cellPatchSchema = z
  .object({
    name: z.string().min(1).optional(),
    masterEnabled: z.boolean().optional(),
    masterIntervalMinutes: z.number().int().min(1).max(24 * 60).nullable().optional(),
    maxConcurrent: z.number().int().min(1).max(50).optional(),
    harness: z.enum(HARNESS_IDS).nullable().optional(),
    model: z.string().nullable().optional(),
    effort: z.enum(EFFORT_LEVELS).nullable().optional(),
    monthlyBudgetUsd: z.number().positive().max(1_000_000).nullable().optional(),
    pauseOnExceeded: z.boolean().optional(),
    pauseOnUnknownCost: z.boolean().optional(),
    autocompactPercent: z.number().int().min(1).max(99).optional(),
    turnTimeoutMs: turnTimeoutSchema.optional(),
    process: processSchema.nullable().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.masterEnabled !== undefined ||
      value.masterIntervalMinutes !== undefined ||
      value.maxConcurrent !== undefined ||
      value.harness !== undefined ||
      value.model !== undefined ||
      value.effort !== undefined ||
      value.monthlyBudgetUsd !== undefined ||
      value.pauseOnExceeded !== undefined ||
      value.pauseOnUnknownCost !== undefined ||
      value.autocompactPercent !== undefined ||
      value.turnTimeoutMs !== undefined ||
      value.process !== undefined,
    {
      message:
        'name, masterEnabled, masterIntervalMinutes, maxConcurrent, harness, model, effort, monthlyBudgetUsd, pauseOnExceeded, pauseOnUnknownCost, autocompactPercent, turnTimeoutMs, or process is required',
    },
  );
const spendCapOverrideSchema = z
  .object({
    scope: z.enum(['overall', 'cell']),
    cellId: z.string().trim().min(1).max(64).nullish(),
    minutes: z.number().int().min(1).max(44_640),
    note: z.string().trim().min(1).max(280).nullish(),
  })
  .superRefine((value, ctx) => {
    if (value.scope === 'overall' && value.cellId != null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cellId'],
        message: 'cellId is only allowed for a cell override',
      });
    }
    if (value.scope === 'cell' && value.cellId == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cellId'],
        message: 'cellId is required for a cell override',
      });
    }
  });
const spendCapOverrideHistoryQuerySchema = z
  .object({
    scope: z.enum(BUDGET_SCOPES).optional(),
    cellId: z.string().trim().min(1).max(64).optional(),
    state: z.enum(SPEND_CAP_OVERRIDE_STATES).optional(),
    from: z.coerce.number().int().nonnegative().optional(),
    to: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().nonnegative().optional(),
  })
  .refine(
    (value) => value.from === undefined || value.to === undefined || value.from < value.to,
    { message: 'from must be before to', path: ['from'] },
  )
  .refine((value) => !(value.scope === 'overall' && value.cellId !== undefined), {
    message: 'cellId is only allowed for a cell override',
    path: ['cellId'],
  });

const masterEventsQuerySchema = z.object({
  cellId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
const usageQuerySchema = z
  .object({
    cellId: z.string().optional(),
    requestId: z.string().optional(),
    segment: z.enum(USAGE_SEGMENTS).optional(),
    source: z.enum(USAGE_SOURCES).optional(),
    /** Exact model id; an empty value selects the unknown-model bucket. */
    model: z.string().optional(),
    from: z.coerce.number().int().nonnegative().optional(),
    to: z.coerce.number().int().nonnegative().optional(),
    bucket: z.enum(USAGE_BUCKETS).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .refine((value) => value.from === undefined || value.to === undefined || value.from < value.to, {
    message: 'from must be before to',
    path: ['from'],
  })
  .superRefine((value, ctx) => {
    if (value.from === undefined || value.to === undefined) return;
    const bucketMs = USAGE_BUCKET_MS[value.bucket ?? 'day'];
    const buckets = Math.ceil((value.to - value.from) / bucketMs);
    if (buckets > 10_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'range exceeds 10000 buckets; narrow the dates or use day buckets',
        path: ['to'],
      });
    }
  });
const RESEND_MESSAGES: Record<ResendBlockReason, string> = {
  already_delivered: 'the delivery already succeeded; delivered notifications are never resent',
  alert_deleted: 'the alert was deleted; its delivery history is retained but cannot be resent',
  alert_acknowledged: 'the alert was acknowledged; only active alerts can be resent',
  not_current_period: 'the alert is not from the current UTC budget month',
  event_disabled: 'event notifications are disabled for this event type and channel',
  channel_disabled: 'the delivery channel is disabled',
  channel_unconfigured: 'the delivery channel is missing required settings',
};
const deliveryQuerySchema = z
  .object({
    source: z.enum(['budget', 'event']).optional(),
    kind: z.enum(EVENT_NOTIFICATION_KINDS).optional(),
    channel: z.enum(DELIVERY_CHANNELS).optional(),
    status: z.enum(DELIVERY_STATUSES).optional(),
    alertId: z.string().min(1).max(100).optional(),
    from: z.coerce.number().int().nonnegative().optional(),
    to: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().nonnegative().optional(),
  })
  .refine((value) => value.from === undefined || value.to === undefined || value.from < value.to, {
    message: 'from must be before to',
    path: ['from'],
  })
  .superRefine((value, ctx) => {
    if (value.source !== undefined && value.kind !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'source and kind are mutually exclusive',
        path: ['kind'],
      });
    }
    if (value.alertId !== undefined && value.kind !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'alertId cannot be combined with an event kind',
        path: ['kind'],
      });
    }
    if (value.alertId !== undefined && value.source === 'event') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'alertId cannot be combined with source=event',
        path: ['alertId'],
      });
    }
  });
const priceRateSchema = z.number().finite().nonnegative().max(1_000_000);
const priceInputSchema = z.object({
  model: z.string().trim().min(1).max(200),
  effectiveFrom: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  inputUsdPerMtok: priceRateSchema,
  outputUsdPerMtok: priceRateSchema,
  cacheReadUsdPerMtok: priceRateSchema,
  cacheWriteUsdPerMtok: priceRateSchema,
  reasoningUsdPerMtok: priceRateSchema,
  source: z.string().trim().min(1).max(2000),
  note: z.string().trim().max(1000).nullable().optional(),
});
const masterQuerySchema = z.object({ cellId: z.string().optional() });
const masterRunQuerySchema = z.object({ cellId: z.string().min(1) });
const beforeCursorPaired = (query: { before?: number; beforeId?: string }) =>
  (query.before === undefined) === (query.beforeId === undefined);
const summariesQuerySchema = z
  .object({
    cellId: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    since: z.coerce.number().int().min(0).optional(),
    until: z.coerce.number().int().min(0).optional(),
    before: z.coerce.number().int().min(0).optional(),
    beforeId: z.string().min(1).optional(),
  })
  .refine(beforeCursorPaired, {
    message: 'before and beforeId must be provided together',
  });
const summaryFeedQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).optional(),
    since: z.coerce.number().int().min(0).optional(),
    until: z.coerce.number().int().min(0).optional(),
    before: z.coerce.number().int().min(0).optional(),
    beforeId: z.string().min(1).optional(),
  })
  .refine(beforeCursorPaired, {
    message: 'before and beforeId must be provided together',
  });
const summaryCellQuerySchema = z.object({ cellId: z.string().min(1) });
const summaryStatusQuerySchema = z.object({ cellId: z.string().min(1).optional() });
const latestSummariesQuerySchema = z.object({
  since: z.coerce.number().int().min(0).optional(),
  until: z.coerce.number().int().min(0).optional(),
});
const chatTestSchema = z.object({ channelId: z.string().min(1).optional() });
const skillsQuerySchema = z.object({ requestId: z.string().optional() });
const terminalCreateSchema = z.object({
  cols: z.number().int().min(20).max(500).optional(),
  rows: z.number().int().min(5).max(200).optional(),
});

const requestTerminalSchema = terminalCreateSchema;

interface Stream {
  emit: (event: ClarifyEvent) => void;
  end: () => void;
}

function openStream(reply: FastifyReply): Stream {
  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });

  let closed = false;
  reply.raw.on('close', () => {
    closed = true;
  });

  return {
    emit(event) {
      if (closed) return;
      reply.raw.write(`${JSON.stringify(event)}\n`);
    },
    end() {
      if (closed) return;
      closed = true;
      reply.raw.end();
    },
  };
}

async function streamTurn(
  reply: FastifyReply,
  engine: Engine,
  id: string,
  turn: LiveTurn,
  fallbackRequest: () => Request | null,
): Promise<void> {
  const stream = openStream(reply);

  const attached = engine.attach(id, (event) => {
    stream.emit(event);
    if (event.t === 'done') stream.end();
  });

  if (!attached) {
    stream.emit({ t: 'done', request: fallbackRequest(), transcript: engine.transcript(id) });
    stream.end();
    return;
  }

  await turn.promise;
  // `done` is broadcast from the turn's finally block just after its promise
  // resolves; give that continuation one tick before closing the response.
  await new Promise<void>((resolve) => setImmediate(resolve));
  stream.end();
}

/** Stream a started turn, or return immediately when the caller asked to detach. */
async function respondTurn(
  reply: FastifyReply,
  engine: Engine,
  id: string,
  turnPromise: Promise<LiveTurn>,
  fallbackRequest: () => Request | null,
  detach: boolean,
): Promise<void | { started: true }> {
  const turn = await turnPromise;
  if (detach) return { started: true };
  return streamTurn(reply, engine, id, turn, fallbackRequest);
}

function isVirtualSession(id: string): boolean {
  return isVirtualSessionId(id);
}

function masterChatContext(cells: CellRepository, id: string): string | undefined {
  const cellId = masterCellId(id);
  if (!cellId) return undefined;
  const cell = cells.get(cellId);
  if (!cell) return 'Scope: a cell that no longer exists.';
  const interval = cell.masterIntervalMinutes
    ? `${cell.masterIntervalMinutes} minutes`
    : 'the global interval';
  const policy = cell.process ? 'this cell’s own process snapshot' : 'the global process template';
  return `Scope: cell "${cell.name}". Master interval: ${interval}. Policy: ${policy}.`;
}

/** Start or continue a turn, routing the reserved sessions to their own entry points. */
function sessionTurn(
  engine: Engine,
  id: string,
  text?: string,
  context?: string,
): Promise<LiveTurn> {
  if (id === KB_SESSION_ID) return engine.startKb(text ?? '');
  if (isSetupSession(id)) return engine.startSetup(text ?? '', id);
  if (isMasterSession(id)) return engine.startMaster(text ?? '', id, context);
  const options = { preemptTerminal: true };
  return text === undefined ? engine.start(id, '', undefined, options) : engine.send(id, text, undefined, options);
}

/** `?detach=1` starts a workflow turn without holding the HTTP response open. */
function wantsDetach(query: unknown): boolean {
  if (typeof query !== 'object' || query === null) return false;
  return (query as { detach?: unknown }).detach === '1';
}

function assertCell(cells: CellRepository, cellId: string | null | undefined): void {
  if (cellId) cells.require(cellId);
}

function clientErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate =
    (error as { statusCode?: unknown }).statusCode ??
    (error as { status?: unknown }).status;
  if (typeof candidate !== 'number' || !Number.isInteger(candidate)) return undefined;
  return candidate >= 400 && candidate < 500 ? candidate : undefined;
}

const CLIENT_ERROR_BODIES: Readonly<Record<number, { error: string; message: string }>> = {
  400: { error: 'bad_request', message: 'Bad Request' },
  403: { error: 'forbidden', message: 'Forbidden' },
  404: { error: 'not_found', message: 'Not Found' },
};

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function pathOnly(url: string): string {
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

/** The API and the terminal WebSocket route are browser-reachable; health and the SPA are not. */
function needsOriginCheck(url: string): boolean {
  const path = pathOnly(url);
  return path === '/api' || path.startsWith('/api/') || path.startsWith('/ws/');
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const {
    repo,
    cells,
    drafts,
    kb,
    engine,
    models,
    usage,
    pricing,
    plugins,
    settings,
    budgets,
    notifications,
    master,
    masterEvents,
    summary,
    summaries,
    process: processStore,
    skills,
    errorLog,
    config,
    harnessTerminals,
  } = deps;
  const app = Fastify({
    logger: deps.logger ?? false,
    // Only a loopback proxy may supply X-Forwarded-Proto/For. Host identity still
    // comes from the raw Host header, never from a forwarded name.
    trustProxy: (address: string) => isLoopbackAddress(address),
  });
  const terminal = deps.terminal ?? createTerminalBackend(config, errorLog);
  app.addHook('onClose', async () => {
    await terminal.dispose();
  });
  const docs = deps.docs ?? new DocsService(config.docsDir);

  // The raw Host is an exact name boundary for every route, so a rebound page
  // whose Origin happens to match its Host still fails. Then a WebSocket
  // upgrade bypasses CORS, and the SPA/API/socket are intentionally
  // single-origin: reject a foreign browser Origin before any route or PTY
  // attach runs. @fastify/websocket runs this hook before the handshake.
  app.addHook('onRequest', async (request, reply) => {
    const host = headerValue(request.headers.host);
    if (!isAllowedHost(host, config.allowedHosts)) {
      // The production app uses Fastify's no-op logger, and the error sink is
      // error-only, so a rejected request is recorded on the console. Escape
      // the Host so a crafted value cannot forge a log line.
      console.warn(
        `host not allowed: ${request.method} ${pathOnly(request.url)} ` +
          `host=${JSON.stringify(host ?? '')}`,
      );
      return reply.code(403).send({
        error: 'forbidden_host',
        message: 'host not allowed',
      });
    }

    if (!needsOriginCheck(request.url)) return;
    const origin = headerValue(request.headers.origin);
    if (isAllowedOrigin({ origin, host, allowedOrigins: config.allowedOrigins })) return;
    // The production app uses Fastify's no-op logger, and the error sink is
    // error-only, so a rejected browser request is recorded on the console.
    console.warn(
      `cross-origin request rejected: ${request.method} ${pathOnly(request.url)} ` +
        `origin=${origin ?? ''} host=${host ?? ''}`,
    );
    return reply.code(403).send({
      error: 'forbidden_origin',
      message: 'cross-origin request rejected',
    });
  });

  const harnessForRequest = (request: Request) =>
    resolveHarness({
      request: request.harness,
      cell: request.cellId ? (cells.get(request.cellId)?.harness ?? null) : null,
      process: config.harness,
    });

  async function finishRequest(
    id: string,
    digest: string | null | undefined,
    index: boolean,
  ): Promise<Request> {
    let current = repo.assertTransition(id, 'done');
    if (digest !== undefined) current = repo.edit(id, { digest });

    if (index && current.kbDigest && current.digest && current.digest.trim() !== '') {
      kb.store({ requestId: id, title: current.title, content: current.digest });
    }

    const done = repo.transition(id, 'done');
    try {
      await engine.dispose(id);
    } catch (error) {
      // The done transition is committed; a cleanup failure must not report the
      // request as open again or fail a bulk batch after it was closed.
      errorLog?.error('requests.index', error, { requestId: id });
    }
    return done;
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: 'invalid', issues: error.issues });
    }
    if (error instanceof RequestError) {
      const status = error.code === 'NOT_FOUND' ? 404 : 409;
      return reply.code(status).send({ error: error.code.toLowerCase(), message: error.message });
    }
    if (error instanceof CellNotFoundError) {
      return reply.code(404).send({ error: 'not_found', message: error.message });
    }
    if (error instanceof PluginError) {
      const status = error.code === 'NOT_FOUND' ? 404 : 400;
      return reply.code(status).send({ error: error.code.toLowerCase(), message: error.message });
    }
    if (error instanceof PriceConflictError) {
      return reply.code(409).send({ error: 'price_exists', message: error.message });
    }
    if (error instanceof TerminalUnavailableError) {
      return reply
        .code(503)
        .send({ error: 'terminal_unavailable', message: error.message });
    }
    if (error instanceof SessionBusyError) {
      return reply.code(409).send({ error: 'session_busy', message: error.message });
    }
    if (error instanceof HandoffError) {
      return reply.code(409).send({ error: error.code, message: error.message });
    }
    if (error instanceof TerminalError) {
      return reply.code(400).send({ error: 'terminal', message: error.message });
    }
    if (error instanceof SpendCapOverrideError) {
      return reply.code(409).send({ error: error.code, message: error.message });
    }
    if (error instanceof SpendCapError) {
      return reply.code(409).send({
        error: 'spend_cap',
        message: error.message,
        reason: error.pause.reason,
        scope: error.pause.scope,
        cellId: error.pause.cellId,
        cellName: error.pause.cellName,
        budgetUsd: error.pause.budgetUsd,
        spendUsd: error.pause.spendUsd,
        spendIsLowerBound: error.pause.spendIsLowerBound,
        unpricedTurns: error.pause.unpricedTurns,
        periodStart: error.pause.periodStart,
        periodEnd: error.pause.periodEnd,
      });
    }
    const clientStatus = clientErrorStatus(error);
    if (clientStatus !== undefined) {
      const body = CLIENT_ERROR_BODIES[clientStatus] ?? {
        error: 'client_error',
        message: 'Request rejected',
      };
      return reply.code(clientStatus).send(body);
    }
    app.log.error(error);
    errorLog?.error('http.request', error, {
      requestId: request.id,
      method: request.method,
      url: request.url,
    });
    return reply.code(500).send({ error: 'internal', message: errorMessage(error) });
  });

  app.get('/health', async () => ({ ok: true }));

  app.get('/api/docs', async () => ({ pages: docs.list() }));

  // Serve only docs/screenshots; the service rejects traversal and non-images.
  app.get('/api/docs/assets/*', async (request, reply) => {
    const params = request.params as { '*': string };
    const asset = docs.asset(params['*']);
    if (!asset) return reply.code(404).send({ error: 'not_found' });
    return reply.type(asset.type).send(readFileSync(asset.file));
  });

  app.get('/api/docs/:slug', async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const doc = docs.read(slug);
    if (!doc) return reply.code(404).send({ error: 'not_found' });
    return doc;
  });

  app.get('/api/terminal', async () => terminal.status());
  app.get('/api/terminals', async () => terminal.list());
  app.post('/api/terminals', async (request, reply) => {
    const input = terminalCreateSchema.parse(request.body ?? {});
    try {
      return reply.code(201).send(await terminal.create(input));
    } catch (error) {
      errorLog?.error('terminal.create', error);
      throw error;
    }
  });
  app.post('/api/terminals/ensure', async (request, reply) => {
    const input = terminalCreateSchema.parse(request.body ?? {});
    try {
      return reply.code(200).send(await terminal.ensure(input));
    } catch (error) {
      errorLog?.error('terminal.ensure', error);
      throw error;
    }
  });
  app.delete('/api/terminals/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const onlyIfUnattached =
      (request.query as { onlyIfUnattached?: string }).onlyIfUnattached === '1';
    if (onlyIfUnattached) {
      const result = await terminal.closeIfUnattached(id);
      if (result === 'missing') return reply.code(404).send({ error: 'not_found' });
      if (result === 'attached') return reply.code(409).send({ error: 'attached' });
      return reply.code(204).send();
    }
    if (!(await terminal.close(id))) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });

  app.get('/api/requests', async (request) => {
    const query = listQuerySchema.parse(request.query);
    return repo.list(query);
  });

  app.get('/api/requests/:id', async (request) => {
    const { id } = request.params as { id: string };
    return repo.require(id);
  });

  app.post('/api/requests', async (request, reply) => {
    const input = createSchema.parse(request.body);
    assertCell(cells, input.cellId);
    const { dedupeOpen, sourceRequestId, ...fields } = input;
    if (dedupeOpen) {
      const existing = repo.findOpenDuplicate(fields.title, {
        cellId: fields.cellId ?? null,
        targetRepo: fields.targetRepo ?? null,
        excludeId: sourceRequestId ?? null,
      });
      if (existing) {
        const attached =
          sourceRequestId != null
            ? repo.attachFollowUpSource(existing.id, sourceRequestId, fields.title)
            : existing;
        return reply.code(200).send(attached);
      }
    }
    const created = repo.create(fields);
    return reply.code(201).send(created);
  });

  app.patch('/api/requests/:id', async (request) => {
    const { id } = request.params as { id: string };
    const fields = editSchema.parse(request.body);
    assertCell(cells, fields.cellId);

    // A model id belongs to one adapter. When an edit changes the effective
    // harness, drop a stale request model unless the caller supplied a new one.
    if (fields.harness !== undefined || fields.cellId !== undefined) {
      const current = repo.require(id);
      const after: Request = {
        ...current,
        harness: fields.harness !== undefined ? fields.harness : current.harness,
        cellId: fields.cellId !== undefined ? fields.cellId : current.cellId,
      };
      if (
        fields.model === undefined &&
        harnessForRequest(current).harness !== harnessForRequest(after).harness
      ) {
        fields.model = null;
      }
    }

    return repo.edit(id, fields);
  });

  app.post('/api/requests/:id/transition', async (request) => {
    const { id } = request.params as { id: string };
    const { to } = transitionSchema.parse(request.body);
    const updated = repo.transition(id, to);
    if (isTerminal(to)) await engine.dispose(id);
    return updated;
  });

  app.post('/api/requests/:id/move', async (request) => {
    const { id } = request.params as { id: string };
    const body = moveSchema.parse(request.body);
    if (engine.hasLive(id)) {
      throw new RequestError('BUSY', 'cannot move a request while its agent is working');
    }
    const updated = repo.moveTo(id, body.state, body.clarifyStarted);
    if (isTerminal(updated.state)) await engine.dispose(id);
    return updated;
  });

  app.post('/api/requests/:id/drop', async (request) => {
    const { id } = request.params as { id: string };
    const current = repo.require(id);
    const updated = isTerminal(current.state)
      ? current
      : repo.transition(id, 'dropped');
    await engine.dispose(id);
    return updated;
  });

  app.post('/api/requests/:id/seen', async (request) => {
    const { id } = request.params as { id: string };
    repo.require(id);
    repo.setUnchecked(id, false);
    return repo.require(id);
  });

  app.post('/api/requests/:id/clarify/start', async (request, reply) => {
    const { id } = request.params as { id: string };
    return respondTurn(
      reply,
      engine,
      id,
      sessionTurn(engine, id, undefined, masterChatContext(cells, id)),
      () => (isVirtualSession(id) ? null : repo.get(id)),
      wantsDetach(request.query),
    );
  });

  app.post('/api/requests/:id/clarify/send', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { text } = sendSchema.parse(request.body);
    // A live turn cannot accept another prompt: `Engine.send` would return it
    // and the text would be dropped. Refuse instead, so the client keeps the
    // message queued and retries after the running turn ends.
    if (engine.hasLive(id)) {
      return reply.code(409).send({
        error: 'turn_active',
        message: 'A turn is already running; send this after it finishes.',
      });
    }
    return respondTurn(
      reply,
      engine,
      id,
      sessionTurn(engine, id, text, masterChatContext(cells, id)),
      () => (isVirtualSession(id) ? null : repo.get(id)),
      wantsDetach(request.query),
    );
  });

  app.post('/api/requests/:id/clarify/stop', async (request) => {
    const { id } = request.params as { id: string };
    return { stopped: engine.cancel(id) };
  });

  app.get('/api/requests/:id/clarify/stream', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!engine.hasLive(id)) return reply.send({ active: false });

    const stream = openStream(reply);
    const attached = engine.attach(id, (event) => {
      stream.emit(event);
      if (event.t === 'done') stream.end();
    });
    if (!attached) return stream.end();
    return reply;
  });

  app.get('/api/requests/:id/clarify', async (request) => {
    const { id } = request.params as { id: string };
    if (isVirtualSession(id)) {
      return {
        started: true,
        transcript: engine.transcript(id),
        active: engine.hasLive(id),
      };
    }
    const found = repo.require(id);
    return {
      started: found.clarifyStarted,
      transcript: engine.transcript(id),
      active: engine.hasLive(id),
    };
  });

  app.post('/api/requests/:id/harness-terminal/ensure', async (request) => {
    const { id } = request.params as { id: string };
    const input = requestTerminalSchema.parse(request.body ?? {});
    if (!harnessTerminals) {
      throw new TerminalUnavailableError('request terminals are not configured');
    }
    return harnessTerminals.ensure(id, input);
  });

  app.get('/api/requests/:id/harness-terminal', async (request) => {
    const { id } = request.params as { id: string };
    if (!harnessTerminals) {
      throw new TerminalUnavailableError('request terminals are not configured');
    }
    return harnessTerminals.status(id);
  });

  app.delete('/api/requests/:id/harness-terminal', async (request) => {
    const { id } = request.params as { id: string };
    if (!harnessTerminals) return { closed: false };
    repo.require(id);
    return { closed: await harnessTerminals.close(id) };
  });

  app.post('/api/requests/:id/harness-terminal/takeover', async (request) => {
    const { id } = request.params as { id: string };
    if (!harnessTerminals) {
      throw new TerminalUnavailableError('request terminals are not configured');
    }
    await harnessTerminals.takeOver(id);
    return harnessTerminals.status(id);
  });

  app.post('/api/requests/:id/harness-terminal/handback', async (request) => {
    const { id } = request.params as { id: string };
    if (!harnessTerminals) {
      throw new TerminalUnavailableError('request terminals are not configured');
    }
    repo.require(id);
    harnessTerminals.handBack(id);
    return harnessTerminals.status(id);
  });

  app.post('/api/requests/:id/dispatch', async (request, reply) => {
    const { id } = request.params as { id: string };
    return respondTurn(
      reply,
      engine,
      id,
      engine.kickoffDispatch(id, { preemptTerminal: true }),
      () => repo.get(id),
      wantsDetach(request.query),
    );
  });

  app.post('/api/requests/:id/finalize', async (request, reply) => {
    const { id } = request.params as { id: string };
    return respondTurn(
      reply,
      engine,
      id,
      engine.kickoffFinalize(id, { preemptTerminal: true }),
      () => repo.get(id),
      wantsDetach(request.query),
    );
  });

  app.post('/api/requests/:id/index', async (request) => {
    const { id } = request.params as { id: string };
    const body = indexSchema.parse(request.body ?? {});
    return finishRequest(id, body.digest, body.index === true);
  });

  app.post('/api/requests/index-all', async (request) => {
    const body = indexAllSchema.parse(request.body ?? {});
    assertCell(cells, body.cellId);

    const candidates = repo.list({ state: 'finalize', cellId: body.cellId });
    const result: IndexAllResult = { indexed: 0, closed: 0, skipped: [], failed: [] };

    for (const candidate of candidates) {
      const current = repo.get(candidate.id);
      if (!current || current.state !== 'finalize') {
        result.skipped.push({
          id: candidate.id,
          title: current?.title ?? candidate.title,
          reason: 'not_finalize',
        });
        continue;
      }
      if (current.agentStatus === 'working') {
        result.skipped.push({ id: current.id, title: current.title, reason: 'working' });
        continue;
      }
      if (current.kbDigest && (!current.digest || current.digest.trim() === '')) {
        result.skipped.push({ id: current.id, title: current.title, reason: 'no_digest' });
        continue;
      }

      try {
        const indexed = current.kbDigest;
        await finishRequest(current.id, undefined, true);
        result.closed += 1;
        if (indexed) result.indexed += 1;
      } catch (error) {
        result.failed.push({
          id: current.id,
          title: current.title,
          message: errorMessage(error),
        });
      }
    }

    return result;
  });

  app.get('/api/models', async (request, reply) => {
    const query = z
      .object({
        refresh: z.string().optional(),
        harness: z.string().optional(),
        cellId: z.string().optional(),
        requestId: z.string().optional(),
      })
      .parse(request.query);

    const selectors = [query.harness, query.cellId, query.requestId].filter(
      (value) => value !== undefined,
    );
    if (selectors.length > 1) {
      return reply.code(400).send({
        error: 'bad_harness',
        message: 'use one of harness, cellId, or requestId',
      });
    }

    let harness: HarnessId = config.harness;
    if (query.harness !== undefined) {
      if (!isHarnessId(query.harness)) {
        return reply.code(400).send({
          error: 'bad_harness',
          message: `unknown harness ${query.harness}`,
        });
      }
      harness = query.harness;
    } else if (query.cellId !== undefined) {
      const cell = cells.require(query.cellId);
      harness = cell.harness ?? config.harness;
    } else if (query.requestId !== undefined) {
      harness = harnessForRequest(repo.require(query.requestId)).harness;
    }

    const catalog = await models.list(harness, query.refresh === '1');
    return {
      ...catalog,
      harness,
      supportsEffort: harness === 'claude',
      defaultModel: config.defaultModels[harness],
    };
  });

  app.get('/api/kb', async (request) => {
    const query = kbQuerySchema.parse(request.query);
    if (query.q !== undefined) return kb.search(query.q, query.limit ?? 20);
    return kb.list();
  });

  app.post('/api/kb', async (request, reply) => {
    const input = kbSchema.parse(request.body);
    return reply.code(201).send(kb.store(input));
  });

  app.get('/api/cells', async () => cells.list());

  app.get('/api/cell-drafts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const draft = drafts.get(id);
    if (!draft) return reply.code(404).send({ error: 'not_found' });
    return draft;
  });

  app.put('/api/cell-drafts/:id', async (request) => {
    const { id } = request.params as { id: string };
    const input = cellDraftSchema.parse(request.body);
    return drafts.put({
      id,
      ...input,
      harness: input.harness ?? null,
      turnTimeoutMs: input.turnTimeoutMs ?? null,
    });
  });

  app.patch('/api/cell-drafts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const current = drafts.get(id);
    if (!current) return reply.code(404).send({ error: 'not_found' });
    const input = cellDraftPatchSchema.parse(request.body);
    let process = current.process;
    if (input.process !== undefined) process = input.process;
    if (input.segments !== undefined) {
      process = processSchema.parse({ version: 1, segments: input.segments });
    }
    if (input.segmentUpdates !== undefined) {
      const updates = new Map(input.segmentUpdates.map((segment) => [segment.id, segment]));
      const segments = process.segments.map((segment) => {
        const update = updates.get(segment.id);
        if (!update) return segment;
        return {
          ...segment,
          ...update,
          ...(update.followUps
            ? { followUps: { ...segment.followUps, ...update.followUps } }
            : {}),
        };
      });
      process = processSchema.parse({ version: 1, segments });
    }
    return drafts.patch(id, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.masterIntervalMinutes !== undefined
        ? { masterIntervalMinutes: input.masterIntervalMinutes }
        : {}),
      ...(input.maxConcurrent !== undefined ? { maxConcurrent: input.maxConcurrent } : {}),
      ...(input.harness !== undefined ? { harness: input.harness } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.autocompactPercent !== undefined
        ? { autocompactPercent: input.autocompactPercent }
        : {}),
      ...(input.turnTimeoutMs !== undefined
        ? { turnTimeoutMs: input.turnTimeoutMs }
        : {}),
      process,
    });
  });

  app.delete('/api/cell-drafts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    drafts.remove(id);
    return reply.code(204).send();
  });

  app.get('/api/cells/:id', async (request) => {
    const { id } = request.params as { id: string };
    return cells.require(id);
  });

  app.post('/api/cells', async (request, reply) => {
    const input = cellSchema.parse(request.body);
    const created = cells.create(
      input.name,
      input.process ?? processStore.get(),
      input.masterIntervalMinutes ?? null,
      {
        maxConcurrent: input.maxConcurrent,
        harness: input.harness,
        model: input.model,
        effort: input.effort,
        monthlyBudgetUsd: input.monthlyBudgetUsd,
        pauseOnExceeded: input.pauseOnExceeded,
        pauseOnUnknownCost: input.pauseOnUnknownCost,
        autocompactPercent: input.autocompactPercent,
        turnTimeoutMs: input.turnTimeoutMs,
      },
    );
    master.refresh();
    summary.refresh();
    budgets.evaluate();
    return reply.code(201).send(created);
  });

  app.patch('/api/cells/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = cellPatchSchema.parse(request.body);
    if (body.name !== undefined) cells.rename(id, body.name);
    if (body.masterEnabled !== undefined) cells.setMasterEnabled(id, body.masterEnabled);
    if (body.masterIntervalMinutes !== undefined) {
      cells.setMasterInterval(id, body.masterIntervalMinutes);
    }
    if (body.maxConcurrent !== undefined) cells.setMaxConcurrent(id, body.maxConcurrent);
    if (body.harness !== undefined) {
      const current = cells.require(id);
      if (body.harness !== current.harness) {
        cells.setHarness(id, body.harness);
        cells.setAgentDefaults(id, null, null);
      }
    }
    if (body.monthlyBudgetUsd !== undefined) {
      cells.setMonthlyBudget(id, body.monthlyBudgetUsd);
    }
    if (body.pauseOnExceeded !== undefined) {
      cells.setPauseOnExceeded(id, body.pauseOnExceeded);
    }
    if (body.pauseOnUnknownCost !== undefined) {
      cells.setPauseOnUnknownCost(id, body.pauseOnUnknownCost);
    }
    if (body.model !== undefined || body.effort !== undefined) {
      const current = cells.require(id);
      cells.setAgentDefaults(
        id,
        body.model !== undefined ? body.model : current.model,
        body.effort !== undefined ? body.effort : current.effort,
      );
    }
    if (body.autocompactPercent !== undefined) {
      cells.setAutocompactPercent(id, body.autocompactPercent);
    }
    if (body.turnTimeoutMs !== undefined) {
      cells.setTurnTimeoutMs(id, body.turnTimeoutMs);
    }
    if (body.process !== undefined) cells.setProcess(id, body.process);
    master.refresh();
    summary.refresh();
    budgets.evaluate();
    return cells.require(id);
  });

  app.delete('/api/cells/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    cells.remove(id);
    master.refresh();
    summary.refresh();
    budgets.evaluate();
    for (const sessionId of cellSessionIds(id)) {
      try {
        await engine.discardSession(sessionId);
      } catch (error) {
        errorLog?.error('cells.cleanup', error, { cellId: id, session: sessionId });
      }
    }
    return reply.code(204).send();
  });

  app.get('/api/plugins', async () => plugins.list());

  app.post('/api/plugins', async (request, reply) => {
    const input = pluginSchema.parse(request.body);
    return reply.code(201).send(await plugins.install(input));
  });

  app.delete('/api/plugins/:name', async (request, reply) => {
    const { name } = request.params as { name: string };
    plugins.remove(name);
    return reply.code(204).send();
  });

  app.get('/api/commands', async () => plugins.listCommands());
  app.get('/api/skills', async (request) => {
    const query = skillsQuerySchema.parse(request.query);
    if (query.requestId) {
      const found = repo.get(query.requestId);
      if (found?.targetRepo) {
        const dir = worktreePath(config.dataDir, found.id);
        const cwd = existsSync(dir) ? dir : found.targetRepo;
        return new SkillCatalog({ cwd }).list();
      }
    }
    return skills?.list() ?? [];
  });

  app.get('/api/config', async () => ({
    ...redactSettings(settings.get()),
    path: settings.path,
    warnings: settings.warnings(),
    preservedPath: settings.preservedPath(),
    preservedCopies: settings.preservedCopies(),
  }));
  app.patch('/api/config', async (request) => {
    const next = settings.patch(request.body);
    budgets.evaluate();
    return {
      ...redactSettings(next),
      path: settings.path,
      warnings: settings.warnings(),
      preservedPath: settings.preservedPath(),
      preservedCopies: settings.preservedCopies(),
    };
  });

  app.get('/api/notifications/status', async () => notifications.status());
  app.get('/api/notifications/deliveries', async (request) =>
    notifications.history(deliveryQuerySchema.parse(request.query)),
  );
  app.post('/api/notifications/deliveries/:id/resend', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = notifications.resend(id);
    if (result.ok) return result.delivery;
    if (result.reason === 'not_found') {
      return reply.code(404).send({ error: 'not_found', message: `delivery ${id} not found` });
    }
    if (result.reason === 'internal') {
      return reply.code(500).send({ error: 'internal', message: 'resend failed' });
    }
    return reply.code(409).send({
      error: result.reason,
      message: RESEND_MESSAGES[result.reason],
    });
  });
  app.post('/api/notifications/webhook/test', async (request, reply) => {
    if (settings.get().notifications.webhook.url === null) {
      return reply.code(400).send({
        error: 'invalid',
        message: 'configure a webhook URL before sending a test',
      });
    }
    const result = await notifications.testWebhook();
    if (result.ok) {
      return { ok: true, status: result.status, durationMs: result.durationMs };
    }
    return reply.code(502).send({
      ok: false,
      ...(result.status !== undefined ? { status: result.status } : {}),
      error: result.error ?? 'webhook test failed',
    });
  });
  app.post('/api/notifications/email/test', async (request, reply) => {
    if (!emailDeliveryConfigured(settings.get().notifications.email)) {
      return reply.code(400).send({
        error: 'invalid',
        message: 'configure email delivery before sending a test',
      });
    }
    const result = await notifications.testEmail();
    if (result.ok) {
      return { ok: true, durationMs: result.durationMs };
    }
    return reply.code(502).send({
      ok: false,
      durationMs: result.durationMs,
      error: result.error ?? 'email test failed',
    });
  });

  async function chatTest(
    provider: 'slack' | 'discord',
    rawBody: unknown,
    reply: FastifyReply,
  ) {
    const body = chatTestSchema.parse(rawBody ?? {});
    const providerSettings = settings.get().notifications[provider];
    const label = provider === 'slack' ? 'Slack' : 'Discord';
    if (providerSettings.botToken === null) {
      return reply.code(400).send({
        error: 'invalid',
        message: `configure a ${label} bot token before sending a test`,
      });
    }
    const channelId = body.channelId ?? providerSettings.defaultChannelId;
    if (channelId === null) {
      return reply.code(400).send({
        error: 'invalid',
        message: `configure a ${label} destination before sending a test`,
      });
    }
    if (
      !providerSettings.destinations.some(
        (destination) => destination.channelId === channelId,
      )
    ) {
      return reply.code(400).send({
        error: 'invalid',
        message: `channel ${channelId} is not a configured ${label} destination`,
      });
    }
    const result =
      provider === 'slack'
        ? await notifications.testSlack(channelId)
        : await notifications.testDiscord(channelId);
    if (result.ok) {
      return {
        ok: true,
        ...(result.status !== undefined ? { status: result.status } : {}),
        durationMs: result.durationMs,
      };
    }
    return reply.code(502).send({
      ok: false,
      ...(result.status !== undefined ? { status: result.status } : {}),
      error: result.error ?? `${label.toLowerCase()} test failed`,
    });
  }

  app.post('/api/notifications/slack/test', async (request, reply) =>
    chatTest('slack', request.body, reply),
  );
  app.post('/api/notifications/discord/test', async (request, reply) =>
    chatTest('discord', request.body, reply),
  );

  app.get('/api/budgets', async () => budgets.statuses());
  app.get('/api/budgets/overrides/history', async (request) =>
    budgets.overrideHistory(spendCapOverrideHistoryQuerySchema.parse(request.query)),
  );
  app.post('/api/budgets/alerts/:id/ack', async (request, reply) => {
    const { id } = request.params as { id: string };
    const alert = budgets.acknowledge(id);
    if (!alert) {
      return reply.code(404).send({ error: 'not_found', message: `budget alert ${id} not found` });
    }
    return alert;
  });
  app.post('/api/budgets/overrides', async (request, reply) => {
    const body = spendCapOverrideSchema.parse(request.body);
    const result = budgets.grantOverride({
      scope: body.scope,
      cellId: body.scope === 'cell' ? body.cellId ?? null : null,
      minutes: body.minutes,
      note: body.note ?? null,
    });
    return reply.code(result.created ? 201 : 200).send(result);
  });
  app.delete('/api/budgets/overrides/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const override = budgets.revokeOverride(id);
    if (!override) {
      return reply
        .code(404)
        .send({ error: 'not_found', message: `spend cap override ${id} not found` });
    }
    return { override };
  });

  app.get('/api/process', async () => ({
    ...processStore.get(),
    path: processStore.path,
    preservedPath: processStore.preservedPath(),
    preservedCopies: processStore.preservedCopies(),
  }));
  app.patch('/api/process', async (request) => ({
    ...processStore.patch(request.body),
    path: processStore.path,
    preservedPath: processStore.preservedPath(),
    preservedCopies: processStore.preservedCopies(),
  }));

  app.get('/api/master/status', async (request) => {
    const query = masterQuerySchema.parse(request.query);
    return query.cellId ? master.statusFor(query.cellId) : master.status();
  });
  app.post('/api/master/run', async (request) => {
    const query = masterRunQuerySchema.parse(request.query);
    return master.runNow(query.cellId);
  });
  app.get('/api/master/events', async (request) => {
    const query = masterEventsQuerySchema.parse(request.query);
    return masterEvents.list(query);
  });

  app.get('/api/summaries', async (request) => {
    const query = summariesQuerySchema.parse(request.query);
    if (query.cellId) cells.require(query.cellId);
    return summaries.list(query);
  });
  app.get('/api/summaries/latest-per-cell', async (request) => {
    const query = latestSummariesQuerySchema.parse(request.query);
    const byId = new Map(cells.list().map((cell) => [cell.id, cell.name]));
    return summaries.latestPerCell(query).flatMap(({ summary, hasOlder }) => {
      const name = byId.get(summary.cellId);
      return name === undefined
        ? []
        : [{ cell: { id: summary.cellId, name }, summary, hasOlder }];
    });
  });
  app.get('/api/summaries/feed', async (request) => {
    const query = summaryFeedQuerySchema.parse(request.query);
    return summaries.feed(query);
  });
  app.get('/api/summaries/latest', async (request) => {
    const query = summaryCellQuerySchema.parse(request.query);
    cells.require(query.cellId);
    return summaries.latest(query.cellId);
  });
  app.get('/api/summaries/status', async (request) => {
    const query = summaryStatusQuerySchema.parse(request.query);
    if (query.cellId) cells.require(query.cellId);
    return query.cellId ? summary.statusFor(query.cellId) : summary.status();
  });
  app.post('/api/summaries/run', async (request) => {
    const query = summaryCellQuerySchema.parse(request.query);
    cells.require(query.cellId);
    return summary.runNow(query.cellId);
  });

  app.get('/api/usage', async (request) => {
    const query = usageQuerySchema.parse(request.query);
    const result = usage.query(query);
    return {
      ...result,
      coverage: {
        ...result.coverage,
        retentionDays: settings.get().usage.retentionDays,
        lastPrune: usage.lastPrune(),
      },
    };
  });

  app.get('/api/pricing', async () => ({ prices: pricing.list() }));
  app.post('/api/pricing', async (request, reply) => {
    const input = priceInputSchema.parse(request.body);
    return reply.code(201).send(pricing.create(input));
  });
  app.delete('/api/pricing/:id', async (request, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    if (!pricing.remove(id)) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });

  // The plugin owns one `ws` server; cap the terminal route's inbound frames.
  await app.register(fastifyWebsocket, {
    options: { maxPayload: MAX_TERMINAL_FRAME_BYTES },
  });
  app.get('/ws/terminal', { websocket: true }, async (socket, request) => {
    const query = request.query as { sessionId?: string; cols?: string; rows?: string };
    const sessionId = typeof query.sessionId === 'string' ? query.sessionId : '';

    let attachment: TerminalAttachment | null = null;
    let sender: JsonSocketSender | null = null;
    let heartbeat: Heartbeat | null = null;
    let finished = false;
    const pendingActions: TerminalSocketAction[] = [];
    let pendingBytes = 0;

    const clearPending = (): void => {
      pendingActions.length = 0;
      pendingBytes = 0;
    };

    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearPending();
      attachment?.detach();
      heartbeat?.dispose();
      sender?.dispose();
    };

    const outbound = createJsonSocketSender(socket, { onOverflow: finish });
    sender = outbound;

    // Register cleanup before the first frame: a close or error during the attach
    // handshake must not leave the backend listener or heartbeat attached.
    socket.on('close', finish);
    socket.on('error', finish);

    const applyAction = (action: TerminalSocketAction): void => {
      if (!attachment) return;
      try {
        if (action.kind === 'write') {
          attachment.write(action.data);
        } else if (action.kind === 'resize') {
          attachment.resize(action.cols, action.rows);
        } else if (action.cols !== undefined && action.rows !== undefined) {
          attachment.focus(action.cols, action.rows);
        } else {
          attachment.focus();
        }
      } catch {
        // A daemon write can race a detach; keep the rest of the queue usable.
      }
    };

    const acceptAction = (action: TerminalSocketAction, bytes: number): void => {
      if (finished) return;
      if (attachment) {
        applyAction(action);
        return;
      }
      if (pendingBytes + bytes > MAX_TERMINAL_PREATTACH_BYTES) {
        if (socket.readyState === 1) {
          socket.close(1009, 'terminal pre-attach backlog exceeded');
        }
        finish();
        return;
      }
      pendingActions.push(action);
      pendingBytes += bytes;
    };

    // Accept frames from the upgrade onward. Before attach resolves they are held
    // in a bounded FIFO, then replayed in order once the attachment exists.
    socket.on('message', (raw: Buffer) => {
      if (finished) return;
      try {
        const message = JSON.parse(raw.toString()) as {
          type?: string;
          data?: string;
          cols?: number;
          rows?: number;
        };
        if (message.type === 'input' && typeof message.data === 'string') {
          if (message.data.length > MAX_TERMINAL_INPUT_CHARS) {
            if (socket.readyState === 1) {
              socket.close(1009, 'terminal input too large');
            }
            finish();
            return;
          }
          acceptAction({ kind: 'write', data: message.data }, raw.length);
        } else if (message.type === 'resize') {
          const cols = Number(message.cols);
          const rows = Number(message.rows);
          if (Number.isFinite(cols) && Number.isFinite(rows)) {
            acceptAction({ kind: 'resize', cols, rows }, raw.length);
          }
        } else if (message.type === 'focus') {
          const cols = Number(message.cols);
          const rows = Number(message.rows);
          if (Number.isFinite(cols) && Number.isFinite(rows)) {
            acceptAction({ kind: 'focus', cols, rows }, raw.length);
          } else {
            acceptAction({ kind: 'focus' }, raw.length);
          }
        }
      } catch {
        // Malformed frame; ignore it rather than tearing down the shell.
      }
    });

    if (sessionId === '') {
      outbound.send({ t: 'error', message: 'terminal session not found' });
      if (socket.readyState === 1) socket.close(1008, 'terminal not found');
      finish();
      return;
    }

    try {
      const cols = Number(query.cols);
      const rows = Number(query.rows);
      attachment = await terminal.attach(
        sessionId,
        (event) => {
          if (finished) return;
          outbound.send(event);
          if (event.t === 'closed' && socket.readyState === 1) {
            socket.close(1000, 'terminal closed');
            finish();
          } else if (event.t === 'exit' && socket.readyState === 1) {
            socket.close(1000, 'shell exited');
            finish();
          } else if (event.t === 'error' && socket.readyState === 1) {
            socket.close(1011, 'terminal error');
            finish();
          }
        },
        {
          cols: query.cols !== undefined && Number.isFinite(cols) ? cols : undefined,
          rows: query.rows !== undefined && Number.isFinite(rows) ? rows : undefined,
        },
      );
    } catch (error) {
      errorLog?.error('terminal.attach', error, { sessionId });
      outbound.send({
        t: 'error',
        message:
          error instanceof TerminalUnavailableError
            ? 'terminal unavailable'
            : 'terminal attach failed',
      });
      if (socket.readyState === 1) socket.close(1013, 'terminal unavailable');
      finish();
      return;
    }

    if (!attachment) {
      errorLog?.error('terminal.attach', new Error('terminal not found'), { sessionId });
      outbound.send({ t: 'error', message: 'terminal session not found' });
      if (socket.readyState === 1) socket.close(1008, 'terminal not found');
      finish();
      return;
    }

    if (finished) {
      attachment.detach();
      return;
    }
    if (socket.readyState !== 1) {
      attachment.detach();
      finish();
      return;
    }

    heartbeat = startHeartbeat(socket, { onDead: finish });

    const queued = pendingActions.splice(0);
    pendingBytes = 0;
    for (const action of queued) {
      if (finished) break;
      applyAction(action);
    }
  });

  const hasWebDir = existsSync(config.webDir);
  if (hasWebDir) {
    await app.register(fastifyStatic, { root: config.webDir });
  }
  app.setNotFoundHandler((request, reply) => {
    const wantsSpa =
      request.method === 'GET' &&
      !request.url.startsWith('/api') &&
      !request.url.startsWith('/ws') &&
      !request.url.startsWith('/assets/');
    // Fall back to the built SPA only while index.html exists. Checking per
    // request keeps files added after boot working; without it a partial build
    // would answer with the static plugin's plain-text 404.
    if (hasWebDir && wantsSpa && existsSync(path.join(config.webDir, 'index.html'))) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not_found' });
  });

  return app;
}
