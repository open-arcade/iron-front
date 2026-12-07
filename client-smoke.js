'use strict';
/* Loads the real game + multiplayer layer in a stubbed browser and drives the client handlers with fake server messages. */
const fs = require('fs'), vm = require('vm'), path = require('path');
const { extractBootScripts, buildContext } = require('../tools/extract-maps.js');
const SH = require('../shared.js');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const ctx = buildContext();
ctx.IFShared = SH;
for (const [i, c] of extractBootScripts(html).entries()) vm.runInContext(c, ctx, { filename: 'boot' + i });
let fakeT = 5000; ctx.performance.now = () => (fakeT += 16.7);
const sent = [];
ctx.__sent = sent;
const run = c => vm.runInContext(c, ctx);
run(`ONL.S=IFShared; ONL.sock={connected:true,emit(ev,d){__sent.push([ev,d])}}; ONL.tick=30; ONL.rtt=30; ONL.off=0;`);
const T = run('ONL._t');
const check = (n, c) => { if (!c) { console.log('  FAIL', n); process.exitCode = 1; } else console.log('  ok  ', n); };
const info = (id, name, team) => ({ id, name, team, look: {}, wi: [0, 3], cfg: [null, null] });
const hash = run(`IFShared.hashBoxes(B.map(b=>[b.x0,b.x1,b.y0,b.y1,b.z0,b.z1,b.rail?1:0]))`);
T.onStart({ you: 0, team: 0, status: 'loading', tick: 30, zone: null, cfg: { map: 'train', mode: 'tdm', limit: 30, dur: 600, br: false, hash: null }, players: [info(0, 'Me', 0), info(1, 'Rival', 1)] });
check('start builds local + remote fighters', run('F.length') === 2 && run('F[1].remote') === true && run('P.isP') === true);
check('ready sent after map load', sent.some(s => s[0] === 'room:ready'));
T.onCd({ secs: 3, spawns: [{ id: 0, x: 2, y: 0, z: 30, yaw: 0, ep: 1 }, { id: 1, x: -3, y: 0, z: -30, yaw: 3.14, ep: 1 }] });
check('countdown enters play, frozen', run('G.st') === 'play' && run('ONL.on') && run('ONL.freeze'));
check('server spawn applied to local player', run('P.x') === 2 && run('P.z') === 30 && run('P.alive'));
run('ONL.freeze=false');
// drive the real updP with W held for 30 frames: inputs must be recorded and sent
run('K.KeyW=1');
for (let i = 0; i < 30; i++) run('updP(1/60)');
check('inputs recorded in prediction history', run('ONL.hist.length') >= 20);
check('input packets sent (30 Hz batches)', sent.filter(s => s[0] === 'in').length >= 8);
const moved = run('P.z');
check('player moved forward (prediction runs original physics)', moved < 30 - 0.5);
// client prediction must equal the shared replay simulation (so reconciliation is consistent)
const hist = run('ONL.hist.map(h=>({inp:h.inp,dt:h.dt,st:h.st}))');
const world = run('ONL.world'); // real World instance built from B
const st = { x: 2, y: 0, z: 30, vx: 0, vz: 0, vy: 0, gr: true };
const first = run('ONL.hist[0].st');
// replay from the state before the first recorded input is unknown here; instead check consecutive consistency
let maxErr = 0;
for (let i = 1; i < hist.length; i++) { const s = Object.assign({}, hist[i - 1].st); SH.stepMove(world, s, hist[i].inp, hist[i].dt, run('GRAV')); maxErr = Math.max(maxErr, Math.hypot(s.x - hist[i].st.x, s.z - hist[i].st.z) + Math.abs(s.y - hist[i].st.y)); }
check('shared stepMove reproduces the real game movement (max err ' + maxErr.toExponential(1) + ')', maxErr < 1e-6);
// server snapshot with a deliberate disagreement -> reconciliation
const last = run('ONL.hist[ONL.hist.length-1]');
const snap = SH.encodeSnapshot({ full: true, time: run('performance.now()'), ack: last.seq, hp: 100, x: last.st.x + 0.8, y: last.st.y, z: last.st.z, vx: last.st.vx, vz: last.st.vz, vy: 0, gr: true, epoch: 1 }, [{ id: 1, flags: 1 | 4, x: -3, y: 0, z: -30, yaw: 3, pitch: 0, hp: 100 }]);
const before = run('P.x');
T.onSnap(snap);
check('reconciliation corrects a server disagreement', Math.abs(run('P.x') - (before + 0.8)) < 0.1);
// remote player shows up via interpolation
for (let i = 0; i < 4; i++) T.onSnap(SH.encodeSnapshot({ full: true, time: run('performance.now()') + i * 33, ack: 0, hp: 100, x: 0, y: 0, z: 0, vx: 0, vz: 0, vy: 0, gr: true, epoch: 99 }, [{ id: 1, flags: 1 | 4, x: -3 + i, y: 0, z: -30, yaw: 3, pitch: 0, hp: 100 }]));
run('F[1].alive=true'); run('bot(F[1],1/60)');
check('remote fighter driven from snapshots', Math.abs(run('F[1].z') + 30) < 0.5);
// shot -> sent to server with the ray
sent.length = 0;
run('P.ws[0].mag=30; P.rl=0; P.fT=0; P.alive=true; K.m0=1; K.KeyW=0');
for (let i = 0; i < 5; i++) run('updP(1/60)');
check('firing sends shot packets', sent.some(s => s[0] === 'shot'));
// kill event -> game death flow, score overwritten by server
T.onKill({ v: 1, a: 0, h: 1, w: 0, S2: [1, 0], s: [[1, 0, 1, 0], [0, 1, 0, 0]] });
check('kill event runs the game death flow and server scores', run('F[1].alive') === false && run('P.k') === 1 && run('S2[0]') === 1);
// respawn for remote
T.onRs({ id: 1, x: 5, y: 0, z: -20, yaw: 0, ep: 2, ws: [[30, 120], [15, 90]] });
check('remote respawn', run('F[1].alive') && run('F[1].x') === 5);
// match end
T.onEnd({ S2: [30, 4], rows: [{ id: 0, k: 30, d: 4, a: 0 }, { id: 1, k: 4, d: 30, a: 0 }], elapsed: 300 });
check('end screen shown from server result', run('G.st') === 'end');
// leaving restores offline play
console.log(process.exitCode ? 'CLIENT SMOKE FAILED' : 'client smoke passed');
