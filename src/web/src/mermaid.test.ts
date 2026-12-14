import type { Element } from 'hast';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => ({
  default: {
    initialize: mermaidMock.initialize,
    render: mermaidMock.render,
  },
}));

function codeBlock(language: string, source: string): Element {
  return {
    type: 'element',
    tagName: 'pre',
    properties: {},
    children: [
      {
        type: 'element',
        tagName: 'code',
        properties: { className: [`language-${language}`] },
        children: [{ type: 'text', value: source }],
      },
    ],
  };
}

describe('mermaid helpers', () => {
  beforeEach(() => {
    vi.resetModules();
    mermaidMock.initialize.mockClear();
    mermaidMock.render.mockClear();
  });

  it('extracts source from a Mermaid fence only', async () => {
    const { mermaidSource } = await import('./mermaid');

    expect(mermaidSource(codeBlock('mermaid', 'flowchart LR\n  A-->B'))).toBe(
      'flowchart LR\n  A-->B',
    );
    expect(mermaidSource(codeBlock('bash', 'npm test'))).toBeNull();
    expect(mermaidSource(undefined)).toBeNull();
  });

  it('loads Mermaid lazily, initializes it once, and reuses the module', async () => {
    const { MERMAID_FONT_FAMILY, loadMermaid } = await import('./mermaid');

    const first = loadMermaid();
    const second = loadMermaid();
    expect(first).toBe(second);
    expect(mermaidMock.initialize).not.toHaveBeenCalled();

    await Promise.all([first, second]);
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1);
    expect(mermaidMock.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        theme: 'dark',
        darkMode: true,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        layout: 'elk',
        look: 'neo',
        // Diagram labels must use the bundled app font, not Mermaid's own stack.
        themeVariables: { fontFamily: MERMAID_FONT_FAMILY },
      }),
    );
  });

  it('waits for the bundled diagram faces before measuring labels', async () => {
    const { waitForDiagramFonts } = await import('./mermaid');
    const loads: Array<{ font: string; text?: string }> = [];
    let ready = false;

    await waitForDiagramFonts({
      fonts: {
        load(font, text) {
          loads.push({ font, text });
          return Promise.resolve([]);
        },
        ready: Promise.resolve().then(() => {
          ready = true;
        }),
      },
    });

    expect(loads).toEqual([
      { font: '16px "Inter"', text: undefined },
      { font: '16px "Noto Sans Symbols 2"', text: '☰' },
      { font: '16px "Noto Sans Math"', text: '⤢' },
    ]);
    expect(ready).toBe(true);
  });

  it('tolerates a document without a FontFaceSet', async () => {
    const { waitForDiagramFonts } = await import('./mermaid');
    await expect(waitForDiagramFonts({})).resolves.toBeUndefined();
    await expect(waitForDiagramFonts(undefined)).resolves.toBeUndefined();
  });

  it('allows a retry after initialization fails', async () => {
    mermaidMock.initialize.mockImplementationOnce(() => {
      throw new Error('bad config');
    });
    const { loadMermaid } = await import('./mermaid');

    await expect(loadMermaid()).rejects.toThrow('bad config');
    await expect(loadMermaid()).resolves.toBeDefined();
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(2);
  });
});
