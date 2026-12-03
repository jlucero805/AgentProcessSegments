// Installed with `node --import` for the screenshot brain. The screenshot
// script never pins its own process: its waits and deadline must use real time.
import { installPinnedClock } from './pinned-clock.mjs';

installPinnedClock();
