'use strict';
/*
 * Offline tests for the multiplayer server. A tiny fake Socket.IO layer connects "clients" to the real
 * game server code in-process, so the complete protocol (rooms, matches, binary packets, prediction
 * replay, lag compensation, reconnects) can be verified without a network.
 *      node test/run.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const SH = require('../shared.js');
const { createGameServer, brState } = require('../gameserver.js');

const maps = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'maps.json'), 'utf8'));

/* ---------------- fake Socket.IO ---------------- */
class FakeSocketServerSide {
  constructor(id, client) { this.id = id; this.h = {}; this.client = client; this.volatile = this; this.gone = false; }
  on(ev, fn) { this.h[ev] = fn; }
  emit(ev, payload) { if (!this.gone) this.client._recv(ev, payload); }
  disconnect() { this.client._drop(); }
}
class FakeClient {
  constructor(io) { this.io = io; this.id = 'sock' + (++io.n); this.log = []; this.l = {}; this.s = new FakeSocketServerSide(this.id, this); io.sockets.push(this); io.handlers.connection(this.s); }
  on(ev, fn) { (this.l[ev] || (this.l[ev] = [])).push(fn); }
  _recv(ev, p) { this.log.push([ev, p]); for (const f of this.l[ev] || []) f(p); }
  send(ev, data, ack) {
    const h = this.s.h[ev];
    if (!h) throw new Error('no handler ' + ev);
    if (ack) h(data, ack); else h(data);
  }
  call(ev, data) { let out; this.send(ev, data, r => { out = r; }); return out; }
  _drop() { if (this.s.gone) return; this.s.gone = true; if (this.s.h.disconnect) this.s.h.disconnect(); }
  close() { this._drop(); }
  last(ev) { for (let i = this.log.length - 1; i >= 0; i--) if (this.log[i][0] === ev) return this.log[i][1]; return null; }
  all(ev) { return this.log.filter(x => x[0] === ev).map(x => x[1]); }
  clear() { this.log.length = 0; }
}
function makeIO() { return { n: 0, sockets: [], handlers: {}, on(ev, fn) { this.handlers[ev] = fn; } }; }

/* ---------------- helpers ---------------- */
let clockT = 1_000_000;
const clock = () => clockT;
function setup(extra) {
  const io = makeIO();
  clockT += 100000;
  const game = createGameServer(io, Object.assign({ maps, clock, tickRate: 30, graceMs: 60, lobbyGraceMs: 40, random: mulberry(7) }, extra));
  return { io, game };
}
function mulberry(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function advance(game, ms) { const step = 1000 / 30; let n = Math.ceil(ms / step); while (n-- > 0) { clockT += step; game.tick(); } }
function connect(io, name, token) {
  const c = new FakeClient(io);
  const r = c.call('hello', { name, token, loadout: { p0: 0, p1: 3, st: [{}, {}] } });
  c.token = r.token; c.hello = r;
  return c;
}
function startMatch(io, game, settings, names) {
  const cs = names.map(n => connect(io, n));
  const cr = cs[0].call('room:create', { settings });
  assert(cr.ok, 'create');
  for (let i = 1; i < cs.length; i++) assert(cs[i].call('room:join', { code: cr.code }).ok, 'join');
  for (const c of cs) c.send('room:setready', { ready: true });
  cs[0].send('room:start');
  const room = game.rooms.get(cr.code);
  for (const c of cs) c.send('room:ready', { hash: game.mapHash[settings.map] });
  assert.strictEqual(room.status, 'countdown');
  advance(game, 3200);
  assert.strictEqual(room.status, 'play');
  return { cs, room, code: cr.code };
}
const lastSnap = c => { const b = c.last('s'); return b ? SH.decodeSnapshot(b) : null; };
let seq = 0;
function sendInputs(c, room, list, epoch) {
  const pl = room.players[c.hello.id !== undefined ? c.myId : 0];
  c.s.h.in(Buffer.from(new Uint8Array(SH.encodeInputs(list, { epoch })))); // Buffer, like Socket.IO delivers
}
const results = [];
let pending = 0;
function test(name, fn) {
  const ok = () => { results.push([name, true]); console.log('  ok   ' + name); };
  const bad = e => { results.push([name, false]); console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e).split('\n').slice(0, 4).join('\n       ')); };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') { pending++; r.then(ok, bad).then(() => { pending--; }); } else ok();
  } catch (e) { bad(e); }
}

/* ---------------- tests ---------------- */
console.log('IRON FRONT server tests');

test('codec round trips', () => {
  const inp = SH.decodeInputs(SH.encodeInputs([{ seq: 3, dt: 0.017, ix: 1, iz: -1, yaw: 2, pitch: 0.3, sp: 1, cr: 0, jump: 1, fire: 0, slot: 1, ads: 0 }], { epoch: 9, x: 1, y: 2, z: 3 }));
  assert.strictEqual(inp.epoch, 9); assert.strictEqual(inp[0].seq, 3); assert(Math.abs(inp[0].yaw - 2) < 1e-3);
  const s = SH.decodeSnapshot(SH.encodeSnapshot({ full: 1, time: 5, ack: 2, hp: 80, x: 1, y: 0, z: 2, vx: 0, vz: 0, vy: 0, gr: 1, epoch: 1 }, []));
  assert.strictEqual(s.ack, 2);
  assert.strictEqual(SH.encodeInputs([{ seq: 1, dt: .016, ix: 0, iz: 0, yaw: 0, pitch: 0 }], {}).byteLength, 9 + 11, 'input packet size');
});

