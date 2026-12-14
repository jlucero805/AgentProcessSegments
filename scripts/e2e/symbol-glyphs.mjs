// The non-ASCII glyphs the captured product paints.
//
// Captures must never rasterize a host font package: Inter, JetBrains Mono, and
// the two committed symbol subsets have to cover every glyph the SPA or a
// served Help page can paint. This list is the pinned contract; the guard in
// `symbol-glyphs.test.mjs` re-scans production UI sources and the served
// Markdown and fails when the painted set drifts, so a new icon cannot reach a
// capture without a coverage check in `font-coverage.test.mjs`.
//
// Keep the list sorted by code point.
export const PINNED_GLYPHS = Object.freeze([
  '\u00a7', // § section sign (Help prose)
  '\u00b7', // · middle dot
  '\u00d7', // × multiplication sign
  '\u00f7', // ÷ division sign
  '\u2013', // – en dash
  '\u2014', // — em dash
  '\u2019', // ’ right single quote (Help prose)
  '\u201c', // “ left double quote (Help prose)
  '\u201d', // ” right double quote (Help prose)
  '\u2026', // … ellipsis
  '\u2192', // → rightwards arrow
  '\u21b3', // ↳ downwards arrow with tip rightwards (tool result)
  '\u21ba', // ↺ anticlockwise open circle arrow (retry)
  '\u2212', // − minus sign (Help prose)
  '\u2248', // ≈ almost equal
  '\u2265', // ≥ greater-than or equal
  '\u23f8', // ⏸ double vertical bar (paused transcript)
  '\u25b8', // ▸ black right-pointing small triangle (tool call)
  '\u2630', // ☰ trigram for heaven (menu)
  '\u26a0', // ⚠ warning sign
  '\u270e', // ✎ lower right pencil (rename)
  '\u2717', // ✗ ballot X (error)
  '\u2921', // ⤡ north west and south east arrow (restore)
  '\u2922', // ⤢ north east and south west arrow (maximize)
]);

/** Every distinct non-ASCII character in `text`, sorted by code point. */
export function nonAsciiGlyphs(text) {
  const glyphs = new Set();
  for (const character of String(text ?? '')) {
    if (character.codePointAt(0) > 0x7f) glyphs.add(character);
  }
  return [...glyphs].sort((left, right) => left.codePointAt(0) - right.codePointAt(0));
}
