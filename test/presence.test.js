// The ghost bug, tested where it actually lives: net.js decides who is still in the room.
//
// A mate who closes their tab, crashes, or loses signal never sends a goodbye. Their data channel can
// stay half-open, so without a check-in the host keeps them in the roster and everyone keeps drawing
// them: a frozen frame, or (with no picture at all) the coloured head-and-shoulders silhouette. These
// tests drive the real net.js with a fake PeerJS and a controllable clock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// engine.js defaults to Date.now() for player timestamps, and net.js reads the same clock, so the test
// pins it to the fake one. (Restored after the file loads its modules.)
let fakeNow = null;
const realDateNow = Date.now;
Date.now = () => (fakeNow === null ? realDateNow() : fakeNow);
const engine = require('../public/engine.js');

const PING_MS = 5000;
const SILENT_MS = 20000;

// A clock whose timers only advance when the test says so.
function makeClock() {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  const setTimer = (fn, ms, repeat) => {
    const id = nextId++;
    timers.set(id, { fn, due: now + ms, every: repeat ? ms : null });
    return id;
  };
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => setTimer(fn, ms, false),
    setInterval: (fn, ms) => setTimer(fn, ms, true),
    clear: (id) => timers.delete(id),
    // Fire everything due up to `ms` later, in order.
    advance(ms) {
      const until = now + ms;
      for (;;) {
        let soonest = null;
        for (const [id, t] of timers) {
          if (t.due <= until && (!soonest || t.due < soonest[1].due)) soonest = [id, t];
        }
        if (!soonest) break;
        const [id, t] = soonest;
        now = t.due;
        fakeNow = now; // engine.js stamps presence with Date.now()
        if (t.every) t.due = now + t.every; // an interval keeps running
        else timers.delete(id);
        t.fn();
      }
      now = until;
      fakeNow = now;
    },
    atStart: () => {
      fakeNow = now;
    },
    timers,
  };
  fakeNow = now; // pin Date.now() before anything records a timestamp
  return clock;
}

// Fake PeerJS. `open` fires asynchronously the way the real one does.
function makePeerClass(clock) {
  const peers = [];
  class FakeConn {
    constructor(peer) {
      this.peer = peer;
      this.open = true;
      this.handlers = { data: [], close: [], error: [] };
      this.sent = [];
    }
    on(ev, fn) { this.handlers[ev].push(fn); }
    send(msg) { this.sent.push(msg); }
    close() {
      if (!this.open) return;
      this.open = false;
      this.handlers.close.forEach((fn) => fn());
    }
    // Simulate a message arriving from this side of the wire.
    deliver(msg) {
      this.handlers.data.forEach((fn) => fn(msg));
      clock.advance(0);
    }
  }
  class FakePeer {
    constructor(id) {
      this.id = id;
      this.destroyed = false;
      this.handlers = { open: [], connection: [], error: [], disconnected: [] };
      peers.push(this);
      clock.setTimeout(() => {
        if (this.destroyed) return;
        this.handlers.open.forEach((fn) => fn(id || `local-${peers.length}`));
      }, 10);
    }
    on(ev, fn) { this.handlers[ev].push(fn); }
    reconnect() {}
    destroy() { this.destroyed = true; }
    connect(peerId) {
      const conn = new FakeConn(peerId);
      clock.setTimeout(() => this.handlers.connection.forEach((fn) => fn(conn)), 10);
      return conn;
    }
  }
  return { FakePeer, peers };
}

// Real microtasks/IO have to run before the fake clock can do anything useful (net.js awaits the ICE
// servers before it creates the peer), so pump both: let the event loop turn, then advance the clock.
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function pump(clock, ms = 10, rounds = 1) {
  for (let i = 0; i < rounds; i++) {
    await flush();
    clock.advance(ms);
  }
  await flush();
}

