// Fills cloudflare/public/ with the static assets of the Worker (read-only on the sources: site/, web/, packs/ are only
// copied from):
//   default       site/public/** -> /      (pages, css, fonts, js, sample)   site/data/** -> /data/
//   --with-play   also web/index.html, web/pkg/xivsim.js -> /play/, static/config.json -> /play/config.json, and the
//                 PUBLIC part of the packs -> /packs/ (logic, texts, strats; never packs/*/game/** but its index.toml,
//                 never players/ nor bundles/). The simulator is not published yet: leave it off.
// --public uses a separate output, the compressed web module and loose fight logic. No R2 or private assets.
// Neither output includes archives, executables, game files, player folders or files over 25 MiB.
// The whole plan must also pass the checks for local files and private extension markers before anything is copied.
//
//   node scripts/stage-web.mjs [--with-play] [--version <tag>] [--check]     (--check: list and verify, copy nothing)
//   Sources: XIVSIM_ROOT (web/, packs/) and XIVSIM_SITE_ROOT (public/, data/); unset = the monorepo layout (scripts/roots.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { simRoot, siteRoot } from './roots.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const shared = process.argv.includes('--shared');
const publicSite = shared || process.argv.includes('--public');
const withPlay = publicSite || process.argv.includes('--with-play');
const root = withPlay ? simRoot() : null; // web/, packs/ (XIVSIM_ROOT), only read with --with-play
const site = siteRoot(); // public/, data/ (XIVSIM_SITE_ROOT)
const out = path.join(here, '..', shared ? 'shared-site' : publicSite ? 'public-site' : 'public');
const check = process.argv.includes('--check');
const tagAt = process.argv.indexOf('--version');
const version = tagAt === -1
  ? (shared ? 'v' + JSON.parse(fs.readFileSync(path.join(here, '../src/changelog.json'), 'utf8'))[0].version : '')
  : process.argv[tagAt + 1];
if (shared && !/^v\d+\.\d+\.\d+$/.test(version)) throw Error('Expected a versioned GitHub release');
if (tagAt !== -1 && (!version || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(version))) throw Error('Invalid --version');
const MAX = 25 * 1024 * 1024;
const privateMarker = /private-plugin|tea_fr_|private extension block/i;

/** Is this pack-relative path allowed to be public? */
export function isPublic(rel) {
  const p = rel.replaceAll('\\', '/');
  // Nothing of game/, not even its index.toml: the page serves no game file, and the app draws its placeholders only when
  // the pack has no game index (crates/app/src/game/placeholders.rs); with the index it would ask for every file (404s).
  if (p.startsWith('game/')) return false;
  if (p.startsWith('players/') || p.startsWith('bundles/')) return false;
  return true;
}

