#!/usr/bin/env node
/*
 * IRON FRONT - map collision extractor.
 *
 * Runs the REAL game scripts from public/index.html inside a Node "vm" with stubbed
 * browser/THREE APIs, builds every map with the same seeded random generator the
 * browser uses, and writes the collision boxes to maps.json. The multiplayer server
 * loads maps.json so it can run exactly the same collision as the game.
 *
 *   node tools/extract-maps.js [path/to/index.html] [out/maps.json]
 *
 * Render runs this automatically during the build (see render.yaml).
 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const crypto = require('crypto');

const htmlPath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'public', 'index.html'));
const outPath = path.resolve(process.argv[3] || path.join(__dirname, '..', 'maps.json'));
const MAPS = ['train', 'desert', 'urban', 'arctic', 'port'];

/* ---------- universal stub: any property / call / construct returns another stub ---------- */
function makeStub(label, depth) {
  depth = depth || 0;
  const store = Object.create(null);
  const target = function () {};
  const handler = {
    get(t, k) {
      if (k === Symbol.toPrimitive) return () => 0;
      if (k === Symbol.iterator) return function* () {};
      if (k === 'then' || k === 'toJSON') return undefined;
      if (k === 'length') return 0;
      if (k === 'toString') return () => '[stub ' + label + ']';
      if (k === 'valueOf') return () => 0;
      if (k in store) return store[k];
      if (typeof k === 'symbol') return undefined;
      return (store[k] = makeStub(label + '.' + k, depth + 1));
    },
    set(t, k, v) { store[k] = v; return true; },
    has() { return true; },
    apply() { return makeStub(label + '()', depth + 1); },
    construct() { return makeStub('new ' + label, depth + 1); },
    deleteProperty(t, k) { delete store[k]; return true; },
  };
  return new Proxy(target, handler);
}

/* ---------- a few real classes the map builders compute with ---------- */
function makeTHREE() {
  const base = makeStub('THREE');
  const real = {};
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
    copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
    clone() { return new Vector3(this.x, this.y, this.z); }
    add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
    sub(v) { this.x -= v.x; this.y -= v.y; this.z -= v.z; return this; }
    addScaledVector(v, s) { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; }
    multiplyScalar(s) { this.x *= s; this.y *= s; this.z *= s; return this; }
    length() { return Math.hypot(this.x, this.y, this.z); }
    normalize() { const l = this.length() || 1; return this.multiplyScalar(1 / l); }
    distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
    lerp(v, a) { this.x += (v.x - this.x) * a; this.y += (v.y - this.y) * a; this.z += (v.z - this.z) * a; return this; }
  }
  const tolerant = cls => new Proxy(cls, {
    construct(t, args) {
      const inst = new t(...args);
      return new Proxy(inst, { get(o, k) { if (k in o) return o[k]; if (typeof k === 'symbol') return undefined; return function () { return this; }; } });
    },
  });
  real.Vector3 = tolerant(Vector3);
  return new Proxy(base, {
    get(t, k) { return k in real ? real[k] : base[k]; },
    set(t, k, v) { real[k] = v; return true; },
    has() { return true; },
  });
}

