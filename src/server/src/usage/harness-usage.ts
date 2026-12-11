import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Db } from '../db.js';
import { openExistingDb } from '../db.js';
import type { HarnessId } from '../domain/harness.js';
import { isReportedTokenCount, tokenCount, type TurnUsage } from '../clarify/harness.js';
import { isRecord } from '../util/json.js';
import { writePrivateFile } from '../util/files.js';

/** Best-effort source paths; production uses the harness processes' own home. */
export interface HarnessLogSources {
  claudeProjectsDir?: string;
  opencodeDbPath?: string;
  /** Injectable clock for deterministic fixtures. */
  now?: () => number;
}

/**
 * Cursor plus the Claude cumulative baseline used to turn a resumed delta into
 * the share that belongs to the next headless turn. The pending amount is
 * already in the ledger and must be removed once from Claude's next result.
 */
export interface HumanTuiUsageState {
  harness: HarnessId;
  sessionId: string;
  /** Claude JSONL byte offset, or the last OpenCode message seq. */
  cursor: number;
  /** Last cumulative Claude cost snapshot, when the log exposed one. */
  claudeCostUsd?: number;
  /** Last cumulative per-model Claude cost snapshot, when available. */
  claudeModelCosts?: Record<string, number>;
  /**
   * Cumulative Claude usage visible in the log. The engine advances the saved
   * headless baseline to this after recording, so a resume sees only new work.
   */
  claudeLoggedUsage?: TurnUsage;
}

export interface HumanTuiUsageEvent {
  turnId: string;
  model: string | null;
  usage: TurnUsage;
  createdAt: number;
}

export type HarnessUsageStateRead =
  | { status: 'ok'; value: HumanTuiUsageState }
  | { status: 'missing' }
  | { status: 'unreadable'; reason: string };

export interface HumanTuiReadResult {
  events: HumanTuiUsageEvent[];
  state: HumanTuiUsageState;
  unreadable: boolean;
}

interface ClaudeGroup {
  model: string | null;
  usage: TurnUsage;
  createdAt: number;
}

interface OpencodeGroup extends ClaudeGroup {
  costComplete: boolean;
}

const CLAUDE_COST_STATE = 'cost-state';

export function defaultClaudeProjectsDir(
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'projects');
}

export function defaultOpencodeDbPath(
  home = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const data =
    env.OPENCODE_DATA_DIR ??
    path.join(env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), 'opencode');
  return path.join(data, 'opencode.db');
}

/** Claude Code names each project directory after its cwd, replacing punctuation. */
export function claudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

export function claudeTranscriptFile(projectsDir: string, cwd: string, sessionId: string): string {
  return path.join(projectsDir, claudeProjectDir(cwd), `${sessionId}.jsonl`);
}

export function readHarnessUsageState(file: string): HarnessUsageStateRead {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'unreadable', reason: 'unreadable' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unreadable', reason: 'invalid JSON' };
  }
  if (!isRecord(parsed)) return { status: 'unreadable', reason: 'not an object' };

  const harness = parsed['harness'];
  const sessionId = parsed['sessionId'];
  const cursor = parsed['cursor'];
  if (
    (harness !== 'claude' && harness !== 'opencode') ||
    typeof sessionId !== 'string' ||
    sessionId === '' ||
    typeof cursor !== 'number' ||
    !Number.isFinite(cursor) ||
    cursor < 0
  ) {
    return { status: 'unreadable', reason: 'invalid shape' };
  }

  const state: HumanTuiUsageState = {
    harness,
    sessionId,
    cursor: Math.trunc(cursor),
  };
  if (typeof parsed['claudeCostUsd'] === 'number' && Number.isFinite(parsed['claudeCostUsd'])) {
    state.claudeCostUsd = parsed['claudeCostUsd'];
  }
  const costs = parsed['claudeModelCosts'];
  if (isRecord(costs)) {
    const modelCosts: Record<string, number> = {};
    for (const [model, value] of Object.entries(costs)) {
      if (typeof value === 'number' && Number.isFinite(value)) modelCosts[model] = value;
    }
    state.claudeModelCosts = modelCosts;
  }
  const logged = parsed['claudeLoggedUsage'];
  if (isRecord(logged)) state.claudeLoggedUsage = usageFromRecord(logged);
  return { status: 'ok', value: state };
}