test('rooms: create / join by code / isolation / leave / cleanup', () => {
  const { io, game } = setup();
  const a = connect(io, 'A'), b = connect(io, 'B'), c = connect(io, 'C'), d = connect(io, 'D');
  const r1 = a.call('room:create', { settings: { map: 'urban', mode: 'ffa' } });
  const r2 = c.call('room:create', { settings: { map: 'port' } });
  assert(r1.ok && r2.ok && r1.code !== r2.code);
  assert(b.call('room:join', { code: r1.code.toLowerCase() }).ok, 'code is case-insensitive');
  assert(d.call('room:join', { code: r2.code }).ok);
  assert.strictEqual(game.rooms.get(r1.code).list().length, 2);
  assert.strictEqual(game.rooms.get(r2.code).list().length, 2);
  assert.strictEqual(a.last('lobby').players.length, 2);
  assert(!b.call('room:join', { code: r2.code }).ok, 'cannot join twice');
  assert.strictEqual(b.call('room:join', { code: 'ZZZZZ' }).err, 'already', 'already in a room is rejected first');
  const e = connect(io, 'E');
  assert.strictEqual(e.call('room:join', { code: 'ZZZZZ' }).err, 'nocode');
  b.send('room:leave');
  assert.strictEqual(game.rooms.get(r1.code).list().length, 1);
  assert.strictEqual(game.rooms.get(r2.code).list().length, 2, 'other room untouched');
  a.send('room:leave');
  assert(!game.rooms.has(r1.code), 'empty room removed');
});

test('room capacity and host migration', () => {
  const { io, game } = setup();
  const a = connect(io, 'A');
  const r = a.call('room:create', { settings: { max: 2 } });
  const b = connect(io, 'B'), c = connect(io, 'C');
  assert(b.call('room:join', { code: r.code }).ok);
  assert.strictEqual(c.call('room:join', { code: r.code }).err, 'full');
  const room = game.rooms.get(r.code);
  assert.strictEqual(room.host.name, 'A');
  a.send('room:leave');
  assert.strictEqual(room.host.name, 'B', 'host migrated');
  assert.strictEqual(b.last('lobby').host, b.last('lobby').you);
});

test('quick play joins an open public lobby, else creates one', () => {
  const { io, game } = setup();
  const a = connect(io, 'A'), b = connect(io, 'B');
  const ra = a.call('room:quick', {});
  assert(ra.ok && ra.created);
  const rb = b.call('room:quick', {});
  assert(rb.ok && !rb.created && rb.code === ra.code);
  const list = b.call('room:list');
  assert(Array.isArray(list) && list[0].code === ra.code && list[0].n === 2);
});

test('match start flow: loading -> countdown -> play, snapshots flow', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'urban', mode: 'ffa', dur: 5, limit: 20 }, ['A', 'B']);
  advance(game, 200);
  const s = lastSnap(cs[0]);
  assert(s, 'snapshot received');
  assert(room.list().every(p => p.alive && p.spawned));
  assert.strictEqual(cs[0].last('start').cfg.map, 'urban');
  assert(cs[0].last('go'));
});

test('lobby: host cannot start until every connected player is ready', () => {
  const { io, game } = setup();
  const a = connect(io, 'A'), b = connect(io, 'B');
  const r = a.call('room:create', { settings: { map: 'train', mode: 'ffa' } });
  b.call('room:join', { code: r.code });
  const room = game.rooms.get(r.code);
  a.send('room:start');
  assert.strictEqual(room.status, 'lobby', 'start refused while nobody is ready');
  assert(a.last('notice') && /READY/.test(a.last('notice').msg), 'host is told why');
  a.send('room:setready', { ready: true });
  a.send('room:start');
  assert.strictEqual(room.status, 'lobby', 'the host being ready alone is not enough');
  b.send('room:setready', { ready: true });
  assert.strictEqual(a.last('lobby').players.every(p => p.ready), true, 'lobby shows everyone ready');
  a.send('room:start');
  assert.strictEqual(room.status, 'loading', 'all players ready allows the match to start');
  assert(a.last('lobby').players.every(p => p.ready === false), 'ready is reset for the match');
});

