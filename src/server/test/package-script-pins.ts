/** Exact root `package.json` script commands shared by the server guard tests. */
export const EXPECTED_LINT_SCRIPT =
  'npm run --silent lint:js && npm run --silent check:web-timer-waits && ' +
  'npm run --silent check:web-terminal-add && npm run --silent check:web-wait-budgets && ' +
  'npm run --silent lint:sh && npm run --silent lint:actions && ' +
  'npm run --silent lint:unit && npm run --silent lint:md';
