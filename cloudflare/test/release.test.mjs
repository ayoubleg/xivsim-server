// Release tooling: the TOML reader and --from-site plan (scripts/release-plan.mjs), the manifest written by
// scripts/upload-release.mjs (dry run: nothing is sent), and the dates/labels /api/site gives to the download page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseProgramSpec, parseSiteToml, planFromSite } from '../scripts/release-plan.mjs';
import { siteInfo } from '../src/site.js';

const cf = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const ok = (c, n, extra = '') => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${c ? '' : '  ' + extra}`); };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- reader
const t = parseSiteToml('# c\nprofile = "private" # trailing\nn = 3\n[[pack]]\nfight = "tea"\nfile = "a#b\\\\c.xpk"\n[[download]]\nlabel = "x \\"y\\""\nflag = true\n');
ok(t.top.profile === 'private' && t.top.n === 3, 'toml: top-level keys, comment after a value');
ok(t.tables.pack[0].file === 'a#b\\c.xpk', 'toml: # inside a string is kept, \\\\ unescaped');
ok(t.tables.download[0].label === 'x "y"' && t.tables.download[0].flag === true, 'toml: escaped quote, boolean');
for (const bad of ['[table]\na = 1', 'a = [1, 2]', 'a = """x"""', "a = 'x'", 'a = { b = 1 }']) {
  let threw = false;
  try { parseSiteToml(bad); } catch { threw = true; }
  ok(threw, `toml: unsupported syntax throws (${JSON.stringify(bad)})`);
}

// --- the real site files
const siteDir = path.resolve(cf, '..', 'site');
for (const f of ['site.toml', 'site.public.toml']) {
  const p = path.join(siteDir, f);
  if (!fs.existsSync(p)) { console.log(`SKIP  ${f} not found`); continue; }
  const doc = parseSiteToml(fs.readFileSync(p, 'utf8'));
  ok(doc.tables.download.length >= 10 && doc.tables.pack.length >= 2 && doc.tables.download.every((d) => d.platform && d.label && d.file), `${f}: every download has platform, label and file`);
  const all = planFromSite(fs.readFileSync(p, 'utf8'), () => true);
  const mac = all.programs.map(parseProgramSpec).filter((x) => x.platform === 'macos');
  ok(new Set(mac.map((x) => x.label)).size === mac.length && mac.some((x) => /Apple Silicon/.test(x.label)) && mac.some((x) => /Intel/.test(x.label)), `${f}: macOS entries get distinct labels (Apple Silicon / Intel)`, JSON.stringify(mac.map((x) => x.label)));
  ok(new Set(all.programs.map((s) => parseProgramSpec(s).name)).size === all.programs.length, `${f}: served names are unique`);
}

// --- plan: skipping, profile, order
const toml = '[[pack]]\nfight = "tea"\nfile = "dist/tea.xpk"\npublic_file = "dist/tea-public.xpk"\n[[download]]\nplatform = "windows"\nlabel = "Win"\nname = "a.exe"\nfile = "dist/a.exe"\n[[download]]\nplatform = "macos"\nrole = "extract"\nlabel = "Mac (Intel), GUI"\nname = "b"\nfile = "dist/b"\n';
const have = new Set(['dist/tea.xpk', 'dist/tea-public.xpk', 'dist/b']);
const plan = planFromSite(toml, (f) => have.has(f));
ok(eq(plan.packs, ['tea=dist/tea.xpk', 'tea=dist/tea-public.xpk']), 'plan: both archives of a private site', JSON.stringify(plan.packs));
ok(eq(plan.programs, ['macos:extract:b:Mac (Intel), GUI=dist/b']), 'plan: the missing a.exe is skipped', JSON.stringify(plan.programs));
ok(plan.skipped.length === 1 && /a\.exe.*skipped/.test(plan.skipped[0]), 'plan: a message names the skipped entry', plan.skipped.join('|'));
ok(eq(planFromSite('profile = "public"\n' + toml, (f) => have.has(f)).packs, ['tea=dist/tea-public.xpk']), 'plan: public profile = public archive only');
ok(eq(parseProgramSpec('windows:sim:x.exe=../t/x.exe'), { platform: 'windows', role: 'sim', name: 'x.exe', label: undefined, file: '../t/x.exe' }), 'spec: old --program form without label still reads');
ok(parseProgramSpec('linux:sim:x:Linux: GUI=f').label === 'Linux: GUI', 'spec: a label may contain ":"');

// --- upload-release.mjs dry run: dates, labels, explicit wins
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xivsim-rel-'));
try {
  const f = (n, body, when) => { const p = path.join(tmp, n); fs.writeFileSync(p, body); fs.utimesSync(p, when, when); return p.replace(/\\/g, '/'); };
  const when = new Date('2026-02-03T04:05:06Z');
  const a = f('a.exe', 'AAAA', when), b = f('b', 'BB', when), c = f('c', 'CCC', when), w = f('w.wasm.gz', 'W', when);
  const siteToml = f('site.toml', `[[download]]\nplatform = "windows"\nlabel = "Win"\nname = "a.exe"\nfile = "${a}"\n[[download]]\nplatform = "macos"\nlabel = "macOS (Intel)"\nname = "b"\nfile = "${b}"\n[[download]]\nplatform = "linux"\nlabel = "Gone"\nname = "gone"\nfile = "${tmp.replace(/\\/g, '/')}/gone"\n`, when);
  const r = spawnSync(process.execPath, ['scripts/upload-release.mjs', '--version', 'ttest', '--from-site', siteToml, '--program', `windows:sim:a.exe:Explicit=${c}`, '--wasm', w], { cwd: cf, encoding: 'utf8' });
  ok(r.status === 0 && /gone does not exist, skipped/.test(r.stdout), 'upload-release: dry run ok, missing entry skipped with a message', r.stdout + r.stderr);
  const man = JSON.parse(fs.readFileSync(path.join(cf, '.wrangler', 'manifest-ttest.json'), 'utf8'));
  const win = man.programs.find((p) => p.name === 'a.exe');
  ok(man.programs.length === 2 && win.label === 'Explicit' && win.size === 3, 'upload-release: an explicit --program wins over --from-site', JSON.stringify(man.programs));
  ok(man.programs.find((p) => p.name === 'b').label === 'macOS (Intel)', 'upload-release: the label is written in the manifest');
  ok(man.programs.every((p) => p.modified === '2026-02-03T04:05:06.000Z') && man.play.wasm.modified === '2026-02-03T04:05:06.000Z', 'upload-release: modified = file mtime, ISO UTC');
  const info = siteInfo(man);
  ok(info.programs.every((p) => p.modified === Date.parse('2026-02-03T04:05:06Z') / 1000), '/api/site: modified in epoch seconds (the field of serve.py)');
  fs.rmSync(path.join(cf, '.wrangler', 'manifest-ttest.json'), { force: true });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// --- an old manifest (no date, no label): no invented value
const old = siteInfo({ version: 'v0', packs: [{ name: 'tea.xpk', size: 1, sha256: 'a', key: 'k' }], programs: [{ name: 'x.exe', platform: 'windows', size: 1, key: 'k2', modified: 'not a date' }] });
ok(!('modified' in old.packs[0]) && !('modified' in old.programs[0]) && !('label' in old.programs[0]), '/api/site: old manifest or unreadable date -> no modified field (the page shows a dash)', JSON.stringify(old));

console.log(failed ? 'release: FAILED' : 'release: ok');
process.exit(failed ? 1 : 0);