test('teams: player choice, capacity limits and lobby sync', () => {
  const { io, game } = setup();
  const a = connect(io, 'A'), b = connect(io, 'B'), c = connect(io, 'C');
  const cr = a.call('room:create', { settings: { map: 'train', mode: 'tdm', max: 6 } });
  b.call('room:join', { code: cr.code }); c.call('room:join', { code: cr.code });
  const room = game.rooms.get(cr.code);
  assert.strictEqual(room.settings.mode, 'tdm');
  assert.strictEqual(a.last('lobby').teamCap, 3);
  assert.deepStrictEqual(a.last('lobby').counts, [2, 1], 'auto-balanced 2/1');

  /* C moves to the smaller side; every client sees the new assignment and counts */
  c.send('room:team', { team: 1 });
  const C = room.list().find(p => p.name === 'C');
  assert.strictEqual(C.team, 1);
  assert.deepStrictEqual(b.last('lobby').counts, [1, 2]);
  assert.strictEqual(b.last('lobby').players.find(p => p.id === C.id).team, 1);

  /* fill BRAVO to its cap, then reject a switch into it */
  const d = connect(io, 'D'); d.call('room:join', { code: cr.code });
  const dP = room.list().find(p => p.name === 'D');
  if (dP.team !== 1) d.send('room:team', { team: 1 });
  assert.deepStrictEqual(teamCounts(room), [1, 3]);
  const e = connect(io, 'E'); e.call('room:join', { code: cr.code });
  const eP = room.list().find(p => p.name === 'E');
  e.send('room:team', { team: 1 });
  assert.strictEqual(eP.team, 0, 'full team rejected');
  assert(e.last('notice') && /full/i.test(e.last('notice').msg), 'player is told the team is full');
  assert.deepStrictEqual(e.last('lobby').counts, [2, 3]);

  /* chosen sides survive the countdown */
  for (const cl of [a, b, c, d, e]) cl.send('room:setready', { ready: true });
  a.send('room:start');
  for (const cl of [a, b, c, d, e]) cl.send('room:ready', { hash: game.mapHash.train });
  advance(game, 3200);
  assert.strictEqual(room.status, 'play');
  assert.deepStrictEqual(teamCounts(room), [2, 3], 'lobby team choices preserved');
});

function teamCounts(room) { const n = [0, 0]; for (const p of room.list()) n[p.team ? 1 : 0]++; return n; }

test('session: closing a tab in the lobby frees the slot and does not resume as a ghost', () => {
  const { io, game } = setup();
  const a = connect(io, 'A'), b = connect(io, 'B');
  const cr = a.call('room:create', { settings: { map: 'train', mode: 'ffa' } });
  b.call('room:join', { code: cr.code });
  const room = game.rooms.get(cr.code), token = b.token, id = room.list().find(p => p.name === 'B').id;
  b.close();
  assert.strictEqual(room.list().length, 1, 'slot released immediately');
  assert(!game.players.has(token), 'session released, not left as a ghost');
  assert(a.last('left').id === id, 'remaining player sees the leave');

  /* the returned player is a fresh session and can join a different room */
  const back = new FakeClient(io);
  const r = back.call('hello', { name: 'B', token });
  assert.strictEqual(r.resumed, false, 'does not resume the abandoned lobby');
  const other = connect(io, 'C').call('room:create', { settings: { map: 'urban', mode: 'ffa' } });
  assert(back.call('room:join', { code: other.code }).ok, 'can join another session');
});

test('session: host leaving the lobby migrates host and frees the room slot', () => {
  const { io, game } = setup();
  const a = connect(io, 'A'), b = connect(io, 'B');
  const cr = a.call('room:create', { settings: { map: 'train', mode: 'ffa' } });
  b.call('room:join', { code: cr.code });
  const room = game.rooms.get(cr.code);
  a.close();
  assert(room.host && room.host.name === 'B', 'host migrated');
  assert.strictEqual(room.list().length, 1);
  assert.strictEqual(b.last('lobby').host, room.host.id);
  assert.strictEqual(b.last('lobby').players.length, 1);
});

test('server browser: fresh list carries live counts, readiness and ping metadata', () => {
  const { io, game } = setup();
  const a = connect(io, 'A'), b = connect(io, 'B');
  const cr = a.call('room:create', { settings: { map: 'urban', mode: 'tdm', max: 8 } });
  b.call('room:join', { code: cr.code });
  a.send('room:setready', { ready: true });
  const list = a.call('room:list');
  const row = list.find(r => r.code === cr.code);
  assert(row, 'room listed');
  assert.strictEqual(row.n, 2); assert.strictEqual(row.max, 8);
  assert.strictEqual(row.mode, 'tdm'); assert.strictEqual(row.map, 'urban');
  assert.strictEqual(row.ready, 1);
  assert.strictEqual(row.teamCap, 4);
  assert.deepStrictEqual(row.counts, [1, 1]);
  assert.strictEqual(typeof row.hp, 'number');
  assert.strictEqual(row.status, 'lobby');
});

test('movement: sprint + crouch slides, decelerates and cannot chain', () => {
  const w = new SH.World([]);
  const st = { x: 0, y: 0, z: 0, vx: 0, vz: 0, vy: 0, gr: true };
  for (let i = 0; i < 30; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: true, cr: false, slide: false }, 0.016);
  const sprintSpeed = Math.hypot(st.vx, st.vz);
  assert(sprintSpeed > 6, 'sprinting before the slide');
  const z0 = st.z;
  SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: false, cr: true, slide: true }, 0.016);
  assert(st.slide > 0.8, 'slide started');
  const startSpeed = Math.hypot(st.vx, st.vz);
  for (let i = 0; i < 55; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: false, cr: true, slide: false }, 0.016);
  const dist = Math.abs(st.z - z0), endSpeed = Math.hypot(st.vx, st.vz);
  assert(dist > 3.2 && dist < 7, 'slide distance is balanced: ' + dist.toFixed(2));
  assert(endSpeed < startSpeed && endSpeed < 4, 'friction removes momentum');
  assert.strictEqual(st.slide, 0, 'slide finished');
  /* crouch is still held: the cooldown and press edge prevent a second slide */
  for (let i = 0; i < 90; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: false, cr: true, slide: false }, 0.016);
  assert.strictEqual(st.slide, 0, 'no overlapping / chained slide');

  const snap = SH.decodeSnapshot(SH.encodeSnapshot({ full: 1, time: 9, ack: 1, hp: 100, x: 0, y: 0, z: 0, vx: 0, vz: -6, vy: 0, gr: 1, epoch: 2, slide: 0.63, slideCd: 0.4, cr: 1 }, []));
  assert(Math.abs(snap.slide - 0.63) < 0.01 && Math.abs(snap.slideCd - 0.4) < 0.01 && snap.cr, 'slide state survives the snapshot');
  const dec = SH.decodeInputs(SH.encodeInputs([{ seq: 1, dt: 0.016, ix: 0, iz: 1, yaw: 0, pitch: 0, slide: true }], {}));
  assert.strictEqual(dec[0].slide, true, 'slide request survives the input codec');
});

