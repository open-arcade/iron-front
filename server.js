'use strict';
/*
 * IRON FRONT - online server (Render ready).
 *
 *   npm install
 *   npm start            -> http://localhost:3000
 *
 * Environment variables (all optional):
 *   PORT                 port to listen on (Render sets this for you)
 *   TICK_RATE            simulation / snapshot rate in Hz, 10-60 (default 30)
 *   ALLOWED_ORIGINS      comma separated list of sites allowed to connect, e.g. https://my-game.example
 *                        (empty = only the site this server itself serves, plus direct connections)
 *   MAX_ROOMS            maximum simultaneous rooms (default 200)
 *   RECONNECT_GRACE_S    seconds a disconnected player keeps their seat in a running match (default 30)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Server } = require('socket.io');
const { createGameServer } = require('./gameserver.js');

const PORT = +process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

let maps = null;
try { maps = JSON.parse(fs.readFileSync(path.join(__dirname, 'maps.json'), 'utf8')); }
catch (e) { console.warn('[server] maps.json not found - running without server-side collision (trust mode). Run "npm run maps".'); }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const TEXTY = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);
const cache = new Map(); // file -> {mtime, buf, gz}

function sendFile(req, res, file, ext) {
  let st;
  try { st = fs.statSync(file); } catch (e) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
  if (!st.isFile()) { res.writeHead(404); return res.end('Not found'); }
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': ext === '.html' || file.endsWith('shared.js') ? 'no-cache' : 'public, max-age=86400',
  };
  let ent = cache.get(file);
  if (!ent || ent.mtime !== st.mtimeMs) {
    const buf = fs.readFileSync(file);
    ent = { mtime: st.mtimeMs, buf, gz: TEXTY.has(ext) && buf.length > 1024 ? zlib.gzipSync(buf, { level: 6 }) : null };
    cache.set(file, ent);
  }
  const wantGz = ent.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (wantGz) headers['Content-Encoding'] = 'gzip';
  headers.Vary = 'Accept-Encoding';
  const body = wantGz ? ent.gz : ent.buf;
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

let game = null;
const httpServer = http.createServer((req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    let p = decodeURIComponent(url.pathname);
    if (p === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(Object.assign({ ok: true }, game ? game.health() : {})));
    }
    if (p === '/shared.js') return sendFile(req, res, path.join(__dirname, 'shared.js'), '.js');
    if (p === '/') p = '/index.html';
    let file = path.normalize(path.join(PUBLIC, p));
    if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
    /* beginner-friendly fallback: index.html uploaded next to server.js instead of inside public/ */
    if (p === '/index.html' && !fs.existsSync(file)) {
      const alt = path.join(__dirname, 'index.html');
      if (fs.existsSync(alt)) file = alt;
      else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('The server is running, but the game file is missing.\nExpected: public/index.html (or index.html next to server.js).\nUpload the whole project to GitHub, keeping the "public" folder, then redeploy.');
      }
    }
    sendFile(req, res, file, path.extname(file).toLowerCase());
  } catch (e) {
    res.writeHead(400); res.end('Bad request');
  }
});
httpServer.keepAliveTimeout = 65000;
httpServer.headersTimeout = 66000;

const io = new Server(httpServer, {
  transports: ['websocket'], // WebSocket only: no HTTP long-polling, lowest latency
  allowUpgrades: false,
  perMessageDeflate: false, // compression adds latency; our packets are already tiny binary
  pingInterval: 5000,
  pingTimeout: 8000,
  maxHttpBufferSize: 64 * 1024,
  allowRequest: (req, cb) => {
    if (!ORIGINS.length) return cb(null, true);
    const o = req.headers.origin;
    let ok = !o || ORIGINS.includes(o);
    if (!ok) { try { ok = new URL(o).host === req.headers.host; } catch (e) { ok = false; } }
    cb(null, ok);
  },
});

game = createGameServer(io, { maps, tickRate: +process.env.TICK_RATE || 30, maxRooms: +process.env.MAX_ROOMS || 200, graceMs: (+process.env.RECONNECT_GRACE_S || 30) * 1000, log: (...a) => console.log('[game]', ...a) });
game.start();

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`[server] IRON FRONT online server listening on :${PORT} (tick ${game.TICK} Hz, collision ${maps ? 'ON' : 'OFF'})`);
});

function bye() {
  console.log('[server] shutting down');
  try { game.shutdown(); } catch (e) { /* ignore */ }
  setTimeout(() => { io.close(); httpServer.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); }, 400);
}
process.on('SIGTERM', bye);
process.on('SIGINT', bye);
process.on('uncaughtException', e => console.error('[server] uncaughtException', e && e.stack || e));
process.on('unhandledRejection', e => console.error('[server] unhandledRejection', e));
