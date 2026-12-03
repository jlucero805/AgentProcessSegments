#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  AuthTokenError,
  createAuthTokenProvider,
  type AuthTokenProvider,
  type AuthTokenSource,
} from '../auth/client-token.js';
import { HARNESS_IDS, isHarnessId, type HarnessId } from '../domain/harness.js';
import { EFFORT_LEVELS, STATES } from '../domain/request.js';
import { readEnv } from '../env.js';
import { SEGMENT_FLOW_GUIDE } from '../process/definition.js';
import { errorMessage } from '../util/errors.js';
import { MCP_SERVER_KEY, MCP_SERVER_VERSION } from './identity.js';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_MCP_TIMEOUT_MS = 15_000;

export interface BrainResponse {
  ok: boolean;
  status: number;
  data: unknown;
}

/** Thin HTTP client over the loopback brain. The only dependency is fetch. */
export class BrainApi {
  constructor(
    private readonly brainUrl: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly timeoutMs = DEFAULT_MCP_TIMEOUT_MS,
    private readonly auth: AuthTokenProvider = createAuthTokenProvider(),
  ) {}

  async call(method: string, path: string, body?: unknown): Promise<BrainResponse> {
    let source = this.auth.token();
    if (source === null) {
      // A pre-auth brain has no token file and no guard. Make one unauthenticated
      // attempt so the bundled proxy keeps working; a 401 is the signal that the
      // guard is on and the operator must supply the token.
      const response = await this.request(method, path, body, null);
      if (response.status === 401) throw new AuthTokenError(this.auth.tokenPath());
      return response;
    }

    let retried = false;
    while (true) {
      const response = await this.request(method, path, body, source);
      if (response.status !== 401 || retried) return response;

      retried = true;
      const refreshed = this.auth.refresh();
      if (refreshed !== null && refreshed.token !== source.token) {
        source = refreshed;
        continue;
      }
      return {
        ok: false,
        status: 401,
        data: {
          error: 'unauthorized',
          message:
            `brain rejected the operator token (401). Set APS_AUTH_TOKEN or replace ` +
            `${this.auth.tokenPath()}, then retry.`,
        },
      };
    }
  }

  private async request(
    method: string,
    path: string,
    body: unknown,
    source: AuthTokenSource | null,
  ): Promise<BrainResponse> {
    const init: RequestInit = { method };
    const headers: Record<string, string> = {};
    if (source !== null) headers.authorization = `Bearer ${source.token}`;
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    init.headers = headers;

    const controller = new AbortController();
    init.signal = controller.signal;
    let timer: NodeJS.Timeout | undefined;
    const timeoutMs = this.timeoutMs;
    const timeout =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const message = `brain request timed out after ${timeoutMs} ms`;
              controller.abort(new Error(message));
              reject(new Error(message));
            }, timeoutMs);
            timer.unref?.();
          })
        : null;

    const operation = (async () => {
      const response = await this.fetchImpl(`${this.brainUrl}${path}`, init);
      return { response, text: await response.text() };
    })();

    try {
      const { response, text } = timeout
        ? await Promise.race([operation, timeout])
        : await operation;

      let data: unknown = null;
      if (text !== '') {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }

      return { ok: response.ok, status: response.status, data };
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`brain request timed out after ${timeoutMs} ms`);
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

async function respond(pending: Promise<BrainResponse>): Promise<CallToolResult> {
  try {
    const response = await pending;
    if (response.ok) return ok(response.data);
    const detail = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
    return fail(`brain returned ${response.status}: ${detail}`);
  } catch (error) {
    return fail(errorMessage(error));
  }
}

