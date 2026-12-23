// Game files read from the private R2 bucket THROUGH the Worker (binding, never the S3 API), under a hard budget:
//   - every Worker request makes AT MOST ONE R2 operation (class B: one `get`, with or without a range). No `head`, no
//     `list`, and no class A operation at all (nothing here, nor anywhere in src/, writes, lists or deletes in R2);
//   - `manifest.json` is read at most once per isolate per MANIFEST_TTL_MS, and only by a request that makes no other R2
//     operation (/api/site, /manifest.json, /play/ pages). /files and the wasm use the cached copy, however old (their
//     keys are versioned, never overwritten); with none cached, the request spends its single operation loading it and
//     answers 503 `warming` (Retry-After 1), the next one is served. The Cache API is a no-op on workers.dev, so the
//     cache is the isolate's memory.
//   - browser cache of /files: ETag = SHA-256 of the manifest, 304 / If-Range answered without R2 (see serveFile; docs/tech/site.md).
// The free Worker plan stops at 100 000 requests a day, so R2 sees at most 100 000 x 31 = 3.1 M class B a month
// (free: 10 M) and 0 class A (free: 1 M). Details: docs/tech/cloudflare.md section 3.

// A release can pin its manifest at bundle time (wrangler --define), so a rollout
// switches glue, wasm and pack keys together. Local dev and older deploys use the root.
const MANIFEST_KEY = typeof XIVSIM_RELEASE_TAG === "string" ? `releases/${XIVSIM_RELEASE_TAG}/manifest.json` : "manifest.json";
const MANIFEST_TTL_MS = 600000;
let cached = null; // { at, doc } (doc null = no manifest in the bucket)
let inflight = null;

/** Tests only. */
export const resetManifestCache = () => {
  cached = null;
  inflight = null;
};

async function load(env, now) {
  let doc = cached ? cached.doc : null; // a failed refresh keeps the old copy
  if (env.PRIVATE) {
    try {
      const obj = await env.PRIVATE.get(MANIFEST_KEY); // the one R2 operation of this request
      doc = obj ? await obj.json() : null;
    } catch {
      /* keep doc */
    }
  }
  cached = { at: now, doc };
  return doc;
}

/** `manifest.json` of the private bucket, or null. Refreshes (one R2 read) when older than the TTL: call it only from a request that makes no other R2 operation. */
export async function manifest(env, now = Date.now()) {
  if (cached && now - cached.at < MANIFEST_TTL_MS) return cached.doc;
  inflight ??= load(env, now).finally(() => (inflight = null));
  return inflight;
}

/** The cached manifest whatever its age, or undefined when none was ever loaded (no R2 operation). */
export const manifestPeek = () => (cached ? cached.doc : undefined);

/** Cold isolate on a request that must not refresh: load it (the request's only R2 operation) and ask the client to retry. */
export async function warming(env) {
  await manifest(env);
  return new Response(JSON.stringify({ error: "warming" }), { status: 503, headers: { "content-type": "application/json", "retry-after": "1", "cache-control": "no-store" } });
}

export const findEntry = (m, name) => [...((m && m.packs) || []).map((e) => ["pack", e]), ...((m && m.programs) || []).map((e) => ["program", e])].find(([, e]) => e.name === name) || null;

// ---- per-address limit, in the isolate's memory (a Durable Object call per range would double the request count) ----
const hits = new Map(); // ip -> { n, reset }
export function fileLimited(ip, max, now = Date.now()) {
  if (hits.size > 2000) for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  let h = hits.get(ip);
  if (!h || h.reset <= now) hits.set(ip, (h = { n: 0, reset: now + 60000 }));
  return ++h.n > max;
}

