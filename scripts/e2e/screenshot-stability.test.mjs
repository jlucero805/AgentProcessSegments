import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCaptureFonts, readCaptureFontState } from './screenshot-fonts.mjs';
import {
  CAPTURE_STABILITY_CSS,
  captureStableShot,
  stabilizeDocument,
  stabilizePage,
} from './screenshot-stability.mjs';

function fakeDocument({ activeElement = null, selection = null } = {}) {
  const styles = [];
  const appended = [];
  const doc = {
    activeElement,
    body: { tagName: 'BODY' },
    head: {
      appendChild(node) {
        appended.push(node);
        styles.push(node);
      },
    },
    createElement(tag) {
      return { tag, id: '', textContent: '' };
    },
    getElementById(id) {
      return styles.find((style) => style.id === id) ?? null;
    },
  };
  if (selection) {
    doc.getSelection = () => selection;
  }
  return { doc, appended };
}

function fakePage({ fontStates = readyFontStates() } = {}) {
  const events = [];
  return {
    events,
    evaluate: async (...args) => {
      // The font loader, font probes, and paint freeze all arrive through
      // page.evaluate; tell them apart by the serialized function.
      if (args[0] === loadCaptureFonts) {
        events.push({ type: 'load', args });
        return undefined;
      }
      if (args[0] === readCaptureFontState) {
        events.push({ type: 'font', args });
        const spec = args[1];
        const family = typeof spec === 'string' ? spec : spec.family;
        if (!fontStates[family]) throw new Error(`no fake font state for ${family}`);
        return fontStates[family];
      }
      events.push({ type: 'evaluate', args });
      return undefined;
    },
    screenshot: async (options) => {
      events.push({ type: 'screenshot', options });
    },
  };
}

function readyFontStates() {
  return {
    Inter: {
      family: 'Inter',
      status: 'loaded',
      faces: [
        { family: 'Inter', style: 'normal', weight: '100 900', status: 'loaded' },
        { family: 'Inter', style: 'italic', weight: '100 900', status: 'loaded' },
      ],
      check: true,
    },
    'JetBrains Mono': {
      family: 'JetBrains Mono',
      status: 'loaded',
      faces: [
        { family: 'JetBrains Mono', style: 'normal', weight: '400', status: 'loaded' },
        { family: 'JetBrains Mono', style: 'normal', weight: '700', status: 'loaded' },
      ],
      check: true,
    },
    'Noto Sans Symbols 2': {
      family: 'Noto Sans Symbols 2',
      status: 'loaded',
      faces: [{ family: 'Noto Sans Symbols 2', style: 'normal', weight: '400', status: 'loaded' }],
      check: true,
    },
    'Noto Sans Math': {
      family: 'Noto Sans Math',
      status: 'loaded',
      faces: [{ family: 'Noto Sans Math', style: 'normal', weight: '400', status: 'loaded' }],
      check: true,
    },
  };
}

test('the stability CSS hides carets and freezes animation, transition, and scroll paint', () => {
  assert.match(CAPTURE_STABILITY_CSS, /caret-color:\s*transparent\s*!important/);
  assert.match(CAPTURE_STABILITY_CSS, /animation:\s*none\s*!important/);
  assert.match(CAPTURE_STABILITY_CSS, /transition:\s*none\s*!important/);
  assert.match(CAPTURE_STABILITY_CSS, /scroll-behavior:\s*auto\s*!important/);
});

test('stabilizeDocument blurs a focused element and clears the selection', () => {
  let blurred = 0;
  const selection = { ranges: 1, removeAllRanges() { this.ranges = 0; } };
  const { doc } = fakeDocument({
    activeElement: { blur: () => { blurred += 1; } },
    selection,
  });

  stabilizeDocument('test css', doc);

  assert.equal(blurred, 1);
  assert.equal(selection.ranges, 0);
});

test('stabilizeDocument tolerates body, null, and missing selection APIs', () => {
  const body = { blur: () => assert.fail('body must not be blurred') };
  const bodyDoc = fakeDocument({ activeElement: body }).doc;
  bodyDoc.body = body;
  assert.doesNotThrow(() => stabilizeDocument('test css', bodyDoc));

  const nullDoc = fakeDocument().doc;
  assert.doesNotThrow(() => stabilizeDocument('test css', nullDoc));
});

test('stabilizeDocument creates one style node and reuses it', () => {
  const { doc, appended } = fakeDocument();

  stabilizeDocument('first css', doc);
  stabilizeDocument('second css', doc);

  assert.equal(appended.length, 1);
  assert.equal(appended[0].id, 'aps-capture-stability');
  assert.equal(appended[0].textContent, 'second css');
});

test('stabilizePage applies the freeze before waiting two animation frames', async () => {
  const page = fakePage();

  await stabilizePage(page);

  assert.equal(page.events.length, 2);
  assert.equal(page.events[0].type, 'evaluate');
  assert.equal(page.events[0].args[0], stabilizeDocument);
  assert.equal(page.events[0].args[1], CAPTURE_STABILITY_CSS);
  assert.equal(page.events[1].type, 'evaluate');
  assert.equal(typeof page.events[1].args[0], 'function');
});

test('captureStableShot waits for the bundled font, stabilizes, then captures', async () => {
  const page = fakePage();
  const target = '/tmp/cell-wizard.png';

  await captureStableShot(page, target);

  assert.deepEqual(
    page.events.map((event) => event.type),
    ['load', 'font', 'font', 'font', 'font', 'evaluate', 'evaluate', 'screenshot'],
  );
  assert.equal(page.events[0].args[0], loadCaptureFonts);
  assert.deepEqual(
    page.events.slice(1, 5).map((event) => event.args[1].family),
    ['Inter', 'JetBrains Mono', 'Noto Sans Symbols 2', 'Noto Sans Math'],
  );
  assert.deepEqual(page.events[7].options, {
    path: target,
    captureBeyondViewport: false,
  });
});

test('captureStableShot never screenshots while a bundled font is not ready', async () => {
  const fontStates = readyFontStates();
  fontStates['JetBrains Mono'] = {
    family: 'JetBrains Mono',
    status: 'loading',
    faces: [
      { family: 'JetBrains Mono', style: 'normal', weight: '400', status: 'loaded' },
      { family: 'JetBrains Mono', style: 'normal', weight: '700', status: 'loading' },
    ],
    check: false,
  };
  const page = fakePage({ fontStates });

  await assert.rejects(
    () => captureStableShot(page, '/tmp/board.png', { fontTimeoutMs: 30 }),
    /JetBrains Mono/,
  );
  assert.equal(
    page.events.some((event) => event.type === 'screenshot'),
    false,
    'a capture must not run while the fallback stack is still painting',
  );
  assert.equal(
    page.events.some((event) => event.type === 'evaluate'),
    false,
    'the paint freeze must not run before the font is ready',
  );
});
