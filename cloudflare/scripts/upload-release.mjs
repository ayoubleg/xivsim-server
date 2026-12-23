// Publishes a release to the PRIVATE R2 bucket and writes its manifest.json (version + SHA-256 of every file, computed
// here on the owner's machine: never in the Worker). Without --remote / --local it only prints the plan (dry run).
//
//   node scripts/upload-release.mjs --version v0.1.0 \
//       [--pack tea=../dist/tea.xpk]   (a relative path missing from the current folder is looked up under XIVSIM_ROOT)
//       [--program windows:sim:xivsim.exe=../target/release/xivsim.exe]   (platform:role:name[:label]=file)
//       [--from-site ../site/site.toml]   (the [[pack]] and [[download]] entries of the site file become --pack/--program,
//                                           with their label; an entry whose file does not exist is skipped with a message;
//                                           an explicit --pack/--program of the same file name wins; paths as in site.toml,
//                                           relative to XIVSIM_ROOT) \
//       [--wasm ../web/pkg/xivsim_bg.wasm.gz] [--remote | --local]
//
// Every file of the manifest carries `modified` (its modification time, ISO UTC) and a program its `label`: the Worker's
// /api/site gives them to the download page in the same fields as site/serve.py (modified = epoch seconds, label).
//
// Keys: xpk/<version>/<name>, releases/<version>/<name>, play/<version>/xivsim_bg.wasm.gz (versioned, never overwritten).
// Big files go through rclone (S3 multipart; remote `r2:` configured by the owner with their own R2 key, outside the
// repository); `wrangler r2 object put` takes at most 315 MB (r2/objects/upload-objects). The manifest goes last, so a
// half-finished upload is never announced; then the files of the release announced before, that the new manifest no
// longer names, are deleted from the bucket (one release stored at a time). No --wasm = no simulator announced: /play/ stays "coming soon".
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { simRoot } from './roots.mjs';
import { parseProgramSpec, parseSiteToml, planFromSite } from './release-plan.mjs';
import { packHeader, checkPackVersions } from './pack-version.mjs';
import { checkChangelog } from './check-changelog.mjs';

const cf = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (k) => argv.flatMap((a, i) => (a === k ? [argv[i + 1]] : []));
const mode = argv.includes('--remote') ? 'remote' : argv.includes('--local') ? 'local' : 'dry';
const version = opt('--version')[0];
const bucket = opt('--bucket')[0] || 'xivsim-private';
if (!version || !/^[A-Za-z0-9._-]+$/.test(version)) {
  console.error('--version <tag> required (letters, digits, . _ -)');
  process.exit(2);
}
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
// a relative path is taken from the current folder, else from XIVSIM_ROOT (dist/, target*/, web/ of the sim checkout)
const find = (f) => {
  let p = path.resolve(process.cwd(), f);
  if (!fs.existsSync(p) && !path.isAbsolute(f)) {
    try {
      const q = path.resolve(simRoot(), f.replace(/^(\.\.[\\/])+/, ''));
      if (fs.existsSync(q)) p = q;
    } catch {}
  }
  return fs.existsSync(p) ? p : null;
};
const need = (f) => {
  const p = find(f);
  if (!p) {
    console.error(`missing: ${path.resolve(process.cwd(), f)}`);
    process.exit(1);
  }
  return p;
};
/** Build date of a file: its modification time, ISO UTC (the page shows it as "Built"). */
const built = (p) => fs.statSync(p).mtime.toISOString();

// The download page uses the manifest, so take pack versions from the XPKs being uploaded.
const progVersion = {};
// --pack / --program given by hand win over the ones --from-site derives (same served name = the explicit one)
let packSpecs = opt('--pack');
let programSpecs = opt('--program');
for (const site of opt('--from-site')) {
  const siteFile = need(site);
  // paths of the site file are relative to the sim checkout, as site/serve.py reads them
  const siteText = fs.readFileSync(siteFile, 'utf8');
  for (const d of parseSiteToml(siteText).tables.download || []) if (d.version) progVersion[d.name || path.basename(d.file)] = d.version;
  const plan = planFromSite(siteText, (f) => !!find(f));
  for (const s of plan.skipped) console.log(`--from-site: ${s}`);
  const haveP = new Set(packSpecs.map((s) => path.basename(s.split('=')[1])));
  const haveG = new Set(programSpecs.map((s) => parseProgramSpec(s).name));
  packSpecs = [...packSpecs, ...plan.packs.filter((s) => !haveP.has(path.basename(s.split('=')[1].replace(/\\/g, '/'))))];
  programSpecs = [...programSpecs, ...plan.programs.filter((s) => !haveG.has(parseProgramSpec(s).name))];
}