test('movement: releasing crouch mid-slide stands up and keeps running', () => {
  const w = new SH.World([]);
  const st = { x: 0, y: 0, z: 0, vx: 0, vz: 0, vy: 0, gr: true };
  for (let i = 0; i < 30; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: true, cr: false, slide: false }, 0.016);
  const stamBefore = st.stam;
  SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: false, cr: true, slide: true }, 0.016);
  assert(st.slide > 0.8, 'slide started');
  for (let i = 0; i < 10; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: false, cr: true, slide: false }, 0.016);
  assert.strictEqual(st.stam, stamBefore, 'stamina is untouched and stays constant during a slide');
  SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: true, cr: false, slide: false }, 0.016);
  assert.strictEqual(st.slide, 0, 'releasing crouch ends the slide');
  const runSpeed = Math.hypot(st.vx, st.vz);
  assert(runSpeed > 6, 'slide momentum carries into the run: ' + runSpeed.toFixed(2));
  for (let i = 0; i < 10; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: true, cr: false, slide: false }, 0.016);
  assert(Math.hypot(st.vx, st.vz) > 6.5, 'still running after standing up');
});

test('movement: sprint stamina drains, recovers and gates sprint + slide', () => {
  const w = new SH.World([]);
  const st = { x: 0, y: 0, z: 0, vx: 0, vz: 0, vy: 0, gr: true };
  for (let i = 0; i < 60; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: true, cr: false, slide: false }, 0.016);
  assert(st.stam < 0.95 && st.stam > 0.7, 'sprinting drains stamina: ' + st.stam.toFixed(2));
  let steps = 0;
  while (!st.exh && steps < 1000) { SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: true, cr: false, slide: false }, 0.016); steps++; }
  assert(st.exh, 'holding sprint eventually empties the bar');
  assert.strictEqual(st.stam, 0, 'the bar is empty');
  assert(steps > 200 && steps < 600, 'sprint lasts a few seconds, not forever: ' + (steps * 0.016).toFixed(1) + 's');
  for (let i = 0; i < 30; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: true, cr: false, slide: false }, 0.016);
  assert(Math.hypot(st.vx, st.vz) < 5, 'cannot keep sprinting while exhausted: ' + Math.hypot(st.vx, st.vz).toFixed(2));
  for (let i = 0; i < 240; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: false, cr: false, slide: false }, 0.016);
  assert(st.stam > 0.5, 'resting refills the bar: ' + st.stam.toFixed(2));
  assert.strictEqual(st.exh, false, 'exhaustion clears once stamina recovers');
  /* slides are stamina-free: no cost and no requirement */
  st.stam = 0; st.stamCd = 5; st.exh = false; st.slide = 0; st.slideCd = 0;
  for (let i = 0; i < 30; i++) SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: true, cr: false, slide: false }, 0.016);
  SH.stepMove(w, st, { ix: 0, iz: 1, yaw: 0, sp: false, cr: true, slide: true }, 0.016);
  assert(st.slide > 0.8, 'a drained operator can still slide');
  assert.strictEqual(st.stam, 0, 'a slide never spends stamina');
  const snap = SH.decodeSnapshot(SH.encodeSnapshot({ full: 1, time: 5, ack: 0, hp: 100, x: 0, y: 0, z: 0, vx: 0, vz: 0, vy: 0, gr: 1, epoch: 1, stam: 0.42, stamCd: 0.3, exh: true }, []));
  assert(Math.abs(snap.stam - 0.42) < 0.01 && Math.abs(snap.stamCd - 0.3) < 0.02 && snap.exh, 'stamina survives the snapshot');
});

