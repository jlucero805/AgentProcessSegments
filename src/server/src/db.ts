import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateFile } from './util/files.js';

export type Db = Database.Database;

const BUDGET_DELIVERY_SNAPSHOT_COLUMNS = [
  'scope',
  'scope_id',
  'threshold',
  'alert_at_percent',
  'budget_usd',
  'spend_usd',
  'unknown_cost_turns',
  'alert_period_start',
  'alert_created_at',
  'alert_acknowledged_at',
] as const;

const BUDGET_DELIVERIES_DDL = `CREATE TABLE IF NOT EXISTS budget_alert_deliveries (
  id                    TEXT PRIMARY KEY,
  alert_id              TEXT NOT NULL,
  scope                 TEXT NOT NULL CHECK (scope IN ('overall', 'cell')),
  scope_id              TEXT NOT NULL,
  threshold             TEXT NOT NULL CHECK (threshold IN ('warning', 'exceeded')),
  alert_at_percent      INTEGER NOT NULL,
  budget_usd            REAL NOT NULL,
  spend_usd             REAL NOT NULL,
  unknown_cost_turns    INTEGER NOT NULL DEFAULT 0,
  alert_period_start    INTEGER NOT NULL,
  alert_created_at      INTEGER NOT NULL,
  alert_acknowledged_at INTEGER,
  channel               TEXT NOT NULL,
  destination_id        TEXT NOT NULL,
  format                TEXT NOT NULL,
  destination_hash      TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('pending', 'delivering', 'delivered', 'failed', 'skipped')),
  attempts              INTEGER NOT NULL DEFAULT 0,
  next_attempt_at       INTEGER NOT NULL,
  last_error            TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  delivered_at          INTEGER,
  UNIQUE(alert_id, destination_id)
)`;

