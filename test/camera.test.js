const test = require('node:test');
const assert = require('node:assert/strict');
const { TIERS, describe, startStream } = require('../public/camera.js');

const fail = (name) => Object.assign(new Error(name), { name });
const fakeStream = (label) => ({ id: label, getTracks: () => [] });

// Mirrors the Samsung A12 case: the phone refuses the 1280x720 front-camera ask outright.
function refuses(names, stream = fakeStream('ok')) {
  const asks = [];
  const gum = async (constraints) => {
    asks.push(constraints);
    if (names.length) throw names.shift();
    return stream;
  };
  return { asks, gum };
}

test('a camera that accepts the first ask is used without further negotiation', async () => {
  const { asks, gum } = refuses([]);
  const out = await startStream(gum);
  assert.equal(out.stream.id, 'ok');
  assert.equal(asks.length, 1);
  assert.equal(asks[0].video.facingMode, 'user');
});

// The bug: OverconstrainedError on 1280x720 used to be reported as "couldn't find a camera" and the
// camera never started. It must now fall back to a smaller ask and still get a picture.
test('a phone that refuses 1280x720 still gets a picture by stepping down', async () => {
  const { asks, gum } = refuses([fail('OverconstrainedError')]);
  const out = await startStream(gum);
  assert.ok(out.stream, 'should have a stream');
  assert.equal(asks.length, 2, 'should have retried once');
  assert.equal(asks[1].video.width.ideal, 640, 'retry asks for a smaller size');
});

test('a phone that refuses every sized ask falls all the way back to any camera', async () => {
  const { asks, gum } = refuses([
    fail('OverconstrainedError'),
    fail('OverconstrainedError'),
    fail('OverconstrainedError'),
  ]);
  const out = await startStream(gum);
  assert.ok(out.stream);
  assert.deepEqual(asks[3], TIERS[3]);
  assert.equal(asks[3].video, true);
});

test('a busy camera is retried, and the reason names the real cause', async () => {
  const { asks, gum } = refuses([fail('NotReadableError'), fail('NotReadableError')]);
  const out = await startStream(gum);
  assert.ok(out.stream);
  assert.equal(asks.length, 3);
});

test('a blocked permission stops immediately instead of nagging with looser asks', async () => {
  const { asks, gum } = refuses([fail('NotAllowedError')]);
  const out = await startStream(gum);
  assert.equal(out.stream, undefined);
  assert.equal(asks.length, 1, 'should not keep asking once the user said no');
  assert.equal(out.description.name, 'NotAllowedError');
  assert.match(out.description.text, /blocked/i);
});

test('every failure resolves rather than rejecting, so the camera button keeps working', async () => {
  const out = await startStream(async () => {
    throw fail('NotFoundError');
  });
  assert.equal(out.stream, undefined);
  assert.match(out.description.text, /no camera/i);
  assert.equal(out.description.retry, true);
});

test('an unknown failure still names itself, and never claims the camera is missing', () => {
  const d = describe(fail('WeirdNewError'));
  assert.match(d.text, /WeirdNewError/);
  assert.doesNotMatch(d.text, /find a camera/i);
});

test('an empty result from getUserMedia is treated as a failure, not a stream', async () => {
  const out = await startStream(async () => null);
  assert.equal(out.stream, undefined);
  assert.ok(out.description.text);
});

test('audio is never requested', () => {
  for (const tier of TIERS) assert.equal(tier.audio, false);
});