test('movement: server simulation == client prediction (no drift over 3 s of running)', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'urban', mode: 'ffa' }, ['A', 'B']);
  const A = room.players[cs[0].hello.id === undefined ? 0 : room.list().find(p => p.name === 'A').id];
  const world = new SH.World(maps.maps.urban.boxes);
  const st = { x: A.x, y: A.y, z: A.z, vx: 0, vz: 0, vy: 0, gr: true };
  const epoch = A.epoch; let s = 0; const sent = [];
  for (let f = 0; f < 180; f++) {
    const e = { seq: ++s, dt: 0.017, ix: f % 90 < 45 ? 1 : 0, iz: 1, yaw: 0.5 + Math.floor(f / 60) * 1.1, pitch: 0, sp: f % 120 > 60, cr: false, jump: f % 70 === 0, slot: 0, ads: 0 };
    SH.stepMove(world, st, { ix: e.ix, iz: e.iz, yaw: SH.dyaw(SH.qyaw(e.yaw)), sp: e.sp, cr: false, jump: e.jump, ads: 0, spd: 1 }, 0.017);
    sent.push(e);
    if (f % 2) {
      clockT += 34;
      cs[0].s.h.in(Buffer.from(new Uint8Array(SH.encodeInputs(sent.splice(0), { epoch, x: st.x, y: st.y, z: st.z }))));
    }
  }
  assert(Math.hypot(A.x - st.x, A.z - st.z) < 0.02, 'xz drift ' + Math.hypot(A.x - st.x, A.z - st.z));
  assert(Math.abs(A.y - st.y) < 0.02, 'y drift');
  assert(Math.hypot(A.x, A.z) > 0, 'moved');
  assert.strictEqual(A.viol, 0, 'no time-budget violations for honest client');
  assert(A.lastDiv < 0.02, 'divergence meter');
});

test('movement: the training ground centre stairs climb at any frame rate', () => {
  const world = new SH.World(maps.maps.train.boxes);
  for (const fps of [144, 60, 30, 20]) {
    const st = { x: 12, y: 0, z: 0, vx: 0, vz: 0, vy: 0, gr: true };
    for (let i = 0; i < Math.round(fps * 3); i++) SH.stepMove(world, st, { ix: 0, iz: 1, yaw: Math.PI / 2, sp: true, cr: false, jump: false, ads: 0, spd: 1 }, 1 / fps, 22);
    assert(st.y >= 1.99, 'climbed the 2 m steps at ' + fps + ' fps (y=' + st.y.toFixed(2) + ')');
  }
});

test('anti speed-hack: inputs faster than real time are dropped', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'ffa' }, ['A', 'B']);
  const A = room.list().find(p => p.name === 'A');
  const x0 = A.x, z0 = A.z, epoch = A.epoch;
  const list = [];
  for (let i = 1; i <= 120; i++) list.push({ seq: i, dt: 0.05, ix: 0, iz: 1, yaw: 0, pitch: 0, sp: true, cr: false, jump: false, slot: 0, ads: 0 });
  clockT += 50;
  cs[0].s.h.in(Buffer.from(new Uint8Array(SH.encodeInputs(list.slice(0, 120), { epoch }))));
  const d = Math.hypot(A.x - x0, A.z - z0);
  assert(d < 7.2 * 1.0, 'moved only what the time budget allows, got ' + d.toFixed(2));
  assert(A.viol > 0);
});

function placeFacing(room, shooterName, targetName, dist, opts) {
  opts = opts || {};
  const a = room.list().find(p => p.name === shooterName), b = room.list().find(p => p.name === targetName);
  a.x = 0; a.z = 0; a.y = 0; a.inv = 0; b.inv = 0;
  b.x = 0; b.z = -dist; b.y = 0; // yaw 0 looks toward -z
  a.hist.length = 0; b.hist.length = 0;
  return { a, b };
}
function shoot(c, dx, dy, dz, rt, slot) {
  c.s.h.shot(Buffer.from(new Uint8Array(SH.encodeShot({ slot: slot || 0, dx, dy, dz, rt, seq: 1 }))));
}

test('hitscan: body hit, headshot, damage numbers, kill feed, score, respawn', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'ffa', limit: 50 }, ['A', 'B']);
  const { a, b } = placeFacing(room, 'A', 'B', 8);
  const w = a.loadout.st[0];
  // find an open spot: use the world to check the ray is not blocked (train map centre has a crate); move to a clear lane
  const world = game.worlds.train;
  let found = false;
  for (let z = -30; z < 30 && !found; z += 1.5) for (let x = -30; x < 30 && !found; x += 1.5) {
    if (SH.wallHit(world, x, z, 0, 1.8) || SH.wallHit(world, x, z - 8, 0, 1.8)) continue;
    if (SH.wallDist(world, x, 1.5, z, 0, 0, -1, 9) < 9) continue;
    a.x = x; a.z = z; b.x = x; b.z = z - 8; found = true;
  }
  assert(found, 'open lane');
  clockT += 100;
  const rt = game.nowMs();
  b.hp = 100; clockT += 200;
  shoot(cs[0], 0, -(1.65 - 1.2) / 8, -1, rt); // chest height
  assert.strictEqual(Math.round(b.hp), 100 - w.dmg, 'body shot dmg');
  assert(cs[1].last('dmg'), 'victim notified');
  assert(cs[0].last('hm'), 'attacker hitmarker');
  clockT += 100;
  shoot(cs[0], 0, (1.75 - 1.65) / 8, -1, game.nowMs()); // head height (1.75 is within top .28 of 1.8)
  const dmgHead = w.dmg * 2;
  assert.strictEqual(Math.round(b.hp), 100 - w.dmg - dmgHead, 'headshot x2');
  b.hp = 10; b.lh = 0; clockT += 100;
  shoot(cs[0], 0, -(1.65 - 1.2) / 8, -1, game.nowMs());
  assert(!b.alive, 'killed');
  assert.strictEqual(a.k, 1); assert.strictEqual(b.d, 1);
  const k = cs[0].last('kill'); assert.strictEqual(k.v, b.id); assert.strictEqual(k.a, a.id);
  advance(game, 3000); assert(!b.alive, 'not yet respawned');
  advance(game, 800); assert(b.alive && b.hp === 100 && b.inv > 0, 'respawned with protection');
  assert(cs[0].last('rs').id === b.id);
});

