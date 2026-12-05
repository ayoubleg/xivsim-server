// Publishes a release to the PRIVATE R2 bucket and writes its manifest.json (version + SHA-256 of every file, computed
// here on the owner's machine: never in the Worker). Without --remote / --local it only prints the plan (dry run).
//
//   node scripts/upload-release.mjs --version v0.1.0 \
//       [--pack tea=../dist/tea.xpk]   (a relative path missing from the current folder is looked up under XIVSIM_ROOT)
//       [--program windows:sim:xivsim.exe=../target/release/xivsim.exe] \
//       [--wasm ../web/pkg/xivsim_bg.wasm.gz] [--remote | --local]
//
// Keys: xpk/<version>/<name>, releases/<version>/<name>, play/<version>/xivsim_bg.wasm.gz (versioned, never overwritten).
// Big files go through rclone (S3 multipart; remote `r2:` configured by the owner with their own R2 key, outside the
// repository); `wrangler r2 object put` takes at most 315 MB (r2/objects/upload-objects). The manifest goes last, so a
// half-finished upload is never announced. No --wasm = no simulator announced: /play/ stays "coming soon".
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { simRoot } from './roots.mjs';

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
const need = (f) => {
  // a relative path is taken from the current folder, else from XIVSIM_ROOT (dist/, target*/, web/ of the sim checkout)
  let p = path.resolve(process.cwd(), f);
  if (!fs.existsSync(p) && !path.isAbsolute(f)) {
    try {
      const q = path.resolve(simRoot(), f.replace(/^(\.\.[\\/])+/, ''));
      if (fs.existsSync(q)) p = q;
    } catch {}
  }
  if (!fs.existsSync(p)) {
    console.error(`missing: ${p}`);
    process.exit(1);
  }
  return p;
};

const uploads = []; // [file, key, contentType]
const man = { version, created: new Date().toISOString(), play: null, packs: [], programs: [] };
for (const spec of opt('--pack')) {
  const [fight, file] = spec.split('=');
  const p = need(file);
  const name = path.basename(p);
  const key = `xpk/${version}/${name}`;
  uploads.push([p, key, 'application/octet-stream']);
  man.packs.push({ name, fight, key, size: fs.statSync(p).size, sha256: sha256(p), public: /-public\.xpk$/.test(name) });
}
for (const spec of opt('--program')) {
  const [head, file] = spec.split('=');
  const [platform, role, name] = head.split(':');
  const p = need(file);
  const key = `releases/${version}/${name}`;
  uploads.push([p, key, 'application/octet-stream']);
  man.programs.push({ name, platform, role: role || 'sim', key, size: fs.statSync(p).size, sha256: sha256(p) });
}
for (const file of opt('--wasm')) {
  const p = need(file);
  const key = `play/${version}/xivsim_bg.wasm${p.endsWith('.gz') ? '.gz' : ''}`;
  uploads.push([p, key, 'application/wasm']);
  man.play = { wasm: { key, size: fs.statSync(p).size, sha256: sha256(p), gzip: p.endsWith('.gz') } };
}
const manFile = path.join(cf, '.wrangler', `manifest-${version}.json`);
fs.mkdirSync(path.dirname(manFile), { recursive: true });
fs.writeFileSync(manFile, JSON.stringify(man, null, 2));

const run = (cmd, args) => {
  console.log('>', cmd, args.join(' '));
  if (mode === 'dry') return;
  const r = spawnSync(cmd, args, { cwd: cf, stdio: 'inherit', shell: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  if (r.status !== 0) {
    console.error('failed: nothing announced (manifest not written)');
    process.exit(1);
  }
};
for (const [file, key] of uploads) {
  if (mode === 'remote') run('rclone', ['copyto', `"${file}"`, `r2:${bucket}/${key}`, '--s3-no-check-bucket']);
  else run('npx', ['wrangler', 'r2', 'object', 'put', `${bucket}/${key}`, '--file', `"${file}"`, `--${mode === 'dry' ? 'remote' : mode}`]);
}
run('npx', ['wrangler', 'r2', 'object', 'put', `${bucket}/manifest.json`, '--file', `"${manFile}"`, '--content-type', 'application/json', `--${mode === 'local' ? 'local' : 'remote'}`]);
console.log(`${mode === 'dry' ? 'DRY RUN, nothing sent. ' : ''}manifest: ${manFile}`);