const uploads = []; // [file, key, contentType]
const logicById = new Map();
const man = { version, created: new Date().toISOString(), play: null, packs: [], programs: [] };
for (const spec of packSpecs) {
  const [fight, file] = spec.split('=');
  const p = need(file);
  const name = path.basename(p);
  const key = `xpk/${version}/${name}`;
  uploads.push([p, key, 'application/octet-stream']);
  // an audio archive (`<fight>-audio.xpk`, `xivsim-cli pack build packs/<fight>-audio`) is flagged `audio`: the simulator reads it
  // for the sound of the fight (beside its archive), the pages do not offer it as a fight; never public (its files are the game's own)
  const audio = /-audio\.xpk$/.test(name);
  if (audio && /-public\.xpk$/.test(name)) {
    console.error(`${name}: an audio archive is never public`);
    process.exit(2);
  }
  const bytes = fs.readFileSync(p);
  const entry = { name, fight, key, size: bytes.length, modified: built(p), sha256: crypto.createHash('sha256').update(bytes).digest('hex'), public: /-public\.xpk$/.test(name), ...(audio ? { audio: true } : {}) };
  entry.version = packHeader(bytes, entry, logicById).version;
  man.packs.push(entry);
}
for (const spec of programSpecs) {
  const { platform, role, name, label, file } = parseProgramSpec(spec);
  const p = need(file);
  const key = `releases/${version}/${name}`;
  const client = role === 'sim' && ['xivsim.exe', 'xivsim'].includes(name);
  const plugin = role === 'plugin' && name === ({ windows: 'lemegeton.xivplugin.dll', linux: 'lemegeton.xivplugin.so' })[platform];
  if (!plugin && (role === 'plugin' || /[.]xivplugin[.]/i.test(name))) {
    throw Error('Unexpected public plugin or platform');
  }
  if ((client || plugin) && /^v?\d+\.\d+\.\d+[a-z]?$/.test(version)) {
    progVersion[name] = version.replace(/^v/, '');
  }
  uploads.push([p, key, 'application/octet-stream']);
  man.programs.push({ name, platform, role, ...(label ? { label } : {}), ...(progVersion[name] ? { version: progVersion[name] } : {}), key, size: fs.statSync(p).size, modified: built(p), sha256: sha256(p) });
}
for (const file of opt('--wasm')) {
  const p = need(file);
  const key = `play/${version}/xivsim_bg.wasm${p.endsWith('.gz') ? '.gz' : ''}`;
  uploads.push([p, key, 'application/wasm']);
  man.play = { wasm: { key, size: fs.statSync(p).size, modified: built(p), sha256: sha256(p), gzip: p.endsWith('.gz') } };
}
const run = (cmd, args) => {
  console.log('>', cmd, args.join(' '));
  if (mode === 'dry') return;
  const r = spawnSync(cmd, args, { cwd: cf, stdio: 'inherit', shell: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  if (r.status !== 0) {
    console.error('failed: nothing announced (manifest not written)');
    process.exit(1);
  }
};
// The manifest announced until now: its files are removed once the new one is announced (the bucket holds one release,
// the free plan stores 10 GB). Read before anything is sent; no manifest yet (first release) = nothing to remove.
const where = `--${mode === 'local' ? 'local' : 'remote'}`;
const keysOf = (m) => [...(m.packs || []), ...(m.programs || []), ...(m.play?.wasm ? [m.play.wasm] : [])].map((f) => f.key);
let previous;
if (mode !== 'dry') {
  const r = spawnSync('npx', ['wrangler', 'r2', 'object', 'get', `${bucket}/manifest.json`, '--pipe', where], {
    cwd: cf, shell: true, encoding: 'utf8', maxBuffer: 16 << 20, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  try {
    previous = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
  } catch {
    console.log('no manifest read from the bucket: nothing of an older release will be removed');
  }
}
checkPackVersions(man.packs, previous?.packs);
if (mode === 'remote') checkChangelog(man, previous);
const before = previous ? keysOf(previous) : [];
const manFile = path.join(cf, '.wrangler', `manifest-${version}.json`);
fs.mkdirSync(path.dirname(manFile), { recursive: true });
fs.writeFileSync(manFile, JSON.stringify(man, null, 2));
for (const [file, key] of uploads) {
  // rclone (the owner's R2 key) only for what wrangler cannot send: a smaller file goes with the wrangler login alone
  if (mode === 'remote' && fs.statSync(file).size > 310_000_000) run('rclone', ['copyto', `"${file}"`, `r2:${bucket}/${key}`, '--s3-no-check-bucket']);
  else run('npx', ['wrangler', 'r2', 'object', 'put', `${bucket}/${key}`, '--file', `"${file}"`, `--${mode === 'dry' ? 'remote' : mode}`]);
}
run('npx', ['wrangler', 'r2', 'object', 'put', `${bucket}/manifest.json`, '--file', `"${manFile}"`, '--content-type', 'application/json', where]);
// only keys of the shapes this script writes, and never one the new manifest announces
const live = new Set(keysOf(man));
for (const key of before) {
  if (live.has(key) || !/^(xpk|releases|play)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(key)) continue;
  run('npx', ['wrangler', 'r2', 'object', 'delete', `${bucket}/${key}`, where]);
}
console.log(`${mode === 'dry' ? 'DRY RUN, nothing sent. ' : ''}manifest: ${manFile}`);