test('walls block shots; spawn protection blocks damage; no friendly fire in TDM', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'tdm', limit: 50 }, ['A', 'B', 'C', 'D']);
  const world = game.worlds.train;
  const [a] = [room.list().find(p => p.name === 'A')];
  const enemy = room.list().find(p => p.team !== a.team), mate = room.list().find(p => p.team === a.team && p !== a);
  a.inv = enemy.inv = mate.inv = 0;
  let blocked = null;
  // find a spot where a solid box is between two points 10 m apart on the z axis
  outer: for (let x = -30; x < 30; x += 1) for (let z = -25; z < 25; z += 1) {
    const d = SH.wallDist(world, x, 1.5, z, 0, 0, -1, 12);
    if (d > 1 && d < 10 && !SH.wallHit(world, x, z, 0, 1.8) && !SH.wallHit(world, x, z - 12, 0, 1.8)) { blocked = { x, z }; break outer; }
  }
  assert(blocked, 'found wall');
  a.x = blocked.x; a.z = blocked.z; enemy.x = blocked.x; enemy.z = blocked.z - 12; enemy.y = 0; a.y = 0;
  const hp = enemy.hp; clockT += 100;
  shoot(cs[room.list().indexOf(a)], 0, -(0.45) / 12, -1, game.nowMs());
  assert.strictEqual(enemy.hp, hp, 'wall blocked the shot');
  // spawn protection
  enemy.inv = 1;
  let open = null;
  for (let x = -30; x < 30 && !open; x += 1.5) for (let z = -20; z < 30 && !open; z += 1.5) if (SH.wallDist(world, x, 1.5, z, 0, 0, -1, 10) >= 10 && !SH.wallHit(world, x, z, 0, 1.8) && !SH.wallHit(world, x, z - 8, 0, 1.8)) open = { x, z };
  a.x = open.x; a.z = open.z; enemy.x = open.x; enemy.z = open.z - 8; mate.x = open.x; mate.z = open.z - 4;
  clockT += 200; shoot(cs[room.list().indexOf(a)], 0, -0.45 / 8, -1, game.nowMs());
  assert.strictEqual(enemy.hp, 100, 'spawn protection');
  assert.strictEqual(mate.hp, 100, 'no friendly fire');
  // ray passes through the friendly and hits nobody else because enemy is still protected; remove protection and hit through mate
  enemy.inv = 0; clockT += 200; shoot(cs[room.list().indexOf(a)], 0, -0.45 / 8, -1, game.nowMs());
  assert(enemy.hp < 100, 'shot passes friendly and hits the enemy');
});

test('fire-rate and ammo are enforced by the server', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'ffa', limit: 50 }, ['A', 'B']);
  const a = room.list().find(p => p.name === 'A'), b = room.list().find(p => p.name === 'B');
  a.inv = b.inv = 0; a.x = 0; a.z = 0; b.x = 300; b.z = 300; // far away: no hit, only bookkeeping
  const mag0 = a.ws[0].mag;
  for (let i = 0; i < 5; i++) shoot(cs[0], 0, 0, -1, game.nowMs()); // 5 shots in the same instant
  assert(a.ws[0].mag >= mag0 - 2, 'burst faster than rate limited, mag ' + a.ws[0].mag);
  a.nextFire = [0, 0];
  a.ws[0].mag = 0; clockT += 500;
  const before = cs[0].all('rej').length;
  shoot(cs[0], 0, 0, -1, game.nowMs());
  assert(cs[0].all('rej').length > before, 'empty magazine rejected + client corrected');
  cs[0].send('rl', { slot: 0 }); assert(a.rl > 0);
  advance(game, 2300); assert.strictEqual(a.ws[0].mag, a.loadout.st[0].mag, 'reload completed');
});

test('lag compensation: shot lands where the target was when the shooter saw it', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'ffa', limit: 50 }, ['A', 'B']);
  const a = room.list().find(p => p.name === 'A'), b = room.list().find(p => p.name === 'B');
  const world = game.worlds.train;
  let lane = null;
  for (let x = -30; x < 30 && !lane; x += 1.5) for (let z = -20; z < 30 && !lane; z += 1.5) if (SH.wallDist(world, x, 1.5, z, 0, 0, -1, 10) >= 10 && SH.wallDist(world, x + 6, 1.5, z, 0, 0, -1, 10) >= 10 && !SH.wallHit(world, x + 6, z - 8, 0, 1.8) && !SH.wallHit(world, x, z - 8, 0, 1.8)) lane = { x, z };
  assert(lane, 'lane');
  a.inv = b.inv = 0; a.x = lane.x; a.z = lane.z; a.y = 0;
  b.x = lane.x; b.z = lane.z - 8; b.y = 0;
  advance(game, 100); // history records b in front of A
  const seen = game.nowMs();
  b.x = lane.x + 6; // b strafes away 6 m afterwards
  advance(game, 100);
  const hp = b.hp;
  shoot(cs[room.list().indexOf(a)], 0, -0.45 / 8, -1, seen - 5);
  assert(b.hp < hp, 'hit registered against the past position');
  const hp2 = b.hp;
  advance(game, 200);
  shoot(cs[room.list().indexOf(a)], 0, -0.45 / 8, -1, game.nowMs());
  assert.strictEqual(b.hp, hp2, 'no hit against the present position when aiming at the old one');
});

