import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpDir } from './tmp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { CellRepository } from '../src/cells/repository.js';
import { openDb, type Db } from '../src/db.js';
import { PricingRepository } from '../src/pricing/repository.js';
import { RequestRepository } from '../src/requests/repository.js';
import { SettingsStore } from '../src/settings.js';
import { UsageRepository } from '../src/usage/repository.js';
import { UsageRetention } from '../src/usage/retention.js';
import type { UsageEventInput } from '../src/usage/types.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BASE = Date.UTC(2026, 0, 1, 10, 0, 0);

let db: Db | null = null;

function setup(): {
  db: Db;
  usage: UsageRepository;
  pricing: PricingRepository;
  cells: CellRepository;
  requests: RequestRepository;
} {
  db = openDb(':memory:');
  return {
    db,
    usage: new UsageRepository(db),
    pricing: new PricingRepository(db),
    cells: new CellRepository(db),
    requests: new RequestRepository(db),
  };
}

function price(model: string, effectiveFrom: number, inputUsdPerMtok = 1) {
  return {
    model,
    effectiveFrom,
    inputUsdPerMtok,
    outputUsdPerMtok: 2,
    cacheReadUsdPerMtok: 0.5,
    cacheWriteUsdPerMtok: 3,
    reasoningUsdPerMtok: 4,
    source: 'test',
  };
}

function event(overrides: Partial<UsageEventInput> = {}): UsageEventInput {
  return {
    turnId: randomUUID(),
    sessionId: 'req-1',
    scope: 'request',
    cellId: null,
    requestId: null,
    model: 'model-a',
    effort: 'medium',
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
    cacheReadReported: true,
    cacheWriteReported: true,
    reasoningTokens: 2,
    costUsd: 0.25,
    createdAt: BASE,
    ...overrides,
  };
}

afterEach(() => {
  db?.close();
  db = null;
});

