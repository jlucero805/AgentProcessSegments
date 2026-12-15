import { describe, expect, it, vi } from 'vitest';
import { createResizeAuthority } from './terminalResize';

function setup(canAct: () => boolean = () => true) {
  const container = document.createElement('div');
  const term = { cols: 80, rows: 24 };
  const fit = { fit: vi.fn() };
  const sent: unknown[] = [];
  const send = vi.fn((value: unknown) => {
    sent.push(value);
  });
  const authority = createResizeAuthority({ container, term, fit, send, canAct });
  return { container, term, fit, send, sent, authority };
}

describe('createResizeAuthority', () => {
  it('blocks both fit and send for resize and claim when the surface cannot act', () => {
    const canAct = vi.fn(() => false);
    const { fit, send, authority } = setup(canAct);

    authority.resize();
    authority.claim();

    expect(canAct).toHaveBeenCalledTimes(2);
    expect(fit.fit).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('fits, publishes the measured size, and sends resize when allowed', () => {
    const { container, term, fit, send, authority } = setup();
    fit.fit.mockImplementation(() => {
      term.cols = 100;
      term.rows = 30;
    });

    authority.resize();

    expect(fit.fit).toHaveBeenCalledTimes(1);
    expect(container.dataset.cols).toBe('100');
    expect(container.dataset.rows).toBe('30');
    expect(send).toHaveBeenCalledWith({ type: 'resize', cols: 100, rows: 30 });
  });

  it('swallows a resize fit failure and sends nothing', () => {
    const { container, fit, send, authority } = setup();
    fit.fit.mockImplementation(() => {
      throw new Error('not laid out');
    });

    expect(() => authority.resize()).not.toThrow();

    expect(send).not.toHaveBeenCalled();
    expect(container.dataset.cols).toBeUndefined();
  });

  it('fits, publishes the size, and sends focus when claiming', () => {
    const { container, term, fit, send, authority } = setup();
    fit.fit.mockImplementation(() => {
      term.cols = 120;
      term.rows = 40;
    });

    authority.claim();

    expect(fit.fit).toHaveBeenCalledTimes(1);
    expect(container.dataset.cols).toBe('120');
    expect(container.dataset.rows).toBe('40');
    expect(send).toHaveBeenCalledWith({ type: 'focus', cols: 120, rows: 40 });
  });

  it('still sends focus with the current size when the claim fit fails', () => {
    const { container, fit, send, authority } = setup();
    fit.fit.mockImplementation(() => {
      throw new Error('not laid out');
    });

    expect(() => authority.claim()).not.toThrow();

    expect(container.dataset.cols).toBeUndefined();
    expect(send).toHaveBeenCalledWith({ type: 'focus', cols: 80, rows: 24 });
  });

  it('wires the observer, window, and visibility listeners on attach', () => {
    const observers: CapturingResizeObserver[] = [];
    class CapturingResizeObserver {
      observed: Element[] = [];
      disconnected = false;
      constructor(readonly notify: () => void) {
        observers.push(this);
      }
      observe(target: Element): void {
        this.observed.push(target);
      }
      unobserve(): void {}
      disconnect(): void {
        this.disconnected = true;
      }
    }
    vi.stubGlobal('ResizeObserver', CapturingResizeObserver);
    const { container, fit, send, authority } = setup();

    authority.attach();

    expect(observers).toHaveLength(1);
    expect(observers[0].observed).toEqual([container]);

    observers[0].notify();
    expect(fit.fit).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith({ type: 'resize', cols: 80, rows: 24 });

    fit.fit.mockClear();
    send.mockClear();
    window.dispatchEvent(new Event('focus'));
    expect(send).toHaveBeenCalledWith({ type: 'focus', cols: 80, rows: 24 });

    send.mockClear();
    document.dispatchEvent(new Event('visibilitychange'));
    expect(send).toHaveBeenCalledWith({ type: 'focus', cols: 80, rows: 24 });
  });

  it('removes every attached listener and disconnects the observer on detach', () => {
    const observers: CapturingResizeObserver[] = [];
    class CapturingResizeObserver {
      disconnected = false;
      constructor() {
        observers.push(this);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        this.disconnected = true;
      }
    }
    vi.stubGlobal('ResizeObserver', CapturingResizeObserver);
    const { fit, send, authority } = setup();
    const windowAdd = vi.spyOn(window, 'addEventListener');
    const windowRemove = vi.spyOn(window, 'removeEventListener');
    const documentAdd = vi.spyOn(document, 'addEventListener');
    const documentRemove = vi.spyOn(document, 'removeEventListener');

    authority.attach();
    const addedWindow = windowAdd.mock.calls.filter(
      ([type]) => type === 'resize' || type === 'focus',
    );
    const addedDocument = documentAdd.mock.calls.filter(
      ([type]) => type === 'visibilitychange',
    );
    expect(addedWindow.map(([type]) => type).sort()).toEqual(['focus', 'resize']);
    expect(addedDocument).toHaveLength(1);

    authority.detach();

    expect(observers[0].disconnected).toBe(true);
    expect(windowRemove.mock.calls).toEqual(addedWindow);
    expect(documentRemove.mock.calls).toEqual(addedDocument);

    fit.fit.mockClear();
    send.mockClear();
    window.dispatchEvent(new Event('resize'));
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(fit.fit).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