/** Does an If-None-Match header list the (strong) tag, or `*`? Weak prefixes are ignored (weak comparison, as for 304). */
const matches = (header, tag) => !!header && header.split(",").some((t) => t.trim().replace(/^W\//, "") === tag || t.trim() === "*");

const num = (v, d) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

/** One `Range` header against a known size: {start,end} (inclusive), "none" (no/unsupported header = whole object) or "bad". */
export function parseRange(header, size) {
  if (!header) return "none";
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return /^bytes=/.test(header) ? "bad" : "none"; // multi-range or garbage with bytes= : 416
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return "bad";
    return { start: Math.max(size - n, 0), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || end < start) return "bad";
  return { start, end };
}

/**
 * `GET|HEAD /files/<name>[?dl=1]` from the bucket binding. HEAD answers from the manifest (no R2 operation).
 * Ranges: capped to FILES_MAX_RANGE_B (default 8 MiB; the 206 says what was sent), and, when FILES_MIN_RANGE_B > 0,
 * extended up to that size (a 206 whose Content-Range is the extended one: the client must read Content-Range).
 */
export async function serveFile(request, env, name, download) {
  const m = manifestPeek();
  if (m === undefined) return warming(env);
  const hit = findEntry(m, name);
  if (!hit || !env.PRIVATE) return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
  const { key, size, sha256 } = hit[1];
  // Browser cache only (this code runs AFTER the lock; the Cache API is a no-op on workers.dev, so nothing is stored at the edge).
  // The manifest's SHA-256 names the bytes (keys are versioned, never overwritten) = a strong ETag, with no R2 read:
  //   - `?v=<that sha256>` (a client that knows it from /api/site): the URL names the bytes -> `private, max-age=1y, immutable`;
  //   - otherwise `private, no-cache`: the browser keeps what it read but revalidates (If-None-Match -> 304, no R2 operation).
  // No valid SHA-256 in the manifest: the old `private, no-store`, no ETag before the read.
  const tag = typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256) ? `"${sha256}"` : null;
  const pinned = tag && new URL(request.url).searchParams.get("v") === sha256;
  const cc = !tag ? "private, no-store" : pinned ? "private, max-age=31536000, immutable" : "private, no-cache";
  const base = { "content-type": "application/octet-stream", "accept-ranges": "bytes", "cache-control": cc, "x-content-type-options": "nosniff", ...(tag ? { etag: tag } : {}) };
  if (download) base["content-disposition"] = `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, "_")}"`;
  if (tag && matches(request.headers.get("if-none-match"), tag)) return new Response(null, { status: 304, headers: base }); // whatever the Range: the client holds these bytes
  if (request.method === "HEAD") return new Response(null, { status: 200, headers: { ...base, "content-length": String(size) } });
  // If-Range: the range only applies if the validator is still the current one, else the whole (new) file
  const ifRange = request.headers.get("if-range");
  const r = ifRange && (!tag || ifRange.trim() !== tag) ? "none" : parseRange(request.headers.get("range"), size);
  if (r === "bad") return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${size}` } });
  let range;
  if (r !== "none") {
    const max = Math.max(1, num(env.FILES_MAX_RANGE_B, 8388608));
    const min = Math.max(0, num(env.FILES_MIN_RANGE_B, 0));
    let { start, end } = r;
    end = Math.min(end, start + max - 1);
    if (min > 0 && end - start + 1 < min) end = Math.min(start + min - 1, size - 1);
    range = { start, end };
  }
  let obj;
  try {
    obj = await env.PRIVATE.get(key, range ? { range: { offset: range.start, length: range.end - range.start + 1 } } : undefined); // THE one operation
  } catch {
    return new Response("range not satisfiable", { status: 416, headers: { ...base, "content-range": `bytes */${size}` } });
  }
  if (!obj) return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
  const headers = { ...base, etag: tag ?? obj.httpEtag };
  if (!range) return new Response(obj.body, { status: 200, headers: { ...headers, "content-length": String(size) } });
  return new Response(obj.body, { status: 206, headers: { ...headers, "content-range": `bytes ${range.start}-${range.end}/${size}`, "content-length": String(range.end - range.start + 1) } });
}
