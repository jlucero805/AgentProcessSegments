import type { SpendPause } from './budget.js';
import type { HarnessId } from './harness.js';

export const STATES = ['clarify', 'dispatch', 'review', 'merge', 'finalize', 'done', 'dropped'] as const;
export type State = (typeof STATES)[number];

export const TERMINAL_STATES: readonly State[] = ['done', 'dropped'];

export function isTerminal(state: State): boolean {
  return TERMINAL_STATES.includes(state);
}

export const TRANSITIONS: Record<State, readonly State[]> = {
  clarify: ['dispatch', 'dropped'],
  dispatch: ['review', 'clarify', 'dropped'],
  review: ['merge', 'finalize', 'clarify', 'dispatch', 'dropped'],
  merge: ['finalize', 'review', 'dispatch', 'clarify', 'dropped'],
  finalize: ['done', 'dropped'],
  done: [],
  dropped: [],
};

export function canTransition(from: State, to: State): boolean {
  return TRANSITIONS[from].includes(to);
}

export const AGENT_STATUSES = ['none', 'idle', 'working', 'blocked', 'error'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

/** Default cap when a cell has no explicit concurrency limit. */
export const DEFAULT_MAX_CONCURRENT = 3;

/** Default context-window percentage at which a request session auto-compacts. */
export const DEFAULT_AUTOCOMPACT_PERCENT = 80;

/** Brain-wide turn ceiling when `APS_TURN_TIMEOUT_MS` is unset. */
export const DEFAULT_TURN_TIMEOUT_MS = 30 * 60 * 1000;

/** Lowest allowed turn ceiling for the env override and the per-cell override. */
export const MIN_TURN_TIMEOUT_MS = 1_000;

/** Highest allowed turn ceiling; longer would pin a stuck turn for most of a day. */
export const MAX_TURN_TIMEOUT_MS = 4 * 60 * 60 * 1000;

export interface Request {
  id: string;
  title: string;
  body: string;
  state: State;
  groomed: boolean;
  clarifyStarted: boolean;
  model: string | null;
  effort: Effort | null;
  targetRepo: string | null;
  acceptanceCriteria: string | null;
  context: string | null;
  skills: string[];
  kbDigest: boolean;
  digest: string | null;
  agentStatus: AgentStatus;
  unchecked: boolean;
  hcRunIds: string[];
  branch: string | null;
  crUrl: string | null;
  cellId: string | null;
  /** Explicit request override; null inherits its cell, then the process default. */
  harness: HarnessId | null;
  createdAt: number;
  updatedAt: number;
}

export interface Cell {
  id: string;
  name: string;
  masterEnabled: boolean;
  /** Null means inherit the scheduler's global interval. */
  masterIntervalMinutes: number | null;
  /** Cap on requests currently working in this cell. */
  maxConcurrent: number;
  /** Agent substrate for this cell; null inherits the process default. */
  harness: HarnessId | null;
  /** Cell-level defaults; a request's own model/effort wins. */
  model: string | null;
  effort: Effort | null;
  /** Advisory monthly spend budget in USD; null means no cell budget. */
  monthlyBudgetUsd: number | null;
  /** When true, new work for this cell pauses once cap spend reaches its budget. */
  pauseOnExceeded: boolean;
  /** When true, new work for this cell also pauses while any turn has unknown cost. */
  pauseOnUnknownCost: boolean;
  /** Context-window percentage at which a request session auto-compacts. */
  autocompactPercent: number;
  /** Turn ceiling in milliseconds; null inherits `APS_TURN_TIMEOUT_MS`. */
  turnTimeoutMs: number | null;
  createdAt: number;
}

export interface KbEntry {
  id: string;
  requestId: string;
  title: string;
  content: string;
  createdAt: number;
}

export type IndexAllSkipReason = 'not_finalize' | 'working' | 'no_digest';

export interface IndexAllSkipped {
  id: string;
  title: string;
  reason: IndexAllSkipReason;
}

export interface IndexAllFailure {
  id: string;
  title: string;
  message: string;
}

/** Result of the Finalize column's bulk index-and-close action. */
export interface IndexAllResult {
  /** Requests whose digest was written to the KB. */
  indexed: number;
  /** Requests moved to done, including indexed ones. */
  closed: number;
  skipped: IndexAllSkipped[];
  failed: IndexAllFailure[];
}

/** Intake is a view over clarify, not its own state. */
export function isIntake(request: Pick<Request, 'state' | 'clarifyStarted'>): boolean {
  return request.state === 'clarify' && !request.clarifyStarted;
}

export interface TranscriptMsg {
  role: 'you' | 'agent';
  kind: 'text' | 'tool';
  text: string;
  toolId?: string;
  toolName?: string;
  toolInput?: string;
  toolResult?: string;
  toolError?: boolean;
  ts: number;
}

/**
 * Caps on the persisted conversation transcript and its returned `done`/HTTP
 * copies: newest entries are kept under the entry and UTF-8 serialized byte
 * ceilings, with each free-form string clipped to the field ceiling.
 */
export const TRANSCRIPT_MAX_ENTRIES = 200;
export const TRANSCRIPT_MAX_BYTES = 512 * 1024;
export const TRANSCRIPT_MAX_FIELD_CHARS = 16 * 1024;

/** Caps shared by the server's per-turn raw buffer and the browser scrollback. */
export const AGENT_LOG_MAX_LINES = 2_000;
export const AGENT_LOG_MAX_BYTES = 256 * 1024;
export const AGENT_LOG_MAX_LINE_CHARS = 16 * 1024;

export type AgentLogStream = 'stdout' | 'stderr';

/**
 * One raw CLI line for the live Agent log view. Ephemeral per-turn data: it is
 * never persisted, and only the bounded ring buffer keeps a copy.
 */
export interface AgentLogEvent {
  t: 'agent_log';
  harness: HarnessId;
  stream: AgentLogStream;
  text: string;
  ts: number;
}

export type ClarifyEvent =
  | { t: 'text'; text: string }
  | { t: 'tool'; id: string; name: string; input: string }
  | { t: 'tool_result'; id: string; text: string; isError: boolean }
  | { t: 'paused'; pause: SpendPause }
  | { t: 'done'; request: Request | null; transcript: TranscriptMsg[] }
  | { t: 'error'; message: string }
  | AgentLogEvent;