function defined<T extends Record<string, unknown>>(fields: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

interface SpawnParent {
  cellId: string | null;
  harness: HarnessId | null;
  targetRepo: string | null;
}

/** Parent fields a spawned request can inherit; malformed values count as absent. */
function spawnParent(data: unknown): SpawnParent {
  const record =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  const text = (value: unknown): string | null =>
    typeof value === 'string' && value !== '' ? value : null;
  return {
    cellId: text(record['cellId']),
    harness: isHarnessId(record['harness']) ? record['harness'] : null,
    targetRepo: text(record['targetRepo']),
  };
}

const listFilterSchema = {
  state: z.enum(STATES).optional(),
  view: z.literal('intake').optional(),
  cellId: z.string().optional(),
};

function listFilterQuery(filter: { state?: string; view?: string; cellId?: string }): string {
  const params = new URLSearchParams();
  if (filter.state) params.set('state', filter.state);
  if (filter.view) params.set('view', filter.view);
  if (filter.cellId) params.set('cellId', filter.cellId);
  return params.toString();
}

function registerKbTools(server: McpServer, api: BrainApi): void {
  server.registerTool(
    'search_kb',
    {
      title: 'Search the knowledge base',
      description: 'Find knowledge-base entries whose title or content contains the query.',
      inputSchema: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => {
      const params = new URLSearchParams({ q: query });
      if (limit !== undefined) params.set('limit', String(limit));
      return respond(api.call('GET', `/api/kb?${params.toString()}`));
    },
  );

  server.registerTool(
    'list_kb',
    {
      title: 'List the knowledge base',
      description: 'List stored knowledge-base entries, newest first.',
      annotations: { readOnlyHint: true },
    },
    async () => respond(api.call('GET', '/api/kb')),
  );
}

/**
 * The board readers are identical in request and master scope; only the
 * default request id and the `get_request` schema differ.
 */
function registerBoardTools(
  server: McpServer,
  api: BrainApi,
  defaultRequestId: string | null,
): void {
  server.registerTool(
    'list_requests',
    {
      title: 'List requests',
      description: 'List requests, optionally filtered by state, intake view, or cell.',
      inputSchema: listFilterSchema,
      annotations: { readOnlyHint: true },
    },
    async (filter) => {
      const query = listFilterQuery(filter);
      return respond(api.call('GET', `/api/requests${query ? `?${query}` : ''}`));
    },
  );

  const idSchema = defaultRequestId === null ? z.string().min(1) : z.string().optional();

  server.registerTool(
    'get_request',
    {
      title: 'Read a request',
      description:
        defaultRequestId === null
          ? 'Read any request by id.'
          : 'Read the current request, or another request by id.',
      inputSchema: { id: idSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ id }: { id?: string }) =>
      respond(
        api.call(
          'GET',
          `/api/requests/${encodeURIComponent(id ?? defaultRequestId ?? '')}`,
        ),
      ),
  );
}

function registerDraftTools(server: McpServer, api: BrainApi, draftId: string): void {
  const draftPath = `/api/cell-drafts/${encodeURIComponent(draftId)}`;

  server.registerTool(
    'get_cell_draft',
    {
      title: 'Read the cell draft',
      description: 'Read the current cell creation draft, including all process segments.',
      annotations: { readOnlyHint: true },
    },
    async () => respond(api.call('GET', draftPath)),
  );

  server.registerTool(
    'update_cell_draft',
    {
      title: 'Update the cell draft',
      description:
        'Change the draft name, limits, harness, model/effort, auto-compaction percentage, or its process. For a few segment edits, send `segmentUpdates` with only the ids and fields to change; use the complete `segments` array only for a wholesale rewrite. Process flow contract:\n' +
        SEGMENT_FLOW_GUIDE,
      inputSchema: {
        name: z.string().min(1).optional(),
        maxConcurrent: z.number().int().min(1).max(50).optional(),
        masterIntervalMinutes: z.number().int().min(1).max(24 * 60).nullable().optional(),
        harness: z.enum(HARNESS_IDS).nullable().optional(),
        model: z.string().nullable().optional(),
        effort: z.enum(EFFORT_LEVELS).nullable().optional(),
        autocompactPercent: z.number().int().min(1).max(99).optional(),
        segmentUpdates: z.array(z.unknown()).optional(),
        segments: z.array(z.unknown()).optional(),
        process: z.unknown().optional(),
      },
    },
    async (fields) => {
      const result = await respond(api.call('PATCH', draftPath, defined(fields)));
      if (!result.isError) return result;
      return {
        isError: true,
        content: [
          ...result.content,
          { type: 'text' as const, text: `Process flow contract:\n${SEGMENT_FLOW_GUIDE}` },
        ],
      };
    },
  );
}

export type SessionScope = 'request' | 'kb' | 'master' | 'setup';

export interface McpOptions {
  brainUrl: string;
  /** Empty string for the knowledge-base/master/setup sessions, which have no request scope. */
  requestId: string;
  /** Defaults to `kb` when requestId is empty, otherwise `request`. */
  scope?: SessionScope;
  /** Setup wizard draft id, when scope is `setup`. */
  draftId?: string;
  /** Brain request timeout; defaults to 15 seconds. */
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  /** Token source for tests; production resolves the env/file token lazily. */
  auth?: AuthTokenProvider;
}

export function buildMcpServer(options: McpOptions): McpServer {
  const api = new BrainApi(options.brainUrl, options.fetchImpl, options.timeoutMs, options.auth);
  const server = new McpServer({ name: MCP_SERVER_KEY, version: MCP_SERVER_VERSION });
  const requestId = options.requestId;
  const scope = options.scope ?? (requestId === '' ? 'kb' : 'request');

  if (scope === 'setup') {
    // The setup wizard only needs its transient draft. Keeping the board/KB
    // out of scope prevents the model from touring unrelated tools.
    if (!options.draftId) throw new Error('setup scope requires a draft id');
    registerDraftTools(server, api, options.draftId);
    return server;
  }

  if (scope !== 'request') {
    registerKbTools(server, api);
    if (scope === 'kb') return server;

    // The master chat can read the board and the KB, but never mutate them.
    registerBoardTools(server, api, null);
    return server;
  }

  registerBoardTools(server, api, requestId);

  server.registerTool(
    'update_request',
    {
      title: 'Update this request',
      description:
        'Edit this request. Only the fields you pass change. Null clears a nullable field.',
      inputSchema: {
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
      },
    },
    async (fields) =>
      respond(
        api.call(
          'PATCH',
          `/api/requests/${encodeURIComponent(requestId)}`,
          defined(fields),
        ),
      ),
  );

  server.registerTool(
    'spawn_request',
    {
      title: 'Create a request',
      description:
        'Create a follow-up request on the board and return it. It inherits this request’s ' +
        'cell, harness override, and target repo unless you pass them explicitly; moving it ' +
        'to a different cell uses that cell’s defaults instead.',
      inputSchema: {
        title: z.string().min(1),
        body: z.string().optional(),
        targetRepo: z.string().nullable().optional(),
        cellId: z.string().nullable().optional(),
        harness: z.enum(HARNESS_IDS).nullable().optional(),
      },
    },
    async (input) => {
      const fields = defined(input);
      if (requestId !== '') {
        const parent = await api.call('GET', `/api/requests/${encodeURIComponent(requestId)}`);
        if (!parent.ok) return respond(Promise.resolve(parent));

        const defaults = spawnParent(parent.data);
        if (fields['cellId'] === undefined && defaults.cellId !== null) {
          fields['cellId'] = defaults.cellId;
        }
        // A harness override or repo belongs to the parent's cell. If the caller
        // deliberately moves the child, let the new cell decide those defaults.
        const cellId =
          fields['cellId'] === undefined
            ? defaults.cellId
            : (fields['cellId'] as string | null);
        if (cellId === defaults.cellId) {
          if (fields['harness'] === undefined && defaults.harness !== null) {
            fields['harness'] = defaults.harness;
          }
          if (fields['targetRepo'] === undefined && defaults.targetRepo !== null) {
            fields['targetRepo'] = defaults.targetRepo;
          }
        }
      }
      return respond(api.call('POST', '/api/requests', fields));
    },
  );

  server.registerTool(
    'index_to_kb',
    {
      title: 'Store a knowledge-base entry',
      description:
        'Store text in the knowledge base for this request. This does not finish the request.',
      inputSchema: {
        content: z.string().min(1),
        title: z.string().optional(),
      },
    },
    async ({ content, title }) => {
      const current = await api.call('GET', `/api/requests/${encodeURIComponent(requestId)}`);
      if (!current.ok) return respond(Promise.resolve(current));
      const record =
        typeof current.data === 'object' && current.data !== null
          ? (current.data as Record<string, unknown>)
          : {};
      const requestTitle = typeof record['title'] === 'string' ? record['title'] : requestId;
      return respond(
        api.call('POST', '/api/kb', {
          requestId,
          title: title ?? requestTitle,
          content,
        }),
      );
    },
  );

  return server;
}

export interface McpEnv {
  brainUrl: string;
  requestId: string;
  scope?: SessionScope;
  draftId?: string;
  timeoutMs: number;
}

/**
 * Reads the environment a harness passes to this stdio server. `APS_*` is
 * canonical; `SBOX_*` keeps generated configs from an older brain working.
 */
export function readMcpEnv(env: NodeJS.ProcessEnv = process.env): McpEnv {
  const rawScope = readEnv(env, 'SESSION_SCOPE');
  const scope =
    rawScope === 'request' || rawScope === 'kb' || rawScope === 'master' || rawScope === 'setup'
      ? rawScope
      : undefined;
  const rawTimeout = Number(readEnv(env, 'MCP_TIMEOUT_MS') ?? DEFAULT_MCP_TIMEOUT_MS);

  return {
    brainUrl: readEnv(env, 'BRAIN_URL') ?? 'http://127.0.0.1:7391',
    requestId: readEnv(env, 'REQUEST_ID') ?? '',
    scope,
    draftId: readEnv(env, 'SETUP_DRAFT_ID'),
    timeoutMs:
      Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_MCP_TIMEOUT_MS,
  };
}

async function main(): Promise<void> {
  const env = readMcpEnv();
  const server = buildMcpServer({
    brainUrl: env.brainUrl,
    requestId: env.requestId,
    scope: env.scope,
    draftId: env.draftId,
    timeoutMs: env.timeoutMs,
  });
  await server.connect(new StdioServerTransport());
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
