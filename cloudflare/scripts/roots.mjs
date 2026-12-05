// Where the sources are. XIVSIM_ROOT: checkout of the xivsim repository (web/, packs/, dist/, target*/).
// XIVSIM_SITE_ROOT: checkout of xivsim-site (public/, data/). Read from the environment, then from a `.env` (same format as
// tools/env.py of the sim) in the folder above cloudflare/. Unset: the monorepo layout (cloudflare/ and site/ inside the
// sim checkout), so nothing has to be set there.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const cf = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const above = path.resolve(cf, '..');
const isMono = fs.existsSync(path.join(above, 'packs')) && fs.existsSync(path.join(above, 'crates'));

function dotenv(file) {
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && v[0] === v[v.length - 1] && '"\''.includes(v[0])) v = v.slice(1, -1);
    if (v) out[m[1]] = v;
  }
  return out;
}

const file = dotenv(path.join(above, '.env'));
const get = (k) => process.env[k] || file[k] || '';

/** Checkout of the xivsim repository. */
export function simRoot() {
  const v = get('XIVSIM_ROOT');
  if (v) return path.resolve(v);
  if (isMono) return above;
  throw new Error('XIVSIM_ROOT is not set (checkout of the xivsim repository). Copy .env.example to .env and fill it in.');
}

/** Folder holding public/ and data/ of the site (site/ in the monorepo, a checkout of xivsim-site otherwise). */
export function siteRoot() {
  const v = get('XIVSIM_SITE_ROOT');
  if (v) return path.resolve(v);
  if (isMono) return path.join(above, 'site');
  throw new Error('XIVSIM_SITE_ROOT is not set (checkout of the xivsim-site repository). Copy .env.example to .env and fill it in.');
}
