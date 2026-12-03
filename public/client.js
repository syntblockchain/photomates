// Game9KPhotoMates in the browser: the camera pipeline (background removal and framing), video calls between
// everyone in the booth, the live scene, the shutter and the finished photo.
const socket = window.PhotomatesNet.createNet();
const Scenes = window.PhotomatesScenes;
const Invite = window.PhotomatesInvite;
const DEBUG = /[?&]debug\b/.test(location.search);
const inFrame = (() => { try { return window.self !== window.top; } catch { return true; } })();

const $ = (id) => document.getElementById(id);
const stage = $('stage-canvas');
const sctx = stage.getContext('2d');

const VISION_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.2';
const SEGMENTER_MODEL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';
const FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/latest/blaze_face_short_range.tflite';

const PROC_W = 640; // camera frames are processed at this size
const PROC_H = 360;
const SEND = 256; // each person is sent as a SEND×SEND picture, plus its mask beside it
const FPS = 20;
const STILL_SIZE = 768; // each person's photo for the finished picture
const MAX_STILL_CHARS = 400000; // a photo's data: URL (sent in pieces)
const { PART_CHARS } = window.PhotomatesEngine;
const Camera = window.PhotomatesCamera;

const state = {
  playerId: null,
  hostId: null,
  linkRoom: false,
  roomCode: '',
  players: [], // from the host: { id, number, name, color, seat } (seat is their spot in the scene)
  scene: 'office',
  inBooth: false, // in a room (the lobby or the booth)
  open: false, // the room's booth is open (otherwise everyone's in the lobby)
  pending: null, // the photo being taken: { n, scene, players, stills: Map(id -> Image), mine }
  stillsEarly: new Map(), // photos that arrived before our own countdown finished: n -> Map
};

// ---------- Camera and background removal ----------

const cam = {
  stream: null,
  video: document.createElement('video'),
  ready: false,
  segmenter: null,
  faces: null,
  small: Object.assign(document.createElement('canvas'), { width: PROC_W, height: PROC_H }),
  mask: Object.assign(document.createElement('canvas'), { width: PROC_W, height: PROC_H }),
  soft: Object.assign(document.createElement('canvas'), { width: PROC_W, height: PROC_H }), // feathered mask
  maskData: null,
  packed: Object.assign(document.createElement('canvas'), { width: SEND * 2, height: SEND }),
  crop: { x: PROC_W / 2 - PROC_H / 2, y: 0, s: PROC_H }, // the square around you, smoothed
  face: null,
  frame: 0,
  lastTs: 0,
  lastProc: 0,
  error: '',
  noCutout: false, // the camera works but the background remover didn't load: send the whole frame
  // The three switches each player controls for themselves.
  camOff: false,   // camera paused: they keep their seat, everyone draws their silhouette
  micOff: false,   // microphone muted: the track stays open but stops sending sound
  micStream: null, // the microphone's stream, kept apart from the camera's
  hasMic: false,
  deviceId: '',    // which camera is in use, so the switch button knows where it is in the list
  facing: 'user',
  switchable: false, // more than one way to see this person (several cameras, or front/back)
  constraints: null, // what we last asked for, so a camera switch keeps the same size
  switching: false,
};
cam.video.muted = true;
cam.video.playsInline = true;
const smallCtx = cam.small.getContext('2d', { willReadFrequently: false });
const maskCtx = cam.mask.getContext('2d');
const softCtx = cam.soft.getContext('2d');
// How strongly to remove the background: only pixels the model is fairly sure are you are kept, then
// the edge is feathered (blurred and pulled in a little) so hair fades out softly instead of a halo.
const KEEP_FROM = 0.5;
const KEEP_FULL = 0.8;
const FEATHER_PX = 2.2;
// Turns a feathered mask value (0-255) into transparency, trimming the faint outer edge.
const edge = (m) => Math.max(0, Math.min(255, (m - 60) * 1.35));
const packedCtx = cam.packed.getContext('2d');
packedCtx.fillStyle = '#000';
packedCtx.fillRect(0, 0, SEND * 2, SEND);
// What everyone else receives: the packed picture (you on the left, your mask on the right), plus
// your voice. A canvas captureStream() has no sound of its own, so the microphone is added to the same
// stream: one peer connection per pair carries both, and muting the mic only touches that track.
const outStream = cam.packed.captureStream(FPS);

// (Re)attach the microphone to the stream we send. Called whenever the mic arrives or is replaced.
function refreshMic() {
  outStream.getAudioTracks().forEach((t) => outStream.removeTrack(t));
  const track = cam.micStream && cam.micStream.getAudioTracks()[0];
  if (track) {
    track.enabled = !cam.micOff; // a muted mic stays connected: unmuting is instant, no renegotiation
    outStream.addTrack(track);
  }
}

// A phone on a slow connection can sit on "Getting the background remover ready..." for a long time
// (the WASM runtime and two models are a few MB), so give up and carry on without it rather than
// leaving the camera unusable.
const VISION_TIMEOUT_MS = 20000;

let visionLoading = null;
function loadVision() {
  if (!visionLoading) {
    visionLoading = withTimeout((async () => {
      const vision = await import(`${VISION_URL}/vision_bundle.mjs`);
      const files = await vision.FilesetResolver.forVisionTasks(`${VISION_URL}/wasm`);
      const make = async (Task, model, extra) => {
        try {
          return await Task.createFromOptions(files, { baseOptions: { modelAssetPath: model, delegate: 'GPU' }, runningMode: 'VIDEO', ...extra });
        } catch {
          return Task.createFromOptions(files, { baseOptions: { modelAssetPath: model, delegate: 'CPU' }, runningMode: 'VIDEO', ...extra });
        }
      };
      cam.segmenter = await make(vision.ImageSegmenter, SEGMENTER_MODEL, { outputCategoryMask: false, outputConfidenceMasks: true });
      cam.faces = await make(vision.FaceDetector, FACE_MODEL, { minDetectionConfidence: 0.5 });
    })(), VISION_TIMEOUT_MS);
  }
  return visionLoading;
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Background remover timed out')), ms)),
  ]);
}

let cameraStarting = false;
async function startCamera() {
  // A double tap used to open the camera twice and leave the first stream on, holding the camera so
  // the second attempt failed with "the camera is busy".
  if (cameraStarting || cam.ready) return;
  cameraStarting = true;
  try {
    await startCameraWorker();
  } finally {
    cameraStarting = false;
  }
}

