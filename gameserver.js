'use strict';
/*
 * IRON FRONT - authoritative game server logic (transport independent).
 *
 *   createGameServer(io, { maps, clock, tickRate })
 *
 * `io` is a Socket.IO server (or the fake used by the tests). Everything the match depends on
 * is decided here: movement (same simulation as the client), damage, kills, scores, timers,
 * respawns, ammo, the battle-royale storm. Clients only send inputs and "I fired" events.
 */
const crypto = require('crypto');
const SH = require('./shared.js');
const { WEAPONS, C, World, stepMove, wallDist, rayPlayer, wallHit, clampWeaponStats, FL } = SH;

const MAPS = ['train', 'desert', 'urban', 'arctic', 'port'];
const MODES = ['tdm', 'ffa', 'br'];
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BRP = [[30, 40, 40, 1.5], [25, 35, 26, 3], [20, 30, 14, 5], [15, 25, 6, 8], [10, 20, 1.5, 12]];
const STORM = 255;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const seqNewer = (a, b) => a !== b && ((a - b) & 0xffff) < 0x8000;

function brState(t) {
  let tt = t, rp = 60, r = 60, dps = 0;
  for (const p of BRP) {
    if (tt < p[0]) { r = rp; dps = 0; return { r, dps }; }
    tt -= p[0];
    if (tt < p[1]) { r = rp + (p[2] - rp) * (tt / p[1]); dps = p[3]; return { r, dps }; }
    tt -= p[1]; rp = p[2]; r = rp; dps = p[3];
  }
  return { r, dps };
}

function cleanName(s) {
  s = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>&"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  return s || 'Operator';
}

function cleanChat(s) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
}

function sanitizeLook(l) {
  l = l || {};
  const n = (v, m) => (Number.isInteger(v) && v >= 0 && v < m ? v : 0);
  return { h: n(l.h, 7), j: n(l.j, 8), p: n(l.p, 8), v: n(l.v, 4), k: n(l.k, 6) };
}

function sanitizeLoadout(l) {
  l = l || {};
  const p0 = Number.isInteger(l.p0) && l.p0 >= 0 && l.p0 <= 2 ? l.p0 : 0;
  const p1 = Number.isInteger(l.p1) && l.p1 >= 3 && l.p1 <= 5 ? l.p1 : 3;
  const st = Array.isArray(l.st) ? l.st : [];
  const cfgOk = c => {
    if (!c || typeof c !== 'object') return null;
    const at = {};
    if (c.at && typeof c.at === 'object') for (const k of Object.keys(c.at).slice(0, 6)) if (typeof c.at[k] === 'string' && c.at[k].length <= 4 && k.length <= 4) at[k] = c.at[k];
    return { sk: typeof c.sk === 'string' ? c.sk.slice(0, 8) : 'matte', at };
  };
  return {
    p0, p1,
    st: [clampWeaponStats(p0, st[0]), clampWeaponStats(p1, st[1])],
    cfg: [cfgOk(l.cfg && l.cfg[0]), cfgOk(l.cfg && l.cfg[1])],
  };
}

function sanitizeSettings(s, base) {
  const o = Object.assign({ map: 'train', mode: 'tdm', limit: 30, dur: 10, max: 12, pub: true }, base || {});
  s = s || {};
  if (MAPS.includes(s.map)) o.map = s.map;
  if (MODES.includes(s.mode)) o.mode = s.mode;
  if (Number.isFinite(+s.limit)) o.limit = clamp(Math.round(+s.limit), 5, 200);
  if (Number.isFinite(+s.dur)) o.dur = clamp(Math.round(+s.dur), 1, 30);
  if (Number.isFinite(+s.max)) o.max = clamp(Math.round(+s.max), 1, C.MAX_PLAYERS);
  if (typeof s.pub === 'boolean') o.pub = s.pub;
  return o;
}

class Player {
  constructor(token, name) {
    this.token = token;
    this.name = name;
    this.look = sanitizeLook();
    this.loadout = sanitizeLoadout();
    this.sock = null;
    this.room = null;
    this.id = -1;
    this.team = 0;
    this.connected = false;
    this.dcTimer = null;
    this.rtt = 0;
    this.lastSeen = 0;
    this.ready = false;
    this.loaded = false;
    this.trust = false;
    this.buckets = Object.create(null);
    this.resetMatch();
  }
  resetMatch() {
    this.alive = false; this.spawned = false; this.away = false;
    this.x = 0; this.y = 0; this.z = 0; this.vx = 0; this.vz = 0; this.vy = 0; this.gr = true;
    this.yaw = 0; this.pitch = 0; this.cr = false; this.sp = false; this.wslot = 0; this.knife = false;
    this.hp = 100; this.inv = 0; this.lh = 99; this.k = 0; this.d = 0; this.a = 0; this.dm = {};
    this.ws = [{ mag: 0, res: 0 }, { mag: 0, res: 0 }];
    this.rl = 0; this.rlSlot = 0; this.nextFire = [0, 0]; this.swUntil = 0;
    this.lastSeq = -1; this.epoch = 0; this.budget = 0.3; this.lastIn = 0; this.viol = 0; this.respawnAt = 0;
    this.slide = 0; this.slideCd = 0; this.slideV = 0; this.slideX = 0; this.slideZ = 0; this.crPrev = false;
    this.stam = 1; this.stamCd = 0; this.exh = false; this.spr = false;
    this.hist = []; this.meleeCd = 0; this.place = 0; this.lastDiv = 0;
    this.clientPos = null;
  }
}