export function writeHarnessUsageState(file: string, state: HumanTuiUsageState): void {
  writePrivateFile(file, `${JSON.stringify(state, null, 2)}\n`);
}

export function emptyTurnUsage(): TurnUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheReadReported: false,
    cacheWriteReported: false,
    reasoningTokens: 0,
    costUsd: null,
  };
}

export function addTurnUsage(left: TurnUsage, right: TurnUsage): TurnUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    cacheReadReported: left.cacheReadReported || right.cacheReadReported,
    cacheWriteReported: left.cacheWriteReported || right.cacheWriteReported,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    costUsd:
      left.costUsd === null && right.costUsd === null
        ? null
        : (left.costUsd ?? 0) + (right.costUsd ?? 0),
  };
}

export function initializeClaudeState(file: string, sessionId: string): HumanTuiUsageState {
  const logged = readClaudeLoggedUsage(file);
  const state: HumanTuiUsageState = {
    harness: 'claude',
    sessionId,
    cursor: existsSync(file) ? statSync(file).size : 0,
    claudeLoggedUsage: logged,
  };
  const cost = readLastClaudeCost(file);
  if (cost) {
    state.claudeCostUsd = cost.total;
    state.claudeModelCosts = cost.models;
    logged.costUsd = cost.total;
  }
  return state;
}

export function initializeOpencodeState(
  dbPath: string,
  sessionId: string,
): HumanTuiUsageState {
  return { harness: 'opencode', sessionId, cursor: readLastOpencodeSeq(dbPath, sessionId) };
}

/**
 * Read only the Claude JSONL bytes appended since the cursor. A trailing partial
 * line is left for the next pass; malformed complete lines are skipped.
 */
export function readClaudeHumanUsage(
  file: string,
  state: HumanTuiUsageState,
  now = Date.now(),
): HumanTuiReadResult {
  let size: number;
  try {
    size = statSync(file).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { events: [], state, unreadable: false };
    }
    return { events: [], state, unreadable: true };
  }

  const truncated = state.cursor > size;
  const start = truncated ? 0 : state.cursor;
  if (start === size) return { events: [], state, unreadable: false };

  let chunk: Buffer;
  try {
    const fd = openSync(file, 'r');
    try {
      chunk = Buffer.alloc(size - start);
      readSync(fd, chunk, 0, chunk.length, start);
    } finally {
      closeSync(fd);
    }
  } catch {
    return { events: [], state, unreadable: true };
  }

  const lastNewline = chunk.lastIndexOf(0x0a);
  if (lastNewline < 0) return { events: [], state, unreadable: false };
  const complete = chunk.subarray(0, lastNewline + 1).toString('utf8');
  const nextCursor = start + lastNewline + 1;

  const groups = new Map<string, ClaudeGroup>();
  let costStateSeen = false;
  let costTotal = state.claudeCostUsd ?? 0;
  const modelCosts = { ...(state.claudeModelCosts ?? {}) };

  for (const line of complete.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;

    if (parsed['type'] === 'assistant') {
      const message = isRecord(parsed['message']) ? parsed['message'] : {};
      const rawUsage = isRecord(message['usage']) ? message['usage'] : {};
      if (Object.keys(rawUsage).length === 0) continue;
      const model =
        typeof message['model'] === 'string' && message['model'] !== ''
          ? message['model']
          : null;
      const key = model ?? '';
      const timestamp = readTimestamp(parsed['timestamp'], now);
      const current = groups.get(key);
      const usage = usageFromClaude(rawUsage);
      if (current) {
        current.usage = addTurnUsage(current.usage, usage);
        current.createdAt = Math.min(current.createdAt, timestamp);
      } else {
        groups.set(key, { model, usage, createdAt: timestamp });
      }
      continue;
    }

    if (parsed['type'] === CLAUDE_COST_STATE) {
      const total = readCostNumber(parsed['totalCostUSD']);
      const perModel = isRecord(parsed['modelUsage']) ? parsed['modelUsage'] : null;
      if (total !== null) costTotal = total;
      if (perModel) {
        for (const [model, value] of Object.entries(perModel)) {
          if (!isRecord(value)) continue;
          const cost = readCostNumber(value['costUSD']);
          if (cost !== null) modelCosts[model] = cost;
        }
      }
      costStateSeen = true;
    }
  }

  const events: HumanTuiUsageEvent[] = [];
  if (costStateSeen) {
    const totalDelta =
      state.claudeCostUsd === undefined
        ? Math.max(0, costTotal)
        : Math.max(0, costTotal - state.claudeCostUsd);
    assignClaudeCosts({
      events,
      groups,
      sessionId: state.sessionId,
      start,
      end: nextCursor,
      modelCosts,
      previousModelCosts: state.claudeModelCosts ?? {},
      totalDelta,
      now,
    });
  } else {
    for (const group of groups.values()) {
      events.push({
        turnId: `human:${state.sessionId}:${start}:${nextCursor}:${group.model ?? ''}`,
        model: group.model,
        usage: group.usage,
        createdAt: group.createdAt,
      });
    }
  }

  const appended = [...groups.values()].reduce(
    (usage, group) => addTurnUsage(usage, group.usage),
    emptyTurnUsage(),
  );
  const logged = truncated
    ? appended
    : addTurnUsage(state.claudeLoggedUsage ?? emptyTurnUsage(), appended);
  if (costStateSeen) logged.costUsd = costTotal;

  const next: HumanTuiUsageState = {
    ...state,
    cursor: nextCursor,
    claudeLoggedUsage: logged,
    ...(costStateSeen ? { claudeCostUsd: costTotal } : {}),
    ...(costStateSeen ? { claudeModelCosts: modelCosts } : {}),
  };
  return { events, state: next, unreadable: false };
}