async function startCameraWorker() {
  showCameraMsg('Starting your camera...', false);
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    // Phones only give pages the camera on https (or localhost).
    cam.error = window.isSecureContext === false
      ? 'Your browser only allows the camera on a secure (https) page.'
      : 'This browser can\'t use the camera. Try Chrome or Edge.';
    showCameraMsg(cam.error, false);
    return;
  }
  cam.stream = null;
  // Step down through the camera asks until the phone gives us a picture (see camera.js), asking for
  // the microphone in the same request so the browser shows one permission dialog, not two.
  const attempt = await Camera.startStream(
    (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    { audio: true },
  );
  if (!attempt.stream) {
    cam.error = attempt.description.text;
    console.warn('Camera failed to start:', attempt.error);
    showCameraMsg(cam.error, attempt.description.retry);
    return;
  }
  cam.stream = attempt.stream;
  cam.constraints = attempt.constraints;
  cam.deviceId = Camera.usedDeviceId(cam.stream);
  cam.facing = (attempt.constraints.video && attempt.constraints.video.facingMode) || 'user';
  // Sound travels on its own stream (see refreshMic), so muting never touches the picture.
  cam.micStream = new MediaStream(cam.stream.getAudioTracks());
  cam.hasMic = cam.micStream.getAudioTracks().length > 0;
  refreshMic();
  startSelfControls();
  const streamAtStart = cam.stream;
  cam.video.srcObject = cam.stream;
  await cam.video.play().catch(() => {});
  // A phone can end the stream when the user switches apps or the browser revokes it. Forget the old
  // stream so the next tap on "Turn on camera" asks for a fresh one instead of reusing a dead track.
  cam.stream.getTracks().forEach((track) => {
    track.addEventListener('ended', () => {
      if (cam.stream !== streamAtStart) return;
      cam.stream = null;
      cam.ready = false;
      showCameraMsg('Your camera stopped. Tap to start it again.', true);
    });
  });
  // From here the camera works: keep the picture flowing even if the background remover can't load,
  // so mates see you (un-cut-out) instead of the coloured silhouette that stands in for no camera.
  cam.ready = true;
  cam.noCutout = false;
  showCameraMsg('Getting the background remover ready...', false);
  try {
    await loadVision();
  } catch (err) {
    console.error('Background remover failed:', err);
    // The camera still works, so carry on without the cut-out rather than leaving a silhouette.
    cam.noCutout = true;
    cam.face = null;
    $('camera-msg').hidden = true;
    $('lobby-camera').hidden = true;
    return;
  }
  $('camera-msg').hidden = true;
  $('lobby-camera').hidden = true;
}

// Shown over the booth and in the lobby.
function showCameraMsg(text, withButton) {
  $('camera-text').textContent = text;
  $('camera-btn').hidden = !withButton;
  $('camera-msg').hidden = false;
  $('lobby-camera-text').textContent = text;
  $('lobby-camera-btn').hidden = !withButton;
  $('lobby-camera').hidden = false;
}
$('camera-btn').addEventListener('click', startCamera);
$('lobby-camera-btn').addEventListener('click', startCamera);

// ---------- Your own switches: camera, microphone, which camera ----------
//
// These are per player, not per booth: each mate controls themselves, and the host only relays the
// flag so everyone draws and hears them correctly.

// Tell the room (and the host) about a switch. Applied locally first, so the button reacts at once.
function selfState(type, off) {
  socket.emit('input', { type, off });
  refreshSelfButtons();
}

function refreshSelfButtons() {
  // Called from the lobby, where the toolbar may not exist yet.
  if (!$('cam-toggle')) return;
  const camBtn = $('cam-toggle');
  camBtn.setAttribute('aria-pressed', String(cam.camOff));
  const camLabel = cam.camOff ? 'Turn my camera on' : 'Turn my camera off';
  camBtn.title = camLabel;
  camBtn.setAttribute('aria-label', camLabel);
  $('cam-toggle').disabled = !cam.ready && !cam.camOff;

  const micBtn = $('mic-toggle');
  micBtn.setAttribute('aria-pressed', String(cam.micOff));
  const micLabel = cam.micOff ? 'Unmute my microphone' : 'Mute my microphone';
  micBtn.title = micLabel;
  micBtn.setAttribute('aria-label', micLabel);
  micBtn.disabled = !cam.hasMic;

  // A phone with several cameras (an iPhone Pro Max has three physical and three virtual ones) gets
  // a working switch; a laptop with one camera gets a disabled one that explains itself.
  const flip = $('flip-camera');
  flip.disabled = !cam.switchable || cam.camOff || !cam.ready;
  flip.title = !cam.camOff && !cam.switchable ? 'Only one camera was found' : 'Switch to the next camera';
  flip.setAttribute('aria-label', flip.title);
}

// Ask the browser what it has, once the camera is running (ids are only readable after permission).
async function startSelfControls() {
  refreshSelfButtons();
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const list = Camera.cameraList(devices);
    // Several cameras, or a phone that reports front/back: either way there's something to switch to.
    cam.switchable = list.length > 1 || (list.length === 1 && cam.facing === 'user');
  } catch {
    cam.switchable = cam.facing === 'user';
  }
  refreshSelfButtons();
}

// Stop the picture but keep everything else: your seat, your sound, your place in the room.
function setCameraOff(off) {
  if (cam.camOff === off) return;
  cam.camOff = off;
  if (cam.stream) cam.stream.getVideoTracks().forEach((t) => { t.enabled = !off; });
  // Blank the frame we send, so a paused camera never leaks the last picture to the room.
  if (off) {
    packedCtx.fillStyle = '#000';
    packedCtx.fillRect(0, 0, SEND * 2, SEND);
    cam.face = null;
  }
  selfState('camOff', off);
}

function setMicOff(off) {
  if (cam.micOff === off) return;
  cam.micOff = off;
  // There may be no microphone stream yet (camera not started, or the mic was refused): the button
  // reflects the wish, and the track picks it up whenever it arrives.
  if (cam.micStream) cam.micStream.getAudioTracks().forEach((t) => { t.enabled = !off; });
  selfState('micOff', off);
}

// Bring the microphone back if the camera came on without one (permission refused, or busy).
async function ensureMic() {
  if (cam.hasMic) return;
  try {
    cam.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    cam.hasMic = cam.micStream.getAudioTracks().length > 0;
    refreshMic();
    addMicToCalls();
    refreshSelfButtons();
  } catch (err) {
    console.warn('Microphone unavailable:', err);
  }
}

