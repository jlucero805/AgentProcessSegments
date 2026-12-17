/** Exact root `package.json` script commands shared by the server guard tests. */
export const EXPECTED_LINT_UNIT_SCRIPT =
  'node scripts/verify-systemd-unit.mjs && node scripts/verify-systemd-unit.mjs --unit deploy/agent-process-segments-terminal.service';
