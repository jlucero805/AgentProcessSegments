import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CAPTURE_FONT_FACES,
  loadCaptureFonts,
  readCaptureFontState,
  waitForCaptureFonts,
} from './screenshot-fonts.mjs';

const INTER = 'Inter';
const MONO = 'JetBrains Mono';
const SYMBOLS = 'Noto Sans Symbols 2';
const MATH = 'Noto Sans Math';

/** A FontFaceSet stand-in with the iteration, status, and check() the reader uses. */
function fakeFonts({ status = 'loaded', faces = [], check = true, onCheck } = {}) {
  return {
    status,
    *[Symbol.iterator]() {
      yield* faces;
    },
    check(query, text) {
      if (typeof onCheck === 'function') onCheck(query, text);
      return check;
    },
  };
}

function face(status, { family = INTER, style = 'normal', weight = '100 900' } = {}) {
  return { family, style, weight, status };
}

function readyFamily(family) {
  if (family === INTER) {
    return {
      status: 'loaded',
      faces: [
        face('loaded', { family: INTER, style: 'normal', weight: '100 900' }),
        face('loaded', { family: INTER, style: 'italic', weight: '100 900' }),
      ],
      check: true,
    };
  }
  if (family === MONO) {
    return {
      status: 'loaded',
      faces: [
        face('loaded', { family: MONO, style: 'normal', weight: '400' }),
        face('loaded', { family: MONO, style: 'normal', weight: '700' }),
      ],
      check: true,
    };
  }
  return {
    status: 'loaded',
    faces: [face('loaded', { family, style: 'normal', weight: '400' })],
    check: true,
  };
}

function readyStates() {
  return {
    [INTER]: readyFamily(INTER),
    [MONO]: readyFamily(MONO),
    [SYMBOLS]: readyFamily(SYMBOLS),
    [MATH]: readyFamily(MATH),
  };
}

/**
 * A page whose `evaluate` runs the real serialized functions against a fake
 * document, so the family filter, explicit loads, and every status path are
 * exercised. `states` maps a family to one spec or an array of specs (one per
 * poll).
 */
function fakePage(states, { loadError, onLoad, onRead } = {}) {
  const page = {
    evaluations: 0,
    families: [],
    loads: [],
    loadTexts: [],
    perFamily: new Map(),
    async evaluate(fn, arg) {
      if (fn === loadCaptureFonts) {
        const queries = [];
        const doc = {
          fonts: {
            load(query, text) {
              queries.push(query);
              page.loadTexts.push([query, text]);
              return loadError ? Promise.reject(loadError) : Promise.resolve([]);
            },
          },
        };
        await fn(arg, doc);
        page.loads.push(...queries);
        if (typeof onLoad === 'function') onLoad(arg, queries);
        return undefined;
      }
      if (fn === readCaptureFontState) {
        page.evaluations += 1;
        const family = typeof arg === 'string' ? arg : arg.family;
        page.families.push(family);
        const index = page.perFamily.get(family) ?? 0;
        page.perFamily.set(family, index + 1);
        const spec = states[family];
        if (!spec) throw new Error(`no fake font state for ${family}`);
        const chosen = Array.isArray(spec) ? spec[Math.min(index, spec.length - 1)] : spec;
        if (typeof onRead === 'function') onRead(fn, family);
        return fn(arg, { fonts: fakeFonts(chosen) });
      }
      throw new Error('unexpected page.evaluate call');
    },
  };
  return page;
}

function clock() {
  let now = 0;
  return {
    now: () => now,
    async sleep(ms) {
      now += ms;
    },
  };
}

test('the reader reports the document status, the matching faces, and check()', () => {
  const queries = [];
  const state = readCaptureFontState(INTER, {
    fonts: fakeFonts({
      status: 'loaded',
      faces: [
        face('loaded'),
        face('loaded', { family: 'DejaVu Sans', style: 'normal', weight: '400' }),
        face('loaded', { style: 'italic' }),
      ],
      onCheck: (query) => queries.push(query),
    }),
  });

  assert.equal(state.status, 'loaded');
  assert.deepEqual(
    state.faces.map((entry) => entry.style),
    ['normal', 'italic'],
    'only faces of the requested family are reported',
  );
  assert.equal(state.check, true);
  assert.deepEqual(queries, ['16px "Inter"']);
});

test('the reader tolerates a document without a FontFaceSet', () => {
  assert.deepEqual(readCaptureFontState('Inter', {}), {
    family: 'Inter',
    status: 'unavailable',
    faces: [],
    check: null,
  });
  assert.deepEqual(readCaptureFontState('Inter', null), {
    family: 'Inter',
    status: 'unavailable',
    faces: [],
    check: null,
  });
});

test('the reader matches a quoted family name and ignores other families', () => {
  const state = readCaptureFontState('inter', {
    fonts: fakeFonts({ faces: [face('loaded', { family: '"Inter"' })] }),
  });

  assert.equal(state.faces.length, 1);
  assert.equal(state.faces[0].family, '"Inter"');
});

test('the reader uses a family sample for check() when the face has a unicode-range', () => {
  const calls = [];
  const state = readCaptureFontState(
    { family: SYMBOLS, text: '☰' },
    {
      fonts: fakeFonts({
        faces: [face('loaded', { family: SYMBOLS, weight: '400' })],
        onCheck: (query, text) => calls.push({ query, text }),
      }),
    },
  );

  assert.equal(state.check, true);
  assert.deepEqual(calls, [{ query: '16px "Noto Sans Symbols 2"', text: '☰' }]);
});

