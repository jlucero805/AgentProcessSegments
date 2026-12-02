/**
 * Bounded terminal scrollback.
 *
 * The PTY emits many small chunks. Rebuilding one string per chunk (`buffer = buffer
 * + data` then `slice`) makes every event allocate against the full history and lets
 * V8's rope retain discarded chunks. This store keeps an ordered list of chunks and
 * joins only when a client attaches.
 *
 * Trimming must not leave the replay starting inside a control sequence. The start of
 * the retained buffer is always in ANSI ground state: chunks are dropped from the
 * front until the parser has returned to ground, and the next chunk therefore begins
 * at a safe boundary. A control sequence larger than the cap is not replayed at all
 * until it terminates.
 */

export const MAX_SCROLLBACK = 200_000;

/** Chunk size, also the most history a single trim can discard beyond the cap. */
export const SCROLLBACK_CHUNK_SIZE = 16 * 1024;

type ParserState = 'ground' | 'escape' | 'csi' | 'osc' | 'string';

// A chunk with none of these cannot change the parser state. Plain output is the
// overwhelmingly common case, so trimming can skip the per-character scan.
const CONTROL_TRIGGER = /[\x1b\x18\x1a\u0090\u0098\u009b\u009d\u009e\u009f]/;

/**
 * Just enough of the ECMA-48/VT parser to know whether a byte offset starts in
 * ground state. It is intentionally conservative: an ESC that does not form a
 * recognized sequence inside a string leaves the parser in the string rather than
 * guessing, so a replay start is never cut mid-sequence.
 */
class AnsiState {
  private state: ParserState = 'ground';
  private escaped = false;

  get ground(): boolean {
    return this.state === 'ground';
  }

  consume(code: number): void {
    // CAN and SUB abort any escape/control string.
    if (code === 0x18 || code === 0x1a) {
      this.state = 'ground';
      this.escaped = false;
      return;
    }

    switch (this.state) {
      case 'ground':
        if (code === 0x1b) this.state = 'escape';
        else if (code === 0x9b) this.state = 'csi';
        else if (code === 0x9d) {
          this.state = 'osc';
          this.escaped = false;
        } else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
          this.state = 'string';
          this.escaped = false;
        }
        return;

      case 'escape':
        if (code === 0x5b) this.state = 'csi';
        else if (code === 0x5d) {
          this.state = 'osc';
          this.escaped = false;
        } else if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
          this.state = 'string';
          this.escaped = false;
        } else if (code === 0x1b) this.state = 'escape';
        else if (code >= 0x30 && code <= 0x7e) this.state = 'ground';
        else if (code === 0x9c) this.state = 'ground';
        // 0x20-0x2f are intermediates; other C0 controls leave the escape pending.
        return;

      case 'csi':
        if (code === 0x1b) this.state = 'escape';
        else if (code >= 0x40 && code <= 0x7e) this.state = 'ground';
        else if (code === 0x9c) this.state = 'ground';
        return;

      case 'osc':
      case 'string':
        if (this.escaped) {
          this.escaped = false;
          if (code === 0x5c) {
            this.state = 'ground';
            return;
          }
          if (this.state === 'osc' && code === 0x07) {
            this.state = 'ground';
            return;
          }
          if (code === 0x1b) {
            this.escaped = true;
            return;
          }
          return;
        }
        if (code === 0x1b) {
          this.escaped = true;
          return;
        }
        if (this.state === 'osc' && code === 0x07) {
          this.state = 'ground';
          return;
        }
        if (code === 0x9c) {
          this.state = 'ground';
          return;
        }
        return;
    }
  }
}

export class Scrollback {
  private chunks: string[] = [];
  private size = 0;
  private poisoned = false;
  private poisonParser: AnsiState | null = null;

  get length(): number {
    return this.size;
  }

  append(data: string): void {
    if (data === '') return;

    if (this.poisoned) {
      const parser = this.poisonParser ?? new AnsiState();
      if (parser.ground) {
        this.poisoned = false;
        this.poisonParser = null;
        this.appendChunks(data);
        return;
      }

      let consumed = 0;
      for (let index = 0; index < data.length; index += 1) {
        const wasGround = parser.ground;
        parser.consume(data.charCodeAt(index));
        consumed = index + 1;
        if (!wasGround && parser.ground) {
          this.poisoned = false;
          this.poisonParser = null;
          this.appendChunks(data.slice(consumed));
          return;
        }
      }
      return;
    }

    this.appendChunks(data);
  }

  snapshot(): string {
    return this.chunks.join('');
  }

  private appendChunks(data: string): void {
    let offset = 0;
    while (offset < data.length) {
      const lastIndex = this.chunks.length - 1;
      const last = lastIndex >= 0 ? this.chunks[lastIndex]! : null;
      const take = Math.min(
        data.length - offset,
        last === null
          ? SCROLLBACK_CHUNK_SIZE
          : Math.max(0, SCROLLBACK_CHUNK_SIZE - last.length),
      );

      if (take === 0) {
        // The newest chunk is full; start a new one on the next pass.
        this.chunks.push('');
        continue;
      }

      if (last === null) {
        this.chunks.push(data.slice(offset, offset + take));
      } else {
        this.chunks[lastIndex] = last + data.slice(offset, offset + take);
      }
      this.size += take;
      offset += take;
    }

    this.trim();
  }

  private trim(): void {
    if (this.size <= MAX_SCROLLBACK) return;

    const parser = new AnsiState();
    while (this.chunks.length > 0) {
      const chunk = this.chunks.shift()!;
      this.size -= chunk.length;
      if (!parser.ground || CONTROL_TRIGGER.test(chunk)) {
        for (let index = 0; index < chunk.length; index += 1) {
          parser.consume(chunk.charCodeAt(index));
        }
      }

      if (this.size <= MAX_SCROLLBACK && parser.ground) break;
    }

    if (this.chunks.length === 0 && !parser.ground) {
      // The whole buffer was one unterminated sequence. Do not replay a fragment;
      // discard incoming data until the sequence ends.
      this.poisoned = true;
      this.poisonParser = parser;
    }

    this.trimLeadingSurrogate();
  }

  private trimLeadingSurrogate(): void {
    while (this.chunks.length > 0) {
      const first = this.chunks[0]!;
      if (first === '') {
        this.chunks.shift();
        continue;
      }

      const code = first.charCodeAt(0);
      if (code >= 0xdc00 && code <= 0xdfff) {
        this.chunks[0] = first.slice(1);
        this.size -= 1;
        continue;
      }

      if (code >= 0xd800 && code <= 0xdbff) {
        const next = first.length > 1 ? first.charCodeAt(1) : this.chunks[1]?.charCodeAt(0);
        if (next !== undefined && next >= 0xdc00 && next <= 0xdfff) return;
        this.chunks[0] = first.slice(1);
        this.size -= 1;
        continue;
      }

      return;
    }
  }
}
