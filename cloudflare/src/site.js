// The private site behind the lock: the release manifest, /api/site, the wasm, the FF Logs relay, and (OFF by default,
// XPK_SIGNED_URLS=1) presigned R2 URLs. The game files themselves are served by src/files.js through the bucket binding.
// Nothing secret goes out: with presigning on, the R2 key pair stays in the Worker, only short-lived GET URLs leave it.
import { presign } from "./sigv4.js";
import { findEntry as find, manifest, manifestPeek, warming } from "./files.js";

export { manifest };
/** Presigned URLs (the old mode) are OFF unless XPK_SIGNED_URLS = "1"; off, no R2 secret is needed and their routes are 404. */
export const signedOn = (env) => env.XPK_SIGNED_URLS === "1";

const API_HEADERS = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" };
export const jsonPrivate = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: API_HEADERS });

// ---- release manifest (written by scripts/upload-release.mjs at upload time; never computed here; cache: src/files.js) ----

/** Does the manifest announce a simulator build (wasm)? Without one, /play/ is a "coming soon" page. */
export const playReady = (m) => !!(m && m.play && m.play.wasm && m.play.wasm.key);

const strip = ({ key, ...rest }) => rest;

/** The manifest as the client sees it: versions and SHA-256, no R2 keys. */
export function publicManifest(m) {
  if (!m) return { version: null, play: null, packs: [], programs: [] };
  return {
    version: m.version ?? null,
    play: playReady(m) ? { ...m.play, wasm: strip(m.play.wasm) } : null,
    packs: (m.packs || []).map(strip),
    programs: (m.programs || []).map(strip),
  };
}

/**
 * The build date as site/serve.py gives it: `modified` in epoch seconds. The manifest holds it as an ISO UTC string
 * (written by upload-release.mjs); an old manifest without it, or an unreadable one, gives no field (the page shows a dash).
 */
const withModified = ({ modified, ...rest }) => {
  const s = typeof modified === "string" ? Date.parse(modified) : NaN;
  return Number.isFinite(s) ? { ...rest, modified: Math.floor(s / 1000) } : rest;
};

/** `/api/site`, the shape site/serve.py answers (site/public/js/common.js reads it). */
export function siteInfo(m, signed = false) {
  const pm = publicManifest(m);
  return {
    profile: "private",
    version: pm.version,
    play: !!pm.play,
    packs: pm.packs.map((p) => ({ ...withModified(p), url: `/files/${encodeURIComponent(p.name)}`, ...(signed ? { signed: `/api/xpk-url/${encodeURIComponent(p.name)}` } : {}) })),
    programs: pm.programs.map((p) => ({ ...withModified(p), url: `/files/${encodeURIComponent(p.name)}` })),
    fflogs_server_key: false, // no FF Logs key on the server: the user's own key comes with each request
  };
}

// ---- presigned R2 URLs ----
const ttl = (env) => {
  const n = Number(env.XPK_URL_TTL_S || 1800);
  return Math.min(Math.max(Number.isFinite(n) ? n : 1800, 60), 86400);
};

export const signingReady = (env) => !!(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET);