test('the wait explicitly loads every declared face, then proves every family ready', async () => {
  const page = fakePage(readyStates());

  const states = await waitForCaptureFonts(page, {
    now: clock().now,
    sleep: clock().sleep,
  });

  assert.deepEqual(
    page.loads,
    CAPTURE_FONT_FACES.flatMap((family) => family.faces.map((entry) => entry.query)),
  );
  assert.deepEqual(
    states.map((state) => state.family),
    CAPTURE_FONT_FACES.map((family) => family.family),
  );

  for (const family of CAPTURE_FONT_FACES.filter((entry) => entry.text)) {
    assert.ok(
      page.loadTexts.some(
        ([query, text]) => query === family.faces[0].query && text === family.text,
      ),
      `${family.family} must load with a glyph sample`,
    );
  }
});

test('the wait polls through loading faces instead of accepting one loaded family', async () => {
  const time = clock();
  const states = readyStates();
  states[MONO] = [
    { ...readyFamily(MONO), status: 'loading', faces: [face('loading', { family: MONO, weight: '400' })] },
    { ...readyFamily(MONO), status: 'loading', faces: [face('loaded', { family: MONO, weight: '400' })] },
    readyFamily(MONO),
  ];
  const page = fakePage(states);

  await waitForCaptureFonts(page, {
    pollMs: 10,
    timeoutMs: 1_000,
    now: time.now,
    sleep: time.sleep,
  });

  assert.ok(page.evaluations > CAPTURE_FONT_FACES.length, 'a loading family must be polled again');
});

test('the wait fails when a mono face never loads, naming the family and source', async () => {
  const time = clock();
  const states = readyStates();
  states[MONO] = {
    ...readyFamily(MONO),
    faces: [face('loaded', { family: MONO, weight: '400' })],
  };
  const page = fakePage(states);

  await assert.rejects(
    () =>
      waitForCaptureFonts(page, {
        pollMs: 10,
        timeoutMs: 30,
        now: time.now,
        sleep: time.sleep,
      }),
    (error) => {
      assert.match(error.message, /bundled capture fonts never became ready/);
      assert.match(error.message, /JetBrains Mono:/);
      assert.match(error.message, /missing faces: normal 700/);
      assert.match(error.message, /\/fonts\/JetBrainsMono-Bold\.woff2/);
      assert.match(error.message, /npm run build/);
      return true;
    },
  );
});

test('the wait fails when a symbol face never loads, naming the family and source', async () => {
  const time = clock();
  const states = readyStates();
  states[SYMBOLS] = {
    ...readyFamily(SYMBOLS),
    faces: [],
  };
  const page = fakePage(states);

  await assert.rejects(
    () =>
      waitForCaptureFonts(page, {
        pollMs: 10,
        timeoutMs: 30,
        now: time.now,
        sleep: time.sleep,
      }),
    (error) => {
      assert.match(error.message, /Noto Sans Symbols 2:/);
      assert.match(error.message, /missing faces: normal 400/);
      assert.match(error.message, /\/fonts\/NotoSansSymbols2-Regular\.woff2/);
      return true;
    },
  );
});

test('the wait reports a face that errored, which is what a missing font decodes to', async () => {
  const time = clock();
  const states = readyStates();
  states[MONO] = {
    ...readyFamily(MONO),
    faces: [
      face('loaded', { family: MONO, weight: '400' }),
      face('error', { family: MONO, weight: '700' }),
    ],
  };
  const page = fakePage(states);

  await assert.rejects(
    () =>
      waitForCaptureFonts(page, {
        pollMs: 10,
        timeoutMs: 30,
        now: time.now,
        sleep: time.sleep,
      }),
    (error) => {
      assert.match(error.message, /normal 700 error/);
      assert.match(error.message, /\/fonts\/JetBrainsMono-Bold\.woff2/);
      return true;
    },
  );
});

test('the wait fails when no @font-face matches, even though check() reports true', async () => {
  const time = clock();
  const states = readyStates();
  states[INTER] = {
    status: 'loaded',
    faces: [face('loaded', { family: 'DejaVu Sans', weight: '400' })],
    check: true,
  };
  const page = fakePage(states);

  await assert.rejects(
    () =>
      waitForCaptureFonts(page, {
        pollMs: 10,
        timeoutMs: 30,
        now: time.now,
        sleep: time.sleep,
      }),
    (error) => {
      assert.match(error.message, /Inter:/);
      assert.match(error.message, /faces: none/);
      assert.match(error.message, /check\('16px "Inter"'\): true/);
      return true;
    },
  );
});

test('a probe that throws is reported instead of burning the whole timeout', async () => {
  const page = {
    async evaluate(fn) {
      if (fn === loadCaptureFonts) return undefined;
      throw new Error('Execution context was destroyed');
    },
  };

  await assert.rejects(
    () => waitForCaptureFonts(page, { timeoutMs: 1_000 }),
    (error) => {
      assert.match(error.message, /reading the font state failed/);
      assert.match(error.message, /Execution context was destroyed/);
      return true;
    },
  );
});

test('a load that throws is reported before the poll starts', async () => {
  const page = {
    async evaluate(fn) {
      if (fn === loadCaptureFonts) throw new Error('document is gone');
      throw new Error('must not read');
    },
  };

  await assert.rejects(
    () => waitForCaptureFonts(page, { timeoutMs: 1_000 }),
    (error) => {
      assert.match(error.message, /loading the font faces failed/);
      assert.match(error.message, /document is gone/);
      return true;
    },
  );
});
