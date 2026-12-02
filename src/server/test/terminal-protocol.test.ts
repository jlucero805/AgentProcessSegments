import { describe, expect, it } from 'vitest';
import { createFrameDecoder, encodeFrame } from '../src/terminal/protocol.js';

describe('terminal protocol framing', () => {
  it('decodes split and coalesced NDJSON frames', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = createFrameDecoder(
      (message) => messages.push(message),
      (error) => errors.push(error),
    );

    decoder('{"t":"da');
    decoder('ta","data":"a"}\n{"t":"ready"}\n');
    decoder(`${encodeFrame({ t: 'exit', code: 0 })}`);

    expect(errors).toEqual([]);
    expect(messages).toEqual([
      { t: 'data', data: 'a' },
      { t: 'ready' },
      { t: 'exit', code: 0 },
    ]);
  });

  it('reports invalid JSON and stops decoding', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = createFrameDecoder(
      (message) => messages.push(message),
      (error) => errors.push(error),
    );

    decoder('{not json}\n{"t":"ready"}\n');

    expect(messages).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('invalid JSON');
  });

  it('encodes one newline-terminated frame', () => {
    expect(encodeFrame({ op: 'status' })).toBe('{"op":"status"}\n');
  });
});
