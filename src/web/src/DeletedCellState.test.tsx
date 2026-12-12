import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DeletedCellState } from './DeletedCellState';

describe('DeletedCellState', () => {
  it('renders the shared deleted-cell copy', () => {
    render(<DeletedCellState testId="deleted-cell-state" onShowAllCells={() => {}} />);

    expect(screen.getByTestId('deleted-cell-state')).toBeInTheDocument();
    expect(screen.getByText('This cell no longer exists')).toBeInTheDocument();
    expect(
      screen.getByText('It was deleted. Show all cells to browse the remaining cells.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show all cells' })).toBeInTheDocument();
  });

  it('calls onShowAllCells when Show all cells is clicked', () => {
    const onShowAllCells = vi.fn();
    render(<DeletedCellState onShowAllCells={onShowAllCells} />);

    fireEvent.click(screen.getByRole('button', { name: 'Show all cells' }));

    expect(onShowAllCells).toHaveBeenCalledTimes(1);
  });
});
