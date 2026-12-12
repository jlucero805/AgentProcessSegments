import { Button } from './ui';

/** Deleted-cell empty state shared by the Usage and Scorecards pages. */
export function DeletedCellState({
  hint,
  onShowAllCells,
  testId,
}: {
  /** Sentence under the shared title, e.g. why the cell is gone and what to do. */
  hint: string;
  onShowAllCells: () => void;
  /** Optional test id, currently `usage-missing-cell`. */
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className="flex h-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-zinc-800 p-8 text-center"
    >
      <p className="text-sm text-zinc-400">This cell no longer exists</p>
      <p className="text-xs text-zinc-600">{hint}</p>
      <Button variant="secondary" size="sm" onClick={onShowAllCells}>
        Show all cells
      </Button>
    </div>
  );
}