function extractBootScripts(html) {
  const out = [];
  const re = /<script type="text\/plain" data-boot>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

function buildContext(seedFn) {
  const sandbox = {};
  const ctx = vm.createContext(sandbox);
  const stubs = ['document', 'navigator', 'screen', 'location', 'history', 'Image', 'Audio', 'AudioContext',
    'webkitAudioContext', 'OfflineAudioContext', 'webkitOfflineAudioContext', 'matchMedia', 'getComputedStyle',
    'ResizeObserver', 'IntersectionObserver', 'MutationObserver', 'Worker', 'Blob', 'URL', 'FileReader',
    'createImageBitmap', 'WebGLRenderingContext', 'ontouchstart', 'screen'];
  for (const k of stubs) sandbox[k] = makeStub(k);
  /* DOM: every element id resolves to a stub; a few form fields carry the values the game reads at boot */
  const elems = Object.create(null);
  const presets = { map: 'train', mode: 'tdm', dif: '1', size: '5', limit: '30', dur: '10', lp: '0', ls: '3' };
  sandbox.document = makeStub('document');
  sandbox.document.getElementById = id => {
    if (!elems[id]) { elems[id] = makeStub('el:' + id); if (id in presets) elems[id].value = presets[id]; }
    return elems[id];
  };
  sandbox.document.createElement = () => makeStub('createdElement');
  sandbox.document.querySelectorAll = () => [];
  sandbox.document.querySelector = () => makeStub('qs');
  sandbox.document.addEventListener = () => {};
  sandbox.THREE = makeTHREE();
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.console = { log() {}, warn() {}, error: (...a) => { if (process.env.EXTRACT_DEBUG) console.error('[game]', ...a); }, info() {}, debug() {} };
  sandbox.performance = { now: () => Date.now() };
  sandbox.requestAnimationFrame = () => 0;
  sandbox.cancelAnimationFrame = () => {};
  sandbox.setTimeout = () => 0;
  sandbox.setInterval = () => 0;
  sandbox.clearTimeout = () => {};
  sandbox.clearInterval = () => {};
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.devicePixelRatio = 1;
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 720;
  const mem = {};
  sandbox.localStorage = { getItem: k => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); }, removeItem: k => { delete mem[k]; } };
  sandbox.sessionStorage = sandbox.localStorage;
  sandbox.crypto = { getRandomValues: a => { for (let i = 0; i < a.length; i++) a[i] = (Math.random() * 4294967296) >>> 0; return a; } };
  sandbox.Math = Math; // share Math so Math.random can be swapped for the determinism test
  if (seedFn) sandbox.__testRandom = seedFn;
  return ctx;
}

const IFShared = require('../shared.js');
const hashBoxes = boxes => IFShared.hashBoxes(boxes);

function run(html) {
  const ctx = buildContext();
  const scripts = extractBootScripts(html);
  if (!scripts.length) throw new Error('no <script data-boot> found in ' + htmlPath);
  scripts.forEach((code, i) => {
    try { vm.runInContext(code, ctx, { filename: 'boot' + i + '.js' }); }
    catch (e) { throw new Error('boot script ' + i + ' failed: ' + (e && e.stack || e)); }
  });
  /* same wrapper the browser installs for online play: deterministic generator per map */
  vm.runInContext(
    "var __ifLM=loadMap;loadMap=function(id){window.__IFR=window.__ifSeed(id);try{__ifLM(id)}finally{window.__IFR=Math.random}};",
    ctx);
  const result = {};
  for (const id of MAPS) {
    vm.runInContext("loadMap(" + JSON.stringify(id) + ")", ctx);
    const boxes = vm.runInContext(
      "B.map(b=>[b.x0,b.x1,b.y0,b.y1,b.z0,b.z1,b.rail?1:0])", ctx);
    const clean = boxes.map(b => b.map(v => Math.round(v * 1000) / 1000));
    result[id] = { n: clean.length, hash: hashBoxes(clean), boxes: clean };
  }
  return result;
}

function main() {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const a = run(html);
  const b = run(html); // second independent run: must be identical (determinism check)
  let ok = true;
  for (const id of MAPS) {
    const same = a[id].hash === b[id].hash;
    if (!same) ok = false;
    console.log(`${id.padEnd(7)} boxes=${String(a[id].n).padStart(5)} hash=${a[id].hash} ${same ? 'deterministic' : 'NOT DETERMINISTIC (' + b[id].hash + ')'}`);
  }
  if (!ok) { console.error('Map generation is not deterministic - server collision would not match the game.'); process.exit(2); }
  const out = { version: 1, generatedFrom: path.basename(htmlPath), maps: {} };
  for (const id of MAPS) out.maps[id] = a[id];
  fs.writeFileSync(outPath, JSON.stringify(out));
  console.log('wrote ' + outPath + ' (' + (fs.statSync(outPath).size / 1024).toFixed(0) + ' KB)');
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(process.env.EXTRACT_DEBUG ? e.stack : e.message); process.exit(1); }
}
module.exports = { run, extractBootScripts, buildContext };