const NOTIFICATION_EVENT_DELIVERIES_DDL = `CREATE TABLE IF NOT EXISTS notification_event_deliveries (
  id               TEXT PRIMARY KEY,
  dedupe_key       TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('turn.failed', 'master.error', 'summary.failed', 'spend.override')),
  cell_id          TEXT,
  channel          TEXT NOT NULL,
  format           TEXT NOT NULL,
  destination_hash TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'delivering', 'delivered', 'failed', 'skipped')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER NOT NULL,
  last_error       TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  delivered_at     INTEGER,
  UNIQUE(dedupe_key, channel)
)`;

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS cells (
  id                       TEXT PRIMARY KEY,
  name                     TEXT NOT NULL,
  master_enabled           INTEGER NOT NULL DEFAULT 1,
  master_interval_minutes  INTEGER,
  max_concurrent           INTEGER NOT NULL DEFAULT 3,
  harness                  TEXT,
  model                    TEXT,
  effort                   TEXT,
  monthly_budget_usd       REAL,
  pause_on_exceeded        INTEGER NOT NULL DEFAULT 0,
  pause_on_unknown_cost    INTEGER NOT NULL DEFAULT 0,
  autocompact_percent      INTEGER NOT NULL DEFAULT 80,
  turn_timeout_ms          INTEGER,
  process_json             TEXT,
  created_at               INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  id                  TEXT PRIMARY KEY,
  title               TEXT NOT NULL,
  body                TEXT NOT NULL DEFAULT '',
  state               TEXT NOT NULL DEFAULT 'clarify',
  groomed             INTEGER NOT NULL DEFAULT 0,
  clarify_started     INTEGER NOT NULL DEFAULT 0,
  model               TEXT,
  effort              TEXT,
  target_repo         TEXT,
  acceptance_criteria TEXT,
  context             TEXT,
  skills              TEXT NOT NULL DEFAULT '[]',
  kb_digest           INTEGER NOT NULL DEFAULT 1,
  digest              TEXT,
  agent_status        TEXT NOT NULL DEFAULT 'none',
  unchecked           INTEGER NOT NULL DEFAULT 0,
  hc_run_ids          TEXT NOT NULL DEFAULT '[]',
  branch              TEXT,
  cr_url              TEXT,
  cell_id             TEXT,
  harness             TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_entries (
  id         TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  title      TEXT NOT NULL,
  content    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS master_events (
  id         TEXT PRIMARY KEY,
  cell_id    TEXT,
  request_id TEXT,
  action     TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cell_summaries (
  id             TEXT PRIMARY KEY,
  cell_id        TEXT NOT NULL,
  window_start   INTEGER NOT NULL,
  window_end     INTEGER NOT NULL,
  window_minutes INTEGER NOT NULL,
  content        TEXT NOT NULL,
  stats_json     TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
  id                 TEXT PRIMARY KEY,
  turn_id            TEXT NOT NULL,
  session_id         TEXT NOT NULL,
  scope              TEXT NOT NULL,
  cell_id            TEXT,
  request_id         TEXT,
  model              TEXT,
  effort             TEXT,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_reported  INTEGER NOT NULL DEFAULT 1,
  cache_write_reported INTEGER NOT NULL DEFAULT 1,
  reasoning_tokens   INTEGER NOT NULL DEFAULT 0,
  cost_usd           REAL,
  segment            TEXT,
  source             TEXT NOT NULL DEFAULT 'turn',
  created_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_daily (
  day_start            INTEGER NOT NULL,
  scope                TEXT NOT NULL,
  cell_id              TEXT NOT NULL DEFAULT '',
  request_id           TEXT NOT NULL DEFAULT '',
  model                TEXT NOT NULL DEFAULT '',
  segment              TEXT NOT NULL DEFAULT '',
  source               TEXT NOT NULL DEFAULT 'turn',
  turns                INTEGER NOT NULL,
  input_tokens         INTEGER NOT NULL,
  output_tokens        INTEGER NOT NULL,
  cache_read_tokens    INTEGER NOT NULL,
  cache_write_tokens   INTEGER NOT NULL,
  cache_read_reported_turns  INTEGER NOT NULL DEFAULT 0,
  cache_write_reported_turns INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens     INTEGER NOT NULL,
  reported_cost_usd    REAL,
  reported_cost_turns  INTEGER NOT NULL,
  estimated_cost_usd   REAL,
  estimated_cost_turns INTEGER NOT NULL,
  PRIMARY KEY (day_start, scope, cell_id, request_id, model, segment, source)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS request_segment_visits (
  id         TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  cell_id    TEXT,
  segment    TEXT NOT NULL,
  entered_at INTEGER NOT NULL,
  exited_at  INTEGER
);

CREATE TABLE IF NOT EXISTS request_segment_turns (
  turn_id    TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  cell_id    TEXT,
  segment    TEXT NOT NULL,
  model      TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  ended_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_segment_model_backfill_state (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  completed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_rollup_state (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  rolled_through INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_prune_state (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  last_run_at       INTEGER NOT NULL,
  last_deleted_rows INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS budget_alerts (
  id                 TEXT PRIMARY KEY,
  scope              TEXT NOT NULL CHECK (scope IN ('overall', 'cell')),
  scope_id           TEXT NOT NULL,
  period_start       INTEGER NOT NULL,
  threshold          TEXT NOT NULL CHECK (threshold IN ('warning', 'exceeded')),
  alert_at_percent   INTEGER NOT NULL,
  budget_usd         REAL NOT NULL,
  spend_usd          REAL NOT NULL,
  unknown_cost_turns INTEGER NOT NULL DEFAULT 0,
  created_at         INTEGER NOT NULL,
  acknowledged_at    INTEGER
);

${BUDGET_DELIVERIES_DDL};

${NOTIFICATION_EVENT_DELIVERIES_DDL};

CREATE TABLE IF NOT EXISTS spend_cap_overrides (
  id              TEXT PRIMARY KEY,
  scope           TEXT NOT NULL CHECK (scope IN ('overall', 'cell')),
  scope_id        TEXT NOT NULL,
  period_start    INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  note            TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  revoked_at      INTEGER,
  extended_at     INTEGER,
  extension_count INTEGER NOT NULL DEFAULT 0,
  expiry_handled_at INTEGER
);

CREATE TABLE IF NOT EXISTS model_pricing (
  id                       TEXT PRIMARY KEY,
  model                    TEXT NOT NULL,
  effective_from           INTEGER NOT NULL,
  input_usd_per_mtok       REAL NOT NULL,
  output_usd_per_mtok      REAL NOT NULL,
  cache_read_usd_per_mtok  REAL NOT NULL,
  cache_write_usd_per_mtok REAL NOT NULL,
  reasoning_usd_per_mtok   REAL NOT NULL,
  source                   TEXT NOT NULL,
  note                     TEXT,
  created_at               INTEGER NOT NULL
);
`;

/**
 * Additive migrations. CREATE TABLE IF NOT EXISTS already carries every column
 * on a fresh database, so each guard is a no-op there and the only work happens
 * on databases created by an older build.
 */
const COLUMNS: ReadonlyArray<readonly [table: string, column: string, ddl: string]> = [
  ['requests', 'body', "TEXT NOT NULL DEFAULT ''"],
  ['requests', 'groomed', 'INTEGER NOT NULL DEFAULT 0'],
  ['requests', 'clarify_started', 'INTEGER NOT NULL DEFAULT 0'],
  ['requests', 'model', 'TEXT'],
  ['requests', 'effort', 'TEXT'],
  ['requests', 'target_repo', 'TEXT'],
  ['requests', 'acceptance_criteria', 'TEXT'],
  ['requests', 'context', 'TEXT'],
  ['requests', 'skills', "TEXT NOT NULL DEFAULT '[]'"],
  ['requests', 'kb_digest', 'INTEGER NOT NULL DEFAULT 1'],
  ['requests', 'digest', 'TEXT'],
  ['requests', 'agent_status', "TEXT NOT NULL DEFAULT 'none'"],
  ['requests', 'unchecked', 'INTEGER NOT NULL DEFAULT 0'],
  ['requests', 'hc_run_ids', "TEXT NOT NULL DEFAULT '[]'"],
  ['requests', 'branch', 'TEXT'],
  ['requests', 'cr_url', 'TEXT'],
  ['requests', 'cell_id', 'TEXT'],
  ['requests', 'harness', 'TEXT'],
  ['cells', 'master_enabled', 'INTEGER NOT NULL DEFAULT 1'],
  ['cells', 'master_interval_minutes', 'INTEGER'],
  ['cells', 'max_concurrent', 'INTEGER NOT NULL DEFAULT 3'],
  ['cells', 'harness', 'TEXT'],
  ['cells', 'model', 'TEXT'],
  ['cells', 'effort', 'TEXT'],
  ['cells', 'monthly_budget_usd', 'REAL'],
  ['cells', 'pause_on_exceeded', 'INTEGER NOT NULL DEFAULT 0'],
  ['cells', 'pause_on_unknown_cost', 'INTEGER NOT NULL DEFAULT 0'],
  ['cells', 'autocompact_percent', 'INTEGER NOT NULL DEFAULT 80'],
  ['cells', 'turn_timeout_ms', 'INTEGER'],
  ['cells', 'process_json', 'TEXT'],
  ['notification_event_deliveries', 'cell_id', 'TEXT'],
  ['spend_cap_overrides', 'extended_at', 'INTEGER'],
  ['spend_cap_overrides', 'extension_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['spend_cap_overrides', 'expiry_handled_at', 'INTEGER'],
  ['usage_events', 'segment', 'TEXT'],
  ['usage_events', 'cache_read_reported', 'INTEGER NOT NULL DEFAULT 1'],
  ['usage_events', 'cache_write_reported', 'INTEGER NOT NULL DEFAULT 1'],
  ['usage_events', 'source', "TEXT NOT NULL DEFAULT 'turn'"],
];

function addColumn(db: Db, table: string, column: string, ddl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

/**
 * The delivery table now snapshots alert fields and has no alert foreign key, so
 * older tables need a rebuild. SQLite cannot drop a table-level foreign key or
 * the old `UNIQUE(alert_id, channel)` in place. Both legacy shapes are handled:
 * the original table without `destination_id`, and the later table with
 * `destination_id` plus `ON DELETE CASCADE`.
 */
function migrateBudgetDeliveries(db: Db): void {
  const columns = db
    .prepare('PRAGMA table_info(budget_alert_deliveries)')
    .all() as Array<{ name: string }>;
  if (columns.length === 0) return;
  const names = new Set(columns.map((column) => column.name));
  const foreignKeys = db
    .prepare('PRAGMA foreign_key_list(budget_alert_deliveries)')
    .all() as Array<{ table: string }>;
  const hasSnapshot = BUDGET_DELIVERY_SNAPSHOT_COLUMNS.every((column) =>
    names.has(column),
  );
  if (hasSnapshot && names.has('destination_id') && foreignKeys.length === 0) return;

  // Prefer a value already snapshotted by a partial build, then the alert row,
  // then a safe default for the rare row whose alert is already gone.
  const source = (column: string, fallback: string): string =>
    names.has(column) ? `d.${column}` : fallback;
  const snapshot = (column: string, alertColumn: string, fallback: string): string =>
    `COALESCE(${source(column, 'NULL')}, a.${alertColumn}, ${fallback})`;
  const acknowledged = names.has('alert_acknowledged_at')
    ? 'COALESCE(d.alert_acknowledged_at, a.acknowledged_at)'
    : 'a.acknowledged_at';

  db.transaction(() => {
    db.exec('ALTER TABLE budget_alert_deliveries RENAME TO budget_alert_deliveries_legacy');
    db.exec(BUDGET_DELIVERIES_DDL);
    db.exec(
      `INSERT INTO budget_alert_deliveries
         (id, alert_id, scope, scope_id, threshold, alert_at_percent, budget_usd,
          spend_usd, unknown_cost_turns, alert_period_start, alert_created_at,
          alert_acknowledged_at, channel, destination_id, format, destination_hash,
          status, attempts, next_attempt_at, last_error, created_at, updated_at, delivered_at)
       SELECT d.id,
              d.alert_id,
              ${snapshot('scope', 'scope', "'overall'")},
              ${snapshot('scope_id', 'scope_id', "''")},
              ${snapshot('threshold', 'threshold', "'warning'")},
              ${snapshot('alert_at_percent', 'alert_at_percent', '0')},
              ${snapshot('budget_usd', 'budget_usd', '0')},
              ${snapshot('spend_usd', 'spend_usd', '0')},
              ${snapshot('unknown_cost_turns', 'unknown_cost_turns', '0')},
              ${snapshot('alert_period_start', 'period_start', 'd.created_at')},
              ${snapshot('alert_created_at', 'created_at', 'd.created_at')},
              ${acknowledged},
              d.channel,
              ${source('destination_id', 'd.channel')},
              d.format,
              d.destination_hash,
              d.status,
              d.attempts,
              d.next_attempt_at,
              d.last_error,
              d.created_at,
              d.updated_at,
              d.delivered_at
         FROM budget_alert_deliveries_legacy d
         LEFT JOIN budget_alerts a ON a.id = d.alert_id`,
    );
    db.exec('DROP TABLE budget_alert_deliveries_legacy');
  })();
}

/**
 * SQLite cannot alter the event-kind CHECK in place. Rebuild an older table
 * once so `spend.override` can be enqueued, preserving every delivery row.
 */
function migrateNotificationEventDeliveries(db: Db): void {
  const table = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notification_event_deliveries'",
    )
    .get() as { sql: string } | undefined;
  if (!table || table.sql.includes("'spend.override'")) return;

  db.transaction(() => {
    db.exec(
      'ALTER TABLE notification_event_deliveries RENAME TO notification_event_deliveries_legacy',
    );
    db.exec(NOTIFICATION_EVENT_DELIVERIES_DDL);
    db.exec(
      `INSERT INTO notification_event_deliveries
         (id, dedupe_key, kind, cell_id, channel, format, destination_hash, payload_json,
          status, attempts, next_attempt_at, last_error, created_at, updated_at, delivered_at)
       SELECT id, dedupe_key, kind, cell_id, channel, format, destination_hash, payload_json,
              status, attempts, next_attempt_at, last_error, created_at, updated_at, delivered_at
         FROM notification_event_deliveries_legacy`,
    );
    db.exec('DROP TABLE notification_event_deliveries_legacy');
  })();
}

/**
 * SQLite cannot add a column to a WITHOUT ROWID primary key. Rebuild the
 * rollup table once so old daily rows keep their totals under the empty
 * segment; new rollups then carry the real segment id.
 */
function migrateUsageDailySegment(db: Db): void {
  const columns = db
    .prepare('PRAGMA table_info(usage_daily)')
    .all() as Array<{ name: string }>;
  if (columns.length === 0 || columns.some((column) => column.name === 'segment')) {
    return;
  }

  db.transaction(() => {
    db.exec('ALTER TABLE usage_daily RENAME TO usage_daily_legacy');
    db.exec(`CREATE TABLE usage_daily (
      day_start            INTEGER NOT NULL,
      scope                TEXT NOT NULL,
      cell_id              TEXT NOT NULL DEFAULT '',
      request_id           TEXT NOT NULL DEFAULT '',
      model                TEXT NOT NULL DEFAULT '',
      segment              TEXT NOT NULL DEFAULT '',
      turns                INTEGER NOT NULL,
      input_tokens         INTEGER NOT NULL,
      output_tokens        INTEGER NOT NULL,
      cache_read_tokens    INTEGER NOT NULL,
      cache_write_tokens   INTEGER NOT NULL,
      reasoning_tokens     INTEGER NOT NULL,
      reported_cost_usd    REAL,
      reported_cost_turns  INTEGER NOT NULL,
      estimated_cost_usd   REAL,
      estimated_cost_turns INTEGER NOT NULL,
      PRIMARY KEY (day_start, scope, cell_id, request_id, model, segment)
    ) WITHOUT ROWID`);
    db.exec(
      `INSERT INTO usage_daily
         (day_start, scope, cell_id, request_id, model, segment, turns,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          reasoning_tokens, reported_cost_usd, reported_cost_turns,
          estimated_cost_usd, estimated_cost_turns)
       SELECT day_start, scope, cell_id, request_id, model, '', turns,
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
              reasoning_tokens, reported_cost_usd, reported_cost_turns,
              estimated_cost_usd, estimated_cost_turns
         FROM usage_daily_legacy`,
    );
    db.exec('DROP TABLE usage_daily_legacy');
  })();
}

/**
 * Add cache-presence turn counts to daily rows written before the signal
 * existed. Legacy rows are treated as reported so an upgrade preserves the old
 * display instead of turning all history unknown.
 */
function migrateUsageDailyCachePresence(db: Db): void {
  const columns = db
    .prepare('PRAGMA table_info(usage_daily)')
    .all() as Array<{ name: string }>;
  if (columns.length === 0) return;
  const missing = ['cache_read_reported_turns', 'cache_write_reported_turns'].filter(
    (name) => !columns.some((column) => column.name === name),
  );
  if (missing.length === 0) return;

  db.transaction(() => {
    for (const name of missing) {
      db.exec(`ALTER TABLE usage_daily ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
    }
    db.exec(`UPDATE usage_daily SET ${missing.map((name) => `${name} = turns`).join(', ')}`);
  })();
}

/**
 * SQLite cannot add a primary-key column in place. Rebuild the daily rollup
 * once so source is part of the grouping key; every legacy row becomes the
 * structured-turn source so historical totals stay unchanged.
 */
function migrateUsageDailySource(db: Db): void {
  const columns = db
    .prepare('PRAGMA table_info(usage_daily)')
    .all() as Array<{ name: string }>;
  if (columns.length === 0 || columns.some((column) => column.name === 'source')) {
    return;
  }

  db.transaction(() => {
    db.exec('ALTER TABLE usage_daily RENAME TO usage_daily_legacy');
    db.exec(`CREATE TABLE usage_daily (
      day_start            INTEGER NOT NULL,
      scope                TEXT NOT NULL,
      cell_id              TEXT NOT NULL DEFAULT '',
      request_id           TEXT NOT NULL DEFAULT '',
      model                TEXT NOT NULL DEFAULT '',
      segment              TEXT NOT NULL DEFAULT '',
      source               TEXT NOT NULL DEFAULT 'turn',
      turns                INTEGER NOT NULL,
      input_tokens         INTEGER NOT NULL,
      output_tokens        INTEGER NOT NULL,
      cache_read_tokens    INTEGER NOT NULL,
      cache_write_tokens   INTEGER NOT NULL,
      cache_read_reported_turns  INTEGER NOT NULL DEFAULT 0,
      cache_write_reported_turns INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens     INTEGER NOT NULL,
      reported_cost_usd    REAL,
      reported_cost_turns  INTEGER NOT NULL,
      estimated_cost_usd   REAL,
      estimated_cost_turns INTEGER NOT NULL,
      PRIMARY KEY (day_start, scope, cell_id, request_id, model, segment, source)
    ) WITHOUT ROWID`);
    db.exec(
      `INSERT INTO usage_daily
         (day_start, scope, cell_id, request_id, model, segment, source, turns,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          cache_read_reported_turns, cache_write_reported_turns,
          reasoning_tokens, reported_cost_usd, reported_cost_turns,
          estimated_cost_usd, estimated_cost_turns)
       SELECT day_start, scope, cell_id, request_id, model, segment, 'turn', turns,
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
              cache_read_reported_turns, cache_write_reported_turns,
              reasoning_tokens, reported_cost_usd, reported_cost_turns,
              estimated_cost_usd, estimated_cost_turns
         FROM usage_daily_legacy`,
    );
    db.exec('DROP TABLE usage_daily_legacy');
  })();
}

/**
 * Add the model that ran each segment turn. New writes carry it explicitly;
 * old rows are admitted as the unknown-model bucket. When the matching usage
 * event survived retention, backfill from it so recent history stays usable
 * under a model filter. Never guess when the event is gone or had no model.
 */
function migrateSegmentTurnModel(db: Db): void {
  const columns = db
    .prepare('PRAGMA table_info(request_segment_turns)')
    .all() as Array<{ name: string }>;
  if (columns.length === 0 || columns.some((column) => column.name === 'model')) {
    return;
  }
  const eventColumns = db
    .prepare('PRAGMA table_info(usage_events)')
    .all() as Array<{ name: string }>;
  const canBackfill = eventColumns.some((column) => column.name === 'model');

  db.transaction(() => {
    db.exec("ALTER TABLE request_segment_turns ADD COLUMN model TEXT NOT NULL DEFAULT ''");
    if (canBackfill) {
      db.exec(
        `UPDATE request_segment_turns
            SET model = COALESCE(
                  (SELECT e.model FROM usage_events e
                    WHERE e.turn_id = request_segment_turns.turn_id),
                  '')
          WHERE EXISTS (SELECT 1 FROM usage_events e
                         WHERE e.turn_id = request_segment_turns.turn_id)`,
      );
    }
  })();
}

/**
 * Recover the model a historical turn ran with from its retained raw usage
 * event. A turn and its usage event share `turn_id`, but the cycle-time ledger
 * gained `model` later, so rows recorded by an older build start in the unknown
 * bucket. Retention deletes raw events, so only turns whose event still exists
 * can be recovered; the rest stay unknown.
 *
 * The marker makes this a one-time pass. Without it, blank rows whose event was
 * pruned would be rescanned on every startup forever.
 */
function backfillSegmentTurnModels(db: Db): void {
  // Mirror `migrateSegmentTurnModel`: a pre-usage-model database has nothing to
  // copy, and reading `usage_events.model` there would abort the migration.
  const eventColumns = db
    .prepare('PRAGMA table_info(usage_events)')
    .all() as Array<{ name: string }>;
  if (!eventColumns.some((column) => column.name === 'model')) return;

  const done = db
    .prepare('SELECT 1 AS done FROM usage_segment_model_backfill_state WHERE id = 1')
    .get();
  if (done) return;

  db.transaction(() => {
    db.prepare(
      `UPDATE request_segment_turns
          SET model = (
            SELECT usage_events.model
              FROM usage_events
             WHERE usage_events.turn_id = request_segment_turns.turn_id
               AND usage_events.model IS NOT NULL
               AND usage_events.model <> ''
             LIMIT 1
          )
        WHERE model = ''
          AND EXISTS (
            SELECT 1
              FROM usage_events
             WHERE usage_events.turn_id = request_segment_turns.turn_id
               AND usage_events.model IS NOT NULL
               AND usage_events.model <> ''
          )`,
    ).run();
    db.prepare(
      'INSERT INTO usage_segment_model_backfill_state (id, completed_at) VALUES (1, ?)',
    ).run(Date.now());
  })();
}

export function migrate(db: Db): void {
  db.exec(BASE_SCHEMA);
  // Older event tables may lack `cell_id`; add every column before the event
  // kind rebuild so the copy can preserve it.
  for (const [table, column, ddl] of COLUMNS) addColumn(db, table, column, ddl);
  migrateBudgetDeliveries(db);
  migrateUsageDailySegment(db);
  migrateUsageDailyCachePresence(db);
  migrateUsageDailySource(db);
  migrateSegmentTurnModel(db);
  migrateNotificationEventDeliveries(db);
  db.prepare(
    'INSERT OR IGNORE INTO usage_rollup_state (id, rolled_through) VALUES (1, 0)',
  ).run();

  // Indexes come after the cell_id migration: an index on a column that does
  // not exist yet fails on databases written by an older build.
  db.exec('CREATE INDEX IF NOT EXISTS idx_requests_state ON requests(state)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_requests_cell ON requests(cell_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_kb_entries_request ON kb_entries(request_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_master_events_created ON master_events(created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_master_events_request ON master_events(request_id)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_cell_summaries_cell_created ON cell_summaries(cell_id, created_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_cell_summaries_created ON cell_summaries(created_at)',
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events(created_at)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_usage_events_cell_created ON usage_events(cell_id, created_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_usage_events_request_created ON usage_events(request_id, created_at)',
  );
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_events_turn ON usage_events(turn_id)');
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_request_segment_visits_request
       ON request_segment_visits(request_id, exited_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_request_segment_visits_cell
       ON request_segment_visits(cell_id, segment, entered_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_request_segment_turns_cell
       ON request_segment_turns(cell_id, segment, started_at)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_request_segment_visits_exited
       ON request_segment_visits(exited_at)
      WHERE exited_at IS NOT NULL`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_request_segment_turns_ended
       ON request_segment_turns(ended_at)`,
  );
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_alerts_identity
       ON budget_alerts(scope, scope_id, period_start, threshold, budget_usd, alert_at_percent)`,
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_budget_alerts_created ON budget_alerts(created_at)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_budget_alerts_acknowledged ON budget_alerts(acknowledged_at)',
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_budget_alert_deliveries_due
       ON budget_alert_deliveries(status, next_attempt_at)`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_budget_alert_deliveries_created ON budget_alert_deliveries(created_at)',
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_budget_alert_deliveries_alert
       ON budget_alert_deliveries(alert_id)`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_notification_event_deliveries_due
       ON notification_event_deliveries(status, next_attempt_at)`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_notification_event_deliveries_created ON notification_event_deliveries(created_at)',
  );
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_spend_cap_overrides_active
       ON spend_cap_overrides(scope, scope_id, period_start)
       WHERE revoked_at IS NULL`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_spend_cap_overrides_period
       ON spend_cap_overrides(period_start, expires_at)`,
  );
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_model_pricing_model_effective ON model_pricing(model, effective_from)',
  );

  // After the model columns exist and after `idx_usage_events_turn`, so the
  // one-time join has its index.
  backfillSegmentTurnModels(db);
}

/** A persisted `working` cannot survive a restart, because no child does. */
export function reconcile(db: Db): number {
  const result = db
    .prepare("UPDATE requests SET agent_status = 'idle' WHERE agent_status = 'working'")
    .run();
  return result.changes;
}

/** Force an existing database file and its SQLite sidecars owner-only. */
function hardenDbFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    ensurePrivateFile(`${dbPath}${suffix}`);
  }
}

export function openDb(dbPath: string): Db {
  const inMemory = dbPath === ':memory:';
  if (!inMemory) {
    mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    // Tighten the database before SQLite opens it so new -wal/-shm sidecars
    // inherit its mode; the second pass repairs sidecars already on disk.
    ensurePrivateFile(dbPath);
  }
  const db = new Database(dbPath);
  if (!inMemory) ensurePrivateFile(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  if (!inMemory) hardenDbFiles(dbPath);
  migrate(db);
  reconcile(db);
  return db;
}

export interface OpenExistingDbOptions {
  /**
   * Use SQLite's read-only flag. The connection cannot write database content
   * or recover/checkpoint a WAL.
   */
  readonly?: boolean;
  /**
   * Force the database and sidecars to 0600 before and after opening. Defaults
   * to true. Pass false for a read-only inspection that must not chmod files the
   * caller does not own.
   */
  harden?: boolean;
}

/**
 * Open an existing database without migrating or reconciling it.
 *
 * For maintenance paths that must not change a live brain. By default the
 * database is tightened before SQLite opens it so new sidecars inherit its mode,
 * and the sweep after opening repairs sidecars already on disk. Pass
 * `{ readonly: true }` for dry runs that must not write content or recover or
 * checkpoint the WAL. Pass `{ harden: false }` to skip the owner-only sweep when
 * the caller may only have read access.
 */
export function openExistingDb(dbPath: string, options: OpenExistingDbOptions = {}): Db {
  const harden = options.harden !== false;
  if (harden) ensurePrivateFile(dbPath);
  const db = new Database(dbPath, {
    fileMustExist: true,
    readonly: options.readonly === true,
  });
  if (harden) hardenDbFiles(dbPath);
  return db;
}
