import type { UsageTotals } from './types';

const percent = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 1,
});

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return String(value);
}

type CacheTokenCounts = {
  cacheReadTokens: number | null | undefined;
  cacheWriteTokens: number | null | undefined;
};

type CacheRateCounts = CacheTokenCounts & {
  inputTokens: number | null | undefined;
};

function isTokenCount(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * A missing cache token count is unknown, not zero. The API currently sends
 * numeric fields, but defensive payloads may omit them.
 */
export function formatCacheTokens(value: number | null | undefined): string {
  return isTokenCount(value) ? formatTokens(value) : '—';
}

/** Compact read/write pair for a table cell; each side keeps its own unknown state. */
export function formatCachePair(totals: CacheTokenCounts): string {
  const read = formatCacheTokens(totals.cacheReadTokens);
  const write = formatCacheTokens(totals.cacheWriteTokens);
  return `${read} / ${write}`;
}

/**
 * Cache hit rate over reported prompt tokens:
 * cache read / (input + cache read + cache write).
 *
 * Null when the denominator is unknown, when there is no cache activity, or
 * when the values are not finite. A stored zero is a reported zero; absent
 * provider cache fields cannot currently be distinguished from zero, so a
 * group with no cache activity must not claim 0%.
 */
export function cacheHitRate(totals: CacheRateCounts): number | null {
  const { inputTokens, cacheReadTokens, cacheWriteTokens } = totals;
  if (
    !isTokenCount(inputTokens) ||
    !isTokenCount(cacheReadTokens) ||
    !isTokenCount(cacheWriteTokens)
  ) {
    return null;
  }
  const cacheTokens = cacheReadTokens + cacheWriteTokens;
  if (cacheTokens <= 0) return null;
  const denominator = inputTokens + cacheTokens;
  if (denominator <= 0) return null;
  return cacheReadTokens / denominator;
}

/** Never render an unknown cache rate as 0%. */
export function formatCacheHitRate(totals: CacheRateCounts): string {
  const rate = cacheHitRate(totals);
  return rate === null ? '—' : percent.format(rate);
}

export function formatUsd(value: number): string {
  return value === 0 ? '$0' : `$${value.toFixed(value < 1 ? 4 : 2)}`;
}

/** Coarse, readable cycle time; `—` means the segment has no recorded time. */
export function formatDuration(ms: number): string {
  if (ms <= 0) return '—';
  if (ms < 1000) return '<1s';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Show how much of an effective cost came from the harness and how much from prices. */
export function costBreakdown(totals: UsageTotals): string {
  const parts: string[] = [];
  if (totals.costUsd !== null) parts.push(`reported ${formatUsd(totals.costUsd)}`);
  if (totals.estimatedCostUsd !== null) {
    parts.push(`estimated ${formatUsd(totals.estimatedCostUsd)}`);
  }
  return parts.join(' · ');
}

/**
 * Never turn an unknown price into zero. A mixed total is a lower bound; a
 * total that includes estimates is approximate; reported-only cost is exact.
 */
export function formatCost(totals: UsageTotals): string {
  if (totals.totalCostUsd === null) return totals.turns === 0 ? '—' : 'unknown';
  const value = formatUsd(totals.totalCostUsd);
  if (totals.unpricedTurns > 0) {
    return `≥ ${value} · ${totals.unpricedTurns} unpriced`;
  }
  return totals.estimatedCostTurns > 0 ? `≈ ${value}` : value;
}