function assignClaudeCosts(input: {
  events: HumanTuiUsageEvent[];
  groups: Map<string, ClaudeGroup>;
  sessionId: string;
  start: number;
  end: number;
  modelCosts: Record<string, number>;
  previousModelCosts: Record<string, number>;
  totalDelta: number;
  now: number;
}): void {
  const { events, groups, sessionId, start, end, modelCosts, previousModelCosts, totalDelta } =
    input;

  if (groups.size === 0) {
    if (totalDelta > 0) {
      events.push({
        turnId: `human:${sessionId}:${start}:${end}:cost`,
        model: null,
        usage: { ...emptyTurnUsage(), costUsd: totalDelta },
        createdAt: input.now,
      });
    }
    return;
  }

  const modelDeltas = new Map<string, number>();
  for (const [model, cost] of Object.entries(modelCosts)) {
    const previous = previousModelCosts[model];
    if (previous === undefined) continue;
    const delta = Math.max(0, cost - previous);
    if (delta > 0) modelDeltas.set(model, delta);
  }

  let assigned = 0;
  const missing: ClaudeGroup[] = [];
  for (const group of groups.values()) {
    const direct = group.model === null ? undefined : modelDeltas.get(group.model);
    if (direct !== undefined) {
      group.usage.costUsd = direct;
      assigned += direct;
    } else {
      missing.push(group);
    }
  }

  if (missing.length === 0) {
    // Every group had an exact per-model cumulative cost.
  } else if (groups.size === 1) {
    groups.values().next().value!.usage.costUsd = totalDelta;
    assigned = totalDelta;
  } else {
    const remainder = Math.max(0, totalDelta - assigned);
    const weights = missing.map((group) => tokenWeight(group.usage));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    for (let index = 0; index < missing.length; index += 1) {
      const group = missing[index]!;
      group.usage.costUsd =
        totalWeight === 0
          ? index === 0
            ? remainder
            : 0
          : (remainder * weights[index]!) / totalWeight;
    }
  }

  for (const group of groups.values()) {
    events.push({
      turnId: `human:${sessionId}:${start}:${end}:${group.model ?? ''}`,
      model: group.model,
      usage: group.usage,
      createdAt: group.createdAt,
    });
  }
}

