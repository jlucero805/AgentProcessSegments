import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeTranscriptFile,
  initializeClaudeState,
  initializeOpencodeState,
  readClaudeHumanUsage,
  readOpencodeHumanUsage,
} from '../src/usage/harness-usage.js';
import { UsageRollups } from '../src/usage/rollups.js';
import { createHarness, resultLine, initLine, settle, type Harness } from './helpers.js';
import { tmpDir } from './tmp.js';

const CLAUDE_MODEL = 'claude-sonnet-4-5';
let active: Harness | null = null;

afterEach(() => {
  active?.db.close();
  active = null;
});

function claudeAssistant(
  model: string,
  usage: Record<string, number>,
  timestamp = '2026-12-11T00:00:00.000Z',
): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp,
    message: { model, usage },
  });
}

function claudeCostState(totalCostUSD: number, model: string): string {
  return JSON.stringify({
    type: 'cost-state',
    totalCostUSD,
    modelUsage: { [model]: { costUSD: totalCostUSD } },
  });
}

describe('Claude harness usage adapter', () => {
  it('records only completed appended messages and advances the cursor', () => {
    const dir = tmpDir('claude-usage');
    const file = path.join(dir, 'session.jsonl');
    const state = initializeClaudeState(file, 'sess-claude');

    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-11T00:00:00.000Z' }),
        claudeAssistant(CLAUDE_MODEL, {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        }),
        claudeAssistant(CLAUDE_MODEL, {
          input_tokens: 20,
          output_tokens: 10,
          cache_read_input_tokens: 4,
          cache_creation_input_tokens: 2,
        }),
        claudeCostState(0.25, CLAUDE_MODEL),
        '',
      ].join('\n'),
    );

    const first = readClaudeHumanUsage(file, state);
    expect(first.unreadable).toBe(false);
    expect(first.events).toHaveLength(1);
    expect(first.events[0]).toMatchObject({
      model: CLAUDE_MODEL,
      usage: {
        inputTokens: 30,
        outputTokens: 15,
        cacheReadTokens: 4,
        cacheWriteTokens: 2,
        cacheReadReported: true,
        cacheWriteReported: true,
        costUsd: 0.25,
      },
    });
    expect(first.state.cursor).toBe(Buffer.byteLength(readFileSync(file, 'utf8')));

    const second = readClaudeHumanUsage(file, first.state);
    expect(second.events).toEqual([]);
    expect(second.state.cursor).toBe(first.state.cursor);
  });

  it('returns an empty result when the transcript cannot be read', () => {
    const file = path.join(tmpDir('claude-unreadable'), 'session.jsonl');
    mkdirSync(file);
    const result = readClaudeHumanUsage(file, {
      harness: 'claude',
      sessionId: 'sess-unreadable',
      cursor: 0,
    });
    expect(result.unreadable).toBe(true);
    expect(result.events).toEqual([]);
  });

  it('leaves a partial line for the next pass and subtracts the prior cost baseline', () => {
    const dir = tmpDir('claude-partial');
    const file = path.join(dir, 'session.jsonl');
    const state = initializeClaudeState(file, 'sess-partial');

    writeFileSync(file, `${claudeAssistant(CLAUDE_MODEL, { input_tokens: 7, output_tokens: 3 })}\n`);
    const first = readClaudeHumanUsage(file, state);
    expect(first.events[0]?.usage.inputTokens).toBe(7);

    const partial = claudeCostState(0.4, CLAUDE_MODEL);
    appendFileSync(file, partial.slice(0, partial.length - 3));
    const pending = readClaudeHumanUsage(file, first.state);
    expect(pending.events).toEqual([]);
    expect(pending.state.cursor).toBe(first.state.cursor);

    appendFileSync(file, `${partial.slice(partial.length - 3)}\n`);
    const completed = readClaudeHumanUsage(file, pending.state);
    expect(completed.events).toHaveLength(1);
    expect(completed.events[0]?.usage).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0.4,
    });
  });
});