/** Return the reason a served path is refused, or null. */
export function refused(to, size) {
  const segments = to.split(/[\\/]/);
  if (segments.some((part) => part.startsWith('.'))) return 'hidden path';
  if (segments.some((part) => /^logs?$/i.test(part) || /\.(?:log|pdb)(?:\.|$)/i.test(part))) {
    return 'log or debug file';
  }
  if (privateMarker.test(to)) return 'private extension marker';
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
for (const rel of walk(path.join(site, 'data'))) {
  if (!publicSite || /^(index|help|tea|dsr)\.json$/.test(rel)) add(path.join(site, 'data', rel), `data/${rel}`);
}
const wasmPath = 'play/pkg/xivsim_bg.wasm.gz';
let publicWasm;
if (withPlay) {
  add(path.join(root, 'web', 'index.html'), 'play/index.html');
  add(path.join(root, 'web', 'xpkstore.js'), 'play/xpkstore.js'); // imported by index.html (whole-archive download and cache)
  for (const file of ['favicon.svg', 'library.js', 'local-worker.js', 'creator.js', 'creator-preview.js', 'library.css']) {
    add(path.join(root, 'web', file), 'play/' + file);
  }
  // Use the JS glue built with the exact WASM release when staging from a release directory.
  const pkg = process.env.XIVSIM_WEB_PKG || path.join(root, 'web', 'pkg');
  add(path.join(pkg, 'xivsim.js'), 'play/pkg/xivsim.js');
  if (publicSite) {
    publicWasm = path.join(pkg, 'xivsim_bg.wasm.gz');
    add(publicWasm, wasmPath);
  }
  add(path.join(here, '..', 'static', 'config.json'), 'play/config.json');
  // the list of fight packs the page offers (xivsim-cli pack index); without it the page offers its default pack only
  const index = path.join(root, 'packs', 'index.json');
  if (publicSite || fs.existsSync(index)) add(index, 'packs/index.json');
  for (const id of fs.readdirSync(path.join(root, 'packs'))) {
    const dir = path.join(root, 'packs', id);
    if (!fs.statSync(dir).isDirectory() || id.startsWith('_')) continue;
    if (publicSite && !['common', 'tea', 'dsr'].includes(id)) continue;
    for (const rel of walk(dir)) if (isPublic(rel)) add(path.join(dir, rel), `packs/${id}/${rel}`);
  }
}

let bytes = 0;
const bad = [];
const prepared = new Map();
// Validate and retain exactly the bytes to be served, even during --check.
function prepare(to, contents) {
  if (version && ['play/index.html', 'play/local-worker.js', 'play/creator-preview.js'].includes(to)) {
    const source = contents.toString('utf8');
    const page = source.replace(/(\.\/pkg\/xivsim(?:_bg\.wasm|\.js))(?=['"])/g, '$1?v=' + version);
    if (!page.includes('./pkg/xivsim.js?v=' + version) ||
        (to === 'play/index.html' && !page.includes('./pkg/xivsim_bg.wasm?v=' + version))) {
      throw Error('missing simulator import');
    }
    return Buffer.from(page);
  }
  if (/^packs\/[^/]+\/manifest\.json$/.test(to)) {
    const m = JSON.parse(contents.toString('utf8'));
    if (Array.isArray(m.files)) {
      // Re-running the CLI can list the previous manifest. The simulator also skips this entry.
      m.files = m.files.filter((f) => f.path !== 'manifest.json' && isPublic(f.path));
      return Buffer.from(JSON.stringify(m));
    }
  }
  return contents;
}
for (const [from, to] of plan) {
  if (!fs.existsSync(from)) {
    console.error(`missing: ${from}`);
    process.exit(1);
  }
  const stat = fs.lstatSync(from);
  const size = stat.size;
  const module = publicSite && from === publicWasm && to === wasmPath;
  const why = (module && size <= MAX ? null : refused(to, size)) || (!stat.isFile() ? 'not a regular file' : null);
  if (why) bad.push(`${to} (${why})`);
  else {
    let contents, scan;
    try {
      contents = prepare(to, fs.readFileSync(from));
      scan = module ? gunzipSync(contents, { maxOutputLength: 128 * 1024 * 1024 }) : contents;
      if (module && (!WebAssembly.validate(scan) || /[a-z]:[\\/]users[\\/]/i.test(scan.toString('latin1')))) throw Error('unsafe module');
    } catch {
      bad.push(`${to} (invalid manifest or simulator imports)`);
      continue;
    }
    if (contents.length > MAX) bad.push(`${to} (over 25 MiB)`);
    if (privateMarker.test(scan.toString('latin1')) || privateMarker.test(scan.toString('utf16le')) ||
        privateMarker.test(scan.toString('utf16le', 1))) {
      bad.push(`${to} (private extension marker)`);
    }
    if (shared && module) {
      // Only guests use the GitHub version and checksum. Signed-in Play uses the R2 manifest.
      const release = Buffer.from(JSON.stringify({
        version, size: contents.length, sha256: createHash('sha256').update(contents).digest('hex'),
      }));
      prepared.set('play/pkg/wasm-release.json', release);
      bytes += release.length;
      continue;
    }
    prepared.set(to, contents);
    bytes += contents.length;
  }
}
if (publicSite) {
  const index = JSON.parse(prepared.get('data/index.json') || '{}');
  for (const id of ['common', 'tea', 'dsr']) {
    const prefix = 'packs/' + id + '/';
    const meta = prepared.get(prefix + 'manifest.json');
    const version = prepared.get(prefix + 'pack.toml')?.toString().match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    const manifest = meta && JSON.parse(meta);
    if (!version || manifest?.version !== version || !Array.isArray(manifest.files)) {
      bad.push(prefix + 'missing or stale manifest');
      continue;
    }
    for (const f of manifest.files) {
      const content = prepared.get(prefix + f.path);
      if (!content || content.length !== f.size || createHash('sha256').update(content).digest('hex') !== f.sha256) {
        bad.push(prefix + f.path + ' differs from the pack manifest');
      }
    }
    if (id !== 'common') {
      const guide = JSON.parse(prepared.get('data/' + id + '.json') || '{}');
      if (guide.version !== version || index.fights?.find(f => f.id === id)?.version !== version) {
        bad.push('rebuild site data for ' + id + ' ' + version);
      }
    }
  }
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
for (const [to, contents] of prepared) {
  const dst = path.join(out, to);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, contents);
}
console.log(`staged in ${out}`);
