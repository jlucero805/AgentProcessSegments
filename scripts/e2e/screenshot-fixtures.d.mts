export const SCREENSHOT_FIXTURE_ROOT: string;
export const SCREENSHOT_FIXTURE_LOCK: string;
export const SCREENSHOT_FIXTURE_PATHS: Readonly<{
  demoRoot: string;
  pluginsDir: string;
  terminalCwd: string;
}>;
export const SCREENSHOT_FIXTURE_REQUIRED_BYTES: number;

export function readFixtureRootSpace(
  root?: string,
  statfs?: (target: string) => { bavail: number; bsize: number },
):
  | { ok: true; probe: string; availableBytes: number }
  | { ok: false; probe: string; error: { code: string | null; message: string } };

export function describeFixtureRootSpace(input: {
  root?: string;
  requiredBytes?: number;
  space: ReturnType<typeof readFixtureRootSpace>;
}): string[];
