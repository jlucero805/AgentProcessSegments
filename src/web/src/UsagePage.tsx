import { useCallback, useEffect, useRef, useState } from 'react';
import { api, describeError, isAbortError } from './api';
import { DeletedCellState } from './DeletedCellState';
import {
  costBreakdown,
  formatCacheHitRate,
  formatCachePair,
  formatCacheTokens,
  formatCost,
  formatDuration,
  formatTokens,
  formatUsd,
} from './usageFormat';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  SectionTitle,
  Select,
  Spinner,
} from './ui';
import type {
  BudgetStatus,
  CellDetail,
  ProcessConfig,
  SegmentId,
  UsageBucket,
  UsageCellSegmentGroup,
  UsageCoverage,
  UsageGroup,
  UsageResponse,
  UsageSegment,
  UsageTotals,
} from './types';
import { SpendOverrideControl, overrideExpiryLabel } from './SpendOverrideControl';
import type { BudgetFeed } from './useBudgets';
import type { CellsFeed } from './useCells';
import { SEGMENT_IDS, SEGMENT_LABELS, USAGE_BUCKET_MS } from './types';

type RangeKey = '24h' | '7d' | '30d' | 'all';

const RANGES: Array<{ key: RangeKey; label: string; ms: number | null }> = [
  { key: '24h', label: '24h', ms: 24 * 60 * 60 * 1000 },
  { key: '7d', label: '7d', ms: 7 * 24 * 60 * 60 * 1000 },
  { key: '30d', label: '30d', ms: 30 * 24 * 60 * 60 * 1000 },
  { key: 'all', label: 'All time', ms: null },
];

function bucketLabel(timestamp: number, bucket: UsageBucket): string {
  const date = new Date(timestamp);
  return bucket === 'hour'
    ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function rangeQuery(range: RangeKey): {
  from?: number;
  to?: number;
  bucket?: UsageBucket;
} {
  const option = RANGES.find((item) => item.key === range);
  if (!option?.ms) return { bucket: 'day' };
  const to = Date.now();
  return {
    from: to - option.ms,
    to,
    bucket: range === '24h' ? 'hour' : 'day',
  };
}

/** The bucket the series is already in, inferred from its spacing. */
function seriesBucket(series: UsageResponse['series']): UsageBucket {
  const step =
    series.length > 1 ? (series[1]?.bucketStart ?? 0) - (series[0]?.bucketStart ?? 0) : 0;
  return step > 0 && step < USAGE_BUCKET_MS.day ? 'hour' : 'day';
}

function segmentLabel(
  cell: CellDetail | null,
  globalProcess: ProcessConfig | null,
  id: SegmentId,
): string {
  const process = cell?.process ?? globalProcess;
  return process?.segments.find((segment) => segment.id === id)?.label ?? SEGMENT_LABELS[id];
}

function segmentScopeLabel(
  cell: CellDetail | null,
  globalProcess: ProcessConfig | null,
  segment: UsageSegment,
): string {
  return segment === 'unattributed' ? 'Unattributed' : segmentLabel(cell, globalProcess, segment);
}

/** The raw query key `''` is the server's unknown-model bucket. */
function modelScopeLabel(model: string): string {
  return model === '' ? 'Unknown model' : model;
}

/**
 * The server keeps canonical labels so the query contract never depends on a
 * cell's editable process. Resolve the displayed label from the row's own cell:
 * its policy, then the global template, then the canonical fallback.
 */
function cellSegmentLabel(
  row: UsageCellSegmentGroup,
  cells: CellDetail[],
  globalProcess: ProcessConfig | null,
): string {
  if (row.segment === null) return row.label;
  const cell = cells.find((item) => item.id === row.cellId) ?? null;
  return segmentLabel(cell, globalProcess, row.segment);
}

const TOKEN_PARTS = [
  { key: 'inputTokens', label: 'Input', className: 'bg-emerald-600/70' },
  { key: 'outputTokens', label: 'Output', className: 'bg-sky-600/70' },
  { key: 'cacheReadTokens', label: 'Cache read tokens', className: 'bg-violet-600/70' },
  { key: 'cacheWriteTokens', label: 'Cache write tokens', className: 'bg-amber-600/70' },
  { key: 'reasoningTokens', label: 'Reasoning', className: 'bg-rose-600/70' },
] as const;

/**
 * Explain how much history is raw versus daily, how far back raw rows are
 * kept, how cycle time follows that window, and when the retention job last
 * ran. The coverage rides on the usage payload so a config outage cannot hide
 * the retention window.
 */
function coverageNote({ rolledThrough, retentionDays, lastPrune }: UsageCoverage): string {
  let base: string;
  if (rolledThrough !== null) {
    const day = new Date(rolledThrough).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    });
    base =
      retentionDays === 0
        ? `Daily totals preserve history before ${day}; raw turns are kept from ${day} onward. All raw turns are kept indefinitely.`
        : `Daily totals preserve history before ${day}; raw turns are kept from ${day} onward. Raw retention is ${retentionDays} days.`;
  } else {
    base =
      retentionDays === 0
        ? 'Usage history is kept indefinitely.'
        : `Raw usage is kept for ${retentionDays} days; older turns are pruned. All-time totals cover the retained window.`;
  }
  const cycle =
    retentionDays === 0
      ? ' Segment cycle time is kept indefinitely.'
      : ` Segment cycle time is kept for ${retentionDays} days and is not rolled up.`;

  // Nothing is pruned when retention is disabled, and there is no evidence to
  // report before the first pass completes.
  if (retentionDays === 0 || lastPrune === null) return `${base}${cycle}`;
  const when = new Date(lastPrune.ranAt).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  });
  const rows = count.format(lastPrune.deletedRows);
  return `${base}${cycle} Retention last ran ${when} UTC and pruned ${rows} ${
    lastPrune.deletedRows === 1 ? 'raw usage row' : 'raw usage rows'
  }.`;
}