test('tdm: score limit ends the match and reports results', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'tdm', limit: 5 }, ['A', 'B']);
  const a = room.list().find(p => p.name === 'A'), b = room.list().find(p => p.name === 'B');
  assert.notStrictEqual(a.team, b.team);
  a.inv = b.inv = 0;
  for (let i = 0; i < 5; i++) {
    b.alive = true; b.hp = 5; b.inv = 0;
    // direct server-side kill through melee (same code path as bullets for scoring)
    a.x = 0; a.z = 0; b.x = 0; b.z = -1; a.meleeCd = 0;
    cs[room.list().indexOf(a)].send('melee', { t: b.id, a: 400 });
  }
  assert.strictEqual(room.status, 'end');
  const e = cs[0].last('end');
  assert.strictEqual(e.S2[a.team], 5);
  assert.strictEqual(e.rows.find(r => r.id === a.id).k, 5);
});

test('rematch: a finished match requires everyone to press READY again', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'ffa', dur: 1 }, ['A', 'B']);
  advance(game, 61000);
  assert.strictEqual(room.status, 'end');
  assert(room.list().every(p => p.ready === false), 'ready is cleared when the match ends');
  cs[0].send('room:start');
  assert.strictEqual(room.status, 'end', 'the host alone cannot restart a finished match');
  assert(cs[0].last('notice') && /READY/.test(cs[0].last('notice').msg), 'host is told why');
  cs[0].send('room:setready', { ready: true });
  cs[0].send('room:start');
  assert.strictEqual(room.status, 'end', 'still waiting for the other player');
  cs[1].send('room:setready', { ready: true });
  assert(room.list().every(p => p.ready), 'ready works from the results screen');
  cs[0].send('room:start');
  assert.strictEqual(room.status, 'loading', 'all ready: the rematch starts');
});

test('ffa: time limit ends the match', () => {
  const { io, game } = setup();
  const { room } = startMatch(io, game, { map: 'train', mode: 'ffa', dur: 1 }, ['A', 'B']);
  advance(game, 61000);
  assert.strictEqual(room.status, 'end');
});

test('battle royale: storm shrinks, damages outside the zone, last alive wins', () => {
  assert.strictEqual(brState(0).dps, 0); assert(brState(30 + 20).dps > 0 && brState(50).r < 60);
  const { io, game } = setup({ random: () => 0.5 });
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'br' }, ['A', 'B']);
  const a = room.list().find(p => p.name === 'A'), b = room.list().find(p => p.name === 'B');
  a.inv = b.inv = 0;
  advance(game, 30000 + 30000); // storm is closing
  a.x = 0; a.z = 0; a.hp = 100; b.x = 39; b.z = 39; b.hp = 100; // zone centre is (0,0); b is outside
  const t0 = b.hp; advance(game, 2000);
  assert(b.hp < t0, 'outside the zone damages');
  advance(game, 90000);
  assert(!b.alive, 'storm killed b');
  assert.strictEqual(room.status, 'end');
  assert.strictEqual(cs[0].last('end').rows.find(r => r.id === b.id).place, 2);
});

test('disconnect keeps the seat; reconnect with token resumes; no duplicate entries', () => {
  const { io, game } = setup();
  const { cs, room, code } = startMatch(io, game, { map: 'train', mode: 'ffa' }, ['A', 'B']);
  const b = room.list().find(p => p.name === 'B'); const id = b.id;
  cs[1].close();
  assert(b.away && !b.connected, 'marked away');
  assert(cs[0].last('away').id === id);
  const re = new FakeClient(io);
  const r = re.call('hello', { name: 'B', token: cs[1].token });
  assert(r.resumed && r.id === id && r.code === code, 'resumed');
  assert(!b.away && b.connected);
  assert.strictEqual(room.list().length, 2, 'no duplicate player');
  assert(re.last('start').resume, 'match state re-sent');
  assert(cs[0].last('back').id === id);
  // old socket kicked when the same token connects twice
  const dup = new FakeClient(io); dup.call('hello', { name: 'B', token: cs[1].token });
  assert.strictEqual(room.list().length, 2);
});

test('disconnected player is removed after the grace period (async)', () => {
  const { io, game } = setup({ graceMs: 30 });
  const { cs, room, code } = startMatch(io, game, { map: 'train', mode: 'ffa' }, ['A', 'B']);
  cs[1].close();
  return new Promise(res => setTimeout(() => {
    assert.strictEqual(room.list().length, 1, 'seat freed');
    assert(cs[0].last('left'));
    cs[0].close();
    setTimeout(() => { assert(!game.rooms.has(code), 'room cleaned up'); res(); }, 100);
  }, 90));
});

test('server restart: unknown token starts a fresh session (client learns resumed=false)', () => {
  const { io } = setup();
  const c = new FakeClient(io);
  const r = c.call('hello', { name: 'X', token: 'deadbeef' });
  assert.strictEqual(r.resumed, false);
});