function usageFromClaude(usage: Record<string, unknown>): TurnUsage {
  return {
    inputTokens: tokenCount(usage['input_tokens']),
    outputTokens: tokenCount(usage['output_tokens']),
    cacheReadTokens: tokenCount(usage['cache_read_input_tokens']),
    cacheWriteTokens: tokenCount(usage['cache_creation_input_tokens']),
    cacheReadReported:
      Object.prototype.hasOwnProperty.call(usage, 'cache_read_input_tokens') &&
      isReportedTokenCount(usage['cache_read_input_tokens']),
    cacheWriteReported:
      Object.prototype.hasOwnProperty.call(usage, 'cache_creation_input_tokens') &&
      isReportedTokenCount(usage['cache_creation_input_tokens']),
    reasoningTokens: 0,
    costUsd: null,
  };
}

function usageFromRecord(record: Record<string, unknown>): TurnUsage {
  return {
    inputTokens: tokenCount(record['inputTokens']),
    outputTokens: tokenCount(record['outputTokens']),
    cacheReadTokens: tokenCount(record['cacheReadTokens']),
    cacheWriteTokens: tokenCount(record['cacheWriteTokens']),
    cacheReadReported: record['cacheReadReported'] === true,
    cacheWriteReported: record['cacheWriteReported'] === true,
    reasoningTokens: tokenCount(record['reasoningTokens']),
    costUsd:
      typeof record['costUsd'] === 'number' && Number.isFinite(record['costUsd'])
        ? record['costUsd']
        : null,
  };
}

function readTimestamp(value: unknown, now: number): number {
  if (typeof value !== 'string') return now;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : now;
}

function readCostNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function tokenWeight(usage: TurnUsage): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.cacheReadTokens +
    usage.cacheWriteTokens +
    usage.reasoningTokens
  );
}

function readClaudeLoggedUsage(file: string): TurnUsage {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return emptyTurnUsage();
  }
  let total = emptyTurnUsage();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed['type'] !== 'assistant') continue;
    const message = isRecord(parsed['message']) ? parsed['message'] : {};
    const rawUsage = isRecord(message['usage']) ? message['usage'] : {};
    if (Object.keys(rawUsage).length === 0) continue;
    total = addTurnUsage(total, usageFromClaude(rawUsage));
  }
  return total;
}

function readLastClaudeCost(file: string): { total: number; models: Record<string, number> } | null {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return null;
  }
  if (size === 0) return null;

  // Cost state is written at the end of each turn. A bounded tail is enough and
  // avoids slurping a very large transcript just to seed the next baseline.
  const start = Math.max(0, size - 512 * 1024);
  let text: string;
  try {
    const fd = openSync(file, 'r');
    try {
      const chunk = Buffer.alloc(size - start);
      readSync(fd, chunk, 0, chunk.length, start);
      text = chunk.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }

  const lines = text.split('\n');
  if (start > 0) lines.shift();
  let result: { total: number; models: Record<string, number> } | null = null;
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed['type'] !== CLAUDE_COST_STATE) continue;
    const total = readCostNumber(parsed['totalCostUSD']);
    const models: Record<string, number> = {};
    if (isRecord(parsed['modelUsage'])) {
      for (const [model, value] of Object.entries(parsed['modelUsage'])) {
        if (!isRecord(value)) continue;
        const cost = readCostNumber(value['costUSD']);
        if (cost !== null) models[model] = cost;
      }
    }
    if (total !== null) result = { total, models };
  }
  return result;
}

function readLastOpencodeSeq(dbPath: string, sessionId: string): number {
  if (!existsSync(dbPath)) return 0;
  let db: Db | null = null;
  try {
    db = openExistingDb(dbPath, { readonly: true, harden: false });
    db.pragma('busy_timeout = 1000');
    const row = db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM session_message WHERE session_id = ?')
      .get(sessionId) as { seq: number | null } | undefined;
    return Number(row?.seq ?? 0);
  } catch {
    return 0;
  } finally {
    db?.close();
  }
}

