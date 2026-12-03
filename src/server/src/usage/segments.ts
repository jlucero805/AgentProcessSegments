import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import type { SegmentId } from '../process/definition.js';
import type { UsageSegment } from './types.js';

export interface SegmentTimeFilter {
  cellId?: string | undefined;
  requestId?: string | undefined;
  segment?: UsageSegment | undefined;
  /**
   * Exact model id. Omit for every model; `''` filters the unknown-model
   * bucket recorded when a turn reported no model.
   */
  model?: string | undefined;
  from?: number | undefined;
  to?: number | undefined;
}

export interface SegmentDuration {
  cellId: string;
  segment: SegmentId;
  /** Wall-clock time spent in the segment, including waiting. */
  wallMs: number;
  /** Time covered by agent turns running in the segment. */
  activeMs: number;
}

export interface SegmentTurnInput {
  turnId: string;
  requestId: string;
  cellId: string | null;
  segment: SegmentId;
  /** Effective model that ran the turn; null is the unknown-model bucket. */
  model: string | null;
  startedAt: number;
  endedAt: number;
}

interface VisitRow {
  id: string;
  cell_id: string | null;
  segment: SegmentId;
  entered_at: number;
}

interface VisitSpanRow {
  request_id: string;
  cell_id: string | null;
  segment: SegmentId;
  entered_at: number;
  exited_at: number | null;
}

interface TurnSpanRow {
  request_id: string;
  cell_id: string | null;
  segment: SegmentId;
  model: string;
  started_at: number;
  ended_at: number;
}

interface DurationRow {
  cell_id: string;
  segment: SegmentId;
  wall_ms: number;
}

interface ActiveRow {
  cell_id: string;
  segment: SegmentId;
  active_ms: number;
}

/**
 * Durable cycle-time ledger for process segments. A visit is one continuous
 * stay in a segment; revisits produce a second row, so queries sum every pass.
 * Turns are separate because an intake turn runs after the request has already
 * moved into Plan: cost and active time belong to the segment that ran it.
 */
export class RequestSegmentRepository {
  constructor(private readonly db: Db) {}

  private openVisit(requestId: string): VisitRow | null {
    const row = this.db
      .prepare(
        `SELECT id, cell_id, segment, entered_at
           FROM request_segment_visits
          WHERE request_id = ? AND exited_at IS NULL
          ORDER BY entered_at DESC
          LIMIT 1`,
      )
      .get(requestId) as
      | { id: string; cell_id: string | null; segment: SegmentId; entered_at: number }
      | undefined;
    return row ?? null;
  }

  /** Close the open visit and start another, or no-op when already there. */
  enter(
    requestId: string,
    cellId: string | null,
    segment: SegmentId,
    at = Date.now(),
  ): void {
    const open = this.openVisit(requestId);
    if (open?.segment === segment && (open.cell_id ?? null) === (cellId ?? null)) {
      return;
    }
    this.db.transaction(() => {
      this.closeVisit(open, at);
      this.insertVisit(requestId, cellId, segment, at);
    })();
  }

  /** A cell move splits the same segment between the old and new cell. */
  moveCell(requestId: string, cellId: string | null, at = Date.now()): void {
    const open = this.openVisit(requestId);
    if (!open || (open.cell_id ?? null) === (cellId ?? null)) return;
    this.db.transaction(() => {
      this.closeVisit(open, at);
      this.insertVisit(requestId, cellId, open.segment, at);
    })();
  }

  /** Close the open visit without starting another (terminal states). */
  close(requestId: string, at = Date.now()): void {
    const open = this.openVisit(requestId);
    if (!open) return;
    this.closeVisit(open, at);
  }

