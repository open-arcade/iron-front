/*
 * IRON FRONT - shared multiplayer code.
 * Loaded by the server (require) AND by the browser (<script src="/shared.js">), so both
 * sides run byte-for-byte the same movement simulation, hit geometry and packet format.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.IFShared = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PI = Math.PI;
  const cl = (v, a, b) => Math.max(a, Math.min(b, v));

  /* ------------------------------------------------------------------ weapons (base stats, mirror of the game's W[]) */
  const WEAPONS = [
    { n: 'VX-7 Assault Rifle', dmg: 24, rate: 0.09, mag: 30, res: 120, rng: 70, auto: 1, spd: 1.0, rl: 2.0 },
    { n: 'KR-9 SMG', dmg: 16, rate: 0.055, mag: 32, res: 128, rng: 35, auto: 1, spd: 1.14, rl: 1.6 },
    { n: 'LONGSHOT Sniper', dmg: 90, rate: 1.4, mag: 5, res: 25, rng: 200, auto: 0, spd: 0.9, rl: 2.8 },
    { n: 'M9 Pistol', dmg: 20, rate: 0.17, mag: 15, res: 90, rng: 45, auto: 0, spd: 1.08, rl: 1.5 },
    { n: 'D-50 Hand Cannon', dmg: 48, rate: 0.5, mag: 7, res: 42, rng: 55, auto: 0, spd: 1.02, rl: 1.9 },
    { n: 'VP-18 Machine Pistol', dmg: 13, rate: 0.06, mag: 20, res: 100, rng: 25, auto: 1, spd: 1.1, rl: 1.4 },
  ];

  /* attachments may tweak a weapon; the server only accepts values inside these sane bounds */
  function clampWeaponStats(i, s) {
    const b = WEAPONS[i] || WEAPONS[0];
    s = s || {};
    const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);
    return {
      dmg: cl(num(s.dmg, b.dmg), b.dmg * 0.5, b.dmg),
      rate: cl(num(s.rate, b.rate), b.rate * 0.85, b.rate * 3),
      mag: Math.round(cl(num(s.mag, b.mag), 1, Math.ceil(b.mag * 1.5))),
      res: Math.round(cl(num(s.res, b.res), 0, b.res * 2)),
      rng: cl(num(s.rng, b.rng), b.rng * 0.5, b.rng * 1.15),
      rl: cl(num(s.rl, b.rl), b.rl * 0.8, b.rl * 3),
      spd: cl(num(s.spd, b.spd), b.spd * 0.9, b.spd * 1.01),
      auto: b.auto,
    };
  }

  /* ------------------------------------------------------------------ constants */
  const C = {
    GRAV: 22,
    BOUND: 39.3,
    STEP: 0.52,
    RADIUS: 0.35, // body radius used by wall collision (hit())
    HIT_R2: 0.18, // squared radius of the hit cylinder (cast())
    HEIGHT_STAND: 1.8,
    HEIGHT_CROUCH: 1.3,
    HEAD: 0.28,
    EYE_STAND: 1.65,
    EYE_CROUCH: 1.15,
    COL_STAND: 1.75,
    COL_CROUCH: 1.2,
    MAX_PLAYERS: 12,
    RESPAWN: 3.5,
    SPAWN_PROT: 2,
    REGEN_DELAY: 5,
    REGEN_RATE: 30,
    SLIDE_TIME: 0.85,
    SLIDE_CD: 1.15,
    SLIDE_MIN: 7.6,
    SLIDE_END: 2.6,
    SLIDE_FRICTION: 5.8,
    SLIDE_STEER: 1.8,
    /* sprint stamina (0..1): only sprinting drains it; a slide neither spends nor regenerates it */
    STAM_DRAIN: 0.17,
    STAM_DELAY: 0.7,
    STAM_REGEN: 0.3,
    STAM_RECOVER: 0.2,
  };

  /* ------------------------------------------------------------------ collision world */
  class World {
    /* boxes: array of [x0,x1,y0,y1,z0,z1,rail] */
    constructor(boxes) {
      const n = boxes.length;
      this.n = n;
      this.f = new Float64Array(n * 7);
      for (let i = 0; i < n; i++) for (let k = 0; k < 7; k++) this.f[i * 7 + k] = boxes[i][k] || 0;
      /* uniform grid (4 m cells) so movement checks only look at nearby boxes */
      this.cs = 4;
      this.ox = -48;
      this.gw = 24;
      this.cells = new Array(this.gw * this.gw);
      const pad = 0.45;
      for (let i = 0; i < n; i++) {
        const o = i * 7, f = this.f;
        const a0 = Math.max(0, Math.floor((f[o] - pad - this.ox) / this.cs));
        const a1 = Math.min(this.gw - 1, Math.floor((f[o + 1] + pad - this.ox) / this.cs));
        const c0 = Math.max(0, Math.floor((f[o + 4] - pad - this.ox) / this.cs));
        const c1 = Math.min(this.gw - 1, Math.floor((f[o + 5] + pad - this.ox) / this.cs));
        for (let a = a0; a <= a1; a++) for (let c = c0; c <= c1; c++) (this.cells[c * this.gw + a] || (this.cells[c * this.gw + a] = [])).push(i);
      }
    }
    near(x, z) {
      const ix = Math.floor((x - this.ox) / this.cs), iz = Math.floor((z - this.ox) / this.cs);
      if (ix < 0 || iz < 0 || ix >= this.gw || iz >= this.gw) return EMPTY;
      return this.cells[iz * this.gw + ix] || EMPTY;
    }
  }
  const EMPTY = [];

  /* wall test, identical to the game's hit(x,z,y,H) */
  function wallHit(w, x, z, y, H) {
    const r = C.RADIUS, f = w.f, c = w.near(x, z);
    for (let k = 0; k < c.length; k++) {
      const o = c[k] * 7;
      if (f[o + 3] > y + 0.52 && f[o + 2] < y + H && x > f[o] - r && x < f[o + 1] + r && z > f[o + 4] - r && z < f[o + 5] + r) return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ movement simulation
   * One step of the player's walking/jumping physics, equal to the game's updP movement part
   * (mv + phys). st = {x,y,z,vx,vz,vy,gr}; inp = {ix,iz,yaw,sp,cr,jump,ads,spd}.  Mutates st.
   */
  function stepMove(w, st, inp, dt, grav) {
    grav = grav || C.GRAV;
    const ix = cl(inp.ix, -1, 1), iz = cl(inp.iz, -1, 1);
    const hh = Math.hypot(ix, iz);
    const l = inp.analog ? Math.max(1, hh) : (hh || 1);
    const cr = !!inp.cr;
    if (st.slide == null) st.slide = 0;
    if (st.slideCd == null) st.slideCd = 0;
    if (st.slideV == null) st.slideV = 0;
    if (st.slideX == null) st.slideX = 0;
    if (st.slideZ == null) st.slideZ = 0;
    if (st.crPrev == null) st.crPrev = false;
    if (st.stam == null) st.stam = 1;
    if (st.stamCd == null) st.stamCd = 0;
    if (st.exh == null) st.exh = false;
    const speed0 = Math.hypot(st.vx, st.vz);
    const slideReq = !!(inp.slide || (cr && !st.crPrev && inp.sp && iz > 0));
    if (slideReq && st.gr && st.slide <= 0 && st.slideCd <= 0 && speed0 > 4) {
      st.slide = C.SLIDE_TIME; st.slideCd = C.SLIDE_CD;
      st.slideV = Math.max(C.SLIDE_MIN, speed0 * 1.06);
      st.slideX = speed0 > 0.1 ? st.vx / speed0 : -Math.sin(inp.yaw);
      st.slideZ = speed0 > 0.1 ? st.vz / speed0 : -Math.cos(inp.yaw);
    }
    st.crPrev = cr;
    /* letting go of crouch mid-slide pops the player back up; the slide momentum carries into the run below */
    if (st.slide > 0 && !cr) st.slide = 0;
    /* stamina: sprinting drains it, resting refills it; an empty meter blocks sprint until it partly recovers */
    const sp = !!inp.sp && iz > 0 && !cr && !st.exh && st.stam > 0;
    if (sp) {
      st.stam = Math.max(0, st.stam - C.STAM_DRAIN * dt); st.stamCd = C.STAM_DELAY;
      if (st.stam <= 0) st.exh = true;
    } else if (!(st.slide > 0)) { /* hold the meter steady for the whole slide */
      st.stamCd = Math.max(0, st.stamCd - dt);
      if (st.stamCd <= 0) { st.stam = Math.min(1, st.stam + C.STAM_REGEN * dt); if (st.exh && st.stam >= C.STAM_RECOVER) st.exh = false; }
    }
    st.spr = sp;
    if (st.slideCd > 0) st.slideCd = Math.max(0, st.slideCd - dt);
    if (st.slide > 0) {
      st.slide = Math.max(0, st.slide - dt);
      st.slideV = Math.max(C.SLIDE_END, st.slideV - C.SLIDE_FRICTION * dt);
      if (ix) {
        const a = ix * C.SLIDE_STEER * dt, sx = st.slideX, sz = st.slideZ;
        st.slideX = sx * Math.cos(a) - sz * Math.sin(a);
        st.slideZ = sx * Math.sin(a) + sz * Math.cos(a);
      }
      st.vx = st.slideX * st.slideV; st.vz = st.slideZ * st.slideV;
    } else {
      const spd = (sp ? 7.2 : 4.6) * (cr ? 0.55 : 1) * (1 - cl(inp.ads || 0, 0, 1) * 0.4) * cl(inp.spd || 1, 0.5, 1.2);
      const s = Math.sin(inp.yaw), c = Math.cos(inp.yaw);
      const k = Math.min(1, dt * (st.gr ? 11 : 2.5));
      st.vx += ((ix * c - iz * s) / l * spd - st.vx) * k;
      st.vz += ((-ix * s - iz * c) / l * spd - st.vz) * k;
    }
    if (inp.jump && st.gr && st.slide <= 0) { st.vy = 7.3 * Math.sqrt(grav / 22); st.gr = false; }
    /* mv */
    const H = (cr || st.slide > 0) ? C.COL_CROUCH : C.COL_STAND;
    const dx = st.vx * dt, dz = st.vz * dt;
    if (!wallHit(w, st.x + dx, st.z, st.y, H)) st.x += dx;
    if (!wallHit(w, st.x, st.z + dz, st.y, H)) st.z += dz;
    st.x = cl(st.x, -C.BOUND, C.BOUND);
    st.z = cl(st.z, -C.BOUND, C.BOUND);
    /* phys */
    const was = st.gr && st.vy === 0;
    const y0 = st.y; /* step-up is measured from the start-of-frame height, so the gravity drop cannot block a 0.52 step at low frame rates */
    st.vy -= grav * dt;
    st.y += st.vy * dt;
    let g = 0;
    const f = w.f, cc = w.near(st.x, st.z);
    for (let q = 0; q < cc.length; q++) {
      const o = cc[q] * 7;
      if (f[o + 3] <= y0 + 0.52 && st.x > f[o] - 0.3 && st.x < f[o + 1] + 0.3 && st.z > f[o + 4] - 0.3 && st.z < f[o + 5] + 0.3 && f[o + 3] > g) g = f[o + 3];
    }
    if (st.y <= g) { st.y = g; st.vy = 0; st.gr = true; }
    else if (was && st.y - g <= 0.5) { st.y = g; st.vy = 0; st.gr = true; }
    else st.gr = false;
    return st;
  }

  /* ------------------------------------------------------------------ rays */
  /* slab test against one box; returns distance or 1e9 */
  function rayBox(f, o, ox, oy, oz, dx, dy, dz) {
    let a = 0, c = 1e9;
    const lo = [f[o], f[o + 2], f[o + 4]], hi = [f[o + 1], f[o + 3], f[o + 5]];
    const O = [ox, oy, oz], D = [dx, dy, dz];
    for (let i = 0; i < 3; i++) {
      if (Math.abs(D[i]) < 1e-9) { if (O[i] < lo[i] || O[i] > hi[i]) return 1e9; }
      else {
        let t1 = (lo[i] - O[i]) / D[i], t2 = (hi[i] - O[i]) / D[i];
        if (t1 > t2) { const q = t1; t1 = t2; t2 = q; }
        a = Math.max(a, t1); c = Math.min(c, t2);
        if (a > c) return 1e9;
      }
    }
    return a;
  }
  /* nearest wall along a ray (rail boxes do not block shots, like the game) */
  function wallDist(w, ox, oy, oz, dx, dy, dz, max) {
    let best = max;
    const f = w.f;
    for (let i = 0; i < w.n; i++) {
      const o = i * 7;
      if (f[o + 6]) continue;
      const t = rayBox(f, o, ox, oy, oz, dx, dy, dz);
      if (t < best) best = t;
    }
    return best;
  }
  /* vertical-cylinder hit used for players (same maths as the game's cast()); returns {t,head} or null */
  function rayPlayer(ox, oy, oz, dx, dy, dz, px, py, pz, crouch, maxT) {
    const fh = crouch ? C.HEIGHT_CROUCH : C.HEIGHT_STAND;
    const a = dx * dx + dz * dz;
    if (a < 1e-9) return null;
    const qx = ox - px, qz = oz - pz;
    const b = qx * dx + qz * dz, c = qx * qx + qz * qz - C.HIT_R2, ds = b * b - a * c;
    if (ds <= 0) return null;
    const t = (-b - Math.sqrt(ds)) / a;
    if (t > 0 && t < maxT) {
      const y = oy + dy * t;
      if (y >= py && y <= py + fh) return { t, head: y > py + fh - C.HEAD };
    }
    return null;
  }

  /* ------------------------------------------------------------------ binary packet codec
   * Positions are quantised: xz 1/300 m (int16), y 1/150 m (int16), angles 16/8-bit.
   */
  const QXZ = 300, QY = 150;
  const qi = (v, s) => cl(Math.round(v * s), -32768, 32767);
  const TWO_PI = PI * 2;
  const qyaw = a => Math.round((((a % TWO_PI) + TWO_PI) % TWO_PI) / TWO_PI * 65535);
  const dyaw = q => q / 65535 * TWO_PI;
  const qpitch = p => cl(Math.round(p / 1.6 * 127), -127, 127);
  const dpitch = q => q / 127 * 1.6;

  /* player flags */
  const FL = { ALIVE: 1, CROUCH: 2, GROUND: 4, SPRINT: 8, SLIDE: 16, SLOT1: 32, KNIFE: 64, AWAY: 128 };

  /* ---- client -> server input batch:  [u8 type=1][u8 count][u8 epoch][i16 x,y,z predicted position][ count * input ]
   * input = u16 seq, u8 dtMs (1..255), i8 ix, i8 iz, u16 yaw, i8 pitch, u8 flags, u8 ads(0..255), u8 aux   (11 bytes)
   * flags: 1 sprint, 2 crouch, 4 jump, 8 fire, 16 analog, 32 weapon-slot-1, 64 knife held, 128 ads>.5
   * aux: 1 slide requested (sent on the crouch-press frame while sprinting)
   */
  const INP_BYTES = 11;
  const INP_HEAD = 9;
  function encodeInputs(list, meta) {
    meta = meta || {};
    const n = Math.min(list.length, 255);
    const buf = new ArrayBuffer(INP_HEAD + n * INP_BYTES);
    const dv = new DataView(buf);
    dv.setUint8(0, 1); dv.setUint8(1, n); dv.setUint8(2, (meta.epoch || 0) & 255);
    dv.setInt16(3, qi(meta.x || 0, QXZ)); dv.setInt16(5, qi(meta.y || 0, QY)); dv.setInt16(7, qi(meta.z || 0, QXZ));
    for (let i = 0; i < n; i++) {
      const e = list[list.length - n + i], o = INP_HEAD + i * INP_BYTES;
      dv.setUint16(o, e.seq & 0xffff);
      dv.setUint8(o + 2, cl(Math.round(e.dt * 1000), 1, 255));
      dv.setInt8(o + 3, cl(Math.round(e.ix * 127), -127, 127));
      dv.setInt8(o + 4, cl(Math.round(e.iz * 127), -127, 127));
      dv.setUint16(o + 5, qyaw(e.yaw));
      dv.setInt8(o + 7, qpitch(e.pitch));
      dv.setUint8(o + 8, (e.sp ? 1 : 0) | (e.cr ? 2 : 0) | (e.jump ? 4 : 0) | (e.fire ? 8 : 0) | (e.analog ? 16 : 0) | (e.slot === 1 ? 32 : 0) | (e.knife ? 64 : 0) | (e.ads > 0.5 ? 128 : 0));
      dv.setUint8(o + 9, cl(Math.round((e.ads || 0) * 255), 0, 255));
      dv.setUint8(o + 10, e.slide ? 1 : 0);
    }
    return buf;
  }
  function decodeInputs(buf) {
    const dv = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    if (dv.byteLength < INP_HEAD || dv.getUint8(0) !== 1) return null;
    const n = dv.getUint8(1);
    if (dv.byteLength < INP_HEAD + n * INP_BYTES) return null;
    const out = [];
    out.epoch = dv.getUint8(2);
    out.pos = { x: dv.getInt16(3) / QXZ, y: dv.getInt16(5) / QY, z: dv.getInt16(7) / QXZ };
    for (let i = 0; i < n; i++) {
      const o = INP_HEAD + i * INP_BYTES, f = dv.getUint8(o + 8);
      out.push({
        seq: dv.getUint16(o), dt: dv.getUint8(o + 2) / 1000,
        ix: dv.getInt8(o + 3) / 127, iz: dv.getInt8(o + 4) / 127,
        yaw: dyaw(dv.getUint16(o + 5)), pitch: dpitch(dv.getInt8(o + 7)),
        sp: !!(f & 1), cr: !!(f & 2), jump: !!(f & 4), fire: !!(f & 8), analog: !!(f & 16),
        slot: f & 32 ? 1 : 0, knife: !!(f & 64), adsFlag: !!(f & 128), ads: dv.getUint8(o + 9) / 255,
        slide: !!(dv.getUint8(o + 10) & 1),
      });
    }
    return out;
  }

  /* ---- server -> client snapshot:
   * header: u8 type=2, u8 flags(1=full,2=exhausted), u32 serverTimeMs, u16 ackSeq, u8 hp, i16 x,i16 y,i16 z, i16 vx,i16 vz (x100), i16 vy(x100), u8 gr, u8 epoch, u8 slide(cs), u8 slideCd(cs), u8 crouch, u8 stamina, u8 stamCd(cs), u8 n
   * then n * player: u8 id, u8 flags, i16 x, i16 y, i16 z, u16 yaw, i8 pitch, u8 hp    (12 bytes)
   * Players that did not change since the previous snapshot are omitted (delta), a full keyframe is sent regularly.
   */
  const SNAP_HEAD = 1 + 1 + 4 + 2 + 1 + 6 + 6 + 1 + 1 + 3 + 2 + 1;
  const SNAP_PL = 12;
  function encodeSnapshot(h, players) {
    const n = players.length;
    const buf = new ArrayBuffer(SNAP_HEAD + n * SNAP_PL);
    const dv = new DataView(buf);
    let o = 0;
    dv.setUint8(o++, 2);
    dv.setUint8(o++, (h.full ? 1 : 0) | (h.exh ? 2 : 0));
    dv.setUint32(o, h.time >>> 0); o += 4;
    dv.setUint16(o, h.ack & 0xffff); o += 2;
    dv.setUint8(o++, cl(Math.round(h.hp), 0, 255));
    dv.setInt16(o, qi(h.x, QXZ)); o += 2;
    dv.setInt16(o, qi(h.y, QY)); o += 2;
    dv.setInt16(o, qi(h.z, QXZ)); o += 2;
    dv.setInt16(o, qi(h.vx, 100)); o += 2;
    dv.setInt16(o, qi(h.vz, 100)); o += 2;
    dv.setInt16(o, qi(h.vy, 100)); o += 2;
    dv.setUint8(o++, h.gr ? 1 : 0);
    dv.setUint8(o++, (h.epoch || 0) & 255);
    dv.setUint8(o++, cl(Math.round((h.slide || 0) * 100), 0, 255));
    dv.setUint8(o++, cl(Math.round((h.slideCd || 0) * 100), 0, 255));
    dv.setUint8(o++, h.cr ? 1 : 0);
    dv.setUint8(o++, cl(Math.round((h.stam == null ? 1 : h.stam) * 255), 0, 255));
    dv.setUint8(o++, cl(Math.round((h.stamCd || 0) * 100), 0, 255));
    dv.setUint8(o++, n);
    for (let i = 0; i < n; i++) {
      const p = players[i];
      dv.setUint8(o++, p.id);
      dv.setUint8(o++, p.flags);
      dv.setInt16(o, qi(p.x, QXZ)); o += 2;
      dv.setInt16(o, qi(p.y, QY)); o += 2;
      dv.setInt16(o, qi(p.z, QXZ)); o += 2;
      dv.setUint16(o, qyaw(p.yaw)); o += 2;
      dv.setInt8(o++, qpitch(p.pitch));
      dv.setUint8(o++, cl(Math.round(p.hp), 0, 255));
    }
    return buf;
  }
  function decodeSnapshot(buf) {
    const dv = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    if (dv.byteLength < SNAP_HEAD || dv.getUint8(0) !== 2) return null;
    let o = 1;
    const h = {};
    const hf = dv.getUint8(o++);
    h.full = !!(hf & 1); h.exh = !!(hf & 2);
    h.time = dv.getUint32(o); o += 4;
    h.ack = dv.getUint16(o); o += 2;
    h.hp = dv.getUint8(o++);
    h.x = dv.getInt16(o) / QXZ; o += 2;
    h.y = dv.getInt16(o) / QY; o += 2;
    h.z = dv.getInt16(o) / QXZ; o += 2;
    h.vx = dv.getInt16(o) / 100; o += 2;
    h.vz = dv.getInt16(o) / 100; o += 2;
    h.vy = dv.getInt16(o) / 100; o += 2;
    h.gr = !!dv.getUint8(o++);
    h.epoch = dv.getUint8(o++);
    h.slide = dv.getUint8(o++) / 100;
    h.slideCd = dv.getUint8(o++) / 100;
    h.cr = !!dv.getUint8(o++);
    h.stam = dv.getUint8(o++) / 255;
    h.stamCd = dv.getUint8(o++) / 100;
    const n = dv.getUint8(o++);
    if (dv.byteLength < SNAP_HEAD + n * SNAP_PL) return null;
    h.players = [];
    for (let i = 0; i < n; i++) {
      const p = {};
      p.id = dv.getUint8(o++);
      p.flags = dv.getUint8(o++);
      p.x = dv.getInt16(o) / QXZ; o += 2;
      p.y = dv.getInt16(o) / QY; o += 2;
      p.z = dv.getInt16(o) / QXZ; o += 2;
      p.yaw = dyaw(dv.getUint16(o)); o += 2;
      p.pitch = dpitch(dv.getInt8(o++));
      p.hp = dv.getUint8(o++);
      h.players.push(p);
    }
    return h;
  }

  /* ---- shot (client -> server):  [u8 type=3][u8 slot][f32 dx,dy,dz][u32 renderTimeMs][u16 seq]  (20 bytes) */
  function encodeShot(s) {
    const buf = new ArrayBuffer(20);
    const dv = new DataView(buf);
    dv.setUint8(0, 3); dv.setUint8(1, s.slot);
    dv.setFloat32(2, s.dx); dv.setFloat32(6, s.dy); dv.setFloat32(10, s.dz);
    dv.setUint32(14, s.rt >>> 0); dv.setUint16(18, s.seq & 0xffff);
    return buf;
  }
  function decodeShot(buf) {
    const dv = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    if (dv.byteLength < 20 || dv.getUint8(0) !== 3) return null;
    return { slot: dv.getUint8(1), dx: dv.getFloat32(2), dy: dv.getFloat32(6), dz: dv.getFloat32(10), rt: dv.getUint32(14), seq: dv.getUint16(18) };
  }

  /* ---- relayed shot (server -> other clients): [u8 type=4][u8 id][u8 slot][u8 flags(1=wall,2=hitplayer)][i16 ox,oy,oz][i8 dx,dy,dz*127][u16 dist*50] */
  function encodeShotEvent(e) {
    const buf = new ArrayBuffer(18);
    const dv = new DataView(buf);
    dv.setUint8(0, 4); dv.setUint8(1, e.id); dv.setUint8(2, e.slot); dv.setUint8(3, e.flags);
    dv.setInt16(4, qi(e.ox, QXZ)); dv.setInt16(6, qi(e.oy, QY)); dv.setInt16(8, qi(e.oz, QXZ));
    dv.setInt8(10, cl(Math.round(e.dx * 127), -127, 127)); dv.setInt8(11, cl(Math.round(e.dy * 127), -127, 127)); dv.setInt8(12, cl(Math.round(e.dz * 127), -127, 127));
    dv.setUint16(13, cl(Math.round(e.t * 50), 0, 65535));
    dv.setUint8(15, e.victim == null ? 255 : e.victim); dv.setUint8(16, e.head ? 1 : 0); dv.setUint8(17, 0);
    return buf;
  }
  function decodeShotEvent(buf) {
    const dv = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    if (dv.byteLength < 18 || dv.getUint8(0) !== 4) return null;
    return {
      id: dv.getUint8(1), slot: dv.getUint8(2), flags: dv.getUint8(3),
      ox: dv.getInt16(4) / QXZ, oy: dv.getInt16(6) / QY, oz: dv.getInt16(8) / QXZ,
      dx: dv.getInt8(10) / 127, dy: dv.getInt8(11) / 127, dz: dv.getInt8(12) / 127, t: dv.getUint16(13) / 50,
      victim: dv.getUint8(15) === 255 ? null : dv.getUint8(15), head: !!dv.getUint8(16),
    };
  }

  /* ---- hash of a collision box list (client and server compare to confirm they run the same map) */
  function hashBoxes(boxes) {
    /* FNV-1a over rounded values; works identically in Node and browsers */
    let h = 2166136261 >>> 0;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      for (let k = 0; k < 7; k++) {
        const v = Math.round((b[k] || 0) * 1000) | 0;
        h ^= v & 0xff; h = Math.imul(h, 16777619) >>> 0;
        h ^= (v >> 8) & 0xff; h = Math.imul(h, 16777619) >>> 0;
        h ^= (v >> 16) & 0xff; h = Math.imul(h, 16777619) >>> 0;
        h ^= (v >> 24) & 0xff; h = Math.imul(h, 16777619) >>> 0;
      }
    }
    return (h >>> 0).toString(16) + ':' + boxes.length;
  }

  return {
    PI, cl, WEAPONS, clampWeaponStats, C, FL, World, wallHit, stepMove, rayBox, wallDist, rayPlayer,
    encodeInputs, decodeInputs, encodeSnapshot, decodeSnapshot, encodeShot, decodeShot, encodeShotEvent, decodeShotEvent,
    hashBoxes, qyaw, dyaw, qpitch, dpitch,
  };
});
