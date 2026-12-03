import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PINNED_NOW } from './pinned-clock.mjs';

const preload = fileURLToPath(new URL('./pinned-clock-preload.mjs', import.meta.url));
const clockModule = pathToFileURL(
  fileURLToPath(new URL('./pinned-clock.mjs', import.meta.url)),
).href;

function runNode(args) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(result.error, undefined, `node failed to start: ${result.error?.message}`);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('the server preload pins Date.now, new Date(), and Date()', () => {
  const probe = JSON.parse(
    runNode([
      '--import',
      preload,
      '-e',
      `
        console.log(JSON.stringify({
          now: Date.now(),
          iso: new Date().toISOString(),
          called: Date(),
        }));
      `,
    ]),
  );

  assert.equal(probe.now, PINNED_NOW);
  assert.equal(probe.iso, new Date(PINNED_NOW).toISOString());
  assert.equal(Date.parse(probe.called), PINNED_NOW);
});

test('the server preload leaves explicit dates and Date statics intact', () => {
  const probe = JSON.parse(
    runNode([
      '--import',
      preload,
      '-e',
      `
        console.log(JSON.stringify({
          epoch: new Date(0).toISOString(),
          explicit: new Date('2020-01-02T03:04:05Z').toISOString(),
          explicitMs: new Date(1_600_000_000_000).getTime(),
          parse: Date.parse('2020-01-02T03:04:05Z'),
          utc: Date.UTC(2020, 0, 2),
          instance: new Date() instanceof Date,
        }));
      `,
    ]),
  );

  assert.equal(probe.epoch, '1970-01-01T00:00:00.000Z');
  assert.equal(probe.explicit, '2020-01-02T03:04:05.000Z');
  assert.equal(probe.explicitMs, 1_600_000_000_000);
  assert.equal(probe.parse, 1_577_934_245_000);
  assert.equal(probe.utc, 1_577_923_200_000);
  assert.equal(probe.instance, true);
});

test('installPinnedDate accepts an explicit epoch', () => {
  const probe = JSON.parse(
    runNode([
      '--input-type=module',
      '-e',
      `
        import { installPinnedDate } from ${JSON.stringify(clockModule)};
        installPinnedDate(1_700_000_000_000);
        console.log(JSON.stringify({
          now: Date.now(),
          iso: new Date().toISOString(),
        }));
      `,
    ]),
  );

  assert.equal(probe.now, 1_700_000_000_000);
  assert.equal(probe.iso, '2023-11-14T22:13:20.000Z');
});