// Move to another camera without dropping the call: the video track is replaced in place, so mates
// see the new angle without their connection going down. Sound is untouched.
async function switchCamera() {
  if (cam.switching || cam.camOff || !cam.stream) return;
  cam.switching = true;
  $('flip-camera').disabled = true;
  const old = cam.stream.getVideoTracks()[0];
  try {
    let attempt = null;
    // Preferred: the next camera by id, which covers phones exposing several cameras at once.
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    const next = Camera.nextCamera(devices, cam.deviceId);
    if (next) {
      const constraints = Camera.constraintsFor(next.deviceId, cam.constraints);
      attempt = await Camera.startStream(
        (c) => navigator.mediaDevices.getUserMedia(c),
        { tiers: [constraints], audio: false },
      );
    }
    // Fallback for browsers that report no usable ids: flip which way the camera faces.
    if (!attempt || !attempt.stream) {
      const facing = Camera.flippedFacing(cam.facing);
      const constraints = Camera.constraintsForFacing(facing, cam.constraints);
      attempt = await Camera.startStream(
        (c) => navigator.mediaDevices.getUserMedia(c),
        { tiers: [constraints], audio: false },
      );
      if (attempt.stream) cam.facing = facing;
    }
    if (!attempt || !attempt.stream) {
      console.warn('Could not switch camera:', attempt && attempt.error);
      showCameraMsg((attempt && attempt.description.text) || "Couldn't switch camera.", false);
      return;
    }
    const fresh = attempt.stream.getVideoTracks()[0];
    cam.deviceId = Camera.usedDeviceId(attempt.stream);
    cam.constraints = attempt.constraints;
    // Swap the picture on this side, then on everyone else's: same peer connections, same sound.
    cam.stream.removeTrack(old);
    cam.stream.addTrack(fresh);
    cam.video.srcObject = cam.stream;
    await cam.video.play().catch(() => {});
    try { old.stop(); } catch { /* already gone */ }
    // The masks are built from the new picture, so start the framing fresh.
    cam.face = null;
    $('camera-msg').hidden = true;
  } catch (err) {
    console.warn('Could not switch camera:', err);
    showCameraMsg('Couldn\'t switch camera.', false);
  } finally {
    cam.switching = false;
    refreshSelfButtons();
  }
}

// The part of the camera picture we use: the middle 16:9 of it. Cameras (and browsers inside iframes)
// sometimes give a squarer 4:3 picture; cropping it rather than stretching it keeps faces the right shape.
function cameraRect() {
  const vw = cam.video.videoWidth;
  const vh = cam.video.videoHeight;
  const want = PROC_W / PROC_H;
  if (vw / vh > want) {
    const w = vh * want;
    return { sx: (vw - w) / 2, sy: 0, sw: w, sh: vh };
  }
  const h = vw / want;
  return { sx: 0, sy: (vh - h) / 2, sw: vw, sh: h };
}

// One camera frame: find you (mask) and your face, then pack the square around you for sending.
function processCamera(now) {
  if (!cam.ready || cam.video.readyState < 2 || !cam.video.videoWidth) return;
  const r = cameraRect();
  smallCtx.drawImage(cam.video, r.sx, r.sy, r.sw, r.sh, 0, 0, PROC_W, PROC_H);
  const ts = Math.max(cam.lastTs + 1, Math.round(now));
  cam.lastTs = ts;
  if (cam.noCutout) {
    // No background remover: everyone gets the whole square, so you show up in the scene (the scene's
    // own framing still hides what sits below a seat's edge).
    updateCrop();
    const { x, y, s } = cam.crop;
    packedCtx.fillStyle = '#000';
    packedCtx.fillRect(0, 0, SEND * 2, SEND);
    packedCtx.drawImage(cam.small, x, y, s, s, 0, 0, SEND, SEND);
    packedCtx.fillStyle = '#fff';
    packedCtx.fillRect(SEND, 0, SEND, SEND);
    return;
  }
  cam.segmenter.segmentForVideo(cam.small, ts, (result) => {
    const m = result.confidenceMasks && result.confidenceMasks[0];
    if (!m) return;
    const conf = m.getAsFloat32Array();
    if (!cam.maskData || cam.maskData.width !== m.width) {
      cam.mask.width = m.width;
      cam.mask.height = m.height;
      cam.maskData = maskCtx.createImageData(m.width, m.height);
    }
    const d = cam.maskData.data;
    for (let i = 0, j = 0; i < conf.length; i++, j += 4) {
      const v = Math.max(0, Math.min(1, (conf[i] - KEEP_FROM) / (KEEP_FULL - KEEP_FROM))) * 255;
      d[j] = v;
      d[j + 1] = v;
      d[j + 2] = v;
      d[j + 3] = 255;
    }
    maskCtx.putImageData(cam.maskData, 0, 0);
    // Fade out towards the bottom of the camera picture, so if you're close to the camera your body
    // fades away instead of ending in a hard line.
    const h = cam.mask.height;
    const g = maskCtx.createLinearGradient(0, h * 0.8, 0, h);
    g.addColorStop(0, '#fff');
    g.addColorStop(1, '#000');
    maskCtx.globalCompositeOperation = 'multiply';
    maskCtx.fillStyle = g;
    maskCtx.fillRect(0, h * 0.8, cam.mask.width, h * 0.2);
    maskCtx.globalCompositeOperation = 'source-over';
    if (cam.soft.width !== cam.mask.width || cam.soft.height !== h) {
      cam.soft.width = cam.mask.width;
      cam.soft.height = h;
    }
    softCtx.fillStyle = '#000';
    softCtx.fillRect(0, 0, cam.soft.width, h);
    softCtx.filter = `blur(${FEATHER_PX}px)`;
    softCtx.drawImage(cam.mask, 0, 0);
    softCtx.filter = 'none';
  });
  if (cam.frame++ % 3 === 0) {
    const det = cam.faces.detectForVideo(cam.small, ts);
    const best = det.detections && det.detections.sort((a, b) => b.boundingBox.width - a.boundingBox.width)[0];
    cam.face = best ? best.boundingBox : null;
  }
  updateCrop();
  // Left: you. Right: your mask (white = you, black = background). Outside the frame stays black.
  const { x, y, s } = cam.crop;
  packedCtx.fillStyle = '#000';
  packedCtx.fillRect(0, 0, SEND * 2, SEND);
  packedCtx.drawImage(cam.small, x, y, s, s, 0, 0, SEND, SEND);
  const k = cam.mask.width / PROC_W;
  packedCtx.drawImage(cam.soft, x * k, y * k, s * k, s * k, SEND, 0, SEND, SEND);
}

// Frame everyone the same way: head near the top, shoulders at the bottom, faces the same size.
function updateCrop() {
  const f = cam.face;
  let target;
  if (f) {
    const s = Math.min(PROC_H * 1.1, Math.max(150, f.width * 3.3));
    target = { s, x: f.originX + f.width / 2 - s / 2, y: f.originY + f.height * 0.45 - s * 0.36 };
  } else {
    target = { s: PROC_H, x: PROC_W / 2 - PROC_H / 2, y: 0 };
  }
  const c = cam.crop;
  const k = 0.12;
  c.s += (target.s - c.s) * k;
  c.x += (target.x - c.x) * k;
  c.y += (target.y - c.y) * k;
}

