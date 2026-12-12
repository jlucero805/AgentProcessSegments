import { Button } from './ui';

/**
 * The empty state both Usage and Scorecards show when a `?cell=` scope no
 * longer resolves. Keeping the copy and classes here stops the two pages from
 * drifting apart.
 */
export function DeletedCellState({
  onShowAllCells,
  testId,
}: {
  onShowAllCells: () => void;
  /** Optional hook for page tests, e.g. `usage-missing-cell`. */
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className="flex h-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-zinc-800 p-8 text-center"
    >
      <p className="text-sm text-zinc-400">This cell no longer exists</p>
      <p className="text-xs text-zinc-600">
        It was deleted. Show all cells to browse the remaining cells.
      </p>
      <Button variant="secondary" size="sm" onClick={onShowAllCells}>
        Show all cells
      </Button>
    </div>
  );
}
