import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildFirstPrompt, joinPrompt } from '../src/clarify/prompts.js';
import type { Request } from '../src/domain/request.js';

function request(patch: Partial<Request> = {}): Request {
  return {
    id: 'req-1',
    title: 'Test request',
    body: '',
    state: 'dispatch',
    groomed: true,
    clarifyStarted: true,
    model: null,
    effort: null,
    targetRepo: null,
    acceptanceCriteria: null,
    context: null,
    skills: [],
    kbDigest: true,
    digest: null,
    agentStatus: 'none',
    unchecked: false,
    hcRunIds: [],
    branch: null,
    crUrl: null,
    cellId: null,
    harness: null,
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  };
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('first-turn prompt boundary', () => {
  it('keeps the stable groom prefix byte-identical across different requests', () => {
    const first = buildFirstPrompt({
      kind: 'groom',
      request: request({
        id: 'req-alpha',
        title: 'Alpha ticket',
        body: 'Alpha body',
        targetRepo: 'https://example.test/alpha',
        acceptanceCriteria: 'Alpha acceptance',
        context: 'Alpha context',
        branch: 'aps/alpha',
        cellId: 'cell-alpha',
      }),
    });
    const second = buildFirstPrompt({
      kind: 'groom',
      request: request({
        id: 'req-beta',
        title: 'Beta ticket',
        body: 'Beta body',
        targetRepo: 'https://example.test/beta',
        acceptanceCriteria: 'Beta acceptance',
        context: 'Beta context',
        branch: 'aps/beta',
        cellId: 'cell-beta',
      }),
    });

    expect(hash(first.stable)).toBe(hash(second.stable));
    expect(first.stable).not.toContain('req-alpha');
    expect(first.stable).not.toContain('req-beta');
    expect(first.stable).not.toContain('cell-alpha');
    expect(first.stable).not.toContain('cell-beta');

    for (const value of [
      'Alpha ticket',
      'Alpha body',
      'https://example.test/alpha',
      'Alpha acceptance',
      'Alpha context',
    ]) {
      expect(first.stable).not.toContain(value);
      expect(first.volatile).toContain(value);
    }
    for (const value of [
      'Beta ticket',
      'Beta body',
      'https://example.test/beta',
      'Beta acceptance',
      'Beta context',
    ]) {
      expect(second.stable).not.toContain(value);
      expect(second.volatile).toContain(value);
    }
  });

  it('puts intake instructions after the ticket in the volatile suffix', () => {
    const prompt = buildFirstPrompt({
      kind: 'groom',
      request: request({ title: 'Ticket title' }),
      extra: 'Cell policy detail',
    });

    expect(prompt.stable).not.toContain('Cell policy detail');
    expect(prompt.volatile).toContain('Cell policy detail');
    expect(prompt.volatile.indexOf('Ticket title')).toBeLessThan(
      prompt.volatile.indexOf('Cell policy detail'),
    );
  });

  it('joins the stable side before the volatile side', () => {
    expect(joinPrompt({ stable: 'STABLE', volatile: 'VOLATILE' })).toBe(
      'STABLE\n\nVOLATILE',
    );
    expect(joinPrompt({ stable: 'STABLE', volatile: '' })).toBe('STABLE');
  });

  it('keeps every scoped role brief stable across different session text', () => {
    const pairs = [
      [
        buildFirstPrompt({ kind: 'kb', text: 'first question' }),
        buildFirstPrompt({ kind: 'kb', text: 'second question' }),
      ],
      [
        buildFirstPrompt({ kind: 'master', text: 'first note', context: 'cell one' }),
        buildFirstPrompt({ kind: 'master', text: 'second note', context: 'cell two' }),
      ],
      [
        buildFirstPrompt({ kind: 'summary', text: 'first snapshot', context: 'cell one' }),
        buildFirstPrompt({ kind: 'summary', text: 'second snapshot', context: 'cell two' }),
      ],
      [
        buildFirstPrompt({ kind: 'setup', text: 'first draft' }),
        buildFirstPrompt({ kind: 'setup', text: 'second draft' }),
      ],
    ] as const;

    for (const [first, second] of pairs) {
      expect(hash(first.stable)).toBe(hash(second.stable));
      expect(first.volatile).not.toBe(second.volatile);
    }
  });
});

describe('dispatch prompt', () => {
  it('uses the branch stored on the request after the stable prefix', () => {
    const prompt = buildFirstPrompt({
      kind: 'dispatch',
      request: request({ branch: 'sbox/legacy' }),
    });

    expect(prompt.stable).not.toContain('sbox/legacy');
    expect(prompt.volatile).toContain('`sbox/legacy`');
    expect(joinPrompt(prompt)).toContain('`sbox/legacy`');
  });

  it('falls back to the canonical aps branch after the stable prefix', () => {
    const prompt = buildFirstPrompt({ kind: 'dispatch', request: request() });

    expect(prompt.stable).not.toContain('aps/req-1');
    expect(prompt.volatile).toContain('`aps/req-1`');
    expect(joinPrompt(prompt)).toContain('`aps/req-1`');
  });
});
