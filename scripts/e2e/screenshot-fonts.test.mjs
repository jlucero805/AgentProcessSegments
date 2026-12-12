import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CAPTURE_FONT_FAMILY,
  CAPTURE_FONT_SOURCES,
  readCaptureFontState,
  waitForCaptureFont,
} from './screenshot-fonts.mjs';

/** A FontFaceSet stand-in with the iteration, status, and check() the reader uses. */
function fakeFonts({ status = 'loaded', faces = [], check = true, onCheck } = {}) {
  return {
    status,
    *[Symbol.iterator]() {
      yield* faces;
    },
    check(query) {
      if (typeof onCheck === 'function') onCheck(query);
      return check;
    },
  };
}

function face(status, { family = 'Inter', style = 'normal', weight = '100 900' } = {}) {
  return { family, style, weight, status };
}

/**
 * A page whose `evaluate` runs the real serialized reader against a fake
 * document, so the family filter and every status path are exercised.
 */
function fakePage(documents, { onEvaluate } = {}) {
  const page = {
    evaluations: 0,
    families: [],
    async evaluate(fn, family) {
      page.evaluations += 1;
      page.families.push(family);
      if (typeof onEvaluate === 'function') onEvaluate(fn, family);
      const spec = documents[Math.min(page.evaluations - 1, documents.length - 1)];
      return fn(family, { fonts: fakeFonts(spec) });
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
  const state = readCaptureFontState(CAPTURE_FONT_FAMILY, {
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

test('the wait polls through a loading document and returns the loaded state', async () => {
  const time = clock();
  const page = fakePage([
    { status: 'loading', faces: [face('loading')], check: false },
    { status: 'loading', faces: [face('loaded')], check: true },
    { status: 'loaded', faces: [face('loaded')], check: true },
  ]);

  const state = await waitForCaptureFont(page, {
    pollMs: 10,
    timeoutMs: 1_000,
    now: time.now,
    sleep: time.sleep,
  });

  assert.equal(state.status, 'loaded');
  assert.equal(page.evaluations, 3, 'a loading document must not end the wait');
});

test('the wait evaluates the serialized reader with the configured family', async () => {
  const page = fakePage([{ status: 'loaded', faces: [face('loaded')] }], {
    onEvaluate: (fn, family) => {
      assert.equal(fn, readCaptureFontState);
      assert.equal(family, CAPTURE_FONT_FAMILY);
    },
  });

  await waitForCaptureFont(page, { now: clock().now, sleep: clock().sleep });

  assert.deepEqual(page.families, [CAPTURE_FONT_FAMILY]);
});

test('the wait fails when the face never leaves loading, naming the state and the fix', async () => {
  const time = clock();
  const page = fakePage([{ status: 'loading', faces: [face('loading')], check: false }]);

  await assert.rejects(
    () =>
      waitForCaptureFont(page, {
        pollMs: 10,
        timeoutMs: 30,
        now: time.now,
        sleep: time.sleep,
      }),
    (error) => {
      assert.match(error.message, /bundled Inter webfont never became ready/);
      assert.match(error.message, /document\.fonts\.status: loading/);
      assert.match(error.message, /normal 100 900 loading/);
      assert.match(error.message, /\/fonts\/InterVariable\.woff2/);
      assert.match(error.message, /npm run build/);
      return true;
    },
  );
  assert.ok(page.evaluations > 1, 'the wait must poll more than once before giving up');
});

test('the wait fails when no @font-face matches, even though check() reports true', async () => {
  const time = clock();
  const page = fakePage([
    // The trap: document.fonts.check() answers true for a family with no
    // matching face, so trusting it would let a renamed family pass silently.
    {
      status: 'loaded',
      faces: [face('loaded', { family: 'DejaVu Sans', weight: '400' })],
      check: true,
    },
  ]);

  await assert.rejects(
    () =>
      waitForCaptureFont(page, {
        pollMs: 10,
        timeoutMs: 20,
        now: time.now,
        sleep: time.sleep,
      }),
    (error) => {
      assert.match(error.message, /Inter faces: none/);
      assert.match(error.message, /check\('16px "Inter"'\): true/);
      return true;
    },
  );
});

test('the wait reports a face that errored, which is what a missing font decodes to', async () => {
  const time = clock();
  const page = fakePage([{ status: 'loaded', faces: [face('error')], check: false }]);

  await assert.rejects(
    () =>
      waitForCaptureFont(page, {
        pollMs: 10,
        timeoutMs: 20,
        now: time.now,
        sleep: time.sleep,
      }),
    (error) => {
      assert.match(error.message, /normal 100 900 error/);
      assert.match(error.message, new RegExp(CAPTURE_FONT_SOURCES.join('|')));
      return true;
    },
  );
});

test('a probe that throws is reported instead of burning the whole timeout', async () => {
  const page = {
    async evaluate() {
      throw new Error('Execution context was destroyed');
    },
  };

  await assert.rejects(
    () => waitForCaptureFont(page, { timeoutMs: 1_000 }),
    (error) => {
      assert.match(error.message, /reading the font state failed/);
      assert.match(error.message, /Execution context was destroyed/);
      return true;
    },
  );
});