test('trust mode: map hash mismatch falls back to validated client positions', () => {
  const { io, game } = setup();
  const cs = ['A', 'B'].map(n => connect(io, n));
  const cr = cs[0].call('room:create', { settings: { map: 'train', mode: 'ffa' } });
  cs[1].call('room:join', { code: cr.code });
  cs[0].send('room:setready', { ready: true }); cs[1].send('room:setready', { ready: true });
  cs[0].send('room:start');
  cs[0].send('room:ready', { hash: 'wrong:1' }); cs[1].send('room:ready', { hash: game.mapHash.train });
  const room = game.rooms.get(cr.code);
  const a = room.list().find(p => p.name === 'A'), b = room.list().find(p => p.name === 'B');
  assert(a.trust && !b.trust);
  assert(cs[0].last('trust').on === true);
  advance(game, 3200);
  const x0 = a.x;
  clockT += 100;
  cs[0].s.h.in(Buffer.from(new Uint8Array(SH.encodeInputs([{ seq: 1, dt: 0.017, ix: 0, iz: 1, yaw: 0, pitch: 0, sp: 0, cr: 0, jump: 0, slot: 0, ads: 0 }], { epoch: a.epoch, x: a.x + 0.4, y: a.y, z: a.z }))));
  assert(Math.abs(a.x - (x0 + 0.4)) < 0.01, 'plausible move accepted');
  clockT += 100;
  cs[0].s.h.in(Buffer.from(new Uint8Array(SH.encodeInputs([{ seq: 2, dt: 0.017, ix: 0, iz: 1, yaw: 0, pitch: 0, sp: 0, cr: 0, jump: 0, slot: 0, ads: 0 }], { epoch: a.epoch, x: a.x + 30, y: a.y, z: a.z }))));
  assert(Math.abs(a.x - (x0 + 0.4)) < 5, 'teleport rejected');
});

test('robustness: garbage packets and unknown events never crash the server', () => {
  const { io, game } = setup();
  const { cs } = startMatch(io, game, { map: 'train', mode: 'ffa' }, ['A', 'B']);
  const junk = [Buffer.from([]), Buffer.from([1]), Buffer.from([9, 9, 9]), Buffer.alloc(500, 255), Buffer.from(new Uint8Array(SH.encodeShot({ slot: 9, dx: NaN, dy: 0, dz: 0, rt: 0, seq: 0 })))];
  for (const j of junk) { cs[0].s.h.in(j); cs[0].s.h.shot(j); }
  cs[0].send('rl', null); cs[0].send('sw', 7); cs[0].send('melee', { t: 99, a: 'x' }); cs[0].send('room:set', { map: 'nope', mode: 5, limit: 'a' });
  advance(game, 500);
  assert(true);
});

test('rate limiting drops floods of inputs instead of simulating them', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'ffa' }, ['A', 'B']);
  const a = room.list().find(p => p.name === 'A');
  let n = 0;
  const orig = cs[0].s.h.in;
  for (let i = 0; i < 2000; i++) { cs[0].s.h.in(Buffer.from(new Uint8Array(SH.encodeInputs([{ seq: i + 1, dt: 0.001, ix: 0, iz: 1, yaw: 0, pitch: 0 }], { epoch: a.epoch })))); n++; }
  assert(a.lastSeq < 400, 'most of the flood was dropped, processed up to seq ' + a.lastSeq);
});

test('late join into a running match', () => {
  const { io, game } = setup();
  const { cs, room, code } = startMatch(io, game, { map: 'train', mode: 'ffa' }, ['A', 'B']);
  const c = connect(io, 'C');
  assert(c.call('room:join', { code }).ok);
  assert(cs[0].last('join').name === 'C', 'others are told');
  assert(c.last('start'), 'new player receives the match config');
  c.send('room:ready', { hash: game.mapHash.train });
  const pc = room.list().find(p => p.name === 'C');
  assert(pc.alive && pc.spawned, 'spawned after ready');
  assert(cs[0].last('rs').id === pc.id);
});

test('snapshots use delta compression (idle players are omitted) with periodic keyframes', () => {
  const { io, game } = setup();
  const { cs, room } = startMatch(io, game, { map: 'train', mode: 'ffa' }, ['A', 'B', 'C']);
  cs[0].clear();
  advance(game, 1000);
  const snaps = cs[0].all('s').map(b => SH.decodeSnapshot(b));
  assert(snaps.length > 5, 'got snapshots ' + snaps.length);
  const sizes = snaps.map(s => s.players.length);
  assert(sizes.some(n => n === 2), 'keyframes carry every other player');
  assert(sizes.some(n => n === 0), 'delta snapshots omit idle players');
  assert(snaps.every(s => s.epoch === room.list().find(p => p.name === 'A').epoch));
  const bytes = cs[0].all('s').reduce((t, b) => t + b.byteLength, 0);
  assert(bytes / 1000 < 6, 'under 6 KB per second per client for 3 players, got ' + (bytes / 1000).toFixed(2) + ' KB/s');
});

function finish() {
  if (pending > 0) return setTimeout(finish, 50);
  const failed = results.filter(r => !r[1]).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
setTimeout(finish, 50);
