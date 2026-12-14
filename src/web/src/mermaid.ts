import type { Element, ElementContent } from 'hast';
import type { ExtraProps } from 'react-markdown';

type MermaidApi = (typeof import('mermaid'))['default'];

export const MERMAID_CLASS = 'language-mermaid';

/**
 * Mermaid draws diagram labels with its own theme stack. Mirror the app's
 * computed stack so Help diagrams use the bundled faces instead of a host font
 * fallback; a source guard keeps this in step with `:root` in styles.css.
 */
export const MERMAID_FONT_FAMILY =
  "'Inter', 'Noto Sans Symbols 2', 'Noto Sans Math', system-ui, -apple-system, sans-serif";

interface DiagramFontSource {
  load?: (font: string, text?: string) => Promise<unknown>;
  ready?: Promise<unknown>;
}

/**
 * Wait for the bundled faces Mermaid uses to measure and draw labels.
 *
 * Mermaid lays out a diagram while `render()` runs. If Inter or a symbol face
 * is still loading, it measures with whatever the host has, and the resulting
 * SVG geometry depends on the host fonts even after the text repaints with the
 * bundled faces. The capture gate runs after the diagram is already mounted,
 * so the diagram itself has to wait for the same assets.
 */
export async function waitForDiagramFonts(
  doc: { fonts?: DiagramFontSource } | undefined = globalThis.document,
): Promise<void> {
  const fonts = doc?.fonts;
  if (typeof fonts?.load !== 'function') return;
  await Promise.allSettled([
    fonts.load('16px "Inter"'),
    fonts.load('16px "Noto Sans Symbols 2"', '☰'),
    fonts.load('16px "Noto Sans Math"', '⤢'),
  ]);
  if (fonts.ready) await fonts.ready;
}

let pending: Promise<MermaidApi> | null = null;

/**
 * Load Mermaid only when a Help page actually contains a diagram. The module is
 * deliberately imported dynamically so Vite keeps it out of the initial bundle.
 */
export function loadMermaid(): Promise<MermaidApi> {
  pending ??= import('mermaid')
    .then(({ default: mermaid }) => {
      mermaid.initialize({
        startOnLoad: false,
        theme: 'dark',
        darkMode: true,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        // Adopt Mermaid 12's ELK layout and `neo` look deliberately. The first
        // diagram loads the lazy ~1.5 MB ELK chunk behind MermaidDiagram's spinner;
        // later diagrams reuse the loaded modules.
        layout: 'elk',
        look: 'neo',
        // Diagram labels inherit the app's stack (see MERMAID_FONT_FAMILY) so a
        // Help capture does not depend on the host's Mermaid fallback fonts.
        themeVariables: { fontFamily: MERMAID_FONT_FAMILY },
      });
      return mermaid;
    })
    .catch((error: unknown) => {
      // Allow a later diagram to retry after a transient chunk-load failure.
      pending = null;
      throw error;
    });
  return pending;
}

function classes(value: Element['properties']['className']): string[] {
  const raw: unknown = value;
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') return raw.split(/\s+/).filter(Boolean);
  return [];
}

function text(node: ElementContent): string {
  if (node.type === 'text') return node.value;
  if (node.type === 'element') return node.children.map(text).join('');
  return '';
}

/** Read the source out of a react-markdown `pre` node when it is a Mermaid fence. */
export function mermaidSource(node: ExtraProps['node']): string | null {
  const code = node?.children.find(
    (child): child is Element => child.type === 'element' && child.tagName === 'code',
  );
  if (!code || !classes(code.properties.className).includes(MERMAID_CLASS)) return null;
  return text(code).replace(/\r?\n$/, '');
}