// Packed picture (colour | mask) -> a SEND×SEND cut-out with a transparent background.
const unpackWork = Object.assign(document.createElement('canvas'), { width: SEND * 2, height: SEND });
const unpackCtx = unpackWork.getContext('2d', { willReadFrequently: true });
function unpack(src, out) {
  unpackCtx.drawImage(src, 0, 0, SEND * 2, SEND);
  const d = unpackCtx.getImageData(0, 0, SEND * 2, SEND).data;
  const octx = out.getContext('2d');
  const img = octx.createImageData(SEND, SEND);
  const o = img.data;
  let cover = 0;
  let bottom = 0;
  const fadeFrom = SEND * 0.9;
  for (let y = 0; y < SEND; y++) {
    let row = 0;
    // The bottom few rows fade out, so a cut-off body never ends in a hard edge.
    const fade = y < fadeFrom ? 1 : 1 - (y - fadeFrom) / (SEND - fadeFrom);
    for (let x = 0; x < SEND; x++) {
      const i = (y * SEND * 2 + x) * 4;
      const p = (y * SEND + x) * 4;
      // Video compression blurs the mask a little: firm up its edges and drop faint noise.
      const a = edge(d[i + SEND * 4]) * fade;
      o[p] = d[i];
      o[p + 1] = d[i + 1];
      o[p + 2] = d[i + 2];
      o[p + 3] = a;
      row += a;
    }
    cover += row;
    // Where their body ends: the lowest row that's still at least a fifth them.
    if (row > SEND * 255 * 0.2) bottom = (y + 1) / SEND;
  }
  octx.putImageData(img, 0, 0);
  return { cover: cover / (SEND * SEND * 255), bottom };
}

// Where a photo's body ends (0-1 down the picture), like unpack works out for live video.
function measureBottom(img) {
  const n = 64;
  const m = Object.assign(document.createElement('canvas'), { width: n, height: n });
  const mctx = m.getContext('2d', { willReadFrequently: true });
  mctx.drawImage(img, 0, 0, n, n);
  const d = mctx.getImageData(0, 0, n, n).data;
  let bottom = 0;
  for (let y = 0; y < n; y++) {
    let row = 0;
    for (let x = 0; x < n; x++) row += d[(y * n + x) * 4 + 3];
    if (row > n * 255 * 0.2) bottom = (y + 1) / n;
  }
  return bottom;
}

// A full-quality photo of you (transparent background) for the finished picture.
async function captureStill() {
  if (!cam.ready || !cam.video.videoWidth) return null;
  // Same crop as the live picture, so the photo lines up exactly with the mask.
  const r = cameraRect();
  const scale = r.sw / PROC_W;
  const { x, y, s } = cam.crop;
  const size = Math.min(STILL_SIZE, Math.round(s * scale));
  const out = Object.assign(document.createElement('canvas'), { width: size, height: size });
  const octx = out.getContext('2d', { willReadFrequently: true });
  octx.drawImage(cam.video, r.sx + x * scale, r.sy + y * scale, s * scale, s * scale, 0, 0, size, size);
  const m = Object.assign(document.createElement('canvas'), { width: size, height: size });
  const mctx = m.getContext('2d', { willReadFrequently: true });
  mctx.fillStyle = '#000';
  mctx.fillRect(0, 0, size, size);
  const k = cam.mask.width / PROC_W;
  mctx.drawImage(cam.soft, x * k, y * k, s * k, s * k, 0, 0, size, size);
  const px = octx.getImageData(0, 0, size, size);
  const mk = mctx.getImageData(0, 0, size, size).data;
  const fadeFrom = size * 0.9;
  for (let i = 0; i < mk.length; i += 4) {
    const row = Math.floor(i / 4 / size);
    const fade = row < fadeFrom ? 1 : 1 - (row - fadeFrom) / (size - fadeFrom);
    px.data[i + 3] = edge(mk[i]) * fade;
  }
  octx.putImageData(px, 0, 0);
  // Small enough to send in one message: WebP keeps the transparency (PNG on browsers without WebP).
  for (const [q, sz] of [[0.9, size], [0.8, size], [0.8, Math.round(size * 0.75)], [0.7, Math.round(size * 0.6)]]) {
    let src = out;
    if (sz !== size) {
      src = Object.assign(document.createElement('canvas'), { width: sz, height: sz });
      src.getContext('2d').drawImage(out, 0, 0, sz, sz);
    }
    const data = src.toDataURL('image/webp', q);
    if (data.length <= MAX_STILL_CHARS) return data;
  }
  return null;
}

// ---------- Video calls: everyone sends their packed picture to everyone else ----------

const calls = new Map(); // player id -> { call, video, started }
let peer = null;

socket.on('peer', ({ peer: p }) => {
  // A new connection (joined, or re-joined after the host left): start the calls afresh.
  calls.forEach((c) => closeCall(c));
  calls.clear();
  peer = p;
  p.on('call', (call) => {
    const old = calls.get(call.peer);
    if (old) closeCall(old);
    call.answer(outStream);
    track(call);
  });
  syncCalls();
});

function track(call) {
  const entry = { call, video: null, started: performance.now() };
  calls.set(call.peer, entry);
  call.on('stream', (stream) => {
    if (calls.get(call.peer) !== entry) return;
    if (!entry.video) {
      entry.video = document.createElement('video');
      // Not muted: this stream now carries the mate's voice as well as their picture. The element is
      // hidden (see #videos), so nothing is shown; autoplay with sound is only allowed because the
      // room is joined by a tap, which counts as the user gesture browsers require.
      entry.video.muted = false;
      entry.video.playsInline = true;
      entry.video.autoplay = true;
      $('videos').append(entry.video);
    }
    entry.video.srcObject = stream;
    // A browser may refuse to start a stream that has sound in it without a fresh tap. Try; if it is
    // blocked, the picture still shows (the scene is drawn from this element) and the room offers a
    // button to start the sound.
    entry.video.play().catch(() => needSoundGesture());
    // A mate can replace the picture (switching camera keeps the same connection) or add sound later.
    addMicToCall(call);
  });
  const done = () => { if (calls.get(call.peer) === entry) { calls.delete(call.peer); closeCall(entry); } };
  call.on('close', done);
  call.on('error', done);
}

// Autoplay with sound can be blocked until the page is tapped. One tap for the whole room is enough.
let soundGestureAsked = false;
function needSoundGesture() {
  if (soundGestureAsked) return;
  soundGestureAsked = true;
  const hint = $('reconnect-hint');
  if (!hint) return;
  hint.textContent = 'Tap anywhere to turn on sound';
  hint.hidden = false;
  const unlock = () => {
    hint.hidden = true;
    document.removeEventListener('pointerdown', unlock);
    calls.forEach((entry) => { if (entry.video) entry.video.play().catch(() => {}); });
  };
  document.addEventListener('pointerdown', unlock);
}

function closeCall(entry) {
  try { entry.call.close(); } catch { /* already closed */ }
  if (entry.video) entry.video.remove();
}

// Give the microphone to one open call, unless it already has it. PeerJS hands a call a single stream,
// so sound arriving later has to be pushed onto the connection itself.
function addMicToCall(call) {
  const track = cam.micStream && cam.micStream.getAudioTracks()[0];
  if (!track || !call) return;
  try {
    const pc = call.peerConnection;
    if (!pc) return;
    if (pc.getSenders().some((s) => s.track === track)) return;
    pc.addTrack(track, outStream);
  } catch (err) {
    console.warn('Could not add the microphone to a call', err);
  }
}

