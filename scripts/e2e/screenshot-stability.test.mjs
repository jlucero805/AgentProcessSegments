import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CAPTURE_STABILITY_CSS,
  captureStableShot,
  stabilizeDocument,
  stabilizePage,
} from './screenshot-stability.mjs';

function fakeDocument({ activeElement } = {}) {
  const events = [];
  let style = null;
  const doc = {
    body: { tagName: 'BODY' },
    activeElement:
      activeElement === undefined
        ? {
            blur: () => {
              events.push('blur');
            },
          }
        : activeElement,
    head: {
      appendChild: (node) => {
        events.push('append');
        style = node;
      },
    },
    getElementById: (id) => (style?.id === id ? style : null),
    createElement: () => {
      events.push('create');
      return { id: '', textContent: '' };
    },
    getSelection: () => ({
      removeAllRanges: () => {
        events.push('clear-selection');
      },
    }),
  };
  return {
    doc,
    events,
    style: () => style,
  };
}

test('the capture stylesheet disables carets, animations, and transitions', () => {
  assert.match(CAPTURE_STABILITY_CSS, /caret-color:\s*transparent\s*!important/);
  assert.match(CAPTURE_STABILITY_CSS, /animation:\s*none\s*!important/);
  assert.match(CAPTURE_STABILITY_CSS, /transition:\s*none\s*!important/);
  assert.match(CAPTURE_STABILITY_CSS, /scroll-behavior:\s*auto\s*!important/);
});

test('stabilizeDocument blurs focus, clears selection, and installs the style once', () => {
  const { doc, events, style } = fakeDocument();

  stabilizeDocument('first', doc);
  assert.deepEqual(events.slice(0, 3), ['blur', 'clear-selection', 'create']);
  assert.equal(style()?.id, 'aps-capture-stability');
  assert.equal(style()?.textContent, 'first');

  stabilizeDocument('second', doc);
  assert.equal(style()?.textContent, 'second');
  assert.equal(events.filter((event) => event === 'create').length, 1);
  assert.equal(events.filter((event) => event === 'append').length, 1);
});

test('stabilizeDocument is safe without a focused node or selection API', () => {
  const { doc, events } = fakeDocument();
  doc.activeElement = doc.body;
  doc.getSelection = undefined;

  stabilizeDocument('css', doc);

  assert.equal(events.includes('blur'), false);
  assert.equal(events.includes('clear-selection'), false);

  doc.activeElement = null;
  assert.doesNotThrow(() => stabilizeDocument('css', doc));
});

test('stabilizePage applies the document state and waits two frames', async () => {
  const calls = [];
  const page = {
    evaluate: async (fn, arg) => {
      calls.push({ fn: fn.name, arg });
    },
  };

  await stabilizePage(page);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].fn, 'stabilizeDocument');
  assert.equal(calls[0].arg, CAPTURE_STABILITY_CSS);
  assert.equal(calls[1].arg, undefined);
});

test('captureStableShot stabilizes before taking the screenshot', async () => {
  const calls = [];
  const page = {
    evaluate: async () => {
      calls.push('evaluate');
    },
    screenshot: async (options) => {
      calls.push('screenshot');
      assert.deepEqual(options, {
        path: '/tmp/stable.png',
        captureBeyondViewport: false,
      });
    },
  };

  await captureStableShot(page, '/tmp/stable.png');

  assert.deepEqual(calls, ['evaluate', 'evaluate', 'screenshot']);
});
