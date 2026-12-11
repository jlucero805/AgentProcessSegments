import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureId } from './fixture-id.mjs';

test('fixture ids are stable for the same label', () => {
  assert.equal(fixtureId('cell:work'), fixtureId('cell:work'));
  assert.equal(fixtureId('request:API pagination'), fixtureId('request:API pagination'));
});

test('fixture ids are distinct for different labels', () => {
  assert.notEqual(fixtureId('cell:work'), fixtureId('cell:personal'));
  assert.notEqual(fixtureId('request:API pagination'), fixtureId('kb:Search ranking handoff'));
});

test('fixture ids keep the UUID shape the UI formats', () => {
  assert.match(
    fixtureId('request:API pagination'),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test('the knowledge-base request id prefix shown in kb.png is pinned', () => {
  // KbEntries renders requestId.slice(0, 8) in the article header; the first
  // staged entry links to the "API pagination" request. Changing this value
  // recaptures the image, so it is deliberate.
  assert.equal(fixtureId('request:API pagination'), '24d9dfd8-c000-40d4-82c9-df64ad5d2b0d');
  assert.equal(fixtureId('request:API pagination').slice(0, 8), '24d9dfd8');
});
