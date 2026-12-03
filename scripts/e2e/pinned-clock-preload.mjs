// Frozen clock for the server spawned by scripts/screenshots.mjs. Import it with
// `node --import` so the app reads one fixture instant instead of the wall clock.
import { installPinnedDate, PINNED_NOW } from './pinned-clock.mjs';

installPinnedDate(PINNED_NOW);
