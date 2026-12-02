import { describe, expect, it } from 'vitest';
import {
  MAX_SCROLLBACK,
  SCROLLBACK_CHUNK_SIZE,
  Scrollback,
} from '../src/terminal/scrollback.js';

function fillToBoundary(prefix: string): string {
  return 'a'.repeat(SCROLLBACK_CHUNK_SIZE - prefix.length);
}

describe('Scrollback', () => {
  it('keeps the newest output and stays within the cap', () => {
    const scrollback = new Scrollback();
    scrollback.append('a'.repeat(MAX_SCROLLBACK));
    scrollback.append('b'.repeat(1000));

    const snapshot = scrollback.snapshot();
    expect(scrollback.length).toBe(snapshot.length);
    expect(scrollback.length).toBeLessThanOrEqual(MAX_SCROLLBACK);
    expect(snapshot.startsWith('a')).toBe(true);
    expect(snapshot.endsWith('b'.repeat(1000))).toBe(true);
  });

  it('preserves append order and coalesces small writes', () => {
    const scrollback = new Scrollback();
    for (const part of ['one', '-', 'two', '-', 'three']) scrollback.append(part);
    expect(scrollback.snapshot()).toBe('one-two-three');
    expect(scrollback.length).toBe('one-two-three'.length);
  });

  it('never replays from inside a CSI sequence', () => {
    const scrollback = new Scrollback();
    scrollback.append(fillToBoundary('\x1b[38;'));
    scrollback.append('\x1b[38;');
    scrollback.append(`5;196m${'b'.repeat(MAX_SCROLLBACK)}`);

    const snapshot = scrollback.snapshot();
    expect(snapshot.startsWith('b')).toBe(true);
    expect(snapshot).not.toContain('196m');
  });

  it('never replays from inside an OSC sequence', () => {
    const scrollback = new Scrollback();
    scrollback.append(fillToBoundary('\x1b]0;'));
    scrollback.append('\x1b]0;');
    scrollback.append(`TITLE\x07${'b'.repeat(MAX_SCROLLBACK)}`);

    const snapshot = scrollback.snapshot();
    expect(snapshot.startsWith('b')).toBe(true);
    expect(snapshot).not.toContain('TITLE');
  });

  it('never replays from inside a DCS string', () => {
    const scrollback = new Scrollback();
    scrollback.append(fillToBoundary('\x1bP1$r'));
    scrollback.append('\x1bP1$r');
    scrollback.append(`payload\x1b\\${'b'.repeat(MAX_SCROLLBACK)}`);

    const snapshot = scrollback.snapshot();
    expect(snapshot.startsWith('b')).toBe(true);
    expect(snapshot).not.toContain('payload');
  });

  it('drops a split surrogate pair instead of replaying a lone half', () => {
    const scrollback = new Scrollback();
    scrollback.append(`${'a'.repeat(SCROLLBACK_CHUNK_SIZE - 1)}\uD83D`);
    scrollback.append(`\uDE00${'b'.repeat(MAX_SCROLLBACK - SCROLLBACK_CHUNK_SIZE + 2)}`);

    const snapshot = scrollback.snapshot();
    expect(snapshot.startsWith('b')).toBe(true);
    expect(/^[\uDC00-\uDFFF]/.test(snapshot)).toBe(false);
    expect(scrollback.length).toBeLessThanOrEqual(MAX_SCROLLBACK);
  });

  it('suppresses replay until an oversized control sequence terminates', () => {
    const scrollback = new Scrollback();
    scrollback.append(`\x1b]0;${'x'.repeat(MAX_SCROLLBACK + 100)}`);

    expect(scrollback.length).toBe(0);
    expect(scrollback.snapshot()).toBe('');

    scrollback.append('\x07AFTER');
    expect(scrollback.snapshot()).toBe('AFTER');
  });

  it('keeps the newest part of one oversized PTY event', () => {
    const scrollback = new Scrollback();
    scrollback.append(`${'a'.repeat(MAX_SCROLLBACK)}TAIL`);

    const snapshot = scrollback.snapshot();
    expect(scrollback.length).toBeLessThanOrEqual(MAX_SCROLLBACK);
    expect(snapshot.endsWith('TAIL')).toBe(true);
    expect(snapshot.startsWith('a')).toBe(true);
  });

  it('treats an empty append as a no-op', () => {
    const scrollback = new Scrollback();
    scrollback.append('');
    expect(scrollback.length).toBe(0);
    expect(scrollback.snapshot()).toBe('');
  });
});
