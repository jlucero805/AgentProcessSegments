// The board has exactly six lane wrappers. The drag handle on each lane also
// uses a column-* test id, so the capture and the optional browser smoke
// enumerate the lane ids exactly instead of matching the shared prefix. Keeping
// the list here lets scripts/screenshots.test.mjs prove it still matches the
// app's Column set without importing the SPA build, lets
// scripts/e2e/screenshot-contract.mjs check the selector against the capture
// contract, and lets scripts/ui-smoke.mjs wait on the same exact lanes.
export const BOARD_COLUMN_LANES = Object.freeze([
  'intake',
  'clarify',
  'dispatch',
  'review',
  'merge',
  'finalize',
]);

export const BOARD_COLUMN_SELECTOR = BOARD_COLUMN_LANES.map(
  (lane) => `[data-testid="column-${lane}"]`,
).join(', ');
