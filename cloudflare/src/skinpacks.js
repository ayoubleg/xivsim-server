// Files of the HOSTED packs served to the skin share (docs/tech/skin-share.md section 4). Packs sit in the private bucket as
// monolithic `.xpk` archives. For each pack the build tool (`xivsim-cli pack skin-index`) writes an index
// { v, pack, version, archive, files: { <sha256 hex>: { offset, stored, size, method } } }, uploaded next to the archive and named in the
// site manifest by the field `skin_index` (the R2 key of that file). The Worker keeps each index in the isolate's memory for
// INDEX_TTL_MS (one class B read per pack per TTL), looks a hash up there, and reads the file out of the archive with ONE ranged read of
// `stored` bytes at `offset`. It never decompresses and never hashes: the bytes leave as stored (`x-skin-codec`: stored | zstd) and
// the receiving client decompresses, then verifies the SHA-256. Replacing a pack = a new archive key and a new index; the manifest points
// at the new one and the old index leaves the memory at the next refresh, so no entry of the old version survives.
import { manifest } from "./files.js";

const INDEX_TTL_MS = 600000;
const HASH_RE = /^[0-9a-f]{64}$/;
const cache = new Map(); // key of the index -> { at, pack: archive key, files }

/** Tests only. */
export const resetPackIndexes = () => cache.clear();

/** Is this a well formed location? (an index is trusted data of ours, but a truncated upload must not crash a request) */
// The decoded size is bounded too (a bomb is announced by an absurd `size`: the client allocates and decodes at most the cap, never
// the announced size, but a location that promises more than a file may weigh is not served at all), and a stored entry is as long as it says.
const MAX_FILE = 8 << 20;
function goodLoc(l) {
  return !!l && Number.isSafeInteger(l.offset) && Number.isSafeInteger(l.stored) && Number.isSafeInteger(l.size) && l.offset >= 0 && l.stored > 0 && l.size > 0 && l.stored <= MAX_FILE && l.size <= MAX_FILE && (l.method === 93 || (l.method === 0 && l.size === l.stored));
}

/** { archive key -> index key } of the packs that publish an index, from the site manifest. */
export function hostedPacks(doc) {
  return ((doc && doc.packs) || []).filter((e) => e && typeof e.key === "string" && typeof e.skin_index === "string").map((e) => ({ key: e.key, index: e.skin_index }));
}

async function loadIndex(env, p, nowMs) {
  const c = cache.get(p.index);
  if (c && c.pack === p.key && nowMs - c.at < INDEX_TTL_MS) return c;
  let files = c && c.pack === p.key ? c.files : null; // a failed refresh keeps the old copy, but never one of another archive
  try {
    const obj = await env.PRIVATE.get(p.index);
    const doc = obj ? await obj.json() : null;
    files = doc && doc.v === 1 && doc.files && typeof doc.files === "object" ? doc.files : null;
  } catch {
    /* keep */
  }
  const e = { at: nowMs, pack: p.key, files };
  cache.set(p.index, e);
  return e;
}

/** For each hash that a hosted pack holds: Map hash -> { key, offset, stored, size, method }. No R2 read when the indexes are warm. */
export async function hostedLookup(env, hashes, nowMs = Date.now()) {
  const found = new Map();
  if (!env.PRIVATE) return found;
  const wanted = hashes.filter((h) => HASH_RE.test(h));
  if (!wanted.length) return found;
  const doc = await manifest(env, nowMs);
  const live = new Set();
  for (const p of hostedPacks(doc)) {
    live.add(p.index);
    const e = await loadIndex(env, p, nowMs);
    if (!e.files) continue;
    for (const h of wanted) {
      const l = e.files[h];
      if (!found.has(h) && goodLoc(l)) found.set(h, { key: p.key, offset: l.offset, stored: l.stored, size: l.size, method: l.method });
    }
  }
  for (const k of [...cache.keys()]) if (!live.has(k)) cache.delete(k); // an index the manifest no longer names is gone
  return found;
}

/** The stored bytes of a hosted file: one ranged read of the archive. null when the archive is gone. */
export async function readHosted(env, loc) {
  const obj = await env.PRIVATE.get(loc.key, { range: { offset: loc.offset, length: loc.stored } });
  if (!obj) return null;
  return new Response(obj.body, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "x-content-type-options": "nosniff",
      "content-disposition": "attachment",
      "cache-control": "private, no-store",
      "content-length": String(loc.stored),
      "x-skin-codec": loc.method === 0 ? "stored" : "zstd",
      "x-skin-size": String(loc.size),
    },
  });
}