const count = new Intl.NumberFormat('en-US');
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function moneyLabel(value: number): string {
  return money.format(value);
}

function budgetTone(status: BudgetStatus): 'neutral' | 'green' | 'amber' | 'red' {
  if (status.state === 'exceeded') return 'red';
  if (status.state === 'warning') return 'amber';
  if (status.state === 'unknown') return 'neutral';
  return 'green';
}

function BudgetSummary({ feed }: { feed: BudgetFeed }) {
  const { budgets, error, loading, refresh, acknowledge: onAck } = feed;
  const retry = (
    <Button size="sm" variant="secondary" onClick={() => void refresh()} disabled={loading}>
      {loading ? 'Retrying…' : 'Retry'}
    </Button>
  );

  if (!budgets) {
    if (!error) return null;
    return (
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <SectionTitle>Monthly budgets</SectionTitle>
            <p className="mt-1 text-[11px] text-zinc-600">Current UTC month</p>
          </div>
          {retry}
        </div>
        <div
          role="alert"
          className="space-y-1 rounded-lg border border-red-900/60 bg-red-950/30 px-3 py-2 text-xs text-red-200"
        >
          <p className="font-medium">Couldn&apos;t load budgets.</p>
          <p className="break-words text-[11px] text-red-300/80">{error}</p>
        </div>
        <p className="text-[11px] text-zinc-600">
          Usage above is unaffected. Retry to load budget status.
        </p>
      </Card>
    );
  }

  const month = new Date(budgets.periodStart).toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return (
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <SectionTitle>Monthly budgets</SectionTitle>
          <p className="mt-1 text-[11px] text-zinc-600">
            {month} (UTC) · alerts use reported cost; pause-on-exceeded caps also count
            estimates, and strict caps pause while any turn is unpriced.
          </p>
        </div>
        <span className="text-xs text-zinc-500">warning at {budgets.alertAtPercent}%</span>
      </div>

      {error ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-900/60 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200"
        >
          <span>Couldn&apos;t refresh budgets; showing the last successful update.</span>
          {retry}
        </div>
      ) : null}

      {budgets.statuses.length === 0 ? (
        <p className="text-xs text-zinc-500">
          No budgets configured. Set an overall budget in Config or edit a cell.
        </p>
      ) : (
        <div className="space-y-2">
          {budgets.statuses.map((status) => (
            <div
              key={`${status.scope}:${status.cellId ?? ''}`}
              className="space-y-1.5 rounded-lg border border-zinc-800 px-3 py-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-xs text-zinc-300">{status.label}</span>
                <div className="flex items-center gap-2">
                  {status.paused ? (
                    <Badge tone={status.overrideId ? 'amber' : 'red'}>
                      {status.overrideId ? 'snoozed' : 'paused'}
                    </Badge>
                  ) : null}
                  <Badge tone={budgetTone(status)}>{status.state}</Badge>
                </div>
              </div>
              {status.state === 'unknown' ? (
                <p className="text-[11px] text-zinc-500">
                  Spend unknown
                  {status.unknownCostTurns > 0
                    ? ` · ${status.unknownCostTurns} unpriced turn${status.unknownCostTurns === 1 ? '' : 's'}`
                    : ''}
                </p>
              ) : (
                <>
                  <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className={
                        status.state === 'exceeded'
                          ? 'h-full rounded-full bg-red-500'
                          : status.state === 'warning'
                            ? 'h-full rounded-full bg-amber-400'
                            : 'h-full rounded-full bg-emerald-500'
                      }
                      style={{
                        width: `${Math.min(100, Math.max(0, status.percentUsed))}%`,
                      }}
                    />
                  </div>
                  <p className="text-[11px] text-zinc-500">
                    {status.spendIsLowerBound ? 'At least ' : ''}
                    {moneyLabel(status.spendUsd)} of {moneyLabel(status.budgetUsd)} ·{' '}
                    {status.percentUsed.toFixed(0)}% used · {moneyLabel(status.remainingUsd)}{' '}
                    remaining
                  </p>
                </>
              )}
              {status.paused ? (
                <p
                  className={
                    status.overrideId ? 'text-[11px] text-amber-300' : 'text-[11px] text-red-300'
                  }
                >
                  {status.pauseReason === 'unknown_cost' ? (
                    status.overrideId ? (
                      <>
                        Cost is unknown: {status.unpricedTurns} unpriced turn
                        {status.unpricedTurns === 1 ? '' : 's'}, so cost cannot be verified;
                        an override is admitting new work until{' '}
                        {overrideExpiryLabel(status.overrideExpiresAt ?? status.periodEnd)}.
                      </>
                    ) : (
                      <>
                        Paused: {status.unpricedTurns} unpriced turn
                        {status.unpricedTurns === 1 ? '' : 's'}, so cost cannot be verified.
                        New work is refused and in-flight turns were stopped. Add a matching
                        price, clear the budget, or turn off strict pause.
                      </>
                    )
                  ) : status.overrideId ? (
                    <>
                      Cap reached; an override is admitting new work until{' '}
                      {overrideExpiryLabel(status.overrideExpiresAt ?? status.periodEnd)} at{' '}
                      {moneyLabel(status.capSpendUsd)} cap spend
                      {status.capSpendIsLowerBound ? ' (lower bound)' : ''}.
                    </>
                  ) : (
                    <>
                      Paused: new work is refused and in-flight turns were stopped at{' '}
                      {moneyLabel(status.capSpendUsd)} cap spend
                      {status.capSpendIsLowerBound ? ' (lower bound)' : ''}.
                    </>
                  )}
                </p>
              ) : null}
              {status.paused ? (
                <SpendOverrideControl
                  label={
                    status.scope === 'overall'
                      ? 'overall spend'
                      : `${status.cellName ?? 'cell'} spend`
                  }
                  paused
                  overrideId={status.overrideId}
                  overrideExpiresAt={status.overrideExpiresAt}
                  periodEnd={status.periodEnd}
                  onSnooze={(minutes) =>
                    feed.snooze({
                      scope: status.scope,
                      ...(status.cellId === null ? {} : { cellId: status.cellId }),
                      minutes,
                    })
                  }
                  onRevoke={feed.revokeOverride}
                />
              ) : null}
            </div>
          ))}
        </div>
      )}

      {budgets.alerts.length > 0 ? (
        <div className="space-y-1 border-t border-zinc-800 pt-2">
          {budgets.alerts.map((alert) => (
            <div key={alert.id} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-amber-300">
                {alert.scope === 'overall' ? 'Overall' : alert.cellName ?? 'Cell'} budget{' '}
                {alert.threshold} ({moneyLabel(alert.spendUsd)} of{' '}
                {moneyLabel(alert.budgetUsd)})
              </span>
              <button
                type="button"
                className="text-zinc-500 hover:text-zinc-200"
                aria-label={`Dismiss budget alert for ${alert.scope === 'overall' ? 'overall spend' : alert.cellName ?? 'cell'}`}
                onClick={() => onAck(alert)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </Card>
  );
}

interface RowControl {
  canAct: (row: UsageGroup) => boolean;
  label: (row: UsageGroup) => string;
  onSelect: (row: UsageGroup) => void;
}

function BreakdownTable({
  title,
  rows,
  empty,
  showCell = false,
  rowControl,
}: {
  title: string;
  rows: UsageGroup[];
  empty: string;
  showCell?: boolean;
  rowControl?: RowControl;
}) {
  return (
    <Card className="space-y-3 p-4">
      <SectionTitle>{title}</SectionTitle>
      {rows.length === 0 ? (
        <p className="text-xs text-zinc-600">{empty}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[36rem] text-left text-xs">
            <thead className="text-[10px] uppercase tracking-wide text-zinc-600">
              <tr>
                <th className="pb-2 font-medium">Name</th>
                {showCell ? <th className="pb-2 font-medium">Cell</th> : null}
                <th className="pb-2 text-right font-medium">Cost</th>
                <th className="pb-2 text-right font-medium">Tokens</th>
                <th
                  className="pb-2 text-right font-medium"
                  title="Provider-reported cache read / cache write tokens; — when no turn reported that field"
                >
                  Cache R/W
                </th>
                <th
                  className="pb-2 text-right font-medium"
                  title="cache read ÷ (input + cache read + cache write)"
                >
                  Hit rate
                </th>
                <th className="pb-2 text-right font-medium">Turns</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-900">
              {rows.map((row) => {
                const control = rowControl?.canAct(row) ? rowControl : null;
                const controlLabel = control ? control.label(row) : null;
                return (
                  <tr
                    key={row.key || row.label}
                    {...(control && controlLabel
                      ? {
                          onClick: () => control.onSelect(row),
                          title: controlLabel,
                          className: 'cursor-pointer hover:bg-zinc-900/40',
                        }
                      : {})}
                  >
                    <td className="max-w-[18rem] truncate py-2 pr-3 text-zinc-300" title={row.label}>
                      {control && controlLabel ? (
                        <button
                          type="button"
                          aria-label={controlLabel}
                          title={controlLabel}
                          className="block max-w-full truncate text-left hover:underline"
                          onClick={(event) => {
                            event.stopPropagation();
                            control.onSelect(row);
                          }}
                        >
                          {row.label}
                        </button>
                      ) : (
                        row.label
                      )}
                    </td>
                    {showCell ? (
                      <td
                        className="max-w-[12rem] truncate py-2 pr-3 text-zinc-500"
                        title={row.cellLabel ?? 'Unassigned'}
                      >
                        {row.cellLabel ?? '—'}
                      </td>
                    ) : null}
                    <td className="py-2 text-right text-zinc-400">{formatCost(row)}</td>
                    <td className="py-2 text-right text-zinc-400">
                      {formatTokens(row.totalTokens)}
                    </td>
                    <td className="py-2 text-right text-zinc-400">{formatCachePair(row)}</td>
                    <td className="py-2 text-right text-zinc-400">
                      {formatCacheHitRate(row)}
                    </td>
                    <td className="py-2 text-right text-zinc-500">{row.turns}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function CellSegmentTable({
  rows,
  cells,
  globalProcess,
  canScope,
  onScope,
}: {
  rows: UsageCellSegmentGroup[];
  cells: CellDetail[];
  globalProcess: ProcessConfig | null;
  canScope: (row: UsageCellSegmentGroup) => boolean;
  onScope: (row: UsageCellSegmentGroup) => void;
}) {
  return (
    <Card className="space-y-3 p-4">
      <div>
        <SectionTitle>By cell and process segment</SectionTitle>
        <p className="mt-1 text-[11px] text-zinc-600">
          Cycle time covers every visit to a segment. Wall time includes waiting;
          active time is only while an agent turn ran. Unattributed spend sits
          outside the request pipeline.
        </p>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-zinc-600">No segment activity in this range.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[52rem] text-left text-xs">
            <thead className="text-[10px] uppercase tracking-wide text-zinc-600">
              <tr>
                <th className="pb-2 font-medium">Cell</th>
                <th className="pb-2 font-medium">Segment</th>
                <th className="pb-2 text-right font-medium">Cost</th>
                <th className="pb-2 text-right font-medium">Tokens</th>
                <th
                  className="pb-2 text-right font-medium"
                  title="Provider-reported cache read / cache write tokens; — when no turn reported that field"
                >
                  Cache R/W
                </th>
                <th
                  className="pb-2 text-right font-medium"
                  title="cache read ÷ (input + cache read + cache write)"
                >
                  Hit rate
                </th>
                <th className="pb-2 text-right font-medium">Turns</th>
                <th className="pb-2 text-right font-medium">Wall time</th>
                <th className="pb-2 text-right font-medium">Active time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-900">
              {rows.map((row) => {
                const scopeable = canScope(row);
                const label = cellSegmentLabel(row, cells, globalProcess);
                const scopeLabel = `Scope usage to ${row.cellLabel} · ${label}`;
                return (
                  <tr
                    key={row.key}
                    {...(scopeable
                      ? {
                          onClick: () => onScope(row),
                          title: scopeLabel,
                          className: 'cursor-pointer hover:bg-zinc-900/40',
                        }
                      : {})}
                  >
                    <td
                      className="max-w-[12rem] truncate py-2 pr-3 text-zinc-500"
                      title={row.cellLabel}
                    >
                      {row.cellLabel}
                    </td>
                    <td className="py-2 pr-3 text-zinc-300">
                      {scopeable ? (
                        <button
                          type="button"
                          aria-label={scopeLabel}
                          title={scopeLabel}
                          className="block max-w-full truncate text-left hover:underline"
                          onClick={(event) => {
                            event.stopPropagation();
                            onScope(row);
                          }}
                        >
                          {label}
                        </button>
                      ) : (
                        label
                      )}
                    </td>
                    <td className="py-2 text-right text-zinc-400">{formatCost(row)}</td>
                    <td className="py-2 text-right text-zinc-400">
                      {formatTokens(row.totalTokens)}
                    </td>
                    <td className="py-2 text-right text-zinc-400">{formatCachePair(row)}</td>
                    <td className="py-2 text-right text-zinc-400">
                      {formatCacheHitRate(row)}
                    </td>
                    <td className="py-2 text-right text-zinc-500">{row.turns}</td>
                    <td className="py-2 text-right text-zinc-400">
                      {formatDuration(row.wallMs)}
                    </td>
                    <td className="py-2 text-right text-zinc-400">
                      {formatDuration(row.activeMs)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function CostChart({ data }: { data: UsageResponse }) {
  const chartBucket = seriesBucket(data.series);
  const max = Math.max(0, ...data.series.map((row) => row.totalCostUsd ?? 0));
  const totals = data.series.reduce(
    (sum, row) => ({
      turns: sum.turns + row.turns,
      unpriced: sum.unpriced + row.unpricedTurns,
    }),
    { turns: 0, unpriced: 0 },
  );

  return (
    <Card className="space-y-3 p-4" testId="cost-chart">
      <div className="flex items-start justify-between gap-3">
        <div>
          <SectionTitle>Cost over time</SectionTitle>
          <p className="mt-1 text-[11px] text-zinc-600">
            Reported by the harness plus effective-dated estimates. Unpriced turns are
            marked, never drawn as zero.
          </p>
        </div>
        <div className="text-right">
          <span className="text-xs text-zinc-500">{formatCost(data.totals)}</span>
          <div className="mt-1 flex items-center justify-end gap-2 text-[10px] text-zinc-600">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-emerald-600/70" /> reported
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-sky-600/70" /> estimated
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-amber-600/70" /> unpriced
            </span>
          </div>
        </div>
      </div>
      {data.series.length === 0 || (max === 0 && totals.turns === 0) ? (
        <div className="flex h-40 items-center justify-center rounded-lg border border-dashed border-zinc-800 text-xs text-zinc-600">
          No turns in this range.
        </div>
      ) : (
        <>
          <div className="flex h-40 items-end gap-1 border-b border-zinc-800 pb-1">
            {data.series.map((row) => {
              const reported = row.costUsd ?? 0;
              const estimated = row.estimatedCostUsd ?? 0;
              const effective = reported + estimated;
              const height = max > 0 ? (effective / max) * 100 : 0;
              const reportedShare = effective > 0 ? (reported / effective) * 100 : 0;
              const estimatedShare = effective > 0 ? (estimated / effective) * 100 : 0;
              const unpriced = row.unpricedTurns > 0;
              const title = `${bucketLabel(row.bucketStart, chartBucket)}: ${
                row.totalCostUsd === null ? 'cost unknown' : formatUsd(row.totalCostUsd)
              } · ${formatUsd(reported)} reported · ${formatUsd(estimated)} estimated · ${
                row.unpricedTurns
              } unpriced · ${formatTokens(row.totalTokens)} tokens · ${row.turns} turns`;
              return (
                <div
                  key={row.bucketStart}
                  className="group relative flex h-full min-w-[2px] flex-1 flex-col justify-end"
                  data-testid="usage-bar"
                  title={title}
                  role="img"
                  aria-label={title}
                >
                  {effective === 0 ? (
                    <div
                      className={
                        unpriced
                          ? 'h-1 w-full rounded-t-sm bg-amber-700/60'
                          : 'h-1 w-full rounded-t-sm bg-zinc-700'
                      }
                    />
                  ) : (
                    <div
                      className={`flex w-full flex-col justify-end overflow-hidden rounded-t-sm ${
                        unpriced ? 'border-t-2 border-amber-500/70' : ''
                      }`}
                      style={{ height: `${Math.max(height, 2)}%` }}
                    >
                      <div
                        className="w-full bg-sky-600/70 group-hover:bg-sky-500"
                        style={{ height: `${estimatedShare}%` }}
                      />
                      <div
                        className="w-full bg-emerald-600/70 group-hover:bg-emerald-500"
                        style={{ height: `${reportedShare}%` }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex justify-between text-[10px] text-zinc-600">
            <span>{bucketLabel(data.series[0]?.bucketStart ?? 0, chartBucket)}</span>
            <span>
              {totals.unpriced > 0
                ? `${totals.unpriced} unpriced turn${totals.unpriced === 1 ? '' : 's'}`
                : `${formatTokens(data.totals.totalTokens)} tokens`}
            </span>
            <span>
              {bucketLabel(
                data.series[data.series.length - 1]?.bucketStart ?? 0,
                chartBucket,
              )}
            </span>
          </div>
        </>
      )}
    </Card>
  );
}

function TokensChart({ data }: { data: UsageResponse }) {
  const chartBucket = seriesBucket(data.series);
  const max = Math.max(0, ...data.series.map((row) => row.totalTokens));
  const turns = data.series.reduce((sum, row) => sum + row.turns, 0);

  return (
    <Card className="space-y-3 p-4" testId="tokens-chart">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <SectionTitle>Tokens over time</SectionTitle>
          <p className="mt-1 text-[11px] text-zinc-600">
            Input, output, cache, and reasoning tokens reported by the harness. An
            unreported cache field is marked in the tooltip, never drawn as a real zero.
          </p>
        </div>
        <div className="text-right">
          <span className="text-xs text-zinc-500">
            {formatTokens(data.totals.totalTokens)} tokens
          </span>
          <div className="mt-1 flex max-w-xs flex-wrap items-center justify-end gap-2 text-[10px] text-zinc-600">
            {TOKEN_PARTS.map((part) => (
              <span key={part.key} className="inline-flex items-center gap-1">
                <span className={`h-2 w-2 rounded-sm ${part.className}`} /> {part.label}
              </span>
            ))}
          </div>
        </div>
      </div>
      {data.series.length === 0 || (max === 0 && turns === 0) ? (
        <div className="flex h-40 items-center justify-center rounded-lg border border-dashed border-zinc-800 text-xs text-zinc-600">
          No turns in this range.
        </div>
      ) : (
        <>
          <div className="flex h-40 items-end gap-1 border-b border-zinc-800 pb-1">
            {data.series.map((row) => {
              const total = row.totalTokens;
              const height = max > 0 ? (total / max) * 100 : 0;
              const cacheRead = formatCacheTokens(
                row.cacheReadTokens,
                row.cacheReadReportedTurns,
              );
              const cacheWrite = formatCacheTokens(
                row.cacheWriteTokens,
                row.cacheWriteReportedTurns,
              );
              const title = `${bucketLabel(row.bucketStart, chartBucket)}: ${formatTokens(
                total,
              )} tokens · ${formatTokens(row.inputTokens)} input · ${formatTokens(
                row.outputTokens,
              )} output · ${cacheRead} cache read · ${cacheWrite} cache write · ${formatTokens(
                row.reasoningTokens,
              )} reasoning · ${row.turns} turns`;
              return (
                <div
                  key={row.bucketStart}
                  className="group relative flex h-full min-w-[2px] flex-1 flex-col justify-end"
                  data-testid="usage-bar"
                  title={title}
                  role="img"
                  aria-label={title}
                >
                  {total === 0 ? (
                    <div className="h-1 w-full rounded-t-sm bg-zinc-700" />
                  ) : (
                    <div
                      className="flex w-full flex-col justify-end overflow-hidden rounded-t-sm"
                      style={{ height: `${Math.max(height, 2)}%` }}
                    >
                      {TOKEN_PARTS.map((part) => {
                        const share = total > 0 ? (row[part.key] / total) * 100 : 0;
                        return (
                          <div
                            key={part.key}
                            className={`w-full ${part.className} group-hover:brightness-110`}
                            style={{ height: `${share}%` }}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex justify-between text-[10px] text-zinc-600">
            <span>{bucketLabel(data.series[0]?.bucketStart ?? 0, chartBucket)}</span>
            <span>
              {turns} turn{turns === 1 ? '' : 's'}
            </span>
            <span>
              {bucketLabel(
                data.series[data.series.length - 1]?.bucketStart ?? 0,
                chartBucket,
              )}
            </span>
          </div>
        </>
      )}
    </Card>
  );
}

function Summary({ totals }: { totals: UsageTotals }) {
  const breakdown = costBreakdown(totals);
  const hitRate = formatCacheHitRate(totals);
  const cacheRead = formatCacheTokens(totals.cacheReadTokens, totals.cacheReadReportedTurns);
  const cacheWrite = formatCacheTokens(totals.cacheWriteTokens, totals.cacheWriteReportedTurns);
  const cacheTitle =
    hitRate === '—'
      ? 'No cache read reports or denominator in this range'
      : `${formatCacheTokens(totals.cacheReadTokens)} ÷ (${formatCacheTokens(
          totals.inputTokens,
        )} + ${formatCacheTokens(totals.cacheReadTokens)} + ${formatCacheTokens(
          totals.cacheWriteTokens,
        )}) = ${hitRate}`;
  const cards: Array<{ label: string; value: string; hint: string; title?: string }> = [
    {
      label: 'Effective cost',
      value: formatCost(totals),
      hint:
        breakdown ||
        (totals.turns === 0 ? 'no turns in range' : 'no reported or estimated cost'),
    },
    { label: 'Total tokens', value: formatTokens(totals.totalTokens), hint: 'input + output + cache + reasoning' },
    { label: 'Turns', value: String(totals.turns), hint: 'completed agent turns' },
    {
      label: 'Unpriced turns',
      value: String(totals.unpricedTurns),
      hint: 'reported and estimate both missing',
    },
    {
      label: 'Cache read',
      value: cacheRead,
      hint: 'provider-reported cache reads',
      title: cacheRead === '—' ? 'No turn in this range reported cache reads' : undefined,
    },
    {
      label: 'Cache write',
      value: cacheWrite,
      hint: 'provider-reported cache writes',
      title: cacheWrite === '—' ? 'No turn in this range reported cache writes' : undefined,
    },
    {
      label: 'Cache hit rate',
      value: hitRate,
      hint: 'cache read ÷ (input + cache read + cache write); — when no cache read reports or denominator',
      title: cacheTitle,
    },
  ];
  return (
    <div
      data-testid="usage-summary"
      className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
    >
      {cards.map((card) => (
        <Card key={card.label} className="space-y-1 p-3">
          <p className="text-[10px] uppercase tracking-wide text-zinc-600">{card.label}</p>
          <p
            className="truncate text-lg font-semibold text-zinc-100"
            title={card.title ?? card.value}
          >
            {card.value}
          </p>
          <p className="text-[10px] text-zinc-600">{card.hint}</p>
        </Card>
      ))}
    </div>
  );
}

export function UsagePage({
  onError,
  budgetFeed,
  cellsFeed,
  cellId,
  onSelectCell,
  segment,
  onSelectSegment,
  model,
  onSelectModel,
  onSelectRequest,
  refreshToken,
}: {
  onError: (message: string) => void;
  budgetFeed: BudgetFeed;
  cellsFeed: CellsFeed;
  cellId: string | null;
  onSelectCell: (cellId: string | null) => void;
  segment: UsageSegment | null;
  onSelectSegment: (segment: UsageSegment | null) => void;
  model: string | null;
  onSelectModel: (model: string | null) => void;
  onSelectRequest: (requestId: string) => void;
  refreshToken: number;
}) {
  const [range, setRange] = useState<RangeKey>('30d');
  const [data, setData] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [globalProcess, setGlobalProcess] = useState<ProcessConfig | null>(null);
  // Every load supersedes the one before it, so the newest scope's response wins.
  const loadGeneration = useRef(0);
  const activeLoad = useRef<AbortController | null>(null);

  const selectedCell = cellId ? cellsFeed.cells.find((cell) => cell.id === cellId) ?? null : null;
  // A blank id is malformed caller input, not a cell scope. App normalizes
  // `?cell=` at the route boundary; this page should behave the same if passed one.
  const hasCellScope = cellId !== null && cellId !== '';
  // A restored `?cell=` must stay selected before the shared list arrives, or the
  // select falls back to "All cells" while the scope line already says otherwise.
  const scopedCellMissing = hasCellScope && selectedCell === null;
  // Only a loaded list can prove the scope was deleted; before that the id may
  // simply be waiting for the shared feed.
  const missingCell = hasCellScope && cellsFeed.loaded && selectedCell === null;
  // Hold a scoped load until the shared list confirms the id, so a restored
  // `?cell=` cannot query a deleted cell. If that first list load failed, fall
  // back to the best-effort fetch instead of blocking the page on a spinner.
  const cellsPending = hasCellScope && !cellsFeed.loaded && cellsFeed.error === null;
  const inheritsProcess = selectedCell !== null && selectedCell.process === null;
  // The all-cells table can show inherited cells too, so load the global
  // template as soon as any known cell needs it, not only when one is focused.
  const needsGlobalProcess =
    inheritsProcess || cellsFeed.cells.some((cell) => cell.process === null);

  useEffect(() => {
    if (!needsGlobalProcess || globalProcess !== null) return;
    let cancelled = false;
    api
      .getProcess()
      .then((process) => {
        if (cancelled) return;
        setGlobalProcess({ version: process.version, segments: process.segments });
      })
      .catch(() => {
        // Labels are presentation metadata. Keep the last known global labels,
        // or the canonical fallback, without failing the usage view.
      });
    return () => {
      cancelled = true;
    };
  }, [globalProcess, needsGlobalProcess]);

  const canScopeCell = (id: string) =>
    id !== '' && cellsFeed.cells.some((cell) => cell.id === id);

  const scopeToCell = (id: string) => {
    // A cell click means "focus this cell"; the parent clears the segment so
    // clicking the focused cell also widens back to all segments.
    if (id === cellId && segment === null) return;
    onSelectCell(id);
  };

  const scopeToCellSegment = (id: string, next: UsageSegment) => {
    if (id === cellId && next === segment) return;
    if (id !== cellId) onSelectCell(id);
    onSelectSegment(next);
  };

  const scopeToModel = (next: string | null) => {
    if (next === model) return;
    setLoading(true);
    onSelectModel(next);
  };

  const load = useCallback(async () => {
    // Bump before the guard: a scope that becomes deferred or deleted must also
    // invalidate a request that is still in flight.
    const generation = ++loadGeneration.current;
    activeLoad.current?.abort();
    activeLoad.current = null;
    // A deleted scope has no usage to report; the body renders its own state.
    // A still-pending shared list might prove that next, so wait for it rather
    // than querying an id that may already be gone.
    if (cellsPending || missingCell) return;
    const controller = new AbortController();
    activeLoad.current = controller;
    try {
      const query = rangeQuery(range);
      const result = await api.getUsage(
        {
          ...query,
          ...(cellId ? { cellId } : {}),
          ...(cellId && segment ? { segment } : {}),
          ...(model !== null ? { model } : {}),
        },
        controller.signal,
      );
      if (generation !== loadGeneration.current) return;
      setData(result);
    } catch (error) {
      if (generation !== loadGeneration.current) return;
      if (controller.signal.aborted || isAbortError(error)) return;
      onError(describeError(error));
    } finally {
      if (activeLoad.current === controller) activeLoad.current = null;
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [cellId, cellsPending, missingCell, model, onError, range, segment]);

  // `refreshToken` is a deliberate reload trigger from the shell: a drawer
  // close must refetch the current range and scope without remounting the page.
  useEffect(() => {
    void (async () => {
      await load();
    })();
    return () => {
      loadGeneration.current += 1;
      activeLoad.current?.abort();
      activeLoad.current = null;
    };
  }, [load, refreshToken]);

  return (
    <div
      data-testid="usage-page"
      className="mx-auto h-full w-full max-w-5xl space-y-4 overflow-y-auto p-4 md:p-6"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-zinc-100">Usage</h1>
          <p className="mt-1 text-sm text-zinc-500">
            Token and cost spend across requests, cells, and every agent session. Reported
            cost comes from the harness; an unreported turn uses an effective-dated model
            price when one exists. Anything still unpriced stays unknown, never zero. Prices
            are managed in <span className="text-zinc-300">Config</span>.
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <p className="text-xs text-zinc-400" data-testid="usage-scope">
              {missingCell
                ? `Unknown cell (${cellId}).`
                : `Showing ${cellId ? selectedCell?.name ?? 'focused cell' : 'all cells'}` +
                  (segment
                    ? ` · ${segmentScopeLabel(selectedCell, globalProcess, segment)}`
                    : '') +
                  (model !== null ? ` · model ${modelScopeLabel(model)}` : '') +
                  '.'}
            </p>
            {model !== null ? (
              <Button size="sm" variant="secondary" onClick={() => scopeToModel(null)}>
                Clear model filter
              </Button>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            data-testid="usage-range"
            className="flex rounded-lg border border-zinc-800 p-0.5"
          >
            {RANGES.map((option) => (
              <button
                key={option.key}
                type="button"
                data-range={option.key}
                onClick={() => {
                  if (option.key === range) return;
                  setLoading(true);
                  setRange(option.key);
                }}
                className={
                  range === option.key
                    ? 'rounded-md bg-zinc-800 px-2 py-1 text-xs text-zinc-100'
                    : 'rounded-md px-2 py-1 text-xs text-zinc-500 hover:text-zinc-200'
                }
              >
                {option.label}
              </button>
            ))}
          </div>
          <Select
            aria-label="Filter usage by cell"
            value={cellId ?? ''}
            onChange={(event) => {
              const next = event.target.value || null;
              if (next === cellId) return;
              setLoading(true);
              onSelectCell(next);
            }}
          >
            <option value="">All cells</option>
            {scopedCellMissing ? (
              <option key={`scoped-${cellId}`} value={cellId}>
                {cellsFeed.loaded ? `Unknown cell (${cellId})` : 'Loading cell…'}
              </option>
            ) : null}
            {cellsFeed.cells.map((cell) => (
              <option key={cell.id} value={cell.id}>
                {cell.name}
              </option>
            ))}
          </Select>
          {cellId && !missingCell ? (
            <Select
              aria-label="Filter usage by process segment"
              value={segment ?? ''}
              onChange={(event) => {
                const next = event.target.value === '' ? null : (event.target.value as UsageSegment);
                if (next === segment) return;
                setLoading(true);
                onSelectSegment(next);
              }}
            >
              <option value="">All segments</option>
              {SEGMENT_IDS.map((id) => (
                <option key={id} value={id}>
                  {segmentLabel(selectedCell, globalProcess, id)}
                </option>
              ))}
              <option value="unattributed">Unattributed (outside pipeline)</option>
            </Select>
          ) : null}
        </div>
      </div>

      {missingCell ? (
        <DeletedCellState
          testId="usage-missing-cell"
          onShowAllCells={() => {
            // Match the other scope controls: show the loading body instead of
            // the stale scoped data until the all-cells response lands.
            setLoading(true);
            onSelectCell(null);
          }}
        />
      ) : loading && !data ? (
        <div className="flex h-40 items-center justify-center gap-2 text-sm text-zinc-500">
          <Spinner /> Loading usage...
        </div>
      ) : data ? (
        <>
          <Summary totals={data.totals} />
          <p className="text-[11px] text-zinc-600">{coverageNote(data.coverage)}</p>
          {segment || model !== null ? (
            <p className="text-[11px] text-zinc-600">
              Monthly budgets are tracked per cell and overall; the active Usage filters do
              not change budget status.
            </p>
          ) : null}
          <BudgetSummary feed={budgetFeed} />
          <CostChart data={data} />
          <TokensChart data={data} />
          {data.totals.turns === 0 ? (
            <EmptyState
              title="No usage in this range"
              hint="Completed agent turns appear here after the harness reports usage; unreported costs become estimates when a model price is effective."
            />
          ) : (
            <>
              <div className="grid gap-4 xl:grid-cols-2">
                <BreakdownTable
                  title="By model"
                  rows={data.byModel}
                  empty="No models reported usage."
                  rowControl={{
                    canAct: () => true,
                    label: (row) => `Scope usage to model ${row.label}`,
                    onSelect: (row) => scopeToModel(row.key),
                  }}
                />
                <BreakdownTable
                  title="By cell"
                  rows={data.byCell}
                  empty="No cells reported usage."
                  rowControl={{
                    canAct: (row) => canScopeCell(row.key),
                    label: (row) => `Scope usage to ${row.label}`,
                    onSelect: (row) => scopeToCell(row.key),
                  }}
                />
              </div>
              <BreakdownTable
                title="Top requests"
                rows={data.byRequest}
                empty="No request turns in this range."
                showCell
                rowControl={{
                  canAct: (row) => row.key !== '',
                  label: (row) => `Open request ${row.label}`,
                  onSelect: (row) => onSelectRequest(row.key),
                }}
              />
              <CellSegmentTable
                rows={data.byCellSegment}
                cells={cellsFeed.cells}
                globalProcess={globalProcess}
                canScope={(row) => canScopeCell(row.cellId)}
                onScope={(row) =>
                  scopeToCellSegment(row.cellId, row.segment ?? 'unattributed')
                }
              />
            </>
          )}
          {loading ? (
            <p className="flex items-center gap-2 text-[11px] text-zinc-600">
              <Spinner /> Refreshing...
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
