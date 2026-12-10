import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clampPanelSize,
  readPanelSize,
  usePanelSize,
  writePanelSize,
} from './panelSize';

afterEach(() => {
  window.localStorage.clear();
});

describe('panel size', () => {
  it('clamps and rounds to the documented bounds', () => {
    expect(clampPanelSize(100, 180, 360)).toBe(180);
    expect(clampPanelSize(500, 180, 360)).toBe(360);
    expect(clampPanelSize(220.6, 180, 360)).toBe(221);
    expect(clampPanelSize(Number.NaN, 180, 360)).toBe(180);
    expect(clampPanelSize(300, 360, 180)).toBe(360);
  });

  it('persists a finite value and ignores corrupt storage', () => {
    writePanelSize('aps-test-size', 245);
    expect(readPanelSize('aps-test-size')).toBe(245);
    window.localStorage.setItem('aps-test-size', 'nope');
    expect(readPanelSize('aps-test-size')).toBeNull();
    expect(readPanelSize('aps-test-missing')).toBeNull();
  });

  it('starts from storage, drags with the pointer, and resets on double-click', () => {
    writePanelSize('aps-test-drag', 200);
    const { result } = renderHook(() =>
      usePanelSize({
        axis: 'x',
        storageKey: 'aps-test-drag',
        defaultSize: 224,
        min: 180,
        max: 360,
      }),
    );
    expect(result.current.size).toBe(200);

    act(() => {
      result.current.onPointerDown({
        clientX: 100,
        preventDefault: () => {},
      } as never);
    });
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 140 }));
    });
    expect(result.current.size).toBe(240);
    act(() => {
      window.dispatchEvent(new MouseEvent('pointerup'));
    });
    expect(readPanelSize('aps-test-drag')).toBe(240);

    act(() => {
      result.current.onDoubleClick();
    });
    expect(result.current.size).toBe(224);
    expect(readPanelSize('aps-test-drag')).toBe(224);
  });

  it('moves with arrow keys', () => {
    const { result } = renderHook(() =>
      usePanelSize({
        axis: 'y',
        storageKey: 'aps-test-keys',
        defaultSize: 300,
        min: 160,
        max: 600,
        invert: true,
      }),
    );
    act(() => {
      result.current.onKeyDown({ key: 'ArrowUp', preventDefault: () => {} } as never);
    });
    expect(result.current.size).toBe(316);
    act(() => {
      result.current.onKeyDown({ key: 'ArrowDown', preventDefault: () => {} } as never);
    });
    expect(result.current.size).toBe(300);
    expect(readPanelSize('aps-test-keys')).toBe(300);
  });
});