function addMicToCalls() {
  calls.forEach((entry) => addMicToCall(entry.call));
}

// Each pair of players has one call; the one with the smaller id makes it.
function syncCalls() {
  const me = socket.id;
  if (!peer || !me) return;
  const ids = new Set(state.players.map((p) => p.id));
  calls.forEach((entry, id) => {
    // Gone, or connected for a while with no picture: hang up (and retry below).
    const stale = !entry.video && performance.now() - entry.started > 15000;
    if (!ids.has(id) || stale) {
      calls.delete(id);
      closeCall(entry);
    }
  });
  state.players.forEach((p) => {
    if (p.id === me || calls.has(p.id) || me > p.id) return;
    track(peer.call(p.id, outStream));
  });
}
setInterval(syncCalls, 5000);

// ---------- Everyone's cut-out ----------

const cutouts = new Map(); // player id -> { canvas, cover, seenAt }
function cutoutFor(id) {
  if (!cutouts.has(id)) cutouts.set(id, { canvas: Object.assign(document.createElement('canvas'), { width: SEND, height: SEND }), cover: 0, bottom: 1, seenAt: 0, version: 0 });
  return cutouts.get(id);
}

function updateCutouts(now) {
  state.players.forEach((p) => {
    let src = null;
    if (p.id === socket.id) src = cam.ready ? cam.packed : null;
    else {
      const v = calls.get(p.id) && calls.get(p.id).video;
      if (v && v.readyState >= 2 && v.videoWidth) src = v;
    }
    const c = cutoutFor(p.id);
    if (!src) return;
    const { cover, bottom } = unpack(src, c.canvas);
    c.version++;
    c.cover = cover;
    // Smoothed, so people don't bob up and down as they move.
    c.bottom += (bottom - c.bottom) * 0.15;
    if (cover > 0.01) c.seenAt = now;
  });
}

// People in seat order, with their live cut-out (or null for a placeholder).
function livePeople(now) {
  return state.players.map((p) => {
    const c = cutouts.get(p.id);
    // A mate who turned their camera off keeps their seat but shows as a silhouette, not a frozen
    // frame from just before they switched it off.
    const visible = c && !p.camOff && now - c.seenAt < 2000;
    return { seat: p.seat, color: p.color, image: visible ? c.canvas : null, bottom: c ? c.bottom : 1, version: c ? c.version : 0 };
  });
}

// ---------- Main loop ----------

// Camera work runs on a timer rather than the screen refresh, so it keeps going (slowly) when the tab
// is in the background and mates still see you.
setInterval(() => {
  if (!state.inBooth) return;
  const now = performance.now();
  processCamera(now);
  updateCutouts(now);
}, 1000 / FPS);

function frame(now) {
  requestAnimationFrame(frame);
  if (!state.inBooth) return;
  if (!state.open) return drawSlots(now);
  // The booth is cropped to the scene's own shape.
  const fw = Scenes.frameWidth(state.scene, state.players.length);
  if (stage.width !== fw) {
    stage.width = fw;
    const box = document.querySelector('.stage');
    box.style.aspectRatio = `${fw} / ${Scenes.H}`;
    box.style.width = `${(fw / Scenes.W) * 85}%`;   // the live preview, at 85% of the booth's width
  }
  sctx.setTransform(1, 0, 0, 1, -(Scenes.W - fw) / 2, 0);
  Scenes.render(sctx, state.scene, livePeople(now));
}
requestAnimationFrame(frame);

// ---------- Lobby ----------

// 6 slots (one per mate, by their number in the room), each showing that mate's live cut-out.
const LOBBY_SLOTS = 6;
const SLOT_PX = 192;
function buildSlots() {
  $('slots').replaceChildren(...Array.from({ length: LOBBY_SLOTS }, (_, i) => {
    const slot = document.createElement('div');
    slot.className = 'slot';
    const c = document.createElement('canvas');
    c.width = SLOT_PX;
    c.height = SLOT_PX;
    const tag = document.createElement('div');
    tag.className = 'slot-tag';
    tag.textContent = 'You';
    tag.hidden = true;
    slot.append(c, tag);
    return slot;
  }));
}

function renderSlots() {
  [...$('slots').children].forEach((slot, i) => {
    const p = state.players.find((pl) => pl.number === i + 1);
    const you = !!p && p.id === state.playerId;
    slot.classList.toggle('filled', !!p);
    slot.classList.toggle('you', you);
    slot.style.setProperty('--mate', p ? p.color : 'transparent');
    slot.querySelector('.slot-tag').hidden = !you;
  });
  const more = state.players.filter((p) => p.number > LOBBY_SLOTS).length;
  $('more-mates').hidden = !more;
  $('more-mates').textContent = `+${more} more mate${more === 1 ? '' : 's'}`;
}

function drawSlots(now) {
  [...$('slots').children].forEach((slot, i) => {
    const c = slot.querySelector('canvas').getContext('2d');
    const p = state.players.find((pl) => pl.number === i + 1);
    c.clearRect(0, 0, SLOT_PX, SLOT_PX);
    c.fillStyle = '#0f1a16';
    c.fillRect(0, 0, SLOT_PX, SLOT_PX);
    if (!p) {
      // An empty seat: a faint outline of a person.
      c.strokeStyle = 'rgba(255,255,255,0.12)';
      c.lineWidth = 3;
      c.setLineDash([7, 7]);
      silhouette(c);
      c.stroke();
      c.setLineDash([]);
      return;
    }
    const g = c.createRadialGradient(SLOT_PX / 2, SLOT_PX * 0.45, 10, SLOT_PX / 2, SLOT_PX / 2, SLOT_PX * 0.75);
    g.addColorStop(0, `${p.color}55`);
    g.addColorStop(1, `${p.color}11`);
    c.fillStyle = g;
    c.fillRect(0, 0, SLOT_PX, SLOT_PX);
    const cut = cutouts.get(p.id);
    if (cut && !p.camOff && now - cut.seenAt < 2000) {
      c.drawImage(cut.canvas, 0, 0, SLOT_PX, SLOT_PX);
    } else {
      // No picture yet (camera starting or off): their colour as a person shape.
      c.fillStyle = `${p.color}aa`;
      silhouette(c);
      c.fill();
    }
  });
}

function silhouette(c) {
  const s = SLOT_PX;
  c.beginPath();
  c.ellipse(s / 2, s * 0.4, s * 0.15, s * 0.18, 0, 0, Math.PI * 2);
  c.moveTo(s * 0.16, s);
  c.quadraticCurveTo(s * 0.2, s * 0.64, s / 2, s * 0.64);
  c.quadraticCurveTo(s * 0.8, s * 0.64, s * 0.84, s);
  c.closePath();
}

