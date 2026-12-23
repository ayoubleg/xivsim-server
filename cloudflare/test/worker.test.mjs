// Tests of the Worker under `wrangler dev` (local workerd: no account, no network; a local stand-in plays FF Logs):
// the relay's protocol and limits, the lock (cookie, login, fail-closed), the static site, the manifest, presigned
// URLs, the wasm, the FF Logs relay. Starts `wrangler dev` three times (full settings, limits, no password).
//   cd cloudflare && npm test        (stages the site itself: node scripts/stage-web.mjs)
// Needs Node 22 (global fetch + WebSocket). All mutable Wrangler files live in a disposable project.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { presign } from '../src/sigv4.js';
import { simRoot, siteRoot } from '../scripts/roots.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Never stage over public/, replace a developer's .dev.vars, or seed their local R2.
// Resolve the pinned local CLI before changing the working directory. Never fetch a missing package.
const wranglerPackage = fileURLToPath(import.meta.resolve('wrangler/package.json'));
const wrangler = path.resolve(path.dirname(wranglerPackage), JSON.parse(fs.readFileSync(wranglerPackage, 'utf8')).bin.wrangler);
const state = path.join(project, '.wrangler');
fs.mkdirSync(state, { recursive: true });
const cf = fs.mkdtempSync(path.join(state, 'worker-test-'));
const PASSWORD = 'test-password-not-a-secret';
const DEV_VARS = `SITE_PASSWORD=${PASSWORD}\n`; // no R2 secret: the default mode reads R2 through the binding
const SIGNED_VARS = `${DEV_VARS}R2_ACCOUNT_ID=testaccount\nR2_ACCESS_KEY_ID=test-key-id\nR2_SECRET_ACCESS_KEY=test-secret-not-real\n`;
let passed = 0;
let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ok(cond, name, extra = '') {
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra}`);
}

function dev(port, vars, extra = []) {
  const args = [wrangler, 'dev', '--port', String(port), '--ip', '127.0.0.1', ...extra, ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])];
  const p = spawn(process.execPath, args, { cwd: cf, windowsHide: true, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  return p;
}
const stop = (p) => spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
async function up(port) {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error('wrangler dev did not come up');
}
const base = (port) => `http://127.0.0.1:${port}`;
const create = async (port) => (await (await fetch(`${base(port)}/sessions`, { method: 'POST' })).json()).code;

