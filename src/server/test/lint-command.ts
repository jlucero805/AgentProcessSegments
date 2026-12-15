// Single source of truth for the exact root `lint` script; tests in both
// lint-gate.test.ts and dev-preflight.test.ts pin `package.json` to this value.
export const LINT_SCRIPT =
  'npm run --silent lint:js && npm run --silent check:web-timer-waits && npm run --silent check:web-terminal-add && npm run --silent check:web-wait-budgets && npm run --silent lint:sh && npm run --silent lint:actions && npm run --silent lint:unit && npm run --silent lint:md';