// Which screen to show: create/join, the lobby, or the booth.
function showView() {
  const inLobby = state.inBooth && !state.open;
  $('lobby-card').hidden = state.inBooth && state.open;
  $('lobby-card').classList.toggle('in-room', state.inBooth);
  $('setup-view').hidden = state.inBooth;
  $('browser-hint').hidden = state.inBooth;
  $('room-lobby').hidden = !inLobby;
  $('booth').hidden = !(state.inBooth && state.open);
  document.body.classList.toggle('in-booth', state.inBooth && state.open);
  if (!state.open) {
    $('gallery').hidden = true;
    setQrOpen(false);
  }
}

// ---------- Sounds ----------

let audio = null;
function beep(freq, dur, vol = 0.15, type = 'sine') {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const t = audio.currentTime;
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.type = type;
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(audio.destination);
    o.start(t);
    o.stop(t + dur + 0.05);
  } catch { /* no audio */ }
}
function shutterSound() {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const t = audio.currentTime;
    [0, 0.07].forEach((at) => {
      const len = Math.floor(audio.sampleRate * 0.05);
      const buf = audio.createBuffer(1, len, audio.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 2;
      const src = audio.createBufferSource();
      src.buffer = buf;
      const f = audio.createBiquadFilter();
      f.type = 'highpass';
      f.frequency.value = 1800;
      const g = audio.createGain();
      g.gain.value = 0.5;
      src.connect(f).connect(g).connect(audio.destination);
      src.start(t + at);
    });
  } catch { /* no audio */ }
}

// ---------- Booth UI ----------

function showError(msg) {
  $('error-msg').textContent = msg || '';
}

function basePath() {
  return location.pathname.replace(/[^/]*$/, '');
}

// The booth's own link (…/?room=code), for the QR codes: a phone scans one and the booth opens there, in
// the same room. Codes are rebuilt only when the room changes, so nobody's phone is left looking at a
// code for a room they've already left.
let qrRoom = ''; // the link both codes currently show
// Draw the code into a frame, and point its link at the same place. The two places it appears: the
// lobby (always on show, under Copy code) and the booth toolbar (behind a button).
function drawQr(frame, link, url, code) {
  $(frame).innerHTML = Invite.qrSvg(url, `QR code for the booth link, room ${code}`);
  $(link).href = url;
  $(link).textContent = url.replace(/^https?:\/\//, '');
}
// Called on every lobby update: keeps both codes on the current room.
function showInviteQr(code) {
  const url = Invite.inviteUrl(location.origin + basePath(), code);
  $('lobby-qr').hidden = !url;
  $('qr-btn').disabled = !url;
  if (!url) setQrOpen(false);
  if (!url || url === qrRoom) return;
  qrRoom = url;
  drawQr('lobby-qr-code', 'lobby-join-link', url, code);
  drawQr('booth-qr-code', 'booth-join-link', url, code);
}

// In the booth the room code is already there, so the QR code waits behind a button: the toolbar is only
// 44px tall, far too short for a code a phone camera could read, so the code opens above it instead.
function setQrOpen(open) {
  $('booth-qr').hidden = !open || !state.roomCode;
  const showing = !$('booth-qr').hidden;
  $('qr-btn').setAttribute('aria-expanded', String(showing));
  $('qr-btn').title = showing ? 'Hide the QR code' : 'Show the QR code to scan on your phone';
  if (showing) $('close-booth-qr').focus();
}

function buildScenePicker() {
  const select = $('scene-select');
  select.replaceChildren(...Scenes.SCENES.map((s) => {
    const o = document.createElement('option');
    o.value = s.id;
    o.textContent = s.name;
    return o;
  }));
  select.addEventListener('change', () => {
    socket.emit('input', { type: 'scene', id: select.value });
    // Show the room's scene until the host confirms the change.
    select.value = state.scene;
  });
  // Previous / next: step through the scenes, wrapping round at either end.
  const step = (by) => {
    const ids = Scenes.SCENES.map((sc) => sc.id);
    const at = Math.max(0, ids.indexOf(state.scene));
    socket.emit('input', { type: 'scene', id: ids[(at + by + ids.length) % ids.length] });
  };
  $('scene-prev').addEventListener('click', () => step(-1));
  $('scene-next').addEventListener('click', () => step(1));
}

function applyLobby(payload) {
  state.hostId = payload.hostId;
  state.players = [...payload.players].sort((a, b) => a.seat - b.seat);
  state.scene = payload.scene;
  state.roomCode = payload.roomCode;
  state.open = !!payload.started;
  $('room-code-txt').textContent = payload.roomCode;
  $('lobby-code').textContent = payload.roomCode;
  showInviteQr(payload.roomCode);
  [...$('scene-select').options].forEach((o) => {
    // Scenes with only so many spots take turns when there are more mates than that.
    const cap = Scenes.byId(o.value).capacity;
    const tooMany = !!cap && payload.players.length > cap;
    o.disabled = false;
    o.textContent = `${Scenes.byId(o.value).name}${tooMany ? ` (${cap} at a time)` : ''}`;
  });
  const cap = Scenes.byId(state.scene).capacity;
  $('shuffle-btn').textContent = cap && payload.players.length > cap ? 'Shuffle who\'s in' : 'Shuffle seats';
  $('scene-select').value = state.scene;
  const n = state.players.length;
  $('shuffle-btn').disabled = Scenes.slots(state.scene, n).length < 2;
  history.replaceState(null, '', `${basePath()}?room=${encodeURIComponent(payload.roomCode.toLowerCase())}${DEBUG ? '&debug' : ''}`);
  // Whatever the host says about our own switches is the truth (a reload, or a second tab, can leave
  // a button out of step with the room).
  const me = state.players.find((p) => p.id === socket.id);
  if (me) {
    if (me.camOff !== cam.camOff) {
      cam.camOff = me.camOff;
      if (cam.stream) cam.stream.getVideoTracks().forEach((t) => { t.enabled = !me.camOff; });
    }
    cam.micOff = !!me.micOff;
    if (cam.micStream) cam.micStream.getAudioTracks().forEach((t) => { t.enabled = !cam.micOff; });
    refreshSelfButtons();
  }
  renderSlots();
  showView();
  syncCalls();
}

// In a room: the lobby until someone opens the booth. The camera starts straight away, so everyone
// can see each other in the lobby.
function enterBooth() {
  if (state.inBooth) return;
  state.inBooth = true;
  showView();
  refreshSelfButtons(); // camera off, mic unavailable until it starts: show that honestly
  // Chrome on Android only opens the camera from a tap, so this first attempt may be refused; the
  // camera message then offers a button, and tapping it is the gesture the browser wants.
  if (!cam.stream) startCamera();
}

function leaveBooth() {
  state.inBooth = false;
  state.players = [];
  setQrOpen(false);
  calls.forEach((c) => closeCall(c));
  calls.clear();
  $('result').hidden = true;
  state.open = false;
  showView();
  history.replaceState(null, '', basePath() + (DEBUG ? '?debug' : ''));
}

// While connecting, Create and Join stay usable: trying again (say, typing a code after a link room
// gets stuck) replaces the attempt in progress.
function setConnecting(on) {
  if (on) showError('');
  $('connecting-hint').textContent = 'Connecting...';
  $('connecting-hint').hidden = !on;
}

function handleJoinResponse(res) {
  setConnecting(false);
  if (!res.ok) {
    leaveBooth();
    return showError(res.error);
  }
  showError('');
  state.playerId = res.playerId;
  applyLobby(res);
  enterBooth();
}

$('create-btn').addEventListener('click', () => {
  setConnecting(true);
  socket.emit('createRoom', handleJoinResponse);
});
$('join-btn').addEventListener('click', () => {
  const code = $('room-input').value.trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(code)) return showError('Enter a 4-letter room code.');
  setConnecting(true);
  socket.emit('joinRoom', code, handleJoinResponse);
});
$('room-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('join-btn').click(); });
// Your own three switches.
$('cam-toggle').addEventListener('click', () => {
  // Turning the camera back on may need the microphone too (it was never granted, or was revoked).
  if (cam.camOff) ensureMic();
  setCameraOff(!cam.camOff);
});
$('mic-toggle').addEventListener('click', () => setMicOff(!cam.micOff));
$('flip-camera').addEventListener('click', switchCamera);

// Move everyone to random spots in this scene (on your own, that moves you somewhere new).
$('shuffle-btn').addEventListener('click', () => {
  socket.emit('input', { type: 'shuffle', spots: Scenes.slots(state.scene, state.players.length).length });
});
$('shutter').addEventListener('click', () => socket.emit('input', { type: 'shutter' }));
$('open-btn').addEventListener('click', () => socket.emit('input', { type: 'open' }));
$('home-btn').addEventListener('click', () => socket.emit('input', { type: 'home' }));
$('copy-btn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(state.roomCode);
  } catch {
    // Older browsers (or iframes without clipboard access): copy from a temporary text box.
    const t = document.createElement('textarea');
    t.value = state.roomCode;
    document.body.append(t);
    t.select();
    document.execCommand('copy');
    t.remove();
  }
  $('copy-btn').textContent = 'Copied!';
  setTimeout(() => { $('copy-btn').textContent = 'Copy code'; }, 1500);
});
// Leave the room for the home screen (create a booth or join one with a code).
$('lobby-home-btn').addEventListener('click', () => {
  socket.emit('leaveRoom');
  state.linkRoom = false;
  leaveBooth();
  showError('');
});
$('lobby-copy-btn').addEventListener('click', () => {
  $('copy-btn').click();
  $('lobby-copy-btn').textContent = 'Copied!';
  setTimeout(() => { $('lobby-copy-btn').textContent = 'Copy code'; }, 1500);
});
// The QR code in the booth toolbar: opens above the toolbar, closes on the X, Escape or a click elsewhere.
$('qr-btn').addEventListener('click', () => setQrOpen($('booth-qr').hidden));
$('close-booth-qr').addEventListener('click', () => { setQrOpen(false); $('qr-btn').focus(); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('booth-qr').hidden) return;
  setQrOpen(false);
  $('qr-btn').focus();
});
document.addEventListener('pointerdown', (e) => {
  if ($('booth-qr').hidden || $('booth-qr').contains(e.target) || $('qr-btn').contains(e.target)) return;
  setQrOpen(false);
});

