// Getting the camera started on phones, and saying something useful when it won't start.
//
// The awkward part is that a low-end or older Android browser (a Samsung A12 on Chrome, say) can reject
// the whole getUserMedia request with OverconstrainedError when it can't do 1280x720 on the front camera,
// and can reject NotReadableError when another app still holds the camera. Asking only once, with one
// size, means those phones never get a picture at all.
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

  // Plain English for a failure, and whether offering a "try again" button makes sense.
  function describe(err) {
    const name = (err && (err.name || err.reason)) || '';
    if (REFUSALS.includes(name)) {
      return { name, text: "Camera access was blocked. Allow it in your browser's address bar, then try again.", retry: true };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return { name, text: 'No camera was found on this device.', retry: true };
    }
    // The camera is there but the browser can't open it: another app is using it, or Android hasn't
    // released it yet. This is the usual one right after granting permission.
    if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
      return { name, text: 'The camera is busy in another app. Close it (or reopen this tab), then try again.', retry: true };
    }
    if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
      return { name, text: "This phone's camera doesn't support the video size we asked for.", retry: true };
    }
    return { name, text: `Couldn't start the camera${name ? ` (${name})` : ''}.`, retry: true };
  }

  // Ask for a stream, stepping down through TIERS until one works.
  // Resolves to { stream } or { error, description }; never rejects.
  async function startStream(getUserMedia, tiers = TIERS) {
    let lastErr = null;
    for (const constraints of tiers) {
      try {
        const stream = await getUserMedia(constraints);
        if (stream) return { stream, constraints };
      } catch (err) {
        lastErr = err;
        const name = err && (err.name || err.reason);
        // A refusal won't change by asking again with a smaller size.
        if (REFUSALS.includes(name)) break;
      }
    }
    return { error: lastErr, description: describe(lastErr) };
  }

  return { TIERS, REFUSALS, describe, startStream };
});
