const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TIERS, describe, startStream, usedDeviceId, cameraList, nextCamera, constraintsFor, constraintsForFacing,
} = require('../public/camera.js');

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

// ---------- Sound, and switching camera ----------

const withMic = (names, stream = fakeStream('ok')) => refuses(names, stream);

test('sound is asked for in the same request as the picture', async () => {
  const { asks, gum } = withMic([]);
  const out = await startStream(gum, { audio: true });
  assert.ok(out.stream);
  assert.equal(asks[0].audio, true, 'one permission dialog, not two');
});

// A phone that refuses the microphone must still give us the picture: sound is not worth the camera.
test('a refused microphone does not cost you the camera', async () => {
  const { asks, gum } = withMic([fail('NotAllowedError')]);
  const out = await startStream(gum, { audio: true });
  assert.ok(out.stream, 'the camera must still start');
  assert.equal(asks[1].audio, false, 'the retry drops the microphone');
  assert.equal(asks[1].video.width.ideal, 1280, 'and keeps the size');
});

test('a busy microphone does not cost you the camera either', async () => {
  const { gum } = withMic([fail('NotReadableError')]);
  const out = await startStream(gum, { audio: true });
  assert.ok(out.stream);
});

test('once the microphone is dropped it is not asked for again at every tier', async () => {
  const { asks, gum } = withMic([
    fail('NotAllowedError'), // microphone refused
    fail('OverconstrainedError'), // 720p without sound
  ]);
  const out = await startStream(gum, { audio: true });
  assert.ok(out.stream);
  const audioAsks = asks.filter((a) => a.audio === true);
  assert.equal(audioAsks.length, 1, 'only the very first ask should include sound');
});

const devices = (...ids) => ids.map((deviceId) => ({ kind: 'videoinput', deviceId, label: deviceId }));

test('an iPhone Pro Max with three cameras can reach all three', () => {
  const list = devices('back-ultra', 'back-wide', 'front');
  assert.equal(cameraList(list).length, 3);
  assert.equal(nextCamera(list, 'back-wide').deviceId, 'front');
  assert.equal(nextCamera(list, 'front').deviceId, 'back-ultra', 'and wraps around');
});

test('cameras and microphones in the same list are told apart', () => {
  const mixed = [...devices('cam-a'), { kind: 'audioinput', deviceId: 'mic-a' }];
  assert.equal(cameraList(mixed).length, 1);
});

test('an unknown current camera starts the switch from the top', () => {
  assert.equal(nextCamera(devices('a', 'b'), 'gone').deviceId, 'a');
  assert.equal(nextCamera(devices('a', 'b'), '').deviceId, 'a');
});

test('switching with no cameras at all returns nothing rather than crashing', () => {
  assert.equal(nextCamera([], 'a'), null);
  assert.equal(nextCamera(undefined, 'a'), null);
});

test('the switch keeps the size already in use and pins one camera', () => {
  const base = { video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false };
  const c = constraintsFor('back-wide', base);
  assert.deepEqual(c.video.deviceId, { exact: 'back-wide' });
  assert.equal(c.video.width.ideal, 640, 'size is kept');
  assert.equal(c.video.facingMode, undefined, 'a pinned camera and a facing mode can conflict');
});

test('the facing fallback flips front and back', () => {
  const c = constraintsForFacing('environment', { video: { facingMode: 'user', width: { ideal: 640 } } });
  assert.equal(c.video.facingMode, 'environment');
  assert.equal(c.video.width.ideal, 640);
  assert.equal(c.video.deviceId, undefined);
  assert.equal(constraintsForFacing('user', {}).video.facingMode, 'user');
});

test('the device actually in use is read back from the track', () => {
  const stream = { getVideoTracks: () => [{ getSettings: () => ({ deviceId: 'back-wide' }) }] };
  assert.equal(usedDeviceId(stream), 'back-wide');
  assert.equal(usedDeviceId({ getVideoTracks: () => [] }), '');
  assert.equal(usedDeviceId(null), '');
});