socket.on('lobbyUpdate', applyLobby);
socket.on('disconnect', (reason) => {
  leaveBooth();
  showError(reason || 'Disconnected.');
});
socket.on('status', (text) => {
  if (!$('connecting-hint').hidden) $('connecting-hint').textContent = text;
  if (!$('reconnect-hint').hidden) $('reconnect-hint').textContent = text;
});
socket.on('reconnecting', (message) => {
  $('reconnect-hint').textContent = message;
  $('reconnect-hint').hidden = false;
});
socket.on('rejoined', (res) => {
  $('reconnect-hint').hidden = true;
  // A new host starts with the booth closed; if we were in it, open it again.
  const wasOpen = state.open;
  handleJoinResponse(res);
  if (wasOpen && res.ok && !res.started) socket.emit('input', { type: 'open' });
});


// Apps that embed the game pass their own session id as ?group=<id> (any length or characters), so each
// group gets its own link room instead of everyone sharing /mate. The id is hashed into a 4-letter code
// like any other room (same letters, no I or O), so it can also be typed in to join.
const GROUP_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function groupRoom(id) {
  if (!id) return null;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < id.length; i++) {
    const ch = id.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  let hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += GROUP_LETTERS[hash % GROUP_LETTERS.length];
    hash = Math.floor(hash / GROUP_LETTERS.length);
  }
  return code;
}
// Links like /photomates/mate (or ?room=mate) open that booth: join it if someone's there, otherwise host it.
function enterRoomFromUrl() {
  const params = new URLSearchParams(location.search);
  const requested = params.get('room') || groupRoom(params.get('group'));
  if (!requested) return;
  if (!window.PhotomatesNet.normaliseRoomName(requested)) {
    history.replaceState(null, '', basePath());
    return showError('Room names are 2-16 letters, numbers or dashes.');
  }
  state.linkRoom = true;
  setConnecting(true);
  socket.emit('enterRoom', requested, handleJoinResponse);
}

// ---------- Taking the photo ----------

socket.on('shutter', ({ n, ms }) => {
  if (!state.inBooth) return;
  // Everyone in the picture, as they're sitting right now.
  state.pending = {
    n,
    scene: state.scene,
    players: state.players.map((p) => ({ ...p })),
    stills: state.stillsEarly.get(n) || new Map(),
    mine: null,
  };
  state.stillsEarly.delete(n);
  $('shutter').disabled = true;
  const start = performance.now();
  const el = $('countdown');
  el.hidden = false;
  const tick = () => {
    const left = Math.ceil((ms - (performance.now() - start)) / 1000);
    if (left > 0) {
      if (el.dataset.n !== String(left)) {
        el.dataset.n = String(left);
        el.innerHTML = `${left}<small>Smile!</small>`;
        beep(left === 1 ? 880 : 660, 0.12);
      }
      // A timer, not the screen refresh, so the photo still happens in a background tab.
      setTimeout(tick, 50);
    } else {
      el.hidden = true;
      el.dataset.n = '';
      fire(n);
    }
  };
  tick();
});

async function fire(n) {
  const flash = $('flash');
  flash.classList.add('on');
  shutterSound();
  requestAnimationFrame(() => requestAnimationFrame(() => flash.classList.remove('on')));
  const shot = state.pending;
  if (!shot || shot.n !== n) return;
  const data = await captureStill();
  if (data) {
    shot.mine = await loadImage(data);
    shot.stills.set(socket.id, shot.mine);
    const total = Math.ceil(data.length / PART_CHARS);
    for (let i = 0; i < total; i++) socket.emit('input', { type: 'stillPart', n, i, total, data: data.slice(i * PART_CHARS, (i + 1) * PART_CHARS) });
  }
  showResult(null);
  // Wait for everyone's photo (or a few seconds), then put the picture together.
  const deadline = performance.now() + 6000;
  const waitAll = () => {
    if (state.pending !== shot) return;
    const missing = shot.players.filter((p) => !shot.stills.has(p.id) && hasCamera(p.id) && !p.camOff);
    if (missing.length && performance.now() < deadline) return setTimeout(waitAll, 200);
    compose(shot);
  };
  waitAll();
}