/**
 * Read completed OpenCode assistant messages after the cursor. A message that
 * has not finished streaming stops the cursor so a later pass sees its full
 * usage rather than recording a partial sample.
 */
export function readOpencodeHumanUsage(
  dbPath: string,
  state: HumanTuiUsageState,
  now = Date.now(),
): HumanTuiReadResult {
  if (!existsSync(dbPath)) return { events: [], state, unreadable: false };
  let db: Db | null = null;
  try {
    db = openExistingDb(dbPath, { readonly: true, harden: false });
    db.pragma('busy_timeout = 1000');
    const rows = db
      .prepare(
        `SELECT seq, time_created, data
           FROM session_message
          WHERE session_id = ? AND seq > ?
          ORDER BY seq ASC`,
      )
      .all(state.sessionId, state.cursor) as Array<{
      seq: number;
      time_created: number;
      data: string;
    }>;

    const groups = new Map<string, OpencodeGroup>();
    let cursor = state.cursor;
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.data);
      } catch {
        cursor = row.seq;
        continue;
      }
      if (!isRecord(parsed)) {
        cursor = row.seq;
        continue;
      }
      if (parsed['type'] !== 'assistant') {
        cursor = row.seq;
        continue;
      }
      const time = isRecord(parsed['time']) ? parsed['time'] : {};
      if (typeof time['completed'] !== 'number' || !Number.isFinite(time['completed'])) {
        break;
      }

      const tokens = isRecord(parsed['tokens']) ? parsed['tokens'] : {};
      const cache = isRecord(tokens['cache']) ? tokens['cache'] : {};
      const modelRecord = isRecord(parsed['model']) ? parsed['model'] : {};
      const modelId = typeof modelRecord['id'] === 'string' ? modelRecord['id'] : '';
      const providerId =
        typeof modelRecord['providerID'] === 'string' ? modelRecord['providerID'] : '';
      const model = modelId === '' ? null : providerId === '' ? modelId : `${providerId}/${modelId}`;
      const key = model ?? '';
      const createdAt =
        typeof time['created'] === 'number' && Number.isFinite(time['created'])
          ? time['created']
          : Number.isFinite(row.time_created)
            ? row.time_created
            : now;
      const usage: TurnUsage = {
        inputTokens: tokenCount(tokens['input']),
        outputTokens: tokenCount(tokens['output']),
        cacheReadTokens: tokenCount(cache['read']),
        cacheWriteTokens: tokenCount(cache['write']),
        cacheReadReported: isReportedTokenCount(cache['read']),
        cacheWriteReported: isReportedTokenCount(cache['write']),
        reasoningTokens: tokenCount(tokens['reasoning']),
        costUsd: null,
      };
      const cost = readCostNumber(parsed['cost']);
      const current = groups.get(key);
      if (current) {
        current.usage = addTurnUsage(current.usage, usage);
        current.costComplete = current.costComplete && cost !== null;
        current.usage.costUsd = (current.usage.costUsd ?? 0) + (cost ?? 0);
        current.createdAt = Math.min(current.createdAt, createdAt);
      } else {
        groups.set(key, {
          model,
          usage: { ...usage, costUsd: cost },
          createdAt,
          costComplete: cost !== null,
        });
      }
      cursor = row.seq;
    }

    const events: HumanTuiUsageEvent[] = [];
    for (const group of groups.values()) {
      if (!group.costComplete) group.usage.costUsd = null;
      events.push({
        turnId: `human:${state.sessionId}:${state.cursor}:${cursor}:${group.model ?? ''}`,
        model: group.model,
        usage: group.usage,
        createdAt: group.createdAt,
      });
    }
    return {
      events,
      state: { ...state, cursor },
      unreadable: false,
    };
  } catch {
    return { events: [], state, unreadable: true };
  } finally {
    db?.close();
  }
}
