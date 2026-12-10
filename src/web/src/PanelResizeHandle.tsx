import type { PointerEvent as ReactPointerEvent } from 'react';
import { cn } from './ui';

export function PanelResizeHandle({
  orientation,
  label,
  onPointerDown,
  onDoubleClick,
  onKeyDown,
  className,
  testId,
}: {
  orientation: 'vertical' | 'horizontal';
  label: string;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onDoubleClick: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      title={`${label} (drag; double-click resets)`}
      tabIndex={0}
      data-testid={testId}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
      className={cn(
        'absolute z-20 touch-none bg-transparent transition-colors hover:bg-sky-500/40 focus:bg-sky-500/40 focus:outline-none',
        orientation === 'vertical'
          ? 'inset-y-0 w-1 cursor-col-resize'
          : 'inset-x-0 h-1 cursor-row-resize',
        className,
      )}
    />
  );
}