describe('usage repository', () => {
  it('aggregates totals and groups with partial known cost', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const other = h.cells.create('Beta');
    const request = h.requests.create({ title: 'First ticket', cellId: cell.id });
    const second = h.requests.create({ title: 'Second ticket', cellId: other.id });

    h.usage.record(
      event({
        sessionId: request.id,
        requestId: request.id,
        cellId: cell.id,
        model: 'model-a',
        createdAt: BASE,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        sessionId: request.id,
        requestId: request.id,
        cellId: cell.id,
        model: 'model-b',
        inputTokens: 20,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        createdAt: BASE + HOUR,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        sessionId: second.id,
        requestId: second.id,
        cellId: other.id,
        model: 'model-a',
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.5,
        createdAt: BASE + DAY,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        sessionId: `__master__:${cell.id}`,
        scope: 'master',
        requestId: null,
        cellId: cell.id,
        model: 'model-a',
        inputTokens: 5,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.1,
        createdAt: BASE + 2 * DAY,
      }),
    );

    const result = h.usage.query({});
    expect(result.range).toEqual({ from: null, to: null });
    expect(result.totals.turns).toBe(4);
    expect(result.totals.totalTokens).toBe(100 + 50 + 10 + 5 + 2 + 20 + 10 + 200 + 100 + 5 + 5);
    expect(result.totals.costUsd).toBeCloseTo(0.85);
    expect(result.totals.unknownCostTurns).toBe(1);

    expect(result.byModel.map((row) => row.key).sort()).toEqual(['model-a', 'model-b']);
    const modelB = result.byModel.find((row) => row.key === 'model-b');
    expect(modelB?.costUsd).toBeNull();
    expect(modelB?.unknownCostTurns).toBe(1);

    const alpha = result.byCell.find((row) => row.key === cell.id);
    expect(alpha?.label).toBe('Alpha');
    expect(alpha?.turns).toBe(3);
    expect(alpha?.unknownCostTurns).toBe(1);

    expect(result.byRequest.map((row) => row.label).sort()).toEqual([
      'First ticket',
      'Second ticket',
    ]);
    expect(result.byRequest.find((row) => row.key === request.id)).toMatchObject({
      turns: 2,
      cellId: cell.id,
      cellLabel: 'Alpha',
    });
  });

  it('filters every aggregate by model, including the unknown bucket', () => {
    const h = setup();
    const alpha = h.cells.create('Alpha');
    const beta = h.cells.create('Beta');
    const first = h.requests.create({ title: 'First', cellId: alpha.id });
    const second = h.requests.create({ title: 'Second', cellId: beta.id });

    h.usage.record(
      event({
        requestId: first.id,
        sessionId: first.id,
        cellId: alpha.id,
        model: 'model-a',
        segment: 'implement',
        inputTokens: 10,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.1,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        requestId: first.id,
        sessionId: first.id,
        cellId: alpha.id,
        model: 'model-b',
        segment: 'review',
        inputTokens: 20,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        requestId: second.id,
        sessionId: second.id,
        cellId: beta.id,
        model: 'model-a',
        segment: 'implement',
        inputTokens: 30,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.3,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        requestId: first.id,
        sessionId: first.id,
        cellId: alpha.id,
        model: '',
        segment: 'implement',
        inputTokens: 40,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.4,
      }),
    );

    const modelA = h.usage.query({ model: 'model-a' });
    expect(modelA.totals).toMatchObject({ turns: 2, totalTokens: 40 });
    expect(h.usage.totals({ model: 'model-a' })).toEqual(modelA.totals);
    expect(modelA.byModel.map((row) => row.key)).toEqual(['model-a']);
    expect(modelA.byCell.map((row) => row.key).sort()).toEqual([alpha.id, beta.id].sort());
    expect(modelA.byRequest.map((row) => row.key).sort()).toEqual([first.id, second.id].sort());
    expect(
      modelA.byCellSegment.map((row) => ({
        cellId: row.cellId,
        segment: row.segment,
        turns: row.turns,
        totalTokens: row.totalTokens,
        totalCostUsd: row.totalCostUsd,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          cellId: alpha.id,
          segment: 'implement',
          turns: 1,
          totalTokens: 10,
          totalCostUsd: 0.1,
        },
        {
          cellId: beta.id,
          segment: 'implement',
          turns: 1,
          totalTokens: 30,
          totalCostUsd: 0.3,
        },
      ]),
    );

    const unknown = h.usage.query({ model: '' });
    expect(unknown.totals).toMatchObject({ turns: 1, totalTokens: 40 });
    expect(unknown.byModel).toMatchObject([
      { key: '', label: 'Unknown model', turns: 1, totalTokens: 40 },
    ]);

    const combined = h.usage.query({
      model: 'model-a',
      cellId: alpha.id,
      segment: 'implement',
    });
    expect(combined.totals).toMatchObject({ turns: 1, totalTokens: 10 });
    expect(combined.byRequest.map((row) => row.key)).toEqual([first.id]);
    expect(combined.byCellSegment.map((row) => row.cellId)).toEqual([alpha.id]);
  });

  it('aggregates cache-field presence independently from token totals', () => {
    const h = setup();
    h.usage.record(
      event({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheReadReported: true,
        cacheWriteReported: false,
      }),
    );
    h.usage.record(
      event({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheReadReported: false,
        cacheWriteReported: true,
      }),
    );
    h.usage.record(
      event({
        cacheReadTokens: 5,
        cacheWriteTokens: 2,
        cacheReadReported: true,
        cacheWriteReported: true,
      }),
    );

    const result = h.usage.query({});
    expect(result.totals.cacheReadReportedTurns).toBe(2);
    expect(result.totals.cacheWriteReportedTurns).toBe(2);
    expect(result.byModel[0]?.cacheReadReportedTurns).toBe(2);
    expect(result.byModel[0]?.cacheWriteReportedTurns).toBe(2);
    expect(result.series[0]?.cacheReadReportedTurns).toBe(2);
    expect(result.totals.cacheReadTokens).toBe(5);
    expect(result.totals.cacheWriteTokens).toBe(2);
  });

  it('groups cost and cycle time by cell and process segment', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const request = h.requests.create({ title: 'Pipelined', cellId: cell.id });
    const start = BASE + DAY;

    h.usage.segments.enter(request.id, cell.id, 'implement', start);
    h.usage.segments.enter(request.id, cell.id, 'review', start + 2 * HOUR);
    h.usage.segments.recordTurn({
      turnId: 'turn-implement',
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      startedAt: start + 30 * MIN,
      endedAt: start + 90 * MIN,
    });
    h.usage.record(
      event({
        turnId: 'turn-implement',
        sessionId: request.id,
        requestId: request.id,
        cellId: cell.id,
        segment: 'implement',
        costUsd: 0.5,
        createdAt: start + 90 * MIN,
      }),
    );
    h.usage.record(
      event({
        turnId: 'turn-review',
        sessionId: request.id,
        requestId: request.id,
        cellId: cell.id,
        segment: 'review',
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.25,
        createdAt: start + 2 * HOUR + 10 * MIN,
      }),
    );

    const result = h.usage.query({ from: start, to: start + 3 * HOUR });
    const implement = result.byCellSegment.find((row) => row.segment === 'implement');
    expect(implement).toMatchObject({
      key: `${cell.id}:implement`,
      label: 'Implement',
      cellId: cell.id,
      cellLabel: 'Alpha',
      turns: 1,
      wallMs: 2 * HOUR,
      activeMs: 1 * HOUR,
    });
    expect(implement?.totalCostUsd).toBeCloseTo(0.5);

    const review = result.byCellSegment.find((row) => row.segment === 'review');
    expect(review).toMatchObject({ turns: 1, wallMs: 1 * HOUR, activeMs: 0 });
    expect(review?.totalCostUsd).toBeCloseTo(0.25);
  });

  it('filters cost, tokens, and cycle time by process segment', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const request = h.requests.create({ title: 'Segmented', cellId: cell.id });
    const start = BASE + DAY;

    h.usage.segments.enter(request.id, cell.id, 'implement', start);
    h.usage.segments.enter(request.id, cell.id, 'review', start + 2 * HOUR);
    h.usage.segments.recordTurn({
      turnId: 'turn-implement',
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      startedAt: start + 30 * MIN,
      endedAt: start + 90 * MIN,
    });
    h.usage.record(
      event({
        turnId: 'turn-implement',
        sessionId: request.id,
        requestId: request.id,
        cellId: cell.id,
        segment: 'implement',
        costUsd: 0.5,
        createdAt: start + 90 * MIN,
      }),
    );
    h.usage.record(
      event({
        turnId: 'turn-review',
        sessionId: request.id,
        requestId: request.id,
        cellId: cell.id,
        segment: 'review',
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.25,
        createdAt: start + 2 * HOUR + 10 * MIN,
      }),
    );
    h.usage.record(
      event({
        turnId: 'turn-master',
        sessionId: request.id,
        scope: 'master',
        requestId: null,
        cellId: cell.id,
        segment: null,
        costUsd: 0.1,
        createdAt: start + 3 * HOUR,
      }),
    );

    const implement = h.usage.query({
      cellId: cell.id,
      segment: 'implement',
      from: start,
      to: start + 4 * HOUR,
    });
    expect(implement.totals.turns).toBe(1);
    expect(implement.totals.totalTokens).toBe(167);
    expect(implement.totals.totalCostUsd).toBeCloseTo(0.5);
    expect(implement.byModel).toHaveLength(1);
    expect(implement.byCell).toHaveLength(1);
    expect(implement.byRequest).toHaveLength(1);
    expect(implement.byCellSegment).toHaveLength(1);
    expect(implement.byCellSegment[0]).toMatchObject({
      segment: 'implement',
      wallMs: 2 * HOUR,
      activeMs: 1 * HOUR,
    });
    expect(implement.series.reduce((sum, row) => sum + row.turns, 0)).toBe(1);

    const unattributed = h.usage.query({
      cellId: cell.id,
      segment: 'unattributed',
      from: start,
      to: start + 4 * HOUR,
    });
    expect(unattributed.totals.turns).toBe(1);
    expect(unattributed.totals.totalCostUsd).toBeCloseTo(0.1);
    expect(unattributed.byCellSegment).toHaveLength(1);
    expect(unattributed.byCellSegment[0]).toMatchObject({
      segment: null,
      label: 'Unattributed',
      wallMs: 0,
      activeMs: 0,
    });
  });

  it('attributes wall and active time to the model in effect', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const request = h.requests.create({ title: 'Model cycle', cellId: cell.id });
    const start = BASE + DAY;

    h.usage.segments.enter(request.id, cell.id, 'implement', start);
    h.usage.segments.attributeTurn({
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      at: start + 30 * MIN,
    });
    h.usage.segments.recordTurn({
      turnId: 'turn-a',
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      startedAt: start + 30 * MIN,
      endedAt: start + 90 * MIN,
    });
    h.usage.segments.attributeTurn({
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-b',
      at: start + 2 * HOUR,
    });
    h.usage.segments.recordTurn({
      turnId: 'turn-b',
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-b',
      startedAt: start + 2 * HOUR,
      endedAt: start + 3 * HOUR,
    });

    const to = start + 4 * HOUR;
    const durationFor = (model: string) =>
      h.usage.segments
        .durations({ requestId: request.id, model, to })
        .find((row) => row.segment === 'implement');

    expect(durationFor('')).toMatchObject({ wallMs: 30 * MIN, activeMs: 0 });
    expect(durationFor('model-a')).toMatchObject({
      wallMs: 90 * MIN,
      activeMs: HOUR,
    });
    expect(durationFor('model-b')).toMatchObject({
      wallMs: 2 * HOUR,
      activeMs: HOUR,
    });
    expect(
      h.usage.segments
        .durations({ requestId: request.id, to })
        .find((row) => row.segment === 'implement'),
    ).toMatchObject({ wallMs: 4 * HOUR, activeMs: 2 * HOUR });
  });

  it('seeds a new segment visit from the last turn model and splits on a change', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const request = h.requests.create({ title: 'Carry model', cellId: cell.id });
    const start = BASE + DAY;

    h.usage.segments.enter(request.id, cell.id, 'implement', start);
    h.usage.segments.attributeTurn({
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      at: start + 10 * MIN,
    });
    h.usage.segments.recordTurn({
      turnId: 'turn-a',
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      startedAt: start + 10 * MIN,
      endedAt: start + 20 * MIN,
    });

    h.usage.segments.enter(request.id, cell.id, 'review', start + HOUR);
    h.usage.segments.attributeTurn({
      requestId: request.id,
      cellId: cell.id,
      segment: 'review',
      model: 'model-b',
      at: start + 90 * MIN,
    });

    const to = start + 3 * HOUR;
    expect(
      h.usage.segments.durations({
        requestId: request.id,
        segment: 'review',
        model: 'model-a',
        to,
      }),
    ).toMatchObject([{ wallMs: 30 * MIN, activeMs: 0 }]);
    expect(
      h.usage.segments.durations({
        requestId: request.id,
        segment: 'review',
        model: 'model-b',
        to,
      }),
    ).toMatchObject([{ wallMs: 90 * MIN, activeMs: 0 }]);
  });

  it('adopts the turn model in place when the turn starts at or before the visit', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const request = h.requests.create({ title: 'Adopt model', cellId: cell.id });
    const start = BASE + DAY;

    h.usage.segments.enter(request.id, cell.id, 'implement', start);
    h.usage.segments.attributeTurn({
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      at: start - MIN,
    });

    expect(
      h.usage.segments.durations({
        requestId: request.id,
        model: 'model-a',
        to: start + HOUR,
      }),
    ).toMatchObject([{ wallMs: HOUR, activeMs: 0 }]);
    expect(
      h.usage.segments.durations({
        requestId: request.id,
        model: '',
        to: start + HOUR,
      }),
    ).toEqual([]);
  });

  it('does not attribute a turn to a different cell or segment', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const other = h.cells.create('Beta');
    const request = h.requests.create({ title: 'Mismatch', cellId: cell.id });
    const start = BASE + DAY;

    h.usage.segments.enter(request.id, cell.id, 'implement', start);
    h.usage.segments.attributeTurn({
      requestId: request.id,
      cellId: other.id,
      segment: 'implement',
      model: 'model-a',
      at: start + 10 * MIN,
    });
    h.usage.segments.attributeTurn({
      requestId: request.id,
      cellId: cell.id,
      segment: 'review',
      model: 'model-a',
      at: start + 10 * MIN,
    });

    expect(
      h.usage.segments.durations({
        requestId: request.id,
        model: '',
        to: start + HOUR,
      }),
    ).toMatchObject([{ wallMs: HOUR }]);
  });

  it('filters cell and segment cycle time by model', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const request = h.requests.create({ title: 'Model query', cellId: cell.id });
    const start = BASE + DAY;

    h.usage.segments.enter(request.id, cell.id, 'implement', start);
    h.usage.segments.attributeTurn({
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      at: start + 10 * MIN,
    });
    h.usage.segments.recordTurn({
      turnId: 'turn-a',
      requestId: request.id,
      cellId: cell.id,
      segment: 'implement',
      model: 'model-a',
      startedAt: start + 10 * MIN,
      endedAt: start + 40 * MIN,
    });
    h.usage.record(
      event({
        turnId: 'turn-a',
        sessionId: request.id,
        requestId: request.id,
        cellId: cell.id,
        segment: 'implement',
        model: 'model-a',
        costUsd: 0.5,
        createdAt: start + 40 * MIN,
      }),
    );

    h.usage.segments.enter(request.id, cell.id, 'review', start + HOUR);
    h.usage.segments.attributeTurn({
      requestId: request.id,
      cellId: cell.id,
      segment: 'review',
      model: 'model-b',
      at: start + 70 * MIN,
    });
    h.usage.segments.recordTurn({
      turnId: 'turn-b',
      requestId: request.id,
      cellId: cell.id,
      segment: 'review',
      model: 'model-b',
      startedAt: start + 70 * MIN,
      endedAt: start + 100 * MIN,
    });
    h.usage.record(
      event({
        turnId: 'turn-b',
        sessionId: request.id,
        requestId: request.id,
        cellId: cell.id,
        segment: 'review',
        model: 'model-b',
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.25,
        createdAt: start + 100 * MIN,
      }),
    );

    const to = start + 3 * HOUR;
    const a = h.usage.query({ model: 'model-a', from: start, to });
    expect(a.totals.turns).toBe(1);
    expect(a.byCellSegment.find((row) => row.segment === 'implement')).toMatchObject({
      turns: 1,
      wallMs: 50 * MIN,
      activeMs: 30 * MIN,
    });
    expect(a.byCellSegment.find((row) => row.segment === 'review')).toMatchObject({
      turns: 0,
      wallMs: 10 * MIN,
      activeMs: 0,
    });

    const b = h.usage.query({ model: 'model-b', from: start, to });
    expect(b.byCellSegment.find((row) => row.segment === 'review')).toMatchObject({
      turns: 1,
      wallMs: 110 * MIN,
      activeMs: 30 * MIN,
    });
    expect(b.byCellSegment.some((row) => row.segment === 'implement')).toBe(false);

    const unknown = h.usage.query({ model: '', from: start, to });
    expect(unknown.totals.turns).toBe(0);
    expect(unknown.byCellSegment.find((row) => row.segment === 'implement')).toMatchObject({
      turns: 0,
      wallMs: 10 * MIN,
      activeMs: 0,
    });

    const clipped = h.usage.query({
      model: 'model-a',
      segment: 'implement',
      from: start + 20 * MIN,
      to: start + 30 * MIN,
    });
    expect(clipped.byCellSegment).toMatchObject([
      { wallMs: 10 * MIN, activeMs: 10 * MIN },
    ]);
  });

  it('records a visit for every process segment the request passes through', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const request = h.requests.create({ title: 'Moves', cellId: cell.id });

    h.requests.setClarifyStarted(request.id, true);
    h.requests.transition(request.id, 'dispatch');
    h.requests.transition(request.id, 'review');

    const bySegment = new Map(
      h.usage.segments
        .durations({ requestId: request.id, to: Date.now() + 1000 })
        .map((row) => [row.segment, row]),
    );
    expect(new Set(bySegment.keys())).toEqual(
      new Set(['intake', 'plan', 'implement', 'review']),
    );
    for (const row of bySegment.values()) expect(row.cellId).toBe(cell.id);
  });

  it('filters by cell, request, and time window', () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const request = h.requests.create({ title: 'Windowed', cellId: cell.id });

    h.usage.record(event({ requestId: request.id, cellId: cell.id, createdAt: BASE }));
    h.usage.record(
      event({
        turnId: randomUUID(),
        requestId: request.id,
        cellId: cell.id,
        createdAt: BASE + 2 * HOUR,
        inputTokens: 7,
        outputTokens: 3,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        requestId: null,
        cellId: null,
        scope: 'kb',
        sessionId: '__kb__',
        createdAt: BASE + 3 * HOUR,
      }),
    );

    const byCell = h.usage.query({ cellId: cell.id });
    expect(byCell.totals.turns).toBe(2);
    const byRequest = h.usage.query({ requestId: request.id });
    expect(byRequest.totals.turns).toBe(2);
    const windowed = h.usage.query({ from: BASE + HOUR, to: BASE + 4 * HOUR });
    expect(windowed.totals.turns).toBe(2);
    expect(windowed.totals.inputTokens).toBe(7 + 100);
    const unknownCell = h.usage.query({ cellId: 'missing' });
    expect(unknownCell.totals.turns).toBe(0);
    expect(unknownCell.series).toEqual([]);
  });

  it('zero-fills UTC buckets when both bounds are supplied', () => {
    const h = setup();
    h.usage.record(event({ createdAt: BASE }));
    h.usage.record(event({ turnId: randomUUID(), createdAt: BASE + 2 * HOUR }));

    const hourly = h.usage.query({ from: BASE, to: BASE + 3 * HOUR, bucket: 'hour' });
    expect(hourly.series.map((row) => row.bucketStart)).toEqual([
      BASE,
      BASE + HOUR,
      BASE + 2 * HOUR,
    ]);
    expect(hourly.series.map((row) => row.turns)).toEqual([1, 0, 1]);

    const daily = h.usage.query({ from: BASE, to: BASE + DAY, bucket: 'day' });
    const dayStart = Math.floor(BASE / DAY) * DAY;
    expect(daily.series.map((row) => row.bucketStart)).toEqual([dayStart, dayStart + DAY]);
    expect(daily.series.map((row) => row.turns)).toEqual([2, 0]);
  });

  it('applies the breakdown limit without touching totals or series', () => {
    const h = setup();
    for (let index = 0; index < 5; index += 1) {
      h.usage.record(
        event({
          turnId: randomUUID(),
          model: `model-${index}`,
          inputTokens: (index + 1) * 10,
          createdAt: BASE + index,
        }),
      );
    }

    const result = h.usage.query({ limit: 2, from: BASE, to: BASE + DAY });
    expect(result.totals.turns).toBe(5);
    expect(result.series).toHaveLength(2);
    expect(result.byModel).toHaveLength(2);
    expect(result.byModel.map((row) => row.key)).toEqual(['model-4', 'model-3']);
  });

  it('estimates only unreported turns and leaves unmatched models unpriced', () => {
    const h = setup();
    h.pricing.create(price('model-a', BASE));
    h.usage.record(
      event({
        model: 'model-a',
        costUsd: 0.25,
        createdAt: BASE,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        model: 'model-a',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        createdAt: BASE + 1,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        model: 'model-b',
        inputTokens: 100,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        createdAt: BASE + 2,
      }),
    );

    const result = h.usage.query({});
    expect(result.totals).toMatchObject({
      turns: 3,
      reportedCostTurns: 1,
      estimatedCostTurns: 1,
      unpricedTurns: 1,
      unknownCostTurns: 2,
    });
    expect(result.totals.costUsd).toBeCloseTo(0.25);
    expect(result.totals.estimatedCostUsd).toBeCloseTo(1);
    expect(result.totals.totalCostUsd).toBeCloseTo(1.25);

    const modelA = result.byModel.find((row) => row.key === 'model-a');
    expect(modelA).toMatchObject({ turns: 2, estimatedCostTurns: 1, unpricedTurns: 0 });
    expect(modelA?.costUsd).toBeCloseTo(0.25);
    expect(modelA?.estimatedCostUsd).toBeCloseTo(1);
    expect(modelA?.totalCostUsd).toBeCloseTo(1.25);

    const modelB = result.byModel.find((row) => row.key === 'model-b');
    expect(modelB).toMatchObject({ turns: 1, estimatedCostTurns: 0, unpricedTurns: 1 });
    expect(modelB?.estimatedCostUsd).toBeNull();
    expect(modelB?.totalCostUsd).toBeNull();
  });

  it('applies the price effective at each turn completion time', () => {
    const h = setup();
    h.pricing.create(price('model-a', BASE, 1));
    h.pricing.create(price('model-a', BASE + 2 * HOUR, 3));
    h.pricing.create(price('model-a', BASE + 4 * HOUR, 99));

    const tokens = {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
    };
    h.usage.record(event({ ...tokens, createdAt: BASE + HOUR }));
    h.usage.record(event({ ...tokens, turnId: randomUUID(), createdAt: BASE + 3 * HOUR }));

    const result = h.usage.query({});
    expect(result.totals.estimatedCostUsd).toBeCloseTo(4);
    expect(result.totals.totalCostUsd).toBeCloseTo(4);
    expect(result.byModel[0]?.estimatedCostTurns).toBe(2);

    const beforeFirst = h.usage.query({ from: BASE - HOUR, to: BASE + HOUR / 2 });
    expect(beforeFirst.totals.turns).toBe(0);
    expect(beforeFirst.totals.estimatedCostUsd).toBeNull();
  });

  it('keeps a turn unpriced when only a future price exists', () => {
    const h = setup();
    h.pricing.create(price('model-a', BASE + DAY));
    h.usage.record(event({ costUsd: null, createdAt: BASE }));

    const result = h.usage.query({});
    expect(result.totals).toMatchObject({
      turns: 1,
      reportedCostTurns: 0,
      estimatedCostTurns: 0,
      unpricedTurns: 1,
      costUsd: null,
      estimatedCostUsd: null,
      totalCostUsd: null,
    });
  });

  it('recomputes historical estimates when a backdated price is added', () => {
    const h = setup();
    h.usage.record(
      event({
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        createdAt: BASE,
      }),
    );

    expect(h.usage.query({}).totals.estimatedCostUsd).toBeNull();

    h.pricing.create(price('model-a', BASE, 5));
    expect(h.usage.query({}).totals.estimatedCostUsd).toBeCloseTo(5);
    expect(h.db.prepare('SELECT cost_usd FROM usage_events').get()).toEqual({ cost_usd: null });
  });

  it('treats a zero-rate estimate as a known zero cost', () => {
    const h = setup();
    h.pricing.create({
      ...price('model-a', BASE, 0),
      outputUsdPerMtok: 0,
      cacheReadUsdPerMtok: 0,
      cacheWriteUsdPerMtok: 0,
      reasoningUsdPerMtok: 0,
    });
    h.usage.record(event({ costUsd: null, createdAt: BASE }));

    const result = h.usage.query({});
    expect(result.totals).toMatchObject({
      turns: 1,
      reportedCostTurns: 0,
      estimatedCostTurns: 1,
      unpricedTurns: 0,
      costUsd: null,
    });
    expect(result.totals.estimatedCostUsd).toBe(0);
    expect(result.totals.totalCostUsd).toBe(0);
  });

  it('includes estimates in bucket and request groups', () => {
    const h = setup();
    const request = h.requests.create({ title: 'Estimated ticket' });
    h.pricing.create(price('model-a', BASE));
    h.usage.record(
      event({
        requestId: request.id,
        sessionId: request.id,
        inputTokens: 2_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        createdAt: BASE,
      }),
    );

    const dayStart = Math.floor(BASE / DAY) * DAY;
    const result = h.usage.query({ from: dayStart, to: dayStart + DAY, bucket: 'day' });
    expect(result.series).toHaveLength(1);
    expect(result.series[0]?.estimatedCostUsd).toBeCloseTo(2);
    expect(result.series[0]?.totalCostUsd).toBeCloseTo(2);
    expect(result.byRequest[0]).toMatchObject({
      key: request.id,
      label: 'Estimated ticket',
      estimatedCostTurns: 1,
      unpricedTurns: 0,
    });
    expect(result.byRequest[0]?.totalCostUsd).toBeCloseTo(2);
  });

  it('preserves day buckets and groups after rollup and pruning', async () => {
    const h = setup();
    const cell = h.cells.create('Alpha');
    const request = h.requests.create({ title: 'Rolled ticket', cellId: cell.id });
    const day0 = Math.floor(BASE / DAY) * DAY;
    h.pricing.create(price('model-a', day0));

    h.usage.record(
      event({
        requestId: request.id,
        sessionId: request.id,
        cellId: cell.id,
        segment: 'implement',
        createdAt: BASE,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        requestId: request.id,
        sessionId: request.id,
        cellId: cell.id,
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: null,
        createdAt: BASE + HOUR,
      }),
    );
    h.usage.record(
      event({
        turnId: randomUUID(),
        requestId: null,
        cellId: null,
        scope: 'kb',
        sessionId: '__kb__',
        model: 'model-b',
        createdAt: BASE + DAY,
      }),
    );

    const before = h.usage.query({ bucket: 'day' });
    const beforeRequest = h.usage.query({ requestId: request.id });
    expect(before.coverage.rolledThrough).toBeNull();

    const dir = tmpDir('usage-rollup');
    const store = new SettingsStore(path.join(dir, 'config.json'));
    store.patch({ usage: { retentionDays: 1 } });
    const retention = new UsageRetention({
      db: h.db,
      settings: store,
      now: () => day0 + 2 * DAY,
    });

    const pruned = await retention.runOnce();
    expect(pruned.deleted).toBe(2);

    const after = h.usage.query({ bucket: 'day' });
    expect(after.totals).toEqual(before.totals);
    expect(after.series).toEqual(before.series);
    expect(after.byModel).toEqual(before.byModel);
    expect(after.byCell).toEqual(before.byCell);
    expect(after.byRequest).toEqual(before.byRequest);
    // The daily rollup keeps the segment dimension after raw rows are pruned.
    expect(
      after.byCellSegment.find((row) => row.segment === 'implement'),
    ).toMatchObject({ cellId: cell.id, turns: 1 });
    expect(after.coverage.rolledThrough).toBe(day0 + DAY);
    expect(h.usage.query({ requestId: request.id }).totals).toEqual(
      beforeRequest.totals,
    );
    // The daily rollup keeps the model dimension too.
    expect(h.usage.query({ model: 'model-b' })).toMatchObject({
      totals: { turns: 1 },
      byModel: [{ key: 'model-b', turns: 1 }],
    });
    expect(h.usage.query({ model: 'model-a' }).totals.turns).toBe(2);

    // Budgets read the same merged totals, so the month is not understated.
    expect(h.usage.totals({ from: day0, to: day0 + 2 * DAY })).toMatchObject({
      turns: before.totals.turns,
      costUsd: before.totals.costUsd,
      estimatedCostUsd: before.totals.estimatedCostUsd,
      unpricedTurns: before.totals.unpricedTurns,
      unknownCostTurns: before.totals.unknownCostTurns,
    });

    // Hourly series are raw-only; totals still include the rolled-up day.
    const hourly = h.usage.query({
      from: day0,
      to: day0 + 2 * DAY,
      bucket: 'hour',
    });
    expect(hourly.totals.turns).toBe(before.totals.turns);
    expect(hourly.series.reduce((sum, row) => sum + row.turns, 0)).toBe(1);

    // A range starting inside a rolled day includes that day whole.
    const partial = h.usage.query({
      from: day0 + 12 * HOUR,
      to: day0 + 2 * DAY,
      bucket: 'day',
    });
    expect(partial.totals).toEqual(before.totals);
  });

  it('rejects a duplicate turn id', () => {
    const h = setup();
    const input = event();
    h.usage.record(input);
    expect(() => h.usage.record(input)).toThrow();
  });
});
