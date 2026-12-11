// Stable fixture ids for the committed screenshots.
//
// A short request id is rendered in the Knowledge base header, so a fresh UUID
// on every capture would change that image even with the clock pinned. Derive
// every staged id from a stable label instead.
import { createHash } from 'node:crypto';

// Format the digest as a v4-shaped UUID so it stays valid wherever the UI
// slices or formats an id.
export function fixtureId(label) {
  const hex = createHash('sha256').update(`aps-screenshots:${label}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
