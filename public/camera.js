// Getting the camera (and the microphone) started on phones, and saying something useful when they
// won't start.
//
// The awkward part is that a low-end or older Android browser (a Samsung A12 on Chrome, say) can reject
// the whole getUserMedia request with OverconstrainedError when it can't do 1280x720 on the front camera,
// and can reject NotReadableError when another app still holds the camera. Asking only once, with one
// size, means those phones never get a picture at all.
//
// Sound is asked for in the same request as the picture, so the browser shows one permission dialog
// instead of two. If the microphone is refused (or busy) the ask is retried without it, so a missing
// microphone can never cost you the camera.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PhotomatesCamera = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // What to ask for, best first. Each step loosens the ask; the last one can't be refused for its size.
  const TIERS = [
    { video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }, audio: false },
    { video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false },
    { video: { facingMode: 'user' }, audio: false },
    { video: true, audio: false },
  ];

  // Errors that mean "the user said no": asking again with looser sizes can't help, so stop.
  const REFUSALS = ['NotAllowedError', 'SecurityError'];
  // Errors that mean the camera (or microphone) is there but the browser can't open it right now.
  const BUSY = ['NotReadableError', 'TrackStartError', 'AbortError'];

  // Plain English for a failure, and whether offering a "try again" button makes sense.
  function describe(err) {
    const name = (err && (err.name || err.reason)) || '';
    if (REFUSALS.includes(name)) {
      return { name, text: "Camera access was blocked. Allow it in your browser's address bar, then try again.", retry: true };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return { name, text: 'No camera was found on this device.', retry: true };
    }
    // The camera exists but the browser can't open it: another app is using it, or Android hasn't
    // released it yet. This is the usual one right after granting permission.
    if (BUSY.includes(name)) {
      return { name, text: 'The camera is busy in another app. Close it (or reopen this tab), then try again.', retry: true };
    }
    if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
      return { name, text: "This phone's camera doesn't support the video size we asked for.", retry: true };
    }
    return { name, text: `Couldn't start the camera${name ? ` (${name})` : ''}.`, retry: true };
  }

  // Ask for a stream, stepping down through TIERS until one works.
  // `audio: true` also asks for the microphone alongside the picture. A refusal that only concerns
  // the microphone drops sound and keeps going; a refusal of the picture itself stops everything.
  // Resolves to { stream, constraints } or { error, description }; never rejects.
  async function startStream(getUserMedia, options = {}) {
    let wantAudio = options.audio === true;
    const tiers = options.tiers || TIERS;
    let lastErr = null;
    for (const tier of tiers) {
      // With sound first, then the same ask without it. Same size, so a phone that accepts one
      // accepts the other; the pair only differs in whether the microphone is included.
      const asks = wantAudio ? [{ ...tier, audio: true }, tier] : [tier];
      for (const constraints of asks) {
        const withAudio = constraints.audio === true;
        try {
          const stream = await getUserMedia(constraints);
          if (stream) return { stream, constraints };
        } catch (err) {
          lastErr = err;
          const name = err && (err.name || err.reason);
          if (REFUSALS.includes(name)) {
            // Refusing sound only costs us sound: retry the same size without the microphone.
            if (withAudio) { wantAudio = false; continue; }
            return { error: lastErr, description: describe(lastErr) };
          }
          // A busy microphone is no reason to lose the camera either.
          if (withAudio) wantAudio = false;
        }
      }
    }
    return { error: lastErr, description: describe(lastErr) };
  }

  // ---------- Switching camera ----------

  // Parse the id out of a getUserMedia result, for remembering which camera is in use.
  function usedDeviceId(stream) {
    const track = stream && stream.getVideoTracks && stream.getVideoTracks()[0];
    const settings = track && track.getSettings ? track.getSettings() : null;
    return (settings && settings.deviceId) || '';
  }

  // Every camera the browser will admit to having, in a stable order.
  function cameraList(devices) {
    return (devices || []).filter((d) => d && d.kind === 'videoinput' && d.deviceId);
  }

  // The camera to switch to: the next one along, wrapping around. A phone with several cameras
  // (an iPhone Pro Max exposes three physical and three virtual ones) gets all of them this way.
  // If the id we think we're on isn't in the list, start from the beginning.
  function nextCamera(devices, currentId) {
    const list = cameraList(devices);
    if (!list.length) return null;
    const at = list.findIndex((d) => d.deviceId === currentId);
    return list[(at + 1) % list.length];
  }

  // Constraints for one specific camera, keeping the size and rate we already settled on.
  function constraintsFor(deviceId, base) {
    const video = { ...((base && base.video) || {}), deviceId: { exact: deviceId } };
    // asking for a device by id can't be combined with a facingMode the browser may read as a conflict
    delete video.facingMode;
    return { ...(base || {}), video };
  }

  // Some browsers report no usable camera ids (older Android). Fall back to flipping which way the
  // phone's camera faces, which is what "switch camera" means there anyway.
  function flippedFacing(facing) {
    return facing === 'environment' ? 'user' : 'environment';
  }

  // Constraints for the other way the phone's camera faces, keeping the size we already settled on.
  function constraintsForFacing(facing, base) {
    const video = { ...((base && base.video) || {}), facingMode: facing };
    delete video.deviceId;
    return { ...(base || {}), video, audio: false };
  }

  return {
    TIERS, REFUSALS, BUSY, describe, startStream,
    usedDeviceId, cameraList, nextCamera, constraintsFor, constraintsForFacing, flippedFacing,
  };
});