/** A socket as a small async queue. */
function sock(port, code, role, nick) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/sessions/${code}/ws?role=${role}&nick=${nick}&v=1`);
  ws.binaryType = 'arraybuffer';
  const q = [];
  const w = { ws, q, closed: null };
  ws.onmessage = (e) => q.push(e.data);
  ws.onclose = (e) => (w.closed = { code: e.code, reason: e.reason });
  w.open = new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('ws error'));
  });
  w.next = async (ms = 3000) => {
    const end = Date.now() + ms;
    while (!q.length && Date.now() < end) await sleep(10);
    return q.shift();
  };
  return w;
}
const text = (m) => (typeof m === 'string' ? JSON.parse(m) : null);
const why = async (port, code, role, nick) => {
  const r = await fetch(`${base(port)}/sessions/${code}/ws?role=${role}&nick=${nick}&v=1`);
  return [r.status, await r.text()];
};

async function relayAndLimits() {
  const port = 18789;
  fs.writeFileSync(path.join(cf, '.dev.vars'), DEV_VARS);
  // the stand-in files go into the local R2 before the Worker starts (it keeps its own view of the store)
  fs.mkdirSync(path.join(cf, '.wrangler'), { recursive: true });
  const put = (bucket, key, file, extra = []) => { const r = spawnSync(process.execPath, [wrangler, 'r2', 'object', 'put', `${bucket}/${key}`, '--file', path.relative(cf, file).split(path.sep).join('/'), '--local', ...extra], { cwd: cf, windowsHide: true, stdio: "pipe", encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } }); if (r.status !== 0) console.error("r2 put failed", key, r.stdout, r.stderr); return r; };
  const gz = path.join(cf, '.wrangler', 'x.wasm.gz');
  fs.writeFileSync(gz, zlib.gzipSync(Buffer.from('\0asm-stand-in')));
  put('xivsim-private', 'play/t1/xivsim_bg.wasm.gz', gz);
  const man = path.join(cf, '.wrangler', 'test-manifest.json');
  fs.writeFileSync(man, JSON.stringify({
    version: 't1',
    play: { wasm: { key: 'play/t1/xivsim_bg.wasm.gz', size: 33, sha256: 'ab'.repeat(32), gzip: true } },
    packs: [{ name: 'tea.xpk', fight: 'tea', key: 'xpk/t1/tea.xpk', size: 18, modified: '2026-03-04T05:06:07.000Z', sha256: 'cd'.repeat(32), public: false }],
    programs: [{ name: 'xivsim.exe', platform: 'windows', role: 'sim', label: 'Windows 10 / 11 (x64)', modified: '2026-03-04T05:06:08.000Z', key: 'releases/t1/xivsim.exe', size: 5, sha256: 'ef'.repeat(32) }],
  }));
  put('xivsim-private', 'manifest.json', man);
  const tea = path.join(cf, '.wrangler', 'tea.xpk');
  fs.writeFileSync(tea, 'ABCDEFGHIJKLMNOPQR');
  put('xivsim-private', 'xpk/t1/tea.xpk', tea);
  const exe = path.join(cf, '.wrangler', 'xivsim.exe');
  fs.writeFileSync(exe, '12345');
  put('xivsim-private', 'releases/t1/xivsim.exe', exe);
  const p = dev(port, { MAX_PEERS: 3, GUEST_FRAME: 4096, GUEST_MSGS_PER_SEC: 50, CREATE_PER_MIN: 1000, JOIN_FAIL_PER_MIN: 6, INFO_PER_MIN: 12, MAX_SESSIONS: 1000, FFLOGS_TOKEN_URL: `http://127.0.0.1:${FF_PORT}/token`, FFLOGS_API_URL: `http://127.0.0.1:${FF_PORT}/api`, RATE_FILES_PER_MIN: 24, RATE_FFLOGS_PER_MIN: 6, LOGIN_FAIL_DELAY_MS: 300, FILES_MAX_RANGE_B: 8 });
  try {
    await up(port);
    // --- protocol
    const code = await create(port);
    ok(/^[A-HJKMNP-Z2-9]{8}$/.test(code), 'session code: 8 symbols of the unambiguous alphabet', code);
    ok((await why(port, code, 'guest', 'Abc'))[1] === 'host_absent', 'guest before the host: host_absent');
    const host = sock(port, code, 'host', 'Hoster');
    await host.open;
    const w = text(await host.next());
    ok(w.t === 'welcome' && w.role === 'host' && w.peer === 0 && w.v === 1, 'host welcome', JSON.stringify(w));
    ok((await why(port, code, 'host', 'Other'))[1] === 'host_taken', 'second host: host_taken');
    ok((await why(port, code, 'guest', 'a'))[1] === 'nickname_invalid', 'nickname too short refused');
    ok((await fetch(`${base(port)}/sessions/${code}/ws?role=guest&nick=Abc&v=9`)).status === 426, 'wrong relay version: 426');
    const g1 = sock(port, code, 'guest', 'Waju');
    await g1.open;
    const gw = text(await g1.next());
    ok(gw.t === 'welcome' && gw.peer === 1 && gw.nick === 'Waju', 'guest welcome', JSON.stringify(gw));
    const j = text(await host.next());
    ok(j.t === 'joined' && j.peer === 1 && j.nick === 'Waju', 'host told: joined', JSON.stringify(j));
    const g2 = sock(port, code, 'guest', 'Waju');
    await g2.open;
    const g2w = text(await g2.next());
    ok(g2w.nick === 'Waju (2)', 'duplicate nickname gets a suffix', g2w.nick);
    await host.next(); // joined 2
    g1.ws.send(new Uint8Array([9, 8, 7]));
    const up1 = await host.next();
    const u = new Uint8Array(up1);
    ok(u.length === 7 && new DataView(up1).getUint32(0, true) === 1 && u[4] === 9, 'guest -> host: [peer u32 LE][payload]');
    const frame = (target, ...bytes) => {
      const f = new Uint8Array(4 + bytes.length);
      new DataView(f.buffer).setUint32(0, target, true);
      f.set(bytes, 4);
      return f;
    };
    host.ws.send(frame(2, 5, 5));
    const d2 = await g2.next();
    ok(d2 && new Uint8Array(d2).join() === '5,5' && !(await g1.next(300)), 'host -> guest 2 only');
    host.ws.send(frame(0xffffffff, 1, 2, 3));
    const b1 = await g1.next();
    const b2 = await g2.next();
    ok(new Uint8Array(b1).join() === '1,2,3' && new Uint8Array(b2).join() === '1,2,3', 'host -> broadcast');
    // --- peer cap (host + 2 guests = 3)
    ok((await why(port, code, 'guest', 'Third'))[1] === 'session_full', 'session_full at MAX_PEERS');
    // --- kick with ban
    host.ws.send(JSON.stringify({ t: 'kick', peer: 2, ban: true }));
    for (let i = 0; i < 50 && !g2.closed; i++) await sleep(100);
    ok(g2.closed !== null || g2.ws.readyState >= 2, 'kicked guest is closed (server close frame received)', JSON.stringify(g2.closed) + ' ready=' + g2.ws.readyState);
    const [bs, bb] = await why(port, code, 'guest', 'Waju');
    ok(bs === 403 && bb === 'banned', 'banned address refused (403 banned)', `${bs} ${bb}`);
    // --- oversized frame cuts the sender, the host is told
    g1.ws.send(new Uint8Array(5000));
    await sleep(600);
    ok(g1.closed && g1.closed.code === 1009, 'frame over GUEST_FRAME: close 1009', JSON.stringify(g1.closed));
    const left = text(await host.next());
    ok(left && left.t === 'left' && left.peer === 1, 'host told: left', JSON.stringify(left));
    // --- flood
    const code2 = await create(port);
    const h2 = sock(port, code2, 'host', 'Hoster');
    await h2.open;
    await h2.next();
    const f = sock(port, code2, 'guest', 'Flooder');
    await f.open;
    await f.next();
    for (let i = 0; i < 400; i++) f.ws.send(new Uint8Array([1]));
    await sleep(800);
    ok(f.closed && f.closed.code === 1008, 'message flood: close 1008', JSON.stringify(f.closed));
    // --- what is this session? GET /sessions/<code>: the host pushes {t:"info"}, the code alone reads it back
    const code4 = await create(port);
    const peek = async (c) => { const r = await fetch(`${base(port)}/sessions/${c}`); return [r.status, await r.text()]; };
    ok((await peek(code4))[1] === 'host_absent', 'info: created but not hosted -> 409 host_absent');
    const h4 = sock(port, code4, 'host', 'Hoster');
    await h4.open;
    await h4.next();
    let [is, ib] = await peek(code4);
    let ij = JSON.parse(ib);
    ok(is === 200 && ij.code === code4 && ij.peers === 1 && ij.info === null && ij.v === 1, 'info: hosted, nothing published -> info null, 1 peer', ib);
    const sample = { schema: 1, protocol: 5, pack: { id: 'tea', version: '1' }, people: [{ nick: 'Hoster', role: 'host', seat: 'R1' }], seats: ['bot', 'bot', 'bot', 'bot', 'bot', 'bot', 'human', 'empty'] };
    h4.ws.send(JSON.stringify({ t: 'info', info: sample }));
    await sleep(400);
    [is, ib] = await peek(code4.toLowerCase());
    ij = JSON.parse(ib);
    ok(is === 200 && JSON.stringify(ij.info) === JSON.stringify(sample), 'info: what the host published is served (code case-insensitive)', ib);
    const g4 = sock(port, code4, 'guest', 'Watcher');
    await g4.open;
    await g4.next();
    ok(JSON.parse((await peek(code4))[1]).peers === 2, 'info: peer count follows the guests');
    h4.ws.send(JSON.stringify({ t: 'info', info: [1, 2] }));
    h4.ws.send(JSON.stringify({ t: 'info', info: { pad: 'x'.repeat(5000) } }));
    await sleep(400);
    ok(JSON.stringify(JSON.parse((await peek(code4))[1]).info) === JSON.stringify(sample), 'info: a non-object or an over-cap info is ignored, the last good one stays');
    g4.ws.send(JSON.stringify({ t: 'info', info: { evil: true } }));
    await sleep(300);
    ok(JSON.stringify(JSON.parse((await peek(code4))[1]).info) === JSON.stringify(sample), 'info: a guest cannot publish');
    ok((await peek('ZZZZZZZZ'))[0] === 404, 'info: unknown code -> 404 session_not_found');
    let lastInfo = 0;
    for (let i = 0; i < 20; i++) lastInfo = (await peek(code4))[0];
    ok(lastInfo === 429, 'info: reads are rate limited per address (INFO_PER_MIN) -> 429', String(lastInfo));
    // --- host leaves: guests are told, the code is gone
    const code3 = await create(port);
    const h3 = sock(port, code3, 'host', 'Hoster');
    await h3.open;
    await h3.next();
    const gg = sock(port, code3, 'guest', 'Watcher');
    await gg.open;
    await gg.next();
    h3.ws.close();
    const cl = text(await gg.next());
    ok(cl && cl.t === 'closed', 'host left: guest gets {"t":"closed"}', JSON.stringify(cl));
    await sleep(400);
    ok((await why(port, code3, 'guest', 'Late'))[0] === 404, 'code gone after the host left (404)');
    // --- guessing codes is cut off (JOIN_FAIL_PER_MIN = 6)
    let last = 0;
    for (let i = 0; i < 10; i++) last = (await why(port, 'AAAAAAAA', 'guest', 'Guesser'))[0];
    ok(last === 429, 'code guessing: 429 after JOIN_FAIL_PER_MIN', String(last));
    // --- CORS
    const pre = await fetch(`${base(port)}/sessions`, { method: 'OPTIONS' });
    ok(pre.status === 204 && pre.headers.get('access-control-allow-origin') === '*', 'CORS preflight');
    // --- the lock
    const req = (u, init = {}) => fetch(base(port) + u, { redirect: 'manual', ...init });
    const page = { headers: { accept: 'text/html' } };
    let r = await req('/', page);
    ok(r.status === 303 && r.headers.get('location') === '/login?next=%2F', 'lock: a page without cookie -> 303 /login', `${r.status} ${r.headers.get('location')}`);
    ok((await req('/api/site')).status === 401, 'lock: /api/site without cookie -> 401');
    const updates = await req('/api/check-update?version=0.1.10&lang=fr');
    const notes = await updates.json();
    ok(updates.status === 200 && notes.update && notes.changes.length >= 2 && !updates.headers.has('set-cookie'), 'public release notes without a session');
    ok((await req('/api/check-update/')).status === 401, 'lock: update exception is an exact path');
    ok((await req('/api/check-update', { method: 'POST' })).status === 405, 'read-only update endpoint');
    ok((await req('/data/index.json')).status === 401, 'lock: /data without cookie -> 401');
    ok((await req('/api/xpk-url/tea.xpk')).status === 401, 'lock: presigned URL without cookie -> 401');
    ok((await req('/files/xivsim.exe')).status === 401, 'lock: download without cookie -> 401');
    ok((await req('/play/pkg/xivsim_bg.wasm')).status === 401, 'lock: wasm without cookie -> 401');
    ok((await req('/css/site.css')).status === 200, 'lock: site CSS is served without the Worker (negative pattern)');
    r = await req('/login');
    ok(r.status === 200 && (await r.text()).includes('action="/login"'), 'login page');
    const login = (pw, extra = {}) => req('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...extra }, body: `password=${encodeURIComponent(pw)}&next=%2Fstrats.html` });
    const lh = r.headers;
    ok(/'wasm-unsafe-eval'/.test(lh.get('content-security-policy') || '') && /frame-ancestors 'self'/.test(lh.get('content-security-policy')) && /object-src 'none'/.test(lh.get('content-security-policy')), 'headers: CSP (wasm allowed, framing by others refused)', lh.get('content-security-policy'));
    ok(!/frame-src 'self'/.test(lh.get('content-security-policy') || ''), 'login does not embed the creator preview');
    ok(lh.get('x-content-type-options') === 'nosniff' && lh.get('referrer-policy') === 'same-origin' && lh.get('x-frame-options') === 'SAMEORIGIN' && lh.get('cross-origin-opener-policy') === 'same-origin', 'headers: nosniff, referrer, frame, COOP');
    ok(lh.get('strict-transport-security') === null, 'headers: no HSTS over plain http (set behind https)');
    ok(!/cf-turnstile/.test(await (await req('/login')).text()), 'turnstile: off without site key and secret');
    ok((await req('/login', { method: 'DELETE' })).status === 405, 'methods: DELETE /login -> 405');
    ok((await req('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'password=' + 'x'.repeat(5000) })).status === 413, 'body: login form over 4 KiB -> 413');
    const t0 = Date.now();
    r = await login('wrong');
    ok(r.status === 303 && r.headers.get('location').startsWith('/login?e=bad') && !r.headers.get('set-cookie'), 'login: wrong password -> back to /login, no cookie');
    ok(Date.now() - t0 >= 250, 'login: a wrong password answers late (LOGIN_FAIL_DELAY_MS)', String(Date.now() - t0));
    ok((await login(PASSWORD, { 'sec-fetch-site': 'cross-site' })).status === 403, 'login: cross-site POST refused');
    r = await login(PASSWORD);
    const sc = r.headers.get('set-cookie') || '';
    ok(r.status === 303 && r.headers.get('location') === '/strats.html' && /^xs_auth=v1\.\d+\.[0-9a-f]{64}; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax$/.test(sc), 'login: right password -> signed cookie (host-only), back to next', sc);
    const cookie = { cookie: sc.split(';')[0] };
    const forged = { cookie: sc.split(';')[0].replace(/[0-9a-f]$/, (c) => (c === '0' ? '1' : '0')) };
    ok((await req('/api/site', { headers: forged })).status === 401, 'lock: a forged signature -> 401');
    ok((await req('/api/site', { headers: { cookie: 'xs_auth=v1.99999999999.' + '0'.repeat(64) } })).status === 401, 'lock: a made-up cookie -> 401');
    r = await req('/', { headers: { ...page.headers, ...cookie } });
    ok(r.status === 200 && /<html/i.test(await r.text()), 'site: / with cookie -> the Play page (asset)');
    ok((await req('/data/index.json', { headers: cookie })).status === 200, 'site: /data/index.json with cookie');
    ok((await req('/strats.html', { headers: cookie })).status === 200, 'site: /strats.html with cookie');
    // --- game files through the binding (cold isolate: the first request only loads the manifest and says "warming")
    r = await req('/files/tea.xpk', { headers: cookie });
    ok(r.status === 503 && r.headers.get('retry-after') === '1' && (await r.json()).error === 'warming', 'files: cold isolate -> 503 warming (its one R2 read loaded the manifest)', String(r.status));
    r = await req('/files/tea.xpk', { headers: cookie });
    ok(r.status === 200 && (await r.text()) === 'ABCDEFGHIJKLMNOPQR' && r.headers.get('accept-ranges') === 'bytes' && r.headers.get('cache-control') === 'private, no-cache' && r.headers.get('etag') === `"${'cd'.repeat(32)}"`, 'files: whole pack through the Worker (private, no-cache, ETag = manifest SHA-256)', String(r.status));
    r = await req('/files/tea.xpk', { headers: { ...cookie, 'if-none-match': `"${'cd'.repeat(32)}"`, range: 'bytes=0-3' } });
    ok(r.status === 304 && r.headers.get('cache-control') === 'private, no-cache', 'files: If-None-Match with the current ETag -> 304 (behind the lock only)');
    ok((await req('/files/tea.xpk', { headers: { 'if-none-match': `"${'cd'.repeat(32)}"` } })).status === 401, 'files: If-None-Match without a cookie -> 401, never a 304');
    const rg = (h) => req('/files/tea.xpk', { headers: { ...cookie, range: h } });
    r = await rg('bytes=2-5');
    ok(r.status === 206 && r.headers.get('content-range') === 'bytes 2-5/18' && r.headers.get('content-length') === '4' && (await r.text()) === 'CDEF' && !!r.headers.get('etag'), 'files: Range bytes=2-5 -> 206 CDEF + Content-Range + ETag');
    r = await rg('bytes=-3');
    ok(r.status === 206 && (await r.text()) === 'PQR' && r.headers.get('content-range') === 'bytes 15-17/18', 'files: suffix range -> last 3 bytes');
    r = await rg('bytes=16-');
    ok(r.status === 206 && (await r.text()) === 'QR', 'files: open range to the end');
    r = await rg('bytes=0-15');
    ok(r.status === 206 && (await r.text()) === 'ABCDEFGH' && r.headers.get('content-range') === 'bytes 0-7/18', 'files: range over FILES_MAX_RANGE_B is cut (206 says what was sent)');
    r = await rg('bytes=20-30');
    ok(r.status === 416 && r.headers.get('content-range') === 'bytes */18', 'files: range past the end -> 416 with Content-Range */size');
    ok((await rg('bytes=0-1,4-5')).status === 416, 'files: multi-range refused (416)');
    r = await req('/files/tea.xpk', { method: 'HEAD', headers: cookie });
    ok(r.status === 200 && r.headers.get('content-length') === '18', 'files: HEAD from the manifest');
    ok((await req('/files/nothing.xpk', { headers: cookie })).status === 404, 'files: unknown name -> 404');
    ok((await req('/files/..%2Fmanifest.json', { headers: cookie })).status === 404, 'files: a name not in the manifest (even the manifest) -> 404');
    r = await req('/files/xivsim.exe?dl=1', { headers: cookie });
    ok(r.status === 200 && (await r.text()) === '12345' && /attachment/.test(r.headers.get('content-disposition') || ''), 'files: a program download (attachment), no redirect');
    // --- manifest, /api/site, presigned URLs (off by default)
    const info = await (await req('/api/site', { headers: cookie })).json();
    ok(info.profile === 'private' && info.play === true && info.packs[0].name === 'tea.xpk' && info.packs[0].url === '/files/tea.xpk' && !('key' in info.packs[0]) && info.fflogs_server_key === false, '/api/site: packs from the manifest, no R2 key', JSON.stringify(info));
    ok(info.packs[0].modified === Date.parse('2026-03-04T05:06:07.000Z') / 1000 && info.programs[0].modified === Date.parse('2026-03-04T05:06:08.000Z') / 1000, '/api/site: modified = epoch seconds, as site/serve.py', JSON.stringify(info.programs[0]));
    ok(info.programs[0].label === 'Windows 10 / 11 (x64)' && info.programs[0].role === 'sim' && info.programs[0].platform === 'windows', '/api/site: the program label goes through');
    const pm = await (await req('/manifest.json', { headers: cookie })).json();
    ok(pm.version === 't1' && pm.packs[0].sha256 === 'cd'.repeat(32) && !JSON.stringify(pm).includes('"key"'), '/manifest.json: version and SHA-256, no R2 key');
    ok(!('signed' in info.packs[0]), '/api/site: no presigned-URL field when signing is off');
    ok((await req('/api/xpk-url/tea.xpk', { headers: cookie })).status === 404, 'presigned: /api/xpk-url is 404 by default (XPK_SIGNED_URLS off)');
    ok(!/r2\.cloudflarestorage/.test((await req('/api/site', { headers: cookie })).headers.get('content-security-policy') || ''), 'headers: CSP without the R2 host by default');
    // --- the wasm (in the private bucket, announced by the manifest)
    const wz = await req('/play/pkg/xivsim_bg.wasm', { headers: cookie });
    ok(/frame-src 'self' https:\/\/challenges\.cloudflare\.com(?:;|$)/.test(wz.headers.get('content-security-policy') || ''), 'play allows the local preview frame');
    ok(wz.status === 200 && wz.headers.get('content-type') === 'application/wasm' && (await wz.text()) === '\0asm-stand-in', 'wasm: served as application/wasm', String(wz.status));
    const raw = await req('/play/pkg/xivsim_bg.wasm', { headers: { ...cookie, 'accept-encoding': 'identity' } });
    ok(raw.status === 200 && (await raw.text()) === '\0asm-stand-in', 'wasm: a client without gzip gets the decompressed bytes');
    const same = await req('/play/pkg/xivsim_bg.wasm', { headers: { ...cookie, 'if-none-match': `"${'ab'.repeat(32)}"` } });
    ok(same.status === 304 && same.headers.get('etag') === `"${'ab'.repeat(32)}"`, 'wasm: If-None-Match with the manifest SHA-256 -> 304 (no R2 read)', String(same.status));
    // --- FF Logs relay (local stand-in of fflogs.com)
    const ff = (headers, body = JSON.stringify({ query: '{ x }' })) => req('/api/fflogs', { method: 'POST', headers: { ...cookie, 'content-type': 'application/json', ...headers }, body });
    r = await ff({});
    ok(r.status === 400 && (await r.json()).error === 'no_key', 'fflogs: no key -> 400 no_key (no key on the server)');
    r = await ff({ 'x-fflogs-client-id': 'id', 'x-fflogs-client-secret': 'bad' });
    ok(r.status === 401 && (await r.json()).error === 'fflogs_auth', 'fflogs: key refused -> 401');
    r = await ff({ 'x-fflogs-client-id': 'id', 'x-fflogs-client-secret': 'sec' });
    const fj = await r.json();
    ok(r.status === 200 && fj.data && fj.data.ok === 1, 'fflogs: query relayed with the user key', JSON.stringify(fj));
    await ff({ 'x-fflogs-client-id': 'id', 'x-fflogs-client-secret': 'sec' });
    ok(ffTokenCalls === 2, 'fflogs: token reused (memory only)', String(ffTokenCalls));
    ok((await req('/api/fflogs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status === 401, 'fflogs: behind the lock');
    ok((await ff({}, JSON.stringify({ query: 'x'.repeat(70000) }))).status === 413, 'body: FF Logs query over 64 KiB -> 413');
    ok((await req('/api/site', { method: 'PUT', headers: cookie, body: 'x' })).status === 405, 'methods: PUT behind the lock -> 405');
    let fr = 0;
    for (let i = 0; i < 4; i++) fr = (await ff({})).status;
    ok(fr === 429, 'rate: FF Logs relay per address (RATE_FFLOGS_PER_MIN)', String(fr));
    let sr = 0;
    for (let i = 0; i < 24; i++) sr = (await rg('bytes=0-1')).status;
    ok(sr === 429, 'rate: /files per address, in the isolate (RATE_FILES_PER_MIN)', String(sr));
    ok((await req('/files/tea.xpk')).status === 401, 'files: without cookie -> 401 whatever the rate (refused before any R2 read)');
    // --- login tries are limited (8 per 5 min per address), last: it blocks this address
    let lr = 0;
    for (let i = 0; i < 9; i++) lr = (await login('wrong-' + i)).status;
    ok(lr === 429, 'login: too many tries -> 429', String(lr));
  } finally {
    stop(p);
    fs.rmSync(path.join(cf, '.dev.vars'), { force: true });
  }
}

async function caps() {
  const port = 18790;
  // password only, an empty bucket: no manifest = no simulator announced
  fs.writeFileSync(path.join(cf, '.dev.vars'), `SITE_PASSWORD=${PASSWORD}\nTURNSTILE_SECRET=test-turnstile-not-a-secret\n`);
  fs.rmSync(path.join(cf, '.wrangler', 'caps-state'), { recursive: true, force: true });
  const p = dev(port, { CREATE_PER_MIN: 3, MAX_SESSIONS: 2, TURNSTILE_SITE_KEY: 'test-site-key', TURNSTILE_VERIFY_URL: `http://127.0.0.1:${FF_PORT}/siteverify`, RATE_LOGIN_PER_MIN: 3 }, ['--persist-to', '.wrangler/caps-state']);
  try {
    await up(port);
    const req = (u, init = {}) => fetch(base(port) + u, { redirect: 'manual', ...init });
    const lp = await (await req('/login')).text();
    ok(lp.includes('class="cf-turnstile" data-sitekey="test-site-key"'), 'turnstile: widget on the login form when configured');
    const post = (extra) => req('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=${PASSWORD}${extra}` });
    let lr = await post('');
    ok(lr.status === 303 && lr.headers.get('location').startsWith('/login?e=bot') && !lr.headers.get('set-cookie'), 'turnstile: no token -> refused even with the right password');
    lr = await post('&cf-turnstile-response=good');
    ok(lr.status === 303 && /^xs_auth=/.test(lr.headers.get('set-cookie') || ''), 'turnstile: verified token + password -> cookie');
    const cookie = { cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };
    await post('&cf-turnstile-response=good');
    ok((await post('&cf-turnstile-response=good')).status === 429, 'rate: login POSTs per address (RATE_LOGIN_PER_MIN)');
    const soon = await req('/play/', { headers: cookie });
    ok(soon.status === 200 && (await soon.text()).includes('play-coming-soon'), 'play: no build in the manifest -> clean "coming soon" page');
    ok((await req('/play/pkg/xivsim.js', { method: 'HEAD', headers: cookie })).status === 404, 'play: no glue served without a build (the Play page shows its note)');
    ok((await req('/play/pkg/xivsim_bg.wasm', { headers: cookie })).status === 404, 'play: no wasm without a build');
    const info = await (await req('/api/site', { headers: cookie })).json();
    ok(info.play === false && info.packs.length === 0 && info.version === null, '/api/site without a manifest: empty, no error', JSON.stringify(info));
    ok((await req('/files/tea.xpk', { headers: cookie })).status === 404, 'files: nothing without a manifest -> 404');
    const create = async () => await fetch(`${base(port)}/sessions`, { method: 'POST' });
    const a = await create();
    const b = await create();
    const c = await create();
    ok(a.status === 200 && b.status === 200, 'two sessions created');
    ok(c.status === 503 && (await c.text()) === 'server_full', 'third: 503 server_full (MAX_SESSIONS)');
    const d = await create();
    ok(d.status === 429 && (await d.text()) === 'rate_limited', 'fourth: 429 rate_limited (CREATE_PER_MIN)');
  } finally {
    stop(p);
  }
}

/** No SITE_PASSWORD: fail closed, only the login page (and /health) answers. */
async function closed() {
  const port = 18792;
  fs.rmSync(path.join(cf, '.dev.vars'), { force: true });
  const p = dev(port, {}, ['--persist-to', '.wrangler/closed-state']);
  try {
    await up(port);
    const req = (u, init = {}) => fetch(base(port) + u, { redirect: 'manual', ...init });
    const lg = await req('/login');
    ok(lg.status === 503 && (await lg.text()).includes('not configured'), 'closed: the login page says the site is not configured');
    ok((await req('/login', { method: 'POST', body: 'password=' })).status === 503, 'closed: login refused');
    ok((await req('/api/site')).status === 503, 'closed: /api/site refused');
    ok((await req('/', { headers: { accept: 'text/html' } })).headers.get('location') === '/login', 'closed: pages go to /login');
    ok((await req('/api/site', { headers: { cookie: 'xs_auth=v1.99999999999.' + '0'.repeat(64) } })).status === 503, 'closed: no cookie opens it');
    ok((await req('/sessions', { method: 'POST' })).status === 503, 'closed: the relay is closed too');
    ok((await req('/files/tea.xpk')).status === 503, 'closed: no file');
  } finally {
    stop(p);
  }
}

/** SigV4 against the documented example of AWS (presigned GET, examplebucket/test.txt, 2013-05-24, 86400 s). */
async function sigv4() {
  const u = await presign({ accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', expires: 86400, region: 'us-east-1', date: new Date('2013-05-24T00:00:00Z') });
  ok(u.endsWith('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'), 'sigv4: AWS reference vector');
  const s = spawnSync(process.execPath, [path.join(cf, 'scripts', 'stage-web.mjs'), '--check', '--with-play'], { encoding: 'utf8' });
  ok(s.status === 0, 'stage --check --with-play: no game file, xpk, wasm or exe would be public', s.stderr);
}

/** R2 budget: a fake bucket counts every call the Worker code makes. At most ONE operation (a `get`) per request, never class A. */
async function budget() {
  const files = await import('../src/files.js');
  const site = await import('../src/site.js');
  const man = { version: 't1', play: { wasm: { key: 'play/t1/w.wasm', size: 4, sha256: 'ab', gzip: false } }, packs: [{ name: 'tea.xpk', key: 'xpk/t1/tea.xpk', size: 18, sha256: 'cd' }], programs: [{ name: 'a.exe', key: 'r/a.exe', size: 5, sha256: 'ef' }] };
  const data = { 'manifest.json': Buffer.from(JSON.stringify(man)), 'xpk/t1/tea.xpk': Buffer.from('ABCDEFGHIJKLMNOPQR'), 'play/t1/w.wasm': Buffer.from('\0asm'), 'r/a.exe': Buffer.from('12345') };
  const calls = []; // every call on the binding
  const bucket = new Proxy({}, { get: (_, op) => async (key, opt) => {
    calls.push(op);
    if (op !== 'get') throw new Error('forbidden R2 operation: ' + op);
    const b = data[key];
    if (!b) return null;
    const r = opt && opt.range;
    if (r && r.offset >= b.length) throw new Error('range');
    const body = r ? b.subarray(r.offset, r.offset + r.length) : b;
    return { body, size: b.length, httpEtag: '"e"', json: async () => JSON.parse(b.toString()) };
  } });
  const env = { PRIVATE: bucket, FILES_MAX_RANGE_B: '8' };
  const get = (u, range, method = 'GET') => new Request('http://x' + u, { method, headers: range ? { range } : {} });
  let worst = 0;
  const run = async (name, fn, expectOps) => {
    calls.length = 0;
    const res = await fn();
    worst = Math.max(worst, calls.length);
    ok(calls.length === expectOps && calls.every((c) => c === 'get'), `budget: ${name} -> ${expectOps} R2 operation(s)`, `${calls.length}: ${calls}`);
    return res;
  };
  files.resetManifestCache();
  let r = await run('cold /files (loads the manifest, answers warming)', () => files.serveFile(get('/files/tea.xpk'), env, 'tea.xpk', false), 1);
  ok(r.status === 503, 'budget: cold -> 503');
  r = await run('whole pack', () => files.serveFile(get('/files/tea.xpk'), env, 'tea.xpk', false), 1);
  ok(r.status === 200 && (await r.text()) === 'ABCDEFGHIJKLMNOPQR', 'budget: whole pack served');
  r = await run('range', () => files.serveFile(get('/files/tea.xpk', 'bytes=2-5'), env, 'tea.xpk', false), 1);
  ok((await r.text()) === 'CDEF', 'budget: range served');
  await run('range past the end (416 from the manifest size)', () => files.serveFile(get('/files/tea.xpk', 'bytes=40-50'), env, 'tea.xpk', false), 0);
  await run('HEAD (from the manifest)', () => files.serveFile(get('/files/tea.xpk', null, 'HEAD'), env, 'tea.xpk', false), 0);
  await run('unknown name', () => files.serveFile(get('/files/x'), env, 'x', false), 0);
  await run('wasm (cached manifest)', () => site.wasmFile(get('/play/pkg/xivsim_bg.wasm'), env), 1);
  const now = Date.now() + 601000;
  await run('stale manifest refreshed by /api/site, 5 concurrent', () => Promise.all([1, 2, 3, 4, 5].map(() => files.manifest(env, now))), 1);
  await run('fresh manifest', () => files.manifest(env, now + 1000), 0);
  await run('stale manifest on /files: used as is, no refresh', () => files.serveFile(get('/files/tea.xpk', 'bytes=0-3'), env, 'tea.xpk', false), 1);
  files.resetManifestCache();
  r = await run('cold wasm', () => site.wasmFile(get('/play/pkg/xivsim_bg.wasm'), env), 1);
  ok(r.status === 503, 'budget: cold wasm -> 503 warming');
  for (let i = 0; i < 300; i++) {
    const h = ['bytes=0-1', 'bytes=3-', 'bytes=-2', 'bytes=0-1,3-4', null, 'bytes=99-'][i % 6];
    calls.length = 0;
    await files.serveFile(get('/files/tea.xpk', h), env, i % 4 === 0 ? 'a.exe' : 'tea.xpk', false);
    worst = Math.max(worst, calls.length);
    if (calls.length > 1) break;
  }
  ok(worst <= 1, 'budget: 300 mixed requests, never more than one R2 operation per request', String(worst));
  // nothing in src/ writes, lists, deletes or heads the bucket
  const bad = [];
  for (const f of fs.readdirSync(path.join(cf, 'src'))) {
    const src = fs.readFileSync(path.join(cf, 'src', f), 'utf8');
    for (const m of src.matchAll(/PRIVATE\s*\.\s*(\w+)/g)) if (m[1] !== 'get') bad.push(`${f}:${m[1]}`);
    if (/\b(createMultipartUpload|resumeMultipartUpload)\b/.test(src)) bad.push(f + ':multipart');
  }
  ok(bad.length === 0, 'budget: no class A call in src/ (only env.PRIVATE.get)', bad.join(','));
  // the per-address limit
  files.resetManifestCache();
  let lim = 0;
  for (let i = 0; i < 6; i++) if (files.fileLimited('9.9.9.9', 5)) lim++;
  ok(lim === 1, 'budget: per-address limit (5 per minute) cuts the sixth');
}

/** Browser-cache headers of /files with a fake bucket: ETag = manifest SHA-256, 304 and If-Range without any R2 read, `?v=` pins. */
async function fileCache() {
  const files = await import('../src/files.js');
  const sha = 'a1'.repeat(32);
  const tag = `"${sha}"`;
  const man = { version: 't2', packs: [{ name: 'p.xpk', key: 'xpk/t2/p.xpk', size: 10, sha256: sha }, { name: 'q.xpk', key: 'xpk/t2/q.xpk', size: 10, sha256: 'zz' }] };
  const data = { 'manifest.json': Buffer.from(JSON.stringify(man)), 'xpk/t2/p.xpk': Buffer.from('0123456789'), 'xpk/t2/q.xpk': Buffer.from('0123456789') };
  let gets = 0;
  const bucket = { get: async (key, opt) => {
    gets++;
    const b = data[key];
    if (!b) return null;
    const r = opt && opt.range;
    return { body: r ? b.subarray(r.offset, r.offset + r.length) : b, size: b.length, httpEtag: '"r2"', json: async () => JSON.parse(b.toString()) };
  } };
  const env = { PRIVATE: bucket };
  const get = (u, headers = {}, method = 'GET') => new Request('http://example.test' + u, { method, headers });
  files.resetManifestCache();
  await files.serveFile(get('/files/p.xpk'), env, 'p.xpk', false); // warming
  gets = 0;
  let r = await files.serveFile(get('/files/p.xpk', { range: 'bytes=2-4' }), env, 'p.xpk', false);
  ok(r.status === 206 && r.headers.get('etag') === tag && r.headers.get('cache-control') === 'private, no-cache' && (await r.text()) === '234', 'cache: 206 carries the manifest ETag, private, no-cache');
  ok(!/public|s-maxage/.test(r.headers.get('cache-control')), 'cache: never public, never a shared-cache directive');
  gets = 0;
  r = await files.serveFile(get('/files/p.xpk', { 'if-none-match': tag, range: 'bytes=2-4' }), env, 'p.xpk', false);
  ok(r.status === 304 && gets === 0 && r.headers.get('etag') === tag, 'cache: If-None-Match + Range -> 304, no R2 operation');
  r = await files.serveFile(get('/files/p.xpk', { 'if-none-match': `W/${tag}, "other"` }), env, 'p.xpk', false);
  ok(r.status === 304 && gets === 0, 'cache: If-None-Match list with a weak copy -> 304');
  r = await files.serveFile(get('/files/p.xpk', { 'if-none-match': '"old"', range: 'bytes=2-4' }), env, 'p.xpk', false);
  ok(r.status === 206 && gets === 1, 'cache: a different ETag -> served normally (one R2 read)');
  gets = 0;
  r = await files.serveFile(get('/files/p.xpk', { 'if-none-match': tag }, 'HEAD'), env, 'p.xpk', false);
  ok(r.status === 304 && gets === 0, 'cache: HEAD + current ETag -> 304');
  r = await files.serveFile(get('/files/p.xpk', { range: 'bytes=2-4', 'if-range': tag }), env, 'p.xpk', false);
  ok(r.status === 206 && (await r.text()) === '234', 'cache: If-Range with the current ETag -> the range');
  r = await files.serveFile(get('/files/p.xpk', { range: 'bytes=2-4', 'if-range': '"old"' }), env, 'p.xpk', false);
  ok(r.status === 200 && (await r.text()) === '0123456789', 'cache: If-Range with an old ETag -> the whole current file');
  r = await files.serveFile(get('/files/p.xpk?v=' + sha, { range: 'bytes=0-1' }), env, 'p.xpk', false);
  ok(r.headers.get('cache-control') === 'private, max-age=31536000, immutable', 'cache: ?v=<current sha256> -> private, immutable');
  r = await files.serveFile(get('/files/p.xpk?v=' + 'b2'.repeat(32), { range: 'bytes=0-1' }), env, 'p.xpk', false);
  ok(r.headers.get('cache-control') === 'private, no-cache', 'cache: ?v= of another version -> not immutable');
  gets = 0;
  r = await files.serveFile(get('/files/q.xpk', { 'if-none-match': '"zz"', range: 'bytes=0-1' }), env, 'q.xpk', false);
  ok(r.status === 206 && r.headers.get('cache-control') === 'private, no-store' && gets === 1 && r.headers.get('etag') === '"r2"', 'cache: no valid SHA-256 in the manifest -> old behaviour (no-store, R2 ETag, no 304)');
}

/** Signed mode (XPK_SIGNED_URLS=1): the old presigned URLs, needing the R2 secrets. */
async function signedMode() {
  const port = 18793;
  fs.writeFileSync(path.join(cf, '.dev.vars'), SIGNED_VARS);
  const st = '.wrangler/signed-state';
  fs.rmSync(path.join(cf, st), { recursive: true, force: true });
  const man = path.join(cf, '.wrangler', 'signed-manifest.json');
  fs.writeFileSync(man, JSON.stringify({ version: 't1', packs: [{ name: 'tea.xpk', key: 'xpk/t1/tea.xpk', size: 18, sha256: 'cd'.repeat(32) }], programs: [{ name: 'xivsim.exe', platform: 'windows', key: 'releases/t1/xivsim.exe', size: 5, sha256: 'ef'.repeat(32) }] }));
  spawnSync(process.execPath, [wrangler, 'r2', 'object', 'put', 'xivsim-private/manifest.json', '--file', '.wrangler/signed-manifest.json', '--local', '--persist-to', st], { cwd: cf, windowsHide: true, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  const p = dev(port, { XPK_SIGNED_URLS: 1, LOGIN_FAIL_DELAY_MS: 1 }, ['--persist-to', st]);
  try {
    await up(port);
    const req = (u, init = {}) => fetch(base(port) + u, { redirect: 'manual', ...init });
    const lr = await req('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=${PASSWORD}` });
    const cookie = { cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };
    const info = await (await req('/api/site', { headers: cookie })).json();
    ok(info.packs[0].signed === '/api/xpk-url/tea.xpk', 'signed mode: /api/site announces the signing route');
    let r = await req('/api/xpk-url/tea.xpk', { headers: cookie });
    const su = await r.json();
    const pu = new URL(su.url);
    ok(r.status === 200 && pu.host === 'testaccount.r2.cloudflarestorage.com' && pu.pathname === '/xivsim-private/xpk/t1/tea.xpk' && pu.searchParams.get('X-Amz-Expires') === '1800' && pu.searchParams.get('X-Amz-SignedHeaders') === 'host' && su.sha256 === 'cd'.repeat(32), 'signed mode: S3 endpoint, one object, 1800 s, only host signed', su.url);
    ok(!su.url.includes('test-secret-not-real') && pu.searchParams.get('X-Amz-Credential').startsWith('test-key-id/'), 'signed mode: the secret key never leaves the Worker');
    ok((await req('/api/xpk-url/xivsim.exe', { headers: cookie })).status === 404, 'signed mode: only pack archives via /api/xpk-url');
    r = await req('/files/xivsim.exe?dl=1', { headers: cookie });
    const loc = new URL(r.headers.get('location') || 'http://x/');
    ok(r.status === 302 && loc.pathname === '/xivsim-private/releases/t1/xivsim.exe' && /attachment/.test(loc.searchParams.get('response-content-disposition') || ''), 'signed mode: /files = one 302 to a presigned URL');
    ok(/r2\.cloudflarestorage/.test(r.headers.get('content-security-policy') || ''), 'signed mode: CSP allows the R2 host');
  } finally {
    stop(p);
    fs.rmSync(path.join(cf, '.dev.vars'), { force: true });
  }
}

async function sharedSite() {
  const port = 18797;
  fs.writeFileSync(path.join(cf, '.dev.vars'), DEV_VARS);
  fs.cpSync(path.join(cf, 'public'), path.join(cf, 'shared-site'), { recursive: true });
  fs.mkdirSync(path.join(cf, 'shared-site/play'), { recursive: true });
  fs.writeFileSync(path.join(cf, 'shared-site/play/index.html'), 'private player ready');
  const p = dev(port, { SITE_PROFILE: 'shared' }, ['--assets', './shared-site']);
  try {
    await up(port);
    const req = (url, opts) => fetch(base(port) + url, { redirect: 'manual', ...opts });
    const guest = await (await req('/api/site')).json();
    ok(guest.profile === 'public' && guest.login && guest.releases.sim && !guest.programs.length && !guest.packs.length, 'shared: GitHub catalog and login link');
    ok(guest.releases.programs.some(p => p.platform === 'windows' && p.name === 'xivsim.exe') &&
       guest.releases.combatPacks.every(p => p.name === p.fight + '-public.xpk') &&
       ['sim', 'extract'].every(k => /^v\d+\.\d+\.\d+/.test(guest.releases.tags[k])), 'shared: versioned programs and public packs only');
    ok((await req('/')).ok && (await req('/login')).ok, 'shared: homepage and login are public');
    for (const url of ['/files/tea.xpk', '/manifest.json', '/api/xpk-url/tea.xpk', '/skin/journal']) {
      ok((await req(url)).status === 404, 'shared: guest cannot read ' + url);
    }
    const login = await req('/login', { method: 'POST', body: 'password=' + PASSWORD + '&next=%2Fdownload.html' });
    const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
    ok(login.status === 303 && login.headers.get('location') === '/download.html', 'shared: login returns to downloads');
    const cold = await req('/play/pkg/xivsim_bg.wasm', {headers});
    ok(cold.status === 503 && cold.headers.get('retry-after') === '1', 'shared: a cold private isolate spends one read warming its manifest');
    const module = await req('/play/pkg/xivsim_bg.wasm', {headers});
    ok(module.ok && (await module.text()) === '\0asm-stand-in', 'shared: authenticated Play reads R2 without GitHub');
    ok(module.headers.get('cache-control').includes('no-store') && /cookie/i.test(module.headers.get('vary')), 'shared: private WASM cannot outlive logout');
    const page = await req('/play/', {headers});
    ok(page.ok && (await page.text()).includes('private player ready'), 'shared: R2 player is available while GitHub is down');
    const info = await (await req('/api/site', { headers })).json();
    ok(info.profile === 'private' && info.packs[0]?.url === '/files/tea.xpk', 'shared: private catalog after login');
    ok(await (await req('/files/tea.xpk', { headers })).text() === 'ABCDEFGHIJKLMNOPQR', 'shared: authenticated archive');
    // Even a warm private manifest must not leak into guest Play.
    ok((await req('/play/pkg/xivsim_bg.wasm')).status === 404, 'shared: no R2 fallback for guests');
    const play = await req('/play/');
    ok(play.status === 404 && (await play.text()).includes('play-coming-soon'), 'shared: unavailable GitHub build');
    const logout = await req('/logout', { method: 'POST', headers, body: 'next=%2Fdownload.html' });
    ok(logout.status === 303 && logout.headers.get('location') === '/download.html' && logout.headers.get('set-cookie').includes('Max-Age=0'), 'shared: logout clears the cookie');
    ok((await req('/files/tea.xpk')).status === 404, 'shared: private files stay gated after a private read');
    ok((await req('/play/pkg/xivsim_bg.wasm', {method:'HEAD'})).status === 404, 'shared: logout restores the GitHub player');
  } finally { stop(p); }
}

async function publicSite() {
  const port = 18796;
  const dir = path.join(cf, 'public-site');
  fs.cpSync(path.join(cf, 'public'), dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'play/pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'play/pkg/xivsim_bg.wasm.gz'), zlib.gzipSync(Buffer.from('\0asm-public')));
  const p = dev(port, { SKIN_SECRET: 'test-only-public-session-secret' }, ['--config', 'wrangler.public.toml']);
  try {
    await up(port);
    const req = (url, opts) => fetch(base(port) + url, { redirect: 'manual', ...opts });
    const info = await (await req('/api/site')).json();
    ok(info.profile === 'public' && !info.packs.length && !info.programs.length && !info.fflogs_server_key, 'public catalog has no storage entries');
    ok(info.releases.sim === 'https://github.com/ayoubleg/xivsim/releases' &&
       info.releases.extract === 'https://github.com/ayoubleg/xivsim-extract/releases', 'public downloads point to GitHub releases');
    for (const path of ['/', '/download.html', '/api/check-update?lang=fr', '/sessions']) {
      ok((await req(path)).status === 200, 'public without a cookie: ' + path);
    }
    for (const path of ['/files/tea.xpk', '/files/tea-public.xpk', '/files/xivsim.exe?dl=1', '/manifest.json', '/api/xpk-url/dsr.xpk', '/skin/journal', '/skin/blob/unknown', '/login']) {
      ok((await req(path)).status === 404, 'public storage route closed: ' + path);
    }
    const wasm = await req('/play/pkg/xivsim_bg.wasm');
    ok(wasm.headers.get('content-type') === 'application/wasm' && (await wasm.text()) === '\0asm-public', 'public wasm uses static assets');
    const raw = await req('/play/pkg/xivsim_bg.wasm', { headers: { 'accept-encoding': 'identity' } });
    ok(!raw.headers.get('content-encoding') && (await raw.text()) === '\0asm-public', 'public wasm can be served without gzip');
    const code = await create(port);
    const host = sock(port, code, 'host', 'Owner');
    const second = await create(port);
    const other = sock(port, second, 'host', 'Other');
    try {
      await Promise.all([host.open, other.open]);
      await Promise.all([host.next(), other.next()]);
      const owner = '1111111111111111', viewer = '2222222222222222';
      const bytes = Buffer.alloc(550000, 42);
      bytes.write('cross-part', 524284);
      const hash = createHash('sha256').update(bytes).digest('hex');
      const files = [{ hash, kind: 'tex', size: bytes.length }];
      const plan = async (mode, player, room = code) => {
        const r = await req('/skin/plan', { method: 'POST', body: JSON.stringify({ v: 1, code: room, player, mode, files }) });
        if (!r.ok) throw Error('public plan: ' + r.status + ' ' + (await r.text()).slice(0, 160));
        return r.json();
      };
      const early = await plan('put', owner);
      ok(!early.upload.length && !early.grants[hash], 'no proactive upload on the public relay');
      const need = await plan('get', viewer);
      ok(need.missing[0] === hash && !(await plan('put', viewer)).upload.length, 'only a different viewer can trigger a deposit');
      const send = await plan('put', owner);
      const url = '/skin/blob/' + hash;
      const put = await req(url, { method: 'PUT', body: bytes, headers: {
        'x-skin-grant': send.grants[hash], 'x-skin-session': code, 'x-skin-player': owner, 'x-skin-kind': 'tex',
      } });
      ok(put.status === 201, 'requested deposit to SQLite', await put.text());
      const have = await plan('get', viewer);
      ok(have.have[0] === hash && !(await plan('put', owner)).upload.length, 'one deposit serves subsequent viewers');
      const get = (token, extra = {}) => req(url, { headers: { authorization: 'Bearer ' + token, ...extra } });
      const range = await get(have.token, { range: 'bytes=524284-524293' });
      ok(range.status === 206 && (await range.text()) === 'cross-part', 'a range can cross a SQLite chunk boundary');
      const full = await get(have.token);
      ok(full.ok && Buffer.from(await full.arrayBuffer()).equals(bytes), 'the full requested texture arrives intact');
      const isolated = await plan('get', viewer, second);
      ok(isolated.missing[0] === hash && (await get(isolated.token)).status === 404, 'public transfers stay within the session');
    } finally {
      host.ws.close();
      other.ws.close();
    }
  } finally {
    stop(p);
  }
}

// local stand-in of the FF Logs API (token: Basic id:sec; query: Bearer tok)
const FF_PORT = 18791;
let ffTokenCalls = 0;
const ffServer = http.createServer((q, s) => {
  let body = '';
  q.on('data', (c) => (body += c));
  q.on('end', () => {
    if (q.url === '/siteverify') {
      const f = new URLSearchParams(body);
      s.writeHead(200, { 'content-type': 'application/json' });
      return s.end(JSON.stringify({ success: f.get('secret') === 'test-turnstile-not-a-secret' && f.get('response') === 'good' }));
    }
    if (q.url === '/token') {
      ffTokenCalls++;
      const good = q.headers.authorization === 'Basic ' + Buffer.from('id:sec').toString('base64');
      s.writeHead(good ? 200 : 401, { 'content-type': 'application/json' });
      return s.end(good ? JSON.stringify({ access_token: 'tok', expires_in: 3600 }) : '{}');
    }
    const good = q.headers.authorization === 'Bearer tok' && JSON.parse(body).query === '{ x }';
    s.writeHead(good ? 200 : 401, { 'content-type': 'application/json' });
    s.end(good ? JSON.stringify({ data: { ok: 1 } }) : '{}');
  });
});

try {
  process.env.XIVSIM_ROOT = simRoot();
  process.env.XIVSIM_SITE_ROOT = siteRoot();
  for (const name of ['src', 'scripts', 'static', 'wrangler.toml', 'wrangler.public.toml', 'package.json']) {
    fs.cpSync(path.join(project, name), path.join(cf, name), { recursive: true });
  }
  await new Promise((r) => ffServer.listen(FF_PORT, '127.0.0.1', r));
  const st = spawnSync(process.execPath, [path.join(cf, 'scripts', 'stage-web.mjs')], { encoding: 'utf8' });
  if (st.status !== 0) throw new Error('stage failed: ' + st.stderr);
  await sigv4();
  await budget();
  await fileCache();
  await relayAndLimits();
  await caps();
  await closed();
  await signedMode();
  await sharedSite();
  await publicSite();
} catch (e) {
  console.error(e);
  failed++;
} finally {
  ffServer.close();
  fs.rmSync(cf, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(`== ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