function insertOpencodeMessage(
  db: Database.Database,
  seq: number,
  data: Record<string, unknown>,
): void {
  db.prepare(
    `INSERT OR REPLACE INTO session_message
       (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(`msg-${seq}`, 'ses-open', String(data['type'] ?? 'assistant'), seq, seq, seq, JSON.stringify(data));
}

function opencodeAssistant(completed: boolean, tokens: Record<string, unknown>, cost: number): Record<string, unknown> {
  return {
    type: 'assistant',
    time: { created: 1000 + Number(tokens['input']), ...(completed ? { completed: 2000 } : {}) },
    model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' },
    tokens,
    cost,
  };
}

describe('OpenCode harness usage adapter', () => {
  it('reads completed assistant messages from the v2 store and waits on streaming rows', () => {
    const dir = tmpDir('opencode-usage');
    const dbPath = path.join(dir, 'opencode.db');
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    )`);
    const state = initializeOpencodeState(dbPath, 'ses-open');

    insertOpencodeMessage(db, 1, { type: 'user' });
    insertOpencodeMessage(
      db,
      2,
      opencodeAssistant(
        true,
        { input: 10, output: 5, reasoning: 1, cache: { read: 0, write: 0 } },
        0.01,
      ),
    );
    insertOpencodeMessage(
      db,
      3,
      opencodeAssistant(true, { input: 20, output: 10, reasoning: 2, cache: { read: 3, write: 1 } }, 0.02),
    );
    insertOpencodeMessage(
      db,
      4,
      opencodeAssistant(false, { input: 99, output: 99, reasoning: 0, cache: { read: 0, write: 0 } }, 0.5),
    );

    const first = readOpencodeHumanUsage(dbPath, state);
    expect(first.unreadable).toBe(false);
    expect(first.events).toHaveLength(1);
    expect(first.events[0]).toMatchObject({
      model: 'opencode-go/deepseek-v4.1-flash',
      usage: {
        inputTokens: 30,
        outputTokens: 15,
        reasoningTokens: 3,
        cacheReadTokens: 3,
        cacheWriteTokens: 1,
        cacheReadReported: true,
        cacheWriteReported: true,
        costUsd: 0.03,
      },
    });
    expect(first.state.cursor).toBe(3);

    insertOpencodeMessage(
      db,
      4,
      opencodeAssistant(true, { input: 99, output: 99, reasoning: 0, cache: { read: 0, write: 0 } }, 0.5),
    );
    const second = readOpencodeHumanUsage(dbPath, first.state);
    expect(second.events[0]?.usage).toMatchObject({ inputTokens: 99, costUsd: 0.5 });
    expect(second.state.cursor).toBe(4);

    const third = readOpencodeHumanUsage(dbPath, second.state);
    expect(third.events).toEqual([]);
    db.close();
  });

  it('returns an empty result when the store cannot be opened', () => {
    const dbPath = path.join(tmpDir('opencode-unreadable'), 'opencode.db');
    writeFileSync(dbPath, 'not a sqlite database');
    const result = readOpencodeHumanUsage(dbPath, {
      harness: 'opencode',
      sessionId: 'ses-unreadable',
      cursor: 0,
    });
    expect(result.unreadable).toBe(true);
    expect(result.events).toEqual([]);
  });
});

describe('usage source', () => {
  it('keeps human_tui rows separate through the daily rollup and query filter', () => {
    active = createHarness();
    const h = active;
    const day = Date.UTC(2026, 0, 1);
    const base = {
      sessionId: 'source-session',
      scope: 'request' as const,
      cellId: null,
      requestId: 'source-request',
      model: 'source-model',
      effort: null,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadReported: true,
      cacheWriteReported: true,
      reasoningTokens: 0,
      costUsd: null,
      segment: 'plan' as const,
    };
    h.usage.record({ ...base, turnId: 'source-human', source: 'human_tui', createdAt: day + 1 });
    h.usage.record({ ...base, turnId: 'source-turn', source: 'turn', createdAt: day + 2 });

    const rollups = new UsageRollups(h.db);
    rollups.rollupThrough(day + 24 * 60 * 60 * 1000);
    const human = h.usage.query({
      from: day,
      to: day + 24 * 60 * 60 * 1000,
      source: 'human_tui',
    });
    expect(human.totals.turns).toBe(1);
    expect(human.totals.inputTokens).toBe(1);
    expect(
      (h.db.prepare("SELECT source, turns FROM usage_daily WHERE source = 'human_tui'").get() as
        | { source: string; turns: number }
        | undefined),
    ).toEqual({ source: 'human_tui', turns: 1 });
  }, 30_000);
});

describe('human TUI usage recording', () => {
  it('writes source=human_tui without a segment turn and offsets the next Claude delta', async () => {
    const logs = tmpDir('engine-human-logs');
    active = createHarness(
      () => [
        initLine('sess-human'),
        resultLine('done', { input_tokens: 120, output_tokens: 45 }, 0.6),
      ],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { claudeProjectsDir: logs },
    );
    const h = active;
    const request = h.repo.create({ title: 'Human usage' });
    const prepared = await h.engine.prepareInteractive(request.id);
    h.engine.resetHumanTuiCursor(request.id, 'claude', prepared.sessionId);

    const file = claudeTranscriptFile(logs, prepared.command.cwd, prepared.sessionId);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'user' }),
        claudeAssistant(CLAUDE_MODEL, { input_tokens: 100, output_tokens: 40 }),
        claudeCostState(0.5, CLAUDE_MODEL),
        '',
      ].join('\n'),
    );

    expect(h.engine.captureHumanTuiUsage(request.id)).toBe(1);
    const humanRows = h.db
      .prepare(
        `SELECT scope, source, cell_id, request_id, input_tokens, output_tokens, cost_usd, segment
           FROM usage_events WHERE source = 'human_tui'`,
      )
      .all() as Array<Record<string, unknown>>;
    expect(humanRows).toEqual([
      {
        scope: 'request',
        source: 'human_tui',
        cell_id: null,
        request_id: request.id,
        input_tokens: 100,
        output_tokens: 40,
        cost_usd: 0.5,
        segment: 'intake',
      },
    ]);
    expect(
      (h.db.prepare('SELECT COUNT(*) AS count FROM request_segment_turns').get() as { count: number })
        .count,
    ).toBe(0);

    const turn = await h.engine.start(request.id);
    await turn.promise;
    await settle();

    const turns = h.db
      .prepare(
        `SELECT source, input_tokens, output_tokens, cost_usd
           FROM usage_events WHERE source = 'turn'`,
      )
      .all() as Array<Record<string, unknown>>;
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      source: 'turn',
      input_tokens: 20,
      output_tokens: 5,
    });
    expect(turns[0]?.cost_usd).toBeCloseTo(0.1);
  }, 30_000);
});
