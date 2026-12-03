import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import type { SegmentId } from '../process/definition.js';
import type { UsageSegment } from './types.js';

export interface SegmentTimeFilter {
  cellId?: string | undefined;
  requestId?: string | undefined;
  segment?: UsageSegment | undefined;
  /**
   * Exact model id recorded on the visit or turn. Omit for every model; `''`
   * filters the unknown-model bucket.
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
  model: string | null;
  startedAt: number;
  endedAt: number;
}

export interface SegmentTurnAttribution {
  requestId: string;
  cellId: string | null;
  segment: SegmentId;
  model: string | null;
  at: number;
}

interface VisitRow {
  id: string;
  cell_id: string | null;
  segment: SegmentId;
  model: string;
  entered_at: number;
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
        `SELECT id, cell_id, segment, model, entered_at
           FROM request_segment_visits
          WHERE request_id = ? AND exited_at IS NULL
          ORDER BY entered_at DESC
          LIMIT 1`,
      )
      .get(requestId) as VisitRow | undefined;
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
      this.insertVisit(requestId, cellId, segment, at, this.latestTurnModel(requestId));
    })();
  }

  /** A cell move splits the same segment between the old and new cell. */
  moveCell(requestId: string, cellId: string | null, at = Date.now()): void {
    const open = this.openVisit(requestId);
    if (!open || (open.cell_id ?? null) === (cellId ?? null)) return;
    this.db.transaction(() => {
      this.closeVisit(open, at);
      this.insertVisit(requestId, cellId, open.segment, at, open.model);
    })();
  }

  /** Close the open visit without starting another (terminal states). */
  close(requestId: string, at = Date.now()): void {
    const open = this.openVisit(requestId);
    if (!open) return;
    this.closeVisit(open, at);
  }

  /**
   * Attribute the open visit to the model a turn is about to run. A model
   * change splits the visit at the turn start, so the earlier stretch keeps the
   * previous model and the new stretch starts with the turn.
   */
  attributeTurn(input: SegmentTurnAttribution): void {
    const open = this.openVisit(input.requestId);
    if (!open) return;
    if ((open.cell_id ?? null) !== (input.cellId ?? null)) return;
    if (open.segment !== input.segment) return;
    const model = input.model ?? '';
    if (open.model === model) return;
    if (input.at <= open.entered_at) {
      this.db
        .prepare('UPDATE request_segment_visits SET model = ? WHERE id = ?')
        .run(model, open.id);
      return;
    }
    this.db.transaction(() => {
      this.closeVisit(open, input.at);
      this.insertVisit(input.requestId, open.cell_id, open.segment, input.at, model);
    })();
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
    const activeClauses = ['started_at < @to', 'ended_at > @from'];
    const params: Record<string, unknown> = { from, to, now: Date.now() };
    if (filter.cellId !== undefined) {
      wallClauses.push('cell_id = @cellId');
      activeClauses.push('cell_id = @cellId');
      params['cellId'] = filter.cellId;
    }
    if (filter.requestId !== undefined) {
      wallClauses.push('request_id = @requestId');
      activeClauses.push('request_id = @requestId');
      params['requestId'] = filter.requestId;
    }
    if (filter.segment !== undefined) {
      wallClauses.push('segment = @segment');
      activeClauses.push('segment = @segment');
      params['segment'] = filter.segment;
    }
    if (filter.model !== undefined) {
      wallClauses.push('model = @model');
      activeClauses.push('model = @model');
      params['model'] = filter.model;
    }

    const wall = this.db
      .prepare(
        `SELECT COALESCE(cell_id, '') AS cell_id,
                segment,
                SUM(MAX(0, MIN(COALESCE(exited_at, @now), @to) - MAX(entered_at, @from)))
                  AS wall_ms
           FROM request_segment_visits
          WHERE ${wallClauses.join(' AND ')}
          GROUP BY cell_id, segment`,
      )
      .all(params) as DurationRow[];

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

  private closeVisit(open: VisitRow | null, at: number): void {
    if (!open) return;
    this.db
      .prepare('UPDATE request_segment_visits SET exited_at = ? WHERE id = ?')
      .run(Math.max(open.entered_at, at), open.id);
  }

  /** The last model this request ran a turn with, or `''` before its first turn. */
  private latestTurnModel(requestId: string): string {
    const row = this.db
      .prepare(
        `SELECT model
           FROM request_segment_turns
          WHERE request_id = ?
          ORDER BY ended_at DESC, started_at DESC
          LIMIT 1`,
      )
      .get(requestId) as { model: string } | undefined;
    return row?.model ?? '';
  }

  private insertVisit(
    requestId: string,
    cellId: string | null,
    segment: SegmentId,
    at: number,
    model: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO request_segment_visits
           (id, request_id, cell_id, segment, model, entered_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), requestId, cellId, segment, model, at);
  }
}
