// Fills cloudflare/public/ with the static assets of the Worker (read-only on the sources: site/, web/, packs/ are only
// copied from):
//   default       site/public/** -> /      (pages, css, fonts, js, sample)   site/data/** -> /data/
//   --with-play   also web/index.html, web/pkg/xivsim.js -> /play/, static/config.json -> /play/config.json, and the
//                 PUBLIC part of the packs -> /packs/ (logic, texts, strats; never packs/*/game/** but its index.toml,
//                 never players/ nor bundles/). The simulator is not published yet: leave it off.
// Never staged, whatever the flags: an .xpk, a wasm, an exe, a file over 25 MiB (static-asset limit), a game or player
// file. The wasm and the archives live in the private R2 bucket (scripts/upload-release.mjs).
//
//   node scripts/stage-web.mjs [--with-play] [--check]     (--check: list and verify, copy nothing)
//   Sources: XIVSIM_ROOT (web/, packs/) and XIVSIM_SITE_ROOT (public/, data/); unset = the monorepo layout (scripts/roots.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { simRoot, siteRoot } from './roots.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const withPlay = process.argv.includes('--with-play');
const root = withPlay ? simRoot() : null; // web/, packs/ (XIVSIM_ROOT), only read with --with-play
const site = siteRoot(); // public/, data/ (XIVSIM_SITE_ROOT)
const out = path.join(here, '..', 'public');
const check = process.argv.includes('--check');
const MAX = 25 * 1024 * 1024;

/** Is this pack-relative path allowed to be public? */
export function isPublic(rel) {
  const p = rel.replaceAll('\\', '/');
  if (p.startsWith('game/')) return p === 'game/index.toml';
  if (p.startsWith('players/') || p.startsWith('bundles/')) return false;
  return true;
}

/** The last guard, on the served path: true = refused. */
export function refused(to, size) {
  if (/\.(xpk|wasm|exe|dll|pak|dat|index2?)$/i.test(to) || /\.wasm\.gz$/i.test(to)) return 'program or game archive';
  if (/(^|\/)(game|players|bundles)\//.test(to) && !/(^|\/)game\/index\.toml$/.test(to)) return 'game or player file';
  if (size > MAX) return 'over 25 MiB';
  return null;
}

function walk(dir, base = dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) walk(f, base, acc);
    else acc.push(path.relative(base, f));
  }
  return acc;
}

const plan = []; // [from, to]
const add = (from, to) => plan.push([from, to.replaceAll('\\', '/')]);

for (const rel of walk(path.join(site, 'public'))) add(path.join(site, 'public', rel), rel);
for (const rel of walk(path.join(site, 'data'))) add(path.join(site, 'data', rel), `data/${rel}`);
if (withPlay) {
  add(path.join(root, 'web', 'index.html'), 'play/index.html');
  add(path.join(root, 'web', 'pkg', 'xivsim.js'), 'play/pkg/xivsim.js');
  add(path.join(here, '..', 'static', 'config.json'), 'play/config.json');
  for (const id of fs.readdirSync(path.join(root, 'packs'))) {
    const dir = path.join(root, 'packs', id);
    if (!fs.statSync(dir).isDirectory() || id.startsWith('_')) continue;
    for (const rel of walk(dir)) if (isPublic(rel)) add(path.join(dir, rel), `packs/${id}/${rel}`);
  }
}

let bytes = 0;
const bad = [];
for (const [from, to] of plan) {
  if (!fs.existsSync(from)) {
    console.error(`missing: ${from}`);
    process.exit(1);
  }
  const size = fs.statSync(from).size;
  const why = refused(to, size);
  if (why) bad.push(`${to} (${why})`);
  bytes += size;
}
if (bad.length) {
  console.error('REFUSED, nothing staged:', bad.slice(0, 10));
  process.exit(2);
}
if (plan.length > 20000) {
  console.error(`REFUSED: ${plan.length} files, over the 20,000 static assets of the free plan`);
  process.exit(2);
}
console.log(`${plan.length} files, ${(bytes / 1e6).toFixed(1)} MB${withPlay ? ' (with play)' : ''}${check ? ' (check only)' : ''}`);
if (check) process.exit(0);
fs.rmSync(out, { recursive: true, force: true });
for (const [from, to] of plan) {
  const dst = path.join(out, to);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(from, dst);
}
console.log(`staged in ${out}`);
