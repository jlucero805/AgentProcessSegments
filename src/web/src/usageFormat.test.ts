import { describe, expect, it } from 'vitest';
import {
  cacheHitRate,
  costBreakdown,
  formatCacheHitRate,
  formatCachePair,
  formatCacheTokens,
  formatCost,
  formatDuration,
} from './usageFormat';
import { makeUsageTotals } from './test/fixtures';

describe('usage cost formatting', () => {
  it('renders reported-only cost as exact', () => {
    const totals = makeUsageTotals({
      costUsd: 1.23,
      estimatedCostUsd: null,
      totalCostUsd: 1.23,
      reportedCostTurns: 2,
      estimatedCostTurns: 0,
      unpricedTurns: 0,
      unknownCostTurns: 0,
    });
    expect(formatCost(totals)).toBe('$1.23');
    expect(costBreakdown(totals)).toBe('reported $1.23');
  });

  it('marks an estimate-only total as approximate', () => {
    const totals = makeUsageTotals({
      costUsd: null,
      estimatedCostUsd: 0.004,
      totalCostUsd: 0.004,
      reportedCostTurns: 0,
      estimatedCostTurns: 2,
      unpricedTurns: 0,
      unknownCostTurns: 2,
    });
    expect(formatCost(totals)).toBe('≈ $0.0040');
    expect(costBreakdown(totals)).toBe('estimated $0.0040');
  });

  it('marks any unpriced turns as a lower bound', () => {
    const totals = makeUsageTotals({
      costUsd: 0.012,
      estimatedCostUsd: 0.004,
      totalCostUsd: 0.016,
      reportedCostTurns: 1,
      estimatedCostTurns: 1,
      unpricedTurns: 2,
      unknownCostTurns: 3,
    });
    expect(formatCost(totals)).toBe('≥ $0.0160 · 2 unpriced');
    expect(costBreakdown(totals)).toBe('reported $0.0120 · estimated $0.0040');
  });

  it('never turns a missing cost into zero', () => {
    const totals = makeUsageTotals({
      turns: 2,
      costUsd: null,
      estimatedCostUsd: null,
      totalCostUsd: null,
      reportedCostTurns: 0,
      estimatedCostTurns: 0,
      unpricedTurns: 2,
      unknownCostTurns: 2,
    });
    expect(formatCost(totals)).toBe('unknown');
    expect(costBreakdown(totals)).toBe('');
    expect(formatCost(makeUsageTotals({ turns: 0, totalCostUsd: null }))).toBe('—');
  });

  it('formats cycle time coarsely and keeps missing time distinct', () => {
    expect(formatDuration(0)).toBe('—');
    expect(formatDuration(400)).toBe('<1s');
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(12 * 60_000)).toBe('12m');
    expect(formatDuration(90 * 60_000)).toBe('1h 30m');
    expect(formatDuration(50 * 60 * 60_000)).toBe('2d 2h');
  });

  it('renders a known zero as zero', () => {
    const totals = makeUsageTotals({
      costUsd: null,
      estimatedCostUsd: 0,
      totalCostUsd: 0,
      reportedCostTurns: 0,
      estimatedCostTurns: 1,
      unpricedTurns: 0,
      unknownCostTurns: 1,
    });
    expect(formatCost(totals)).toBe('≈ $0');
  });
});

describe('usage cache formatting', () => {
  it('formats cache tokens and keeps an absent count distinct from zero', () => {
    expect(formatCacheTokens(0)).toBe('0');
    expect(formatCacheTokens(10)).toBe('10');
    expect(formatCacheTokens(1234)).toBe('1.2k');
    expect(formatCacheTokens(null)).toBe('—');
    expect(formatCacheTokens(undefined)).toBe('—');
    expect(formatCacheTokens(Number.NaN)).toBe('—');
  });

  it('uses reported-turn presence so a reported zero stays distinct from unknown', () => {
    expect(formatCacheTokens(0, 2)).toBe('0');
    expect(formatCacheTokens(10, 2)).toBe('10');
    expect(formatCacheTokens(0, 0)).toBe('—');
    expect(formatCacheTokens(10, 0)).toBe('—');
    expect(formatCacheTokens(0, null)).toBe('0');
    expect(formatCacheTokens(10, undefined)).toBe('10');
    expect(formatCacheTokens(null, 2)).toBe('—');
    expect(formatCacheTokens(10, Number.NaN)).toBe('—');
    expect(formatCacheTokens(10, Number.POSITIVE_INFINITY)).toBe('—');
  });

  it('formats the read/write pair and keeps each side unknown independently', () => {
    expect(formatCachePair(makeUsageTotals())).toBe('10 / 5');
    expect(
      formatCachePair(makeUsageTotals({ cacheReadTokens: 0, cacheWriteTokens: 0 })),
    ).toBe('0 / 0');
    expect(formatCachePair({ cacheReadTokens: 10, cacheWriteTokens: null })).toBe('10 / —');
  });

  it('gates each side of the pair on its own reported-turn count', () => {
    expect(
      formatCachePair({
        cacheReadTokens: 0,
        cacheWriteTokens: 5,
        cacheReadReportedTurns: 0,
        cacheWriteReportedTurns: 1,
      }),
    ).toBe('— / 5');
    expect(
      formatCachePair({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheReadReportedTurns: 1,
        cacheWriteReportedTurns: 0,
      }),
    ).toBe('0 / —');
    expect(
      formatCachePair({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheReadReportedTurns: 1,
        cacheWriteReportedTurns: 1,
      }),
    ).toBe('0 / 0');
    expect(
      formatCachePair({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheReadReportedTurns: 0,
        cacheWriteReportedTurns: 0,
      }),
    ).toBe('— / —');
    expect(
      formatCachePair({ cacheReadTokens: 10, cacheWriteTokens: 5 }),
    ).toBe('10 / 5');
  });

  it('derives the hit rate from input plus cache tokens only', () => {
    const totals = makeUsageTotals();
    expect(cacheHitRate(totals)).toBeCloseTo(10 / 135, 10);
    expect(formatCacheHitRate(totals)).toBe('7.4%');
  });

  it('renders a write-only group as zero percent', () => {
    const totals = makeUsageTotals({ cacheReadTokens: 0, cacheWriteTokens: 5 });
    expect(cacheHitRate(totals)).toBe(0);
    expect(formatCacheHitRate(totals)).toBe('0%');
  });

  it('renders a reported zero as a real zero percent', () => {
    const totals = makeUsageTotals({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReportedTurns: 2,
    });
    expect(cacheHitRate(totals)).toBe(0);
    expect(formatCacheHitRate(totals)).toBe('0%');
  });

  it('does not invent a rate when no turn reported cache reads', () => {
    const totals = makeUsageTotals({ cacheReadReportedTurns: 0 });
    expect(cacheHitRate(totals)).toBeNull();
    expect(formatCacheHitRate(totals)).toBe('—');
  });

  it('does not invent a rate for a zero denominator or missing fields', () => {
    expect(
      cacheHitRate(
        makeUsageTotals({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      ),
    ).toBeNull();
    expect(
      formatCacheHitRate({
        inputTokens: 120,
        cacheReadTokens: null,
        cacheWriteTokens: 5,
        cacheReadReportedTurns: 1,
      }),
    ).toBe('—');
    expect(
      formatCacheHitRate({
        inputTokens: 120,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
      }),
    ).toBe('—');
  });
});