  recordTurn(input: SegmentTurnInput): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO request_segment_turns
           (turn_id, request_id, cell_id, segment, model, started_at, ended_at)
         VALUES (@turnId, @requestId, @cellId, @segment, @model, @startedAt, @endedAt)`,
      )
      .run({
        turnId: input.turnId,
        requestId: input.requestId,
        cellId: input.cellId,
        segment: input.segment,
        model: input.model ?? '',
        startedAt: input.startedAt,
        endedAt: Math.max(input.startedAt, input.endedAt),
      });
  }

  /**
   * Wall and active time per cell and segment, clipped to the filter window so
   * a range never reports time outside it.
   */
  durations(filter: SegmentTimeFilter = {}): SegmentDuration[] {
    // A visit always belongs to a pipeline segment, so unattributed spend has
    // no cycle time to report.
    if (filter.segment === 'unattributed') return [];
    const from = filter.from ?? 0;
    const to = filter.to ?? Date.now();
    if (to <= from) return [];

    const wallClauses = ['entered_at < @to', '(exited_at IS NULL OR exited_at > @from)'];
    const turnClauses = ['started_at < @to', 'ended_at > @from'];
    const params: Record<string, unknown> = { from, to, now: Date.now() };
    if (filter.cellId !== undefined) {
      wallClauses.push('cell_id = @cellId');
      turnClauses.push('cell_id = @cellId');
      params['cellId'] = filter.cellId;
    }
    if (filter.requestId !== undefined) {
      wallClauses.push('request_id = @requestId');
      turnClauses.push('request_id = @requestId');
      params['requestId'] = filter.requestId;
    }
    if (filter.segment !== undefined) {
      wallClauses.push('segment = @segment');
      turnClauses.push('segment = @segment');
      params['segment'] = filter.segment;
    }

    const wall =
      filter.model === undefined
        ? (this.db
            .prepare(
              `SELECT COALESCE(cell_id, '') AS cell_id,
                      segment,
                      SUM(MAX(0, MIN(COALESCE(exited_at, @now), @to) - MAX(entered_at, @from)))
                        AS wall_ms
                 FROM request_segment_visits
                WHERE ${wallClauses.join(' AND ')}
                GROUP BY cell_id, segment`,
            )
            .all(params) as DurationRow[])
        : this.modelWall(wallClauses, turnClauses, params, from, to, filter.model);

    const activeClauses = [...turnClauses];
    if (filter.model !== undefined) {
      activeClauses.push("model = @model");
      params['model'] = filter.model;
    }
    const active = this.db
      .prepare(
        `SELECT COALESCE(cell_id, '') AS cell_id,
                segment,
                SUM(MAX(0, MIN(ended_at, @to) - MAX(started_at, @from))) AS active_ms
           FROM request_segment_turns
          WHERE ${activeClauses.join(' AND ')}
          GROUP BY cell_id, segment`,
      )
      .all(params) as ActiveRow[];

    const byKey = new Map<string, SegmentDuration>();
    for (const row of wall) {
      byKey.set(`${row.cell_id}\u0000${row.segment}`, {
        cellId: row.cell_id,
        segment: row.segment,
        wallMs: Number(row.wall_ms ?? 0),
        activeMs: 0,
      });
    }
    for (const row of active) {
      const key = `${row.cell_id}\u0000${row.segment}`;
      const existing = byKey.get(key);
      if (existing) existing.activeMs = Number(row.active_ms ?? 0);
      else {
        byKey.set(key, {
          cellId: row.cell_id,
          segment: row.segment,
          wallMs: 0,
          activeMs: Number(row.active_ms ?? 0),
        });
      }
    }
    return [...byKey.values()];
  }

  /**
   * Wall time for one model, apportioned per visit by each model's clipped
   * active overlap. Idle time inside a visit follows the same proportions, so
   * every model's share of a visit sums to that visit's clipped wall time. A
   * visit without a turn belongs to the unknown-model bucket.
   */
  private modelWall(
    wallClauses: string[],
    turnClauses: string[],
    params: Record<string, unknown>,
    from: number,
    to: number,
    model: string,
  ): DurationRow[] {
    const now = Number(params['now']);
    const visits = this.db
      .prepare(
        `SELECT request_id, cell_id, segment, entered_at, exited_at
           FROM request_segment_visits
          WHERE ${wallClauses.join(' AND ')}`,
      )
      .all(params) as VisitSpanRow[];
    const turns = this.db
      .prepare(
        `SELECT request_id, cell_id, segment, model, started_at, ended_at
           FROM request_segment_turns
          WHERE ${turnClauses.join(' AND ')}`,
      )
      .all(params) as TurnSpanRow[];

    const turnsByKey = new Map<string, TurnSpanRow[]>();
    for (const turn of turns) {
      const key = segmentKey(turn.request_id, turn.cell_id, turn.segment);
      const rows = turnsByKey.get(key);
      if (rows) rows.push(turn);
      else turnsByKey.set(key, [turn]);
    }

    const wallByKey = new Map<string, DurationRow>();
    for (const visit of visits) {
      const start = Math.max(visit.entered_at, from);
      const end = Math.min(visit.exited_at ?? now, to);
      const wallMs = Math.max(0, end - start);
      if (wallMs === 0) continue;

      const overlaps = new Map<string, number>();
      for (const turn of turnsByKey.get(
        segmentKey(visit.request_id, visit.cell_id, visit.segment),
      ) ?? []) {
        const overlap = Math.max(
          0,
          Math.min(turn.ended_at, end) - Math.max(turn.started_at, start),
        );
        if (overlap > 0) {
          overlaps.set(turn.model, (overlaps.get(turn.model) ?? 0) + overlap);
        }
      }

      const share = allocateWall(wallMs, overlaps).get(model) ?? 0;
      if (share <= 0) continue;
      const cellId = visit.cell_id ?? '';
      const key = `${cellId}\u0000${visit.segment}`;
      const row = wallByKey.get(key);
      if (row) row.wall_ms += share;
      else wallByKey.set(key, { cell_id: cellId, segment: visit.segment, wall_ms: share });
    }
    return [...wallByKey.values()];
  }

  private closeVisit(open: VisitRow | null, at: number): void {
    if (!open) return;
    this.db
      .prepare('UPDATE request_segment_visits SET exited_at = ? WHERE id = ?')
      .run(Math.max(open.entered_at, at), open.id);
  }

  private insertVisit(
    requestId: string,
    cellId: string | null,
    segment: SegmentId,
    at: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO request_segment_visits
           (id, request_id, cell_id, segment, entered_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), requestId, cellId, segment, at);
  }
}

/** Group turns and visits that can contribute to the same visit. */
function segmentKey(
  requestId: string,
  cellId: string | null,
  segment: SegmentId,
): string {
  return `${requestId}\u0000${cellId ?? ''}\u0000${segment}`;
}

/**
 * Integer wall shares per model. With no overlap the visit belongs to the
 * unknown bucket; a single model takes the whole span. Otherwise split by
 * overlap and give the rounding remainder to the largest share so one visit's
 * shares always add back to its wall time.
 */
function allocateWall(
  wallMs: number,
  overlaps: Map<string, number>,
): Map<string, number> {
  const shares = new Map<string, number>();
  if (overlaps.size === 0) {
    shares.set('', wallMs);
    return shares;
  }
  if (overlaps.size === 1) {
    const model = overlaps.keys().next().value as string;
    shares.set(model, wallMs);
    return shares;
  }

  const entries = [...overlaps.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const total = entries.reduce((sum, [, ms]) => sum + ms, 0);
  let assigned = 0;
  for (const [model, ms] of entries) {
    const share = Math.floor((wallMs * ms) / total);
    shares.set(model, share);
    assigned += share;
  }
  const largest = entries[0]?.[0] ?? '';
  shares.set(largest, (shares.get(largest) ?? 0) + (wallMs - assigned));
  return shares;
}