function hasCamera(id) {
  if (id === socket.id) return cam.ready;
  const c = cutouts.get(id);
  return !!c && performance.now() - c.seenAt < 4000;
}

// Photos arrive in pieces: put each one back together.
const stillParts = new Map(); // "id:n" -> { total, parts, got }
socket.on('stillPart', ({ id, n, i, total, data }) => {
  const key = `${id}:${n}`;
  let entry = stillParts.get(key);
  if (!entry) {
    entry = { total, parts: new Array(total), got: 0 };
    stillParts.set(key, entry);
  }
  if (entry.parts[i] === undefined) {
    entry.parts[i] = data;
    entry.got++;
  }
  if (entry.got < entry.total) return;
  stillParts.delete(key);
  const full = entry.parts.join('');
  if (full.startsWith('data:image/')) receiveStill(id, n, full);
});

async function receiveStill(id, n, data) {
  const img = await loadImage(data).catch(() => null);
  if (!img) return;
  if (state.pending && state.pending.n === n) state.pending.stills.set(id, img);
  else {
    if (!state.stillsEarly.has(n)) state.stillsEarly.set(n, new Map());
    state.stillsEarly.get(n).set(id, img);
  }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

const logoImage = loadImage('assets/workmates-logo.svg').catch(() => null);

// The finished photo, at twice the stage size, from everyone's full-quality photos.
async function compose(shot) {
  const scale = 2;
  const fw = Scenes.frameWidth(shot.scene, shot.players.length);
  const out = Object.assign(document.createElement('canvas'), { width: fw * scale, height: Scenes.H * scale });
  const c = out.getContext('2d');
  c.scale(scale, scale);
  c.translate(-(Scenes.W - fw) / 2, 0);
  const people = shot.players.map((p) => {
    const live = cutouts.get(p.id);
    const still = shot.stills.get(p.id);
    const image = still || (live && performance.now() - live.seenAt < 4000 ? live.canvas : null);
    const bottom = still ? measureBottom(still) : (live ? live.bottom : 1);
    return { seat: p.seat, color: p.color, image, bottom, version: still ? 'still' : (live ? live.version : 0) };
  });
  Scenes.render(c, shot.scene, people);
  state.lastShot = { n: shot.n, people: shot.players.length, stills: shot.stills.size };
  // The Workmates logo in the bottom right corner.
  const logo = await logoImage;
  if (logo) {
    const lw = 150;
    const lh = lw * (logo.naturalHeight / logo.naturalWidth);
    // A one-colour logo: white, or grey on the pale Christmas photo.
    const tint = shot.scene === 'christmas' ? '#8a8a8a' : '#ffffff';
    const lc = Object.assign(document.createElement('canvas'), { width: Math.round(lw * scale), height: Math.round(lh * scale) });
    const lx = lc.getContext('2d');
    lx.drawImage(logo, 0, 0, lc.width, lc.height);
    lx.globalCompositeOperation = 'source-in';
    lx.fillStyle = tint;
    lx.fillRect(0, 0, lc.width, lc.height);
    c.save();
    c.globalAlpha = 0.85;
    if (tint === '#ffffff') {
      c.shadowColor = 'rgba(0,0,0,0.45)';
      c.shadowBlur = 6;
    }
    c.drawImage(lc, (Scenes.W + fw) / 2 - 16 - lw, Scenes.H - 14 - lh, lw, lh);
    c.restore();
  }
  const blob = await new Promise((resolve) => out.toBlob(resolve, 'image/png'));
  if (state.pending !== shot) return;
  state.pending = null;
  $('shutter').disabled = false;
  const url = URL.createObjectURL(blob);
  addToGallery(url);
  showResult(url);
}

// Every photo taken in this booth, so anyone can go back and download any of them.
const MAX_GALLERY = 12;
function addToGallery(url) {
  state.photos = state.photos || [];
  state.photos.unshift(url);
  while (state.photos.length > MAX_GALLERY) URL.revokeObjectURL(state.photos.pop());
  renderGallery();
}

function renderGallery() {
  const photos = state.photos || [];
  $('photos-btn').hidden = !photos.length;
  $('photos-count').textContent = photos.length;
  // Inside an iframe each photo opens in a new tab on its own, so there's no download all.
  $('download-all').hidden = inFrame;
  $('download-all').textContent = `Download all (${photos.length})`;
  $('gallery-strip').replaceChildren(...photos.map((url, i) => {
    const b = document.createElement('a');
    b.className = 'thumb';
    b.href = url;
    b.target = '_blank';
    b.rel = 'noopener';
    b.setAttribute('aria-label', `Open photo ${photos.length - i} in a new tab`);
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    b.append(img);
    return b;
  }));
}

$('photos-btn').addEventListener('click', () => {
  renderGallery();
  $('gallery').hidden = false;
});
const closeGallery = () => { $('gallery').hidden = true; };
$('close-gallery').addEventListener('click', closeGallery);
$('x-gallery').addEventListener('click', closeGallery);
$('gallery').addEventListener('click', (e) => { if (e.target === $('gallery')) $('gallery').hidden = true; });
// Every photo from this session, oldest first. Downloads are spaced out so the browser allows them all.
$('download-all').addEventListener('click', () => {
  const photos = [...(state.photos || [])].reverse();
  photos.forEach((url, i) => setTimeout(() => {
    const a = document.createElement('a');
    a.href = url;
    a.download = `photomates-${i + 1}.png`;
    document.body.append(a);
    a.click();
    a.remove();
  }, i * 350));
});

function showResult(url) {
  $('result').hidden = false;
  $('result-wait').hidden = !!url;
  $('result-img').hidden = !url;
  $('download-btn').hidden = !url;
  if (!url) return;
  $('result-img').src = url;
  $('download-btn').href = url;
  // Inside an iframe downloads are often blocked, so open the photo in a new tab instead (save it from
  // there with right-click or a long press).
  if (inFrame) {
    $('download-btn').removeAttribute('download');
    $('download-btn').target = '_blank';
    $('download-btn').rel = 'noopener';
    $('download-btn').textContent = 'Download Image ↗';
    return;
  }
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  $('download-btn').download = `photomates-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
}
function closeResult() {
  $('result').hidden = true;
  if (!state.pending) $('shutter').disabled = false;
}
$('close-result').addEventListener('click', closeResult);
$('x-result').addEventListener('click', closeResult);

buildScenePicker();
buildSlots();
enterRoomFromUrl();

if (DEBUG) window.__photoDebug = { state, cam, calls, cutouts, socket };
