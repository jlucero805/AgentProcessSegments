// Capture-only preload for the spawned screenshot brain. The script starts the
// app with `node --import .../pinned-server-clock.mjs`, so scheduler status and
// any other clock-derived response use the same instant as the seeded fixtures.
import { SCREENSHOT_NOW_MS, installPinnedClock } from './screenshot-clock.mjs';

installPinnedClock(SCREENSHOT_NOW_MS);