class Room {
  constructor(code, settings) {
    this.code = code;
    this.settings = settings;
    this.players = new Array(C.MAX_PLAYERS).fill(null);
    this.host = null;
    this.status = 'lobby'; // lobby | loading | countdown | play | end
    this.match = null;
    this.world = null;
    this.created = Date.now();
    this.empty = null;
    this.lastPub = new Array(C.MAX_PLAYERS).fill(null);
    this.tickN = 0;
    this.chat = [];
    this.chatN = 0;
  }
  list() { return this.players.filter(Boolean); }
}

function createGameServer(io, opts) {
  opts = opts || {};
  const clock = opts.clock || (() => Date.now());
  const T0 = clock();
  const nowMs = () => clock() - T0;
  const nowS = () => (clock() - T0) / 1000;
  const TICK = clamp(opts.tickRate || 30, 10, 60);
  const GRACE = opts.graceMs != null ? opts.graceMs : 30000;
  const LOBBY_GRACE = opts.lobbyGraceMs != null ? opts.lobbyGraceMs : 8000;
  const MAX_ROOMS = opts.maxRooms || 200;
  const LAG_COMP = 0.25;
  const log = opts.log || (() => {});
  const rng = opts.random || Math.random;

  /* ---------- collision worlds from maps.json ---------- */
  const maps = (opts.maps && opts.maps.maps) || {};
  const worlds = {};
  const mapHash = {};
  for (const id of MAPS) {
    if (maps[id] && maps[id].boxes) {
      worlds[id] = new World(maps[id].boxes);
      mapHash[id] = SH.hashBoxes(maps[id].boxes);
    } else { worlds[id] = null; mapHash[id] = null; }
  }

  const rooms = new Map();
  const players = new Map(); // token -> Player
  const bySock = new Map(); // socket id -> Player
  const stats = { started: Date.now(), matches: 0, peakPlayers: 0 };

  /* ---------- helpers ---------- */
  function emitTo(p, ev, payload) { if (p && p.sock && p.connected) p.sock.emit(ev, payload); }
  function emitRoom(room, ev, payload, except) { for (const p of room.players) if (p && p !== except) emitTo(p, ev, payload); }
  function allow(p, key, cap, perSec) {
    const t = nowS();
    const b = p.buckets[key] || (p.buckets[key] = { v: cap, t });
    b.v = Math.min(cap, b.v + (t - b.t) * perSec); b.t = t;
    if (b.v < 1) return false;
    b.v -= 1; return true;
  }
  function newCode() {
    for (let n = 0; n < 50; n++) {
      let c = '';
      for (let i = 0; i < 5; i++) c += CODE_CHARS[Math.floor(rng() * CODE_CHARS.length)];
      if (!rooms.has(c)) return c;
    }
    return null;
  }
  const token = () => crypto.randomBytes(16).toString('hex');

  function lobbyState(room) {
    return {
      code: room.code, status: room.status, settings: room.settings, host: room.host ? room.host.id : -1,
      teamCap: teamCap(room), counts: teamCounts(room), teamSize: Math.ceil(capacity(room) / 2),
      players: room.list().map(p => ({ id: p.id, name: p.name, team: p.team, on: p.connected && !p.away, ping: Math.round(p.rtt), ready: p.ready })),
      chat: room.chat,
    };
  }
  function sendLobby(room) {
    const base = lobbyState(room);
    for (const p of room.list()) emitTo(p, 'lobby', Object.assign({ you: p.id }, base));
  }

  /* ---------- room membership ---------- */
  function capacity(room) { return clamp(room.settings.max, 1, C.MAX_PLAYERS); }
  function teamCap(room) { return room.settings.mode === 'tdm' ? Math.ceil(capacity(room) / 2) : capacity(room); }
  function teamCounts(room) { const n = [0, 0]; for (const p of room.list()) n[p.team ? 1 : 0]++; return n; }
  function pickTeam(room, self) {
    if (room.settings.mode !== 'tdm') return 0;
    const cap = teamCap(room), n = [0, 0];
    for (const p of room.list()) if (p !== self) n[p.team ? 1 : 0]++;
    if (n[0] >= cap && n[1] >= cap) return 0;
    return n[0] <= n[1] ? (n[0] < cap ? 0 : 1) : (n[1] < cap ? 1 : 0);
  }
  function everyoneReady(room) {
    const list = room.list().filter(p => p.connected);
    return list.length > 0 && list.every(p => p.ready);
  }
  function addToRoom(room, p) {
    let slot = room.players.findIndex(x => !x);
    if (slot < 0) return false;
    room.players[slot] = p;
    p.room = room; p.id = slot; p.team = pickTeam(room, p); p.ready = false; p.loaded = false; p.resetMatch();
    room.empty = null;
    if (!room.host) room.host = p;
    return true;
  }
  function removeFromRoom(p, why) {
    const room = p.room;
    if (!room) return;
    room.players[p.id] = null;
    room.lastPub[p.id] = null;
    const id = p.id;
    p.room = null; p.id = -1; p.ready = false;
    if (p.dcTimer) { clearTimeout(p.dcTimer); p.dcTimer = null; }
    if (room.host === p) room.host = room.list().find(x => x.connected) || room.list()[0] || null;
    if (!room.list().length) { room.empty = clock(); closeRoom(room); return; }
    emitRoom(room, 'left', { id, why: why || 'left' });
    if (room.status === 'play' && room.match && room.settings.mode === 'br') checkBrEnd(room);
    if (room.status === 'loading') maybeAllReady(room);
    sendLobby(room);
  }
  function closeRoom(room) { rooms.delete(room.code); }

  /* ---------- connection / identity ---------- */
  function attach(sock, p) {
    if (p.sock && p.sock !== sock) { const old = p.sock; bySock.delete(old.id); p.sock = null; try { old.disconnect && old.disconnect(true); } catch (e) { /* ignore */ } }
    p.sock = sock; p.connected = true;
    if (p.dcTimer) { clearTimeout(p.dcTimer); p.dcTimer = null; }
    bySock.set(sock.id, p);
    p.lastSeen = nowS();
    stats.peakPlayers = Math.max(stats.peakPlayers, bySock.size);
  }

  function onConnection(sock) {
    let me = null;
    const need = () => me;
    if (sock.onAny) sock.onAny(() => { if (me) me.lastSeen = nowS(); });

    sock.on('hello', (d, ack) => {
      if (typeof ack !== 'function') return;
      d = d || {};
      let resumed = false;
      const t = typeof d.token === 'string' ? d.token : '';
      if (t && players.has(t)) { me = players.get(t); resumed = true; }
      else { me = new Player(token(), cleanName(d.name)); players.set(me.token, me); }
      me.name = cleanName(d.name || me.name);
      me.look = sanitizeLook(d.look);
      me.loadout = sanitizeLoadout(d.loadout);
      attach(sock, me);
      const room = me.room;
      if (room && resumed) {
        if (room.status === 'play' && me.away) { me.away = false; emitRoom(room, 'back', { id: me.id }, me); }
        ack({ ok: true, token: me.token, resumed: true, id: me.id, code: room.code, status: room.status, rt: nowMs() });
        sendLobby(room);
        if (room.status === 'play' || room.status === 'countdown' || room.status === 'loading') sendStart(room, me, true);
        if (room.status === 'countdown') sendSpawnsTo(room, me);
      } else {
        if (resumed) { me.room = null; }
        ack({ ok: true, token: me.token, resumed: false, rt: nowMs(), tick: TICK });
      }
    });

    sock.on('ping', (t, ack) => {
      if (typeof ack === 'function') ack(nowMs());
      if (me && Number.isFinite(+t)) me.rtt = me.rtt ? me.rtt * 0.7 + clamp(+t, 0, 2000) * 0.3 : clamp(+t, 0, 2000);
    });

    sock.on('room:create', (d, ack) => {
      if (!need() || typeof ack !== 'function' || !allow(me, 'room', 5, 0.5)) return typeof ack === 'function' && ack({ ok: false, err: 'rate' });
      if (me.room) return ack({ ok: false, err: 'already' });
      if (rooms.size >= MAX_ROOMS) return ack({ ok: false, err: 'full-server' });
      const code = newCode();
      if (!code) return ack({ ok: false, err: 'full-server' });
      d = d || {};
      if (d.name) me.name = cleanName(d.name);
      const room = new Room(code, sanitizeSettings(d.settings));
      rooms.set(code, room);
      addToRoom(room, me);
      log('room created', code);
      ack({ ok: true, code, id: me.id });
      sendLobby(room);
    });

    function doJoin(room, ack) {
      if (room.status === 'loading' || room.status === 'countdown') return ack({ ok: false, err: 'busy' });
      if (room.status === 'play' && room.settings.mode === 'br') return ack({ ok: false, err: 'busy' });
      if (room.list().length >= capacity(room)) return ack({ ok: false, err: 'full' });
      if (!addToRoom(room, me)) return ack({ ok: false, err: 'full' });
      ack({ ok: true, code: room.code, id: me.id, status: room.status });
      sendLobby(room);
      if (room.status === 'play' || room.status === 'end') {
        if (room.status === 'play') { emitRoom(room, 'join', { id: me.id, name: me.name, team: me.team, look: me.look, wi: [me.loadout.p0, me.loadout.p1], cfg: me.loadout.cfg }, me); sendStart(room, me, false); }
      }
    }
    sock.on('room:join', (d, ack) => {
      if (!need() || typeof ack !== 'function' || !allow(me, 'room', 5, 0.5)) return typeof ack === 'function' && ack({ ok: false, err: 'rate' });
      if (me.room) return ack({ ok: false, err: 'already' });
      d = d || {};
      if (d.name) me.name = cleanName(d.name);
      const room = rooms.get(String(d.code || '').toUpperCase().trim());
      if (!room) return ack({ ok: false, err: 'nocode' });
      doJoin(room, ack);
    });
    sock.on('room:quick', (d, ack) => {
      if (!need() || typeof ack !== 'function' || !allow(me, 'room', 5, 0.5)) return typeof ack === 'function' && ack({ ok: false, err: 'rate' });
      if (me.room) return ack({ ok: false, err: 'already' });
      d = d || {};
      if (d.name) me.name = cleanName(d.name);
      let best = null;
      for (const r of rooms.values()) {
        if (!r.settings.pub || r.status !== 'lobby' || r.list().length >= capacity(r)) continue;
        if (!best || r.list().length > best.list().length) best = r;
      }
      if (best) return doJoin(best, ack);
      const code = newCode();
      if (!code || rooms.size >= MAX_ROOMS) return ack({ ok: false, err: 'full-server' });
      const room = new Room(code, sanitizeSettings(d.settings));
      rooms.set(code, room);
      addToRoom(room, me);
      ack({ ok: true, code, id: me.id, created: true });
      sendLobby(room);
    });
    sock.on('room:list', (d, ack) => {
      if (typeof ack !== 'function') return;
      if (!me || !allow(me, 'list', 4, 0.5)) return ack([]);
      const out = [];
      for (const r of rooms.values()) {
        if (!r.settings.pub || r.status === 'end') continue;
        out.push({ code: r.code, host: r.host ? r.host.name : '', mode: r.settings.mode, map: r.settings.map, n: r.list().length, max: capacity(r), status: r.status, hp: Math.round((r.host && r.host.rtt) || 0), ready: r.list().filter(p => p.ready).length, teamCap: teamCap(r), counts: teamCounts(r) });
      }
      ack(out.slice(0, 40));
    });
    sock.on('room:leave', ack => {
      if (!need()) return;
      removeFromRoom(me, 'left');
      if (typeof ack === 'function') ack({ ok: true });
    });
    sock.on('room:set', d => {
      if (!need() || !me.room || me.room.host !== me || me.room.status !== 'lobby' || !allow(me, 'room', 5, 0.5)) return;
      const room = me.room;
      room.settings = sanitizeSettings(d, room.settings);
      if (room.list().length > capacity(room)) room.settings.max = Math.max(room.list().length, room.settings.max);
      if (room.settings.mode !== 'tdm') for (const p of room.list()) p.team = 0;
      else balanceTeams(room);
      sendLobby(room);
    });
    sock.on('room:team', d => {
      if (!need() || !me.room || me.room.status !== 'lobby' || me.room.settings.mode !== 'tdm') return;
      const room = me.room, t = d && d.team === 1 ? 1 : 0;
      if (t === me.team) return;
      const n = teamCounts(room);
      if (n[t] >= teamCap(room)) { emitTo(me, 'notice', { msg: 'That team is full' }); return; }
      me.team = t;
      sendLobby(room);
    });
    sock.on('room:setready', d => {
      if (!need() || !me.room || (me.room.status !== 'lobby' && me.room.status !== 'end') || !allow(me, 'ready', 12, 4)) return;
      const want = !!(d && d.ready);
      if (me.ready === want) return;
      me.ready = want;
      sendLobby(me.room);
    });
    sock.on('chat', d => {
      if (!need() || !me.room || !allow(me, 'chat', 6, 2)) return;
      const text = cleanChat(d && d.text);
      if (!text) return;
      const room = me.room;
      const msg = { n: ++room.chatN, p: me.id, name: me.name, text, t: nowMs() };
      room.chat.push(msg);
      if (room.chat.length > 40) room.chat.shift();
      emitRoom(room, 'chat', msg);
    });
    sock.on('loadout', d => {
      if (!need()) return;
      d = d || {};
      me.loadout = sanitizeLoadout(d.loadout);
      me.look = sanitizeLook(d.look);
    });
    sock.on('room:start', ack => {
      if (!need() || !me.room || me.room.host !== me || !allow(me, 'room', 5, 0.5)) return typeof ack === 'function' && ack({ ok: false });
      const room = me.room;
      if (room.status !== 'lobby' && room.status !== 'end') return typeof ack === 'function' && ack({ ok: false, err: 'state' });
      /* a rematch needs a fresh round of READY presses too, so the host cannot relaunch over AFK players */
      if (!everyoneReady(room)) {
        emitTo(me, 'notice', { msg: 'All players must press READY before the match can start' });
        return typeof ack === 'function' && ack({ ok: false, err: 'notready' });
      }
      startMatch(room);
      if (typeof ack === 'function') ack({ ok: true });
    });
    sock.on('room:lobby', () => {
      if (!need() || !me.room || me.room.host !== me || me.room.status !== 'end') return;
      me.room.status = 'lobby'; me.room.match = null;
      for (const p of me.room.list()) { p.ready = false; p.loaded = false; p.resetMatch(); }
      sendLobby(me.room);
    });
    sock.on('room:ready', d => {
      if (!need() || !me.room || me.loaded) return;
      const room = me.room;
      d = d || {};
      me.loaded = true;
      const expect = mapHash[room.settings.map];
      me.trust = !room.world || (expect && d.hash !== expect);
      if (me.trust) log('movement in trust mode for', me.name, 'map hash', d.hash, 'expected', expect);
      emitTo(me, 'trust', { on: me.trust });
      if (room.status === 'loading') maybeAllReady(room);
      else if (room.status === 'play') spawnPlayer(room, me, true);
      else if (room.status === 'countdown') sendSpawnsTo(room, me);
    });

    /* ---- hot path: binary inputs / shots ---- */
    sock.on('in', buf => {
      if (!me || !me.room || !allow(me, 'in', 120, 90)) return;
      onInput(me, buf);
    });
    sock.on('shot', buf => {
      if (!me || !me.room || !allow(me, 'shot', 40, 40)) return;
      const s = SH.decodeShot(buf);
      if (s) onShot(me, s);
    });
    sock.on('rl', d => { if (me && me.room && allow(me, 'misc', 30, 20)) onReload(me, d); });
    sock.on('sw', d => { if (me && me.room && allow(me, 'misc', 30, 20)) onSwitch(me, d); });
    sock.on('melee', d => { if (me && me.room && allow(me, 'melee', 6, 3)) onMelee(me, d); });

    sock.on('disconnect', () => {
      if (!me || me.sock !== sock) { bySock.delete(sock.id); return; }
      bySock.delete(sock.id);
      me.connected = false;
      const room = me.room;
      if (!room) { players.delete(me.token); return; }
      /* lobby / loading / end have no match to protect: release the slot immediately, so a closed
         tab can never leave a ghost that blocks the player from joining another room. */
      if (room.status === 'lobby' || room.status === 'loading' || room.status === 'end') {
        removeFromRoom(me, 'disconnect');
        players.delete(me.token);
        return;
      }
      if (room.status === 'play' || room.status === 'countdown') {
        me.away = true;
        emitRoom(room, 'away', { id: me.id }, me);
      }
      sendLobby(room);
      const grace = GRACE;
      const who = me;
      me.dcTimer = setTimeout(() => {
        if (who.connected) return;
        who.dcTimer = null;
        removeFromRoom(who, 'timeout');
        players.delete(who.token);
      }, grace);
    });
  }

  function balanceTeams(room) {
    if (room.settings.mode !== 'tdm') { for (const p of room.list()) p.team = 0; return; }
    const cap = teamCap(room), n = [0, 0];
    for (const p of room.list()) {
      let t = p.team === 1 ? 1 : 0;
      if (n[t] >= cap) t = n[0] <= n[1] ? 0 : 1;
      p.team = t; n[t]++;
    }
  }

  /* ---------- match lifecycle ---------- */
  function startMatch(room) {
    const s = room.settings;
    room.status = 'loading';
    room.world = worlds[s.map] || null;
    stats.matches++;
    const br = s.mode === 'br';
    room.match = {
      id: stats.matches, mode: s.mode, br, limit: s.limit, dur: br ? 1800 : s.dur * 60,
      S2: [0, 0], start: 0, time: br ? 1800 : s.dur * 60, ended: false, loadAt: nowS(),
      zone: br ? { cx: (rng() - 0.5) * 24, cz: (rng() - 0.5) * 24 } : null, lastStat: 0, finalSent: false,
    };
    if (s.mode === 'tdm') { /* honour the sides players picked; only repair an over-capacity side */
      const n = teamCounts(room), cap = teamCap(room);
      if (n[0] > cap || n[1] > cap) balanceTeams(room);
    } else for (const p of room.list()) p.team = 0;
    for (const p of room.list()) { p.resetMatch(); p.ready = false; p.loaded = false; p.away = !p.connected; }
    room.lastPub.fill(null);
    for (const p of room.list()) sendStart(room, p, false);
    sendLobby(room);
  }

  function publicPlayer(p) {
    return { id: p.id, name: p.name, team: p.team, look: p.look, wi: [p.loadout.p0, p.loadout.p1], cfg: p.loadout.cfg };
  }

  function sendStart(room, p, resume) {
    const s = room.settings, m = room.match;
    if (!m) return;
    const payload = {
      resume: !!resume, you: p.id, team: p.team, status: room.status,
      cfg: { map: s.map, mode: s.mode, limit: s.limit, dur: m.dur, br: m.br, hash: mapHash[s.map] },
      zone: m.zone, tick: TICK, host: room.host ? room.host.id : -1,
      players: room.list().map(publicPlayer),
    };
    if (resume && room.status === 'play') {
      payload.state = {
        time: m.time, S2: m.S2, st: statList(room),
        pl: room.list().filter(x => x !== p).map(x => ({ id: x.id, alive: x.alive, away: x.away, x: x.x, y: x.y, z: x.z, yaw: x.yaw, hp: x.hp })),
        me: { alive: p.alive, x: p.x, y: p.y, z: p.z, yaw: p.yaw, hp: p.hp, vx: p.vx, vz: p.vz, vy: p.vy, gr: p.gr, epoch: p.epoch, ws: p.ws },
      };
    }
    emitTo(p, 'start', payload);
  }

  function maybeAllReady(room) {
    if (room.status !== 'loading') return;
    const need = room.list().filter(p => p.connected);
    if (need.length && need.every(p => p.loaded)) beginCountdown(room);
  }

  function pickSpawn(room, p) {
    const w = room.world, mode = room.settings.mode;
    const free = (x, z) => !w || !wallHit(w, x, z, 0, C.COL_STAND + 0.2);
    let x = 0, z = 0, yaw = 0;
    if (mode === 'tdm') {
      const s = p.team ? -1 : 1;
      for (let i = 0; i < 30; i++) { x = rng() * 28 - 14; z = s * (33 + rng() * 4); if (free(x, z)) break; }
      yaw = p.team ? Math.PI : 0;
    } else {
      let bd = -1;
      for (let i = 0; i < 20; i++) {
        const cx = rng() * 74 - 37, cz = rng() * 74 - 37;
        if (!free(cx, cz)) continue;
        let md = 99;
        for (const o of room.list()) if (o !== p && o.alive) md = Math.min(md, Math.hypot(o.x - cx, o.z - cz));
        if (md > bd) { bd = md; x = cx; z = cz; }
      }
      yaw = rng() * Math.PI * 2;
    }
    const st = { x, y: 0, z, vx: 0, vz: 0, vy: 0, gr: true };
    if (w) stepMove(w, st, { ix: 0, iz: 0, yaw: 0 }, 0.016);
    return { x: st.x, y: st.y, z: st.z, yaw };
  }

  function resetWeapons(p) {
    p.ws = [0, 1].map(i => ({ mag: p.loadout.st[i].mag, res: p.loadout.st[i].res }));
    p.rl = 0; p.nextFire = [0, 0]; p.swUntil = 0; p.wslot = 0;
  }

  function spawnPlayer(room, p, announce) {
    const sp = pickSpawn(room, p);
    p.x = sp.x; p.y = sp.y; p.z = sp.z; p.vx = p.vz = p.vy = 0; p.gr = true; p.yaw = sp.yaw; p.pitch = 0;
    p.hp = 100; p.alive = true; p.spawned = true; p.inv = C.SPAWN_PROT; p.lh = 99; p.dm = {}; p.cr = false; p.sp = false;
    p.slide = 0; p.slideCd = 0; p.slideV = 0; p.slideX = 0; p.slideZ = 0; p.crPrev = false;
    p.stam = 1; p.stamCd = 0; p.exh = false; p.spr = false;
    p.epoch = (p.epoch + 1) & 255; p.budget = 0.3; p.lastIn = nowS(); p.respawnAt = 0; p.hist.length = 0;
    resetWeapons(p);
    if (announce) emitRoom(room, 'rs', { id: p.id, x: sp.x, y: sp.y, z: sp.z, yaw: sp.yaw, ep: p.epoch, ws: p.ws.map(w => [w.mag, w.res]) });
    return sp;
  }

  function sendSpawnsTo(room, p) {
    emitTo(p, 'cd', { secs: Math.max(0, Math.ceil(room.match.cdEnd - nowS())), spawns: room.list().map(x => ({ id: x.id, x: x.x, y: x.y, z: x.z, yaw: x.yaw, ep: x.epoch })) });
  }

  function beginCountdown(room) {
    if (room.status !== 'loading') return;
    room.status = 'countdown';
    const m = room.match;
    m.cdEnd = nowS() + 3;
    for (const p of room.list()) if (p.connected) { spawnPlayer(room, p, false); p.inv = 99; }
    for (const p of room.list()) sendSpawnsTo(room, p);
    sendLobby(room);
  }

  function beginPlay(room) {
    const m = room.match;
    room.status = 'play';
    m.start = nowS(); m.time = m.dur;
    for (const p of room.list()) if (p.spawned) { p.inv = C.SPAWN_PROT; p.lastIn = nowS(); p.budget = 0.3; }
    emitRoom(room, 'go', { t: nowMs() });
    sendLobby(room);
  }

  function statList(room) { return room.list().map(p => [p.id, p.k, p.d, p.a]); }

  function sendStats(room) {
    const m = room.match;
    emitRoom(room, 'st', { t: Math.max(0, m.time), s: statList(room), S2: m.S2 });
  }

  function endMatch(room, why) {
    const m = room.match;
    if (!m || m.ended) return;
    m.ended = true;
    room.status = 'end';
    for (const p of room.list()) { p.ready = false; p.loaded = false; }
    const rows = room.list().map(p => ({ id: p.id, name: p.name, team: p.team, k: p.k, d: p.d, a: p.a, place: p.place }));
    emitRoom(room, 'end', { why, S2: m.S2, rows, elapsed: Math.round(m.dur - Math.max(0, m.time)), t: nowMs() });
    sendLobby(room);
  }

  /* ---------- damage / kills ---------- */
  function hostile(room, a, b) { return a !== b && (room.settings.mode !== 'tdm' || a.team !== b.team); }

  function applyDamage(room, v, amt, a, head, wi) {
    if (!v.alive || v.inv > 0 || v.away) return false;
    v.hp -= amt; v.lh = 0;
    if (a) v.dm[a.id] = nowS();
    emitTo(v, 'dmg', { a: a ? a.id : STORM, amt: Math.round(amt), h: head ? 1 : 0, x: a ? a.x : 0, z: a ? a.z : 0 });
    if (v.hp <= 0) { kill(room, v, a, head, wi); return true; }
    if (a) emitTo(a, 'hm', { k: 0, h: head ? 1 : 0 });
    return false;
  }

  function kill(room, v, a, head, wi) {
    const m = room.match, t = nowS();
    v.alive = false; v.hp = 0; v.d++;
    v.respawnAt = m.br ? 0 : t + C.RESPAWN;
    if (m.br) { v.place = room.list().filter(q => q.alive && !q.away).length + 1; m.deaths = true; }
    if (a && a !== v) {
      a.k++;
      if (room.settings.mode === 'tdm' && a.team !== v.team) m.S2[a.team]++;
    }
    for (const id in v.dm) {
      const o = room.players[+id];
      if (o && (!a || o.id !== a.id) && t - v.dm[id] < 6) o.a++;
    }
    emitRoom(room, 'kill', { v: v.id, a: a ? a.id : STORM, h: head ? 1 : 0, w: wi, p: v.place, S2: m.S2, s: [[v.id, v.k, v.d, v.a]].concat(a ? [[a.id, a.k, a.d, a.a]] : []) });
    if (a && a !== v) emitTo(a, 'hm', { k: 1, h: head ? 1 : 0 });
    if (m.br) checkBrEnd(room);
    else if (room.settings.mode === 'tdm' ? (m.S2[0] >= m.limit || m.S2[1] >= m.limit) : room.list().some(p => p.k >= m.limit)) endMatch(room, 'limit');
  }

  function checkBrEnd(room) {
    const m = room.match;
    if (!m || m.ended || room.status !== 'play') return;
    const alive = room.list().filter(p => p.alive && !p.away).length;
    if (alive <= 1 && m.deaths) endMatch(room, 'last');
  }

  /* ---------- inputs ---------- */
  function onInput(p, buf) {
    const room = p.room;
    if (!room || (room.status !== 'play' && room.status !== 'countdown')) return;
    const list = SH.decodeInputs(buf);
    if (!list || list.epoch !== p.epoch) return;
    const now = nowS();
    if (!p.lastIn) p.lastIn = now;
    p.budget = Math.min(0.6, p.budget + (now - p.lastIn) * 1.15);
    p.lastIn = now;
    const live = room.status === 'play' && p.alive && p.spawned && !p.away;
    const w = room.world;
    for (const inp of list) {
      if (p.lastSeq >= 0 && !seqNewer(inp.seq, p.lastSeq)) continue;
      p.lastSeq = inp.seq;
      const dt = clamp(inp.dt, 0.001, 0.055);
      p.yaw = inp.yaw; p.pitch = inp.pitch;
      p.knife = inp.knife;
      if (!live) continue;
      if (p.budget < dt * 0.98) { p.viol++; continue; }
      p.budget -= dt;
      p.cr = inp.cr; p.sp = inp.sp && inp.iz > 0 && !inp.cr;
      if (!p.trust && w) {
        const ws = p.loadout.st[inp.slot ? 1 : 0];
        stepMove(w, p, { ix: inp.ix, iz: inp.iz, yaw: inp.yaw, sp: inp.sp, cr: inp.cr, jump: inp.jump, ads: inp.ads, spd: ws.spd, analog: inp.analog, slide: inp.slide }, dt);
        p.sp = p.spr; /* the simulation owns sprint after stamina is considered */
      }
    }
    if (p.trust && live && list.pos) trustMove(p, list.pos, now);
    if (!p.trust && live && list.pos) {
      /* diagnostics only: how far the client's prediction is from the server simulation */
      p.lastDiv = Math.hypot(list.pos.x - p.x, list.pos.z - p.z);
    }
  }

  /* fallback when the server has no matching collision data: accept the client's position within a speed envelope */
  function trustMove(p, pos, now) {
    const dt = Math.max(0.02, now - (p.trustT || now - 0.05));
    p.trustT = now;
    const maxH = 7.2 * 1.2 * 1.6 * dt + 0.3, maxV = 14 * dt + 0.3;
    const dx = pos.x - p.x, dz = pos.z - p.z, dh = Math.hypot(dx, dz);
    if (dh <= maxH && Math.abs(pos.y - p.y) <= maxV + 8) {
      p.vx = dx / dt; p.vz = dz / dt; p.vy = (pos.y - p.y) / dt; p.x = clamp(pos.x, -C.BOUND, C.BOUND); p.z = clamp(pos.z, -C.BOUND, C.BOUND); p.y = clamp(pos.y, -60, 40);
      p.gr = Math.abs(p.vy) < 0.5;
    } else { p.viol++; const k = maxH / dh; p.x += dx * k; p.z += dz * k; }
  }

  /* ---------- weapons ---------- */
  function onReload(p, d) {
    const room = p.room;
    if (!room || room.status !== 'play' || !p.alive) return;
    const slot = d && d.slot === 1 ? 1 : 0, w = p.loadout.st[slot], ws = p.ws[slot];
    if (p.rl > 0 || ws.res <= 0 || ws.mag >= w.mag) return;
    p.rl = w.rl; p.rlSlot = slot;
  }
  function onSwitch(p, d) {
    const room = p.room;
    if (!room || room.status !== 'play' || !p.alive) return;
    const slot = d && d.slot === 1 ? 1 : 0;
    p.wslot = slot; p.rl = 0; p.swUntil = nowS() + 0.4;
  }

  function rewound(p, t) {
    const h = p.hist, n = h.length;
    if (!n || t >= nowMs()) return p;
    if (t >= h[n - 1].t) {
      const a = h[n - 1], now = nowMs(), u = clamp((t - a.t) / Math.max(1, now - a.t), 0, 1);
      return { x: a.x + (p.x - a.x) * u, y: a.y + (p.y - a.y) * u, z: a.z + (p.z - a.z) * u, cr: p.cr };
    }
    if (t <= h[0].t) return h[0];
    for (let i = n - 1; i > 0; i--) {
      if (h[i - 1].t <= t) {
        const a = h[i - 1], b = h[i], u = (t - a.t) / Math.max(1, b.t - a.t);
        return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, z: a.z + (b.z - a.z) * u, cr: b.cr };
      }
    }
    return h[0];
  }

  function onShot(p, s) {
    const room = p.room;
    if (!room || room.status !== 'play' || !p.alive || !p.spawned || p.away || p.slide > 0) return;
    const slot = s.slot === 1 ? 1 : 0, w = p.loadout.st[slot], ws = p.ws[slot], wi = slot ? p.loadout.p1 : p.loadout.p0;
    const t = nowS();
    if (t < p.nextFire[slot] - 0.12) return; // faster than the weapon allows
    if (p.rl > 0 && p.rlSlot === slot && p.rl > 0.15) { emitTo(p, 'rej', { slot, mag: ws.mag, res: ws.res }); return; }
    if (ws.mag <= 0) { emitTo(p, 'rej', { slot, mag: ws.mag, res: ws.res }); return; }
    let dx = s.dx, dy = s.dy, dz = s.dz;
    const l = Math.hypot(dx, dy, dz);
    if (!(l > 0.5 && l < 2) || !isFinite(l)) return;
    dx /= l; dy /= l; dz /= l;
    ws.mag--;
    p.nextFire[slot] = Math.max(p.nextFire[slot], t) + w.rate;
    p.lh = Math.min(p.lh, 99);
    const oy = p.y + (p.cr ? C.EYE_CROUCH : C.EYE_STAND);
    const ox = p.x, oz = p.z;
    const MAXR = 300;
    const wd = room.world ? wallDist(room.world, ox, oy, oz, dx, dy, dz, MAXR) : MAXR;
    let best = wd, target = null, head = false;
    const rt = clamp(s.rt, nowMs() - LAG_COMP * 1000, nowMs());
    for (const e of room.list()) {
      if (e === p || !e.alive || !e.spawned || e.away || !hostile(room, p, e)) continue;
      const pos = rewound(e, rt);
      const h = rayPlayer(ox, oy, oz, dx, dy, dz, pos.x, pos.y, pos.z, pos.cr, best);
      if (h && h.t < best) { best = h.t; target = e; head = h.head; }
    }
    const flags = target ? 2 : (best < MAXR && best <= wd ? 1 : 0);
    const ev = SH.encodeShotEvent({ id: p.id, slot: wi, flags, ox, oy, oz, dx, dy, dz, t: Math.min(best, 300), victim: target ? target.id : null, head });
    emitRoom(room, 'sh', ev, p);
    if (target) {
      const dmg = w.dmg * (best > w.rng ? 0.6 : 1) * (head ? 2 : 1);
      applyDamage(room, target, dmg, p, head, wi);
    }
  }

  function onMelee(p, d) {
    const room = p.room;
    if (!room || room.status !== 'play' || !p.alive || !d) return;
    const t = nowS();
    if (t < p.meleeCd) return;
    const v = room.players[d.t | 0];
    if (!v || v === p || !v.alive || !hostile(room, p, v)) return;
    if (Math.hypot(v.x - p.x, v.z - p.z) > 3.2 || Math.abs(v.y - p.y) > 1.6) return;
    p.meleeCd = t + 0.35;
    applyDamage(room, v, clamp(+d.a || 100, 1, 400), p, false, 99);
  }

  /* ---------- tick ---------- */
  function flagsOf(p) {
    return (p.alive && !p.away ? FL.ALIVE : 0) | (p.cr || p.slide > 0 ? FL.CROUCH : 0) | (p.gr ? FL.GROUND : 0) | (p.sp ? FL.SPRINT : 0) | (p.slide > 0 ? FL.SLIDE : 0) | (p.wslot === 1 ? FL.SLOT1 : 0) | (p.knife ? FL.KNIFE : 0) | (p.away ? FL.AWAY : 0);
  }

  function tickRoom(room, dt) {
    const t = nowS();
    if (room.status === 'countdown') {
      if (t >= room.match.cdEnd) beginPlay(room);
      else return;
    }
    if (room.status !== 'play') return;
    const m = room.match;
    m.time = m.dur - (t - m.start);
    const br = m.br ? brState(t - m.start) : null;
    for (const p of room.list()) {
      if (p.away) continue;
      if (p.alive) {
        p.lh += dt; p.inv = Math.max(0, p.inv - dt);
        if (p.lh > C.REGEN_DELAY && p.hp < 100) p.hp = Math.min(100, p.hp + C.REGEN_RATE * dt);
        if (p.rl > 0) {
          p.rl -= dt;
          if (p.rl <= 0) {
            const w = p.loadout.st[p.rlSlot], ws = p.ws[p.rlSlot], n = Math.min(w.mag - ws.mag, ws.res);
            ws.mag += n; ws.res -= n; p.rl = 0;
          }
        }
        if (br && br.dps > 0 && Math.hypot(p.x - m.zone.cx, p.z - m.zone.cz) > br.r) {
          p.hp -= br.dps * dt; p.lh = 0; // storm damage stops regeneration (offline, regen out-heals the storm)
          if (p.hp <= 0) { kill(room, p, null, false, 98); if (m.ended) return; }
        }
      } else if (p.spawned && !m.br && p.respawnAt && t >= p.respawnAt) spawnPlayer(room, p, true);
    }
    if (!m.br && m.time <= 0) { endMatch(room, 'time'); return; }
    /* lag-compensation history */
    const tm = nowMs();
    for (const p of room.list()) {
      p.hist.push({ t: tm, x: p.x, y: p.y, z: p.z, cr: p.cr });
      if (p.hist.length > Math.ceil(TICK * 0.6)) p.hist.shift();
    }
    broadcastSnapshots(room, tm);
    if (t - m.lastStat >= 1) { m.lastStat = t; sendStats(room); }
  }

  function broadcastSnapshots(room, tm) {
    room.tickN++;
    const keyEvery = Math.max(4, Math.round(TICK / 3));
    const keyframe = room.tickN % keyEvery === 0;
    const changed = [], all = [];
    for (const p of room.list()) {
      const e = { id: p.id, flags: flagsOf(p), x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, hp: p.hp };
      const key = Math.round(e.x * 300) + ',' + Math.round(e.y * 150) + ',' + Math.round(e.z * 300) + ',' + SH.qyaw(e.yaw) + ',' + SH.qpitch(e.pitch) + ',' + e.flags + ',' + Math.round(e.hp);
      all.push(e);
      if (room.lastPub[p.id] !== key) { room.lastPub[p.id] = key; changed.push(e); }
    }
    for (const p of room.list()) {
      if (!p.connected || !p.sock || !p.spawned) continue;
      const full = keyframe || !p.sentFull;
      p.sentFull = true;
      const list = (full ? all : changed).filter(e => e.id !== p.id);
      if (!full && !list.length && room.tickN % 2) continue; // nothing changed: skip this packet
      const buf = SH.encodeSnapshot({ full, time: tm, ack: p.lastSeq < 0 ? 0 : p.lastSeq, hp: p.hp, x: p.x, y: p.y, z: p.z, vx: p.vx, vz: p.vz, vy: p.vy, gr: p.gr, epoch: p.epoch, slide: p.slide, slideCd: p.slideCd, cr: p.cr, stam: p.stam, stamCd: p.stamCd, exh: p.exh }, list);
      (p.sock.volatile || p.sock).emit('s', buf);
    }
  }

  /* authoritative fallback sweep: if a socket vanished without a usable disconnect callback, free the
     lobby/loading/end seat on the next pass instead of leaving a ghost session behind. */
  function sweep() {
    for (const p of players.values()) {
      if (p.connected) continue;
      const room = p.room;
      if (!room) { players.delete(p.token); continue; }
      if (room.status === 'lobby' || room.status === 'loading' || room.status === 'end') {
        removeFromRoom(p, 'timeout');
        players.delete(p.token);
      }
    }
  }

  let timer = null, sweepTimer = null, last = clock();
  function tick() {
    const n = clock(), dt = Math.min(0.1, (n - last) / 1000);
    last = n;
    for (const room of rooms.values()) {
      try { tickRoom(room, dt); } catch (e) { log('tick error', e && e.stack || e); }
    }
  }
  function start() {
    if (!timer) { last = clock(); timer = setInterval(tick, 1000 / TICK); }
    if (!sweepTimer) sweepTimer = setInterval(sweep, 5000);
  }
  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  }
  function shutdown() {
    stop();
    for (const room of rooms.values()) emitRoom(room, 'srv:restart', { msg: 'Server is restarting' });
  }

  io.on('connection', onConnection);
  return { rooms, players, bySock, tick, start, stop, shutdown, stats, worlds, mapHash, nowMs, TICK, health: () => ({ rooms: rooms.size, players: bySock.size, matches: stats.matches, peak: stats.peakPlayers, uptime: Math.round((Date.now() - stats.started) / 1000) }) };
}

module.exports = { createGameServer, brState, sanitizeSettings, cleanName };