/** A GET URL of one object of the private bucket, valid `XPK_URL_TTL_S` seconds (path-style S3 endpoint of R2). */
export async function signedUrl(env, key, query = {}) {
  const expires = ttl(env);
  const url = await presign({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    host: env.R2_S3_HOST || `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    path: `/${env.R2_BUCKET}/${key}`,
    expires,
    query,
  });
  return { url, expires_at: Math.floor(Date.now() / 1000) + expires };
}

/** `GET /api/xpk-url/<name>` (only with XPK_SIGNED_URLS=1): the presigned URL of a pack archive listed in the manifest (nothing else is signed). */
export async function xpkUrl(env, name) {
  if (!signedOn(env)) return jsonPrivate({ error: "not_found" }, 404);
  const m = manifestPeek();
  if (m === undefined) return warming(env);
  const hit = find(m, name);
  if (!hit || hit[0] !== "pack") return jsonPrivate({ error: "not_found" }, 404);
  if (!signingReady(env)) return jsonPrivate({ error: "signing_disabled" }, 503);
  const { url, expires_at } = await signedUrl(env, hit[1].key);
  return jsonPrivate({ name, url, expires_at, size: hit[1].size, sha256: hit[1].sha256, version: m.version ?? null });
}

/** `GET /files/<name>` in signed mode only: one redirect to a presigned URL, never the bytes. */
export async function fileRedirect(env, name, download) {
  const m = manifestPeek();
  if (m === undefined) return warming(env);
  const hit = find(m, name);
  if (!hit) return new Response("not found", { status: 404 });
  if (!signingReady(env)) return new Response("signing_disabled", { status: 503 });
  const q = download ? { "response-content-disposition": `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, "_")}"` } : {};
  const { url } = await signedUrl(env, hit[1].key, q);
  return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

/** The wasm of the simulator, from the private bucket (gzip), only when the manifest announces it. */
export async function wasmFile(request, env) {
  const m = manifestPeek();
  if (m === undefined) return warming(env);
  if (!playReady(m) || !env.PRIVATE) return new Response("not found", { status: 404 });
  const w = m.play.wasm;
  // The key is versioned and never overwritten, so the manifest's SHA-256 names these bytes: a client that holds them
  // (If-None-Match, after its hour of max-age) gets a 304 without any R2 operation.
  const tag = typeof w.sha256 === "string" && /^[0-9a-f]{64}$/.test(w.sha256) ? `"${w.sha256}"` : null;
  const cc = env.SITE_PROFILE === "shared" ? "private, no-store" : "private, max-age=3600";
  const vary = "Cookie, Accept-Encoding";
  if (tag && (request.headers.get("if-none-match") || "").split(",").some((t) => t.trim().replace(/^W\//, "") === tag)) {
    return new Response(null, { status: 304, headers: { "cache-control": cc, vary, etag: tag } });
  }
  const obj = await env.PRIVATE.get(w.key);
  if (!obj) return new Response("not found", { status: 404 });
  const headers = new Headers({ "content-type": "application/wasm", "cache-control": cc, vary, etag: tag ?? obj.httpEtag });
  const head = request.method === "HEAD";
  if (!w.gzip) return new Response(head ? null : obj.body, { headers });
  if (/gzip/.test(request.headers.get("accept-encoding") || "")) {
    headers.set("content-encoding", "gzip");
    headers.set("content-length", String(obj.size));
    return new Response(head ? null : obj.body, { headers, encodeBody: "manual" });
  }
  return new Response(head ? null : obj.body.pipeThrough(new DecompressionStream("gzip")), { headers });
}

// ---- FF Logs relay (the token endpoint refuses browser calls; https://www.fflogs.com/api/docs) ----
// The user's own key comes with each request (headers X-FFLogs-Client-Id / -Secret, kept in their browser). Nothing is
// stored nor logged; an access token is kept in this isolate's memory only, under a hash of the key, until it expires.
const tokens = new Map();
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function fflogsToken(env, cid, secret) {
  const h = await sha(`${cid}\0${secret}`);
  const t = tokens.get(h);
  if (t && t.exp > Date.now() + 60000) return t.token;
  const r = await fetch(env.FFLOGS_TOKEN_URL || "https://www.fflogs.com/oauth/token", {
    method: "POST",
    headers: { authorization: "Basic " + btoa(`${cid}:${secret}`), "content-type": "application/x-www-form-urlencoded", "user-agent": "xivsim-site" },
    body: "grant_type=client_credentials",
  });
  if (!r.ok) throw Object.assign(new Error("auth"), { status: r.status });
  const doc = await r.json();
  if (tokens.size > 200) tokens.clear();
  tokens.set(h, { token: doc.access_token, exp: Date.now() + Number(doc.expires_in || 3600) * 1000 });
  return doc.access_token;
}

/** `POST /api/fflogs` `{query, variables}`: 401 = key refused, 429 = out of points, 502 = FF Logs unreachable. */
export async function fflogs(request, env) {
  const raw = await request.text();
  if (raw.length > 65536) return jsonPrivate({ error: "too_large" }, 413);
  let payload;
  try {
    const doc = JSON.parse(raw);
    if (typeof doc.query !== "string") throw new Error();
    payload = { query: doc.query, variables: doc.variables || {} };
  } catch {
    return jsonPrivate({ error: "bad_request" }, 400);
  }
  const cid = request.headers.get("x-fflogs-client-id");
  const sec = request.headers.get("x-fflogs-client-secret");
  if (!cid || !sec) return jsonPrivate({ error: "no_key" }, 400);
  let token;
  try {
    token = await fflogsToken(env, cid, sec);
  } catch (e) {
    return e.status ? jsonPrivate({ error: "fflogs_auth", status: e.status }, e.status === 400 || e.status === 401 ? 401 : 502) : jsonPrivate({ error: "fflogs_unreachable" }, 502);
  }
  let r;
  try {
    r = await fetch(env.FFLOGS_API_URL || "https://www.fflogs.com/api/v2/client", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json", "user-agent": "xivsim-site" },
      body: JSON.stringify(payload),
    });
  } catch {
    return jsonPrivate({ error: "fflogs_unreachable" }, 502);
  }
  if (!r.ok) {
    if (r.status === 401) tokens.clear();
    return jsonPrivate({ error: "fflogs_http", status: r.status }, r.status === 401 || r.status === 429 ? r.status : 502);
  }
  return new Response(r.body, { status: 200, headers: API_HEADERS });
}
