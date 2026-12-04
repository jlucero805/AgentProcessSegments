import assert from 'node:assert/strict';
import test from 'node:test';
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

function fakePage() {
  const events = [];
  return {
    events,
    evaluate: async (...args) => {
      events.push({ type: 'evaluate', args });
    },
    screenshot: async (options) => {
      events.push({ type: 'screenshot', options });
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

test('captureStableShot stabilizes before taking the viewport screenshot', async () => {
  const page = fakePage();
  const target = '/tmp/cell-wizard.png';

  await captureStableShot(page, target);

  assert.deepEqual(
    page.events.map((event) => event.type),
    ['evaluate', 'evaluate', 'screenshot'],
  );
  assert.deepEqual(page.events[2].options, {
    path: target,
    captureBeyondViewport: false,
  });
});