// Boots public/net.js in a sandbox with browser-ish globals.
function makeNet(clock) {
  const { FakePeer, peers } = makePeerClass(clock);
  const sandbox = {
    Date: { now: () => clock.now() },
    window: {},
    Peer: FakePeer,
    console: { warn() {}, log() {}, error() {} },
    structuredClone: (v) => JSON.parse(JSON.stringify(v)),
    fetch: async () => ({ json: async () => [] }),
    Worker: undefined,
    URL,
    Blob: class {},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clear,
    setInterval: clock.setInterval,
    clearInterval: clock.clear,
    addEventListener() {},
    navigator: { onLine: true },
    location: { href: 'http://localhost/' },
  };
  sandbox.self = sandbox.window;
  sandbox.window.addEventListener = () => {};
  sandbox.window.PhotomatesEngine = engine;
  sandbox.window.PHOTOMATES_CONFIG = {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/net.js'), 'utf8'), sandbox);
  return { net: sandbox.window.PhotomatesNet.createNet(), peers };
}

// Makes one net() create a room; returns the host's net and the fake peer.
async function hostRoom(clock) {
  const { net, peers } = makeNet(clock);
  let answer = null;
  net.emit('createRoom', 'TEST', (res) => { answer = res; });
  for (let i = 0; i < 10 && !answer; i++) await pump(clock, 10);
  assert.ok(answer, 'host should answer');
  assert.equal(answer.ok, true, 'host should open a room');
  return { net, peer: peers[0] };
}

// A mate joins the host the way net.js expects: a FakeConn delivering joinRoom.
function joinMate(hostPeer, id, name) {
  const conn = makeConnFor(hostPeer, id);
  const answer = [];
  conn.deliver({ ev: 'joinRoom', ack: 1, name });
  return { conn, answer };
}

function makeConnFor(hostPeer, id) {
  const conn = new (class {
    constructor(peer) {
      this.peer = peer;
      this.open = true;
      this.handlers = { data: [], close: [], error: [] };
      this.sent = [];
    }
    on(ev, fn) { this.handlers[ev].push(fn); }
    send(msg) { this.sent.push(msg); }
    close() {
      if (!this.open) return;
      this.open = false;
      this.handlers.close.forEach((fn) => fn());
    }
    deliver(msg) { this.handlers.data.forEach((fn) => fn(msg)); }
  })(id);
  hostPeer.handlers.connection.forEach((fn) => fn(conn));
  return conn;
}

test('a mate whose tab vanished is dropped from the roster, so no ghost is drawn', async () => {
  const clock = makeClock();
  const { net, peer } = await hostRoom(clock);
  const lobbies = [];
  net.on('lobbyUpdate', (l) => lobbies.push(l));

  const { conn } = joinMate(peer, 'mate-1', 'Mate');
  assert.ok(lobbies.at(-1).players.some((p) => p.id === 'mate-1'), 'mate should be in the room');

  // The tab is closed / crashes: nothing is sent, and close never fires (a half-open connection).
  clock.advance(SILENT_MS - PING_MS);
  assert.ok(
    lobbies.at(-1).players.some((p) => p.id === 'mate-1'),
    'still inside the grace period, so still listed',
  );

  clock.advance(PING_MS * 2);
  assert.equal(
    lobbies.at(-1).players.some((p) => p.id === 'mate-1'),
    false,
    'a silent mate must be dropped, or their silhouette stays in the scene',
  );
  assert.equal(conn.open, false, 'their dead connection is closed too');
});

test('a mate who keeps checking in is never dropped', async () => {
  const clock = makeClock();
  const { net, peer } = await hostRoom(clock);
  const lobbies = [];
  net.on('lobbyUpdate', (l) => lobbies.push(l));
  const { conn } = joinMate(peer, 'mate-2', 'Mate');

  // Two minutes of check-ins, well past the cut-off.
  for (let i = 0; i < 24; i++) {
    clock.advance(PING_MS);
    conn.deliver({ ev: 'ping', args: [] });
  }
  assert.ok(
    lobbies.at(-1).players.some((p) => p.id === 'mate-2'),
    'a mate who is still there must stay on screen',
  );
  assert.equal(conn.open, true);
});

test('a check-in is not mistaken for game input', async () => {
  const clock = makeClock();
  const { net, peer } = await hostRoom(clock);
  const { conn } = joinMate(peer, 'mate-3', 'Mate');
  // A ping must not throw or be routed to the engine as an input action.
  assert.doesNotThrow(() => conn.deliver({ ev: 'ping', args: [{ type: 'nope' }] }));
  assert.equal(conn.open, true);
});

// The sweep must never mistake the host for a ghost: the host has no reason to ping itself, and if it
// were dropped the room would lose its owner while everyone was still in it.
test('the host is never dropped from its own room by the presence sweep', async () => {
  const clock = makeClock();
  const { net, peer } = await hostRoom(clock);
  const lobbies = [];
  net.on('lobbyUpdate', (l) => lobbies.push(l));
  const hostId = lobbies.length ? lobbies.at(-1).hostId : null;
  joinMate(peer, 'mate-5', 'Mate');

  clock.advance(SILENT_MS * 3);
  const ids = lobbies.at(-1).players.map((p) => p.id);
  const host = lobbies.at(-1).hostId;
  assert.ok(host, 'the room must still have a host');
  assert.ok(ids.includes(host), 'the host must still be listed in its own room');
  assert.equal(ids.includes('mate-5'), false, 'the silent mate is still dropped');
  assert.equal(hostId === null || host === hostId, true);
});

test('a mate who leaves properly is dropped at once, not after the grace period', async () => {
  const clock = makeClock();
  const { net, peer } = await hostRoom(clock);
  const lobbies = [];
  net.on('lobbyUpdate', (l) => lobbies.push(l));
  const { conn } = joinMate(peer, 'mate-4', 'Mate');
  conn.deliver({ ev: 'leaveRoom', args: [] });
  assert.equal(lobbies.at(-1).players.some((p) => p.id === 'mate-4'), false);
});
