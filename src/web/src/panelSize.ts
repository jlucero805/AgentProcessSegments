import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

export type PanelAxis = 'x' | 'y';

export interface PanelSizeOptions {
  axis: PanelAxis;
  storageKey: string;
  /** Default size in pixels; a function is evaluated once on mount. */
  defaultSize: number | (() => number);
  min: number;
  /** Maximum size in pixels; a function is re-read on window resize. */
  max: number | (() => number);
  /** Drawer/terminal handles grow when the pointer moves toward the origin. */
  invert?: boolean;
}

export interface PanelSize {
  size: number;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onDoubleClick: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}

const KEYBOARD_STEP = 16;

export function clampPanelSize(size: number, min: number, max: number): number {
  const upper = Math.max(min, max);
  if (!Number.isFinite(size)) return min;
  return Math.round(Math.min(Math.max(size, min), upper));
}

export function readPanelSize(storageKey: string): number | null {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function writePanelSize(storageKey: string, size: number): void {
  try {
    window.localStorage.setItem(storageKey, String(size));
  } catch {
    // Private mode or a quota error: the pane still resizes for this mount.
  }
}

function defaultOf(value: number | (() => number)): number {
  return typeof value === 'function' ? value() : value;
}

function maxOf(value: number | (() => number)): number {
  return typeof value === 'function' ? value() : value;
}

/**
 * A persisted, clamped drag size for one docked pane. The handle owns pointer
 * capture externally; this hook only turns deltas into a size and resets on
 * double-click. Keyboard arrows move by one step.
 */
export function usePanelSize(options: PanelSizeOptions): PanelSize {
  const { axis, storageKey, defaultSize, min, max, invert = false } = options;
  const [size, setSize] = useState(() =>
    clampPanelSize(readPanelSize(storageKey) ?? defaultOf(defaultSize), min, maxOf(max)),
  );
  const drag = useRef<{ start: number; size: number } | null>(null);

  const update = useCallback(
    (next: number) => {
      const clamped = clampPanelSize(next, min, maxOf(max));
      setSize(clamped);
      return clamped;
    },
    [max, min],
  );

  useEffect(() => {
    const onResize = () => setSize((current) => clampPanelSize(current, min, maxOf(max)));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [max, min]);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const current = drag.current;
      if (current === null) return;
      const position = axis === 'x' ? event.clientX : event.clientY;
      const delta = (position - current.start) * (invert ? -1 : 1);
      update(current.size + delta);
    };
    const onUp = () => {
      if (drag.current === null) return;
      drag.current = null;
      setSize((current) => {
        writePanelSize(storageKey, current);
        return current;
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [axis, invert, storageKey, update]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      event.preventDefault();
      drag.current = {
        start: axis === 'x' ? event.clientX : event.clientY,
        size,
      };
    },
    [axis, size],
  );

  const onDoubleClick = useCallback(() => {
    const next = update(defaultOf(defaultSize));
    writePanelSize(storageKey, next);
  }, [defaultSize, storageKey, update]);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      const positive = event.key === 'ArrowRight' || event.key === 'ArrowDown';
      const negative = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
      if (!positive && !negative) return;
      event.preventDefault();
      const direction = (positive ? 1 : -1) * (invert ? -1 : 1);
      const next = update(size + direction * KEYBOARD_STEP);
      writePanelSize(storageKey, next);
    },
    [invert, size, storageKey, update],
  );

  return { size, onPointerDown, onDoubleClick, onKeyDown };
}
