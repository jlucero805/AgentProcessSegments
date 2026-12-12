import { describe, expect, it, vi } from 'vitest';
import {
  MONO_FONT_FAMILY,
  MONO_FONT_SIZE,
  MONO_FONT_STACK,
  remeasureTerminal,
  waitForMonoFont,
} from './fonts';

describe('bundled mono font readiness', () => {
  it('loads both committed weights before resolving', async () => {
    const queries: string[] = [];
    const fonts = {
      load: (query: string) => {
        queries.push(query);
        return Promise.resolve([]);
      },
    };

    await waitForMonoFont({ fonts });

    expect(queries).toEqual([
      `400 ${MONO_FONT_SIZE}px "${MONO_FONT_FAMILY}"`,
      `700 ${MONO_FONT_SIZE}px "${MONO_FONT_FAMILY}"`,
    ]);
  });

  it('is best-effort when the document has no FontFaceSet', async () => {
    await expect(waitForMonoFont({})).resolves.toBeUndefined();
    await expect(waitForMonoFont(undefined)).resolves.toBeUndefined();
  });

  it('still resolves when a face load rejects (the capture gate fails loudly)', async () => {
    const fonts = {
      load: vi.fn(() => Promise.reject(new Error('missing asset'))),
    };

    await expect(waitForMonoFont({ fonts })).resolves.toBeUndefined();
    expect(fonts.load).toHaveBeenCalledTimes(2);
  });

  it('forces a remeasure by changing the family before fitting again', () => {
    const seen: string[] = [];
    const term = {
      options: {
        get fontFamily() {
          return seen.at(-1) ?? MONO_FONT_STACK;
        },
        set fontFamily(value: string) {
          seen.push(value);
        },
      },
    };
    const fit = { fit: vi.fn() };

    remeasureTerminal(
      term as unknown as Parameters<typeof remeasureTerminal>[0],
      fit as unknown as Parameters<typeof remeasureTerminal>[1],
    );

    expect(seen).toEqual([MONO_FONT_FAMILY, MONO_FONT_STACK]);
    expect(term.options.fontFamily).toBe(MONO_FONT_STACK);
    expect(fit.fit).toHaveBeenCalledTimes(1);
  });
});
