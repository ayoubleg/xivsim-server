// Appearance sharing requires SKIN_SHARE = "1", SKININDEX and a signing secret.
// The private profile also needs a bucket. The public profile keeps the bytes in session SQLite.
// With incomplete configuration the /skin/ routes answer 404
// `skin_disabled`, which a client reads as "no sharing here" and shows the default characters.
//
//   POST /skin/plan         JSON { v, code, player, mode: "put"|"get", files: [{ hash, size, kind }] }
//                           -> { v, token, exp, have, upload, wait, missing, grants: { <hash>: "<exp>.<mac>" } }
//   PUT  /skin/blob/<hash>  header x-skin-grant (from the plan), body = the file       -> 201 { ok: true }
//   GET  /skin/blob/<hash>  header Authorization: Bearer <token>, optional Range       -> 200 / 206, the file
//
// Who may use it: whoever proves a LIVE session (the code of a session whose host is connected: the same capability that lets
// somebody join it). The proof is checked once, at /skin/plan; it gives a signed token (read) and one signed grant per file to
// send (write). A PUT without a grant never reaches storage. R2 checks the SHA-256 on the private
// profile, the Worker checks it on the public one. Both check the type's magic number.
//
// Private profile: a plan = 1 Worker request + 2-3 Durable Object requests (session proof, index, deletions); a PUT = 1 Worker
// request + 1 R2 write (class A) + 1 R2 read of 8 bytes (class B) + 1 index call; a GET = 1 Worker request + 1 R2 read (class B).
import { CODE_RE } from "./util.js";
import { HASH_RE, KINDS, kindMax, skinLimits } from "./skinindex.js";
import { registryStub, roomStub, stub } from "./placement.js";
import { hostedLookup, readHosted } from "./skinpacks.js";
import { hostileMagic } from "./skinledger.js";

export { KINDS, skinLimits };

// Where the deposited files live: the binding SKINS (a bucket of their own) if there is one, otherwise the EXISTING private bucket
// under the prefix `skins/` (the owner's decision: no new bucket). The keys are `skins/<sha256>`; no pack key ever starts so.
export const SKIN_PREFIX = "skins/";
const isPublic = env => env.SITE_PROFILE === "public";
const bucketOf = (env) => isPublic(env) ? null : env.SKINS || env.PRIVATE;
export const skinOn = (env) => !!(env && env.SKIN_SHARE === "1" && (isPublic(env) || bucketOf(env)) && env.SKININDEX && secretOf(env));
const secretOf = (env) => env.SKIN_SECRET || (!isPublic(env) && env.COOKIE_SECRET) || "";
const indexStub = (env) => env.sessionIndex || stub(env, env.SKININDEX, "main");
// Only bind a public cache after a live-session proof, signed grant or signed read token.
function scoped(env, code) {
  if (!isPublic(env)) return env;
  return { ...env, PRIVATE: undefined, SKINS: undefined, sessionIndex: stub(env, env.SKININDEX, "session:" + code) };
}

const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unb64 = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

async function hmacKey(env, usage) {
  return crypto.subtle.importKey("raw", enc.encode(secretOf(env)), { name: "HMAC", hash: "SHA-256" }, false, usage);
}
const sign = async (env, text) => b64(await crypto.subtle.sign("HMAC", await hmacKey(env, ["sign"]), enc.encode(text)));
async function verify(env, text, mac) {
  try {
    return await crypto.subtle.verify("HMAC", await hmacKey(env, ["verify"]), unb64(mac), enc.encode(text));
  } catch {
    return false;
  }
}

/** Token = base64url(JSON {c: code, e: exp}) + "." + mac. Read access to the session's cache for an hour. */
export async function mintToken(env, code, nowS, ttl) {
  const body = b64(enc.encode(JSON.stringify({ c: code, e: nowS + ttl })));
  return { token: `${body}.${await sign(env, `t|${body}`)}`, exp: nowS + ttl };
}
export async function readToken(env, header, nowS) {
  const m = /^Bearer ([\w-]+)\.([\w-]+)$/.exec(header || "");
  if (!m || !(await verify(env, `t|${m[1]}`, m[2]))) return null;
  try {
    const t = JSON.parse(new TextDecoder().decode(unb64(m[1])));
    return t && t.e > nowS && CODE_RE.test(t.c) ? t : null;
  } catch {
    return null;
  }
}
/** Grant to send ONE file of exactly this size and type, until `exp`. The player is signed in: a fault is charged to the player the plan was made for, never to a name the PUT claims. */
export const mintGrant = async (env, hash, size, kind, code, exp, player = "") => `${exp}.${await sign(env, `g|${hash}|${size}|${kind}|${code}|${player}|${exp}`)}`;
export async function checkGrant(env, header, hash, size, kind, code, nowS, player = "") {
  const m = /^(\d+)\.([\w-]+)$/.exec(header || "");
  return !!m && Number(m[1]) > nowS && (await verify(env, `g|${hash}|${size}|${kind}|${code}|${player}|${m[1]}`, m[2]));
}

// ---- who is sanctioned (docs/tech/skin-share.md section 11.4): salted digests, never an address in clear
const PLAYER_RE = /^[0-9a-f]{16}$/;
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
/** Same construction as `guard::Identity::derive`: SHA-256 of salt, then each part prefixed by its length (u32 LE), cut to 16 bytes. The salt is the secret the feature already needs, domain-separated. */
async function digestKey(env, tag, value) {
  const parts = [enc.encode(`identity|${secretOf(env)}`), ...[tag, value].map((s) => enc.encode(s))];
  const buf = new Uint8Array(parts.reduce((n, p, i) => n + p.length + (i ? 4 : 0), 0));
  let o = 0;
  parts.forEach((p, i) => {
    if (i) {
      new DataView(buf.buffer).setUint32(o, p.length, true);
      o += 4;
    }
    buf.set(p, o);
    o += p.length;
  });
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)).slice(0, 16));
}
/** The keys a sender is known by: the player id of the installation, and the address (SKIN_BAN_BY_ADDRESS = "0" leaves the address out). The first is the name in the journal. */
export async function identityKeys(env, player, ip) {
  const keys = [await digestKey(env, "player", player)];
  if (env.SKIN_BAN_BY_ADDRESS !== "0") keys.push(await digestKey(env, "address", ip));
  return keys;
}
// bans already told by the index, remembered in the isolate: a PUT of a banned sender is refused without a Durable Object call
const banMemory = new Map();
const localBan = (keys, nowS) => keys.reduce((u, k) => Math.max(u, (banMemory.get(k) || 0) > nowS ? banMemory.get(k) : 0), 0);
function rememberBan(keys, until) {
  if (!until) return;
  for (const k of keys) banMemory.set(k, Math.max(until, banMemory.get(k) || 0));
  if (banMemory.size > 2000) for (const [k, v] of banMemory) if (v <= Math.floor(Date.now() / 1000)) banMemory.delete(k);
}
const bannedReply = (until) => reply({ error: "banned", banned_until: until }, 403, { "retry-after": String(Math.max(1, until - Math.floor(Date.now() / 1000))) });

/**
 * The body of a PUT as the cache accepts it: exactly `size` bytes. A stream that goes past is cut AS IT ARRIVES (the error
 * stops the write to R2, nothing past the announcement is read), one that stops short is an incomplete transfer.
 * `outcome.over` / `outcome.short` tell the caller which. In the Workers runtime the result also goes through a
 * FixedLengthStream, the length R2 needs for a stream.
 */
export function boundedBody(stream, size, outcome) {
  let seen = 0;
  const bounded = stream.pipeThrough(
    new TransformStream({
      transform(chunk, ctl) {
        seen += chunk.byteLength;
        if (seen > size) {
          outcome.over = true;
          throw new Error("body longer than announced");
        }
        ctl.enqueue(chunk);
      },
      flush() {
        if (seen < size) {
          outcome.short = true;
          throw new Error("body shorter than announced");
        }
      },
    }),
  );
  if (typeof FixedLengthStream === "function") {
    const fixed = new FixedLengthStream(size);
    bounded.pipeTo(fixed.writable).catch(() => {});
    return fixed.readable;
  }
  return bounded;
}

// per-isolate counters (the free plan has no zone rate limiting; a Durable Object call per request would cost more than the request)
const hits = new Map();
function limited(key, max, nowMs) {
  let e = hits.get(key);
  if (!e || nowMs - e.t >= 60000) e = { t: nowMs, n: 0 };
  e.n += 1;
  hits.set(key, e);
  if (hits.size > 5000) for (const [k, v] of hits) if (nowMs - v.t >= 60000) hits.delete(k);
  return e.n > max;
}
/** Tests only. */
export const resetSkinLimits = () => {
  hits.clear();
  banMemory.clear();
};

const num = (v, d) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const reply = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });
const err = (status, error, extra) => reply({ error }, status, extra);
const keyOf = (hash) => `${SKIN_PREFIX}${hash}`;

async function addressHash(ip, salt) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(`${salt}|${ip}`));
  return [...new Uint8Array(d).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// session proofs are kept 60 s in the isolate: a burst of plans from one session costs the Durable Objects one proof
const proofs = new Map();
async function liveSession(env, code, ip, nowMs, deps) {
  const c = proofs.get(code);
  if (c && nowMs - c.t < 60000) return c.ok;
  const verdict = await deps.registry(env).peek(code, ip);
  let ok = false;
  if (verdict === "rate_limited") return null;
  if (verdict === "ok") ok = !(await deps.room(env, code).sessionInfo()).error;
  proofs.set(code, { t: nowMs, ok });
  if (proofs.size > 2000) for (const [k, v] of proofs) if (nowMs - v.t >= 60000) proofs.delete(k);
  return ok;
}

const SKIN_KINDS = ["glb", "png", "json", "toml"];

/** The announced type and version of an appearance (`KindTag` of the Rust side: { kind, format, schema }), or null when not said. */
export function parseTag(t) {
  if (t === undefined || t === null) return null;
  const ok = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  if (typeof t !== "object" || !ok(t.kind, 255) || !ok(t.format, 65535) || !ok(t.schema, 65535)) return undefined; // present but not a tag
  const names = ["game", "game80", "skin"];
  return { kind: t.kind, format: t.format, schema: t.schema, name: names[t.kind] ?? "unknown" };
}

/** Text of a tag for the logs and the journal ("game80 f0 s1"). */
export const tagText = (t) => (t ? `${t.name}${t.name === "unknown" ? `(${t.kind})` : ""} f${t.format} s${t.schema}` : "untyped");

/**
 * The announced type against the file types: an "appearance" (game, 8.0) holds the game's file types only, a converted skin holds
 * glb / png / json / toml only. A type this server does not know is not checked (a newer program).
 */
export function kindFits(tag, files) {
  if (!tag || tag.name === "unknown") return true;
  const skin = files.filter((f) => SKIN_KINDS.includes(f.kind)).length;
  return tag.name === "skin" ? skin === files.length : skin === 0;
}

/** Shape of a plan request; returns { files, tag, code, player, mode } or an error token. */
export function parsePlan(body, lim) {
  if (!body || body.v !== 1 || !CODE_RE.test(body.code || "") || !/^[0-9a-f]{16}$/.test(body.player || "") || (body.mode !== "put" && body.mode !== "get")) return { error: "bad_request" };
  const tag = parseTag(body.kind);
  if (tag === undefined) return { error: "bad_request" };
  // the files of a hosted pack are outside the send caps: the envelope of the request holds them too, the split is checked once
  // the hosted pack has said which files it holds (`planCaps`)
  const room = tag && (tag.name === "game" || tag.name === "game80") ? { files: lim.hostedFiles, bytes: lim.hostedBytes } : { files: 0, bytes: 0 };
  if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > lim.maxFiles + room.files) return { error: "bad_request" };
  const seen = new Set();
  const files = [];
  let total = 0;
  for (const f of body.files) {
    if (!f || !HASH_RE.test(f.hash) || !KINDS.includes(f.kind) || !Number.isInteger(f.size) || f.size < 1) return { error: "bad_request" };
    if (f.size > Math.min(kindMax(f.kind), lim.maxFile)) return { error: "too_big", code: body.code, player: body.player, mode: body.mode };
    if (seen.has(f.hash)) continue;
    seen.add(f.hash);
    total += f.size;
    files.push({ hash: f.hash, size: f.size, kind: f.kind });
  }
  if (total > lim.maxAppearance + room.bytes) return { error: "too_big", code: body.code, player: body.player, mode: body.mode };
  if (!kindFits(tag, files)) return { error: "bad_kind", code: body.code, player: body.player, mode: body.mode, tag };
  return { files, tag, total, code: body.code, player: body.player, mode: body.mode };
}

/**
 * The caps once the hosted pack has said which files it serves: what the cache would hold (the files no pack serves) stays under the
 * send caps, what the pack serves has its own download cap. null = fine, else the error token.
 */
export function planCaps(lim, files, hosted) {
  let own = 0, ownN = 0, pack = 0, packN = 0;
  for (const f of files) {
    if (hosted.has(f.hash)) {
      pack += f.size;
      packN++;
    } else {
      own += f.size;
      ownN++;
    }
  }
  return own > lim.maxAppearance || ownN > lim.maxFiles || pack > lim.hostedBytes || packN > lim.hostedFiles ? "too_big" : null;
}

/** Magic numbers of the types that have one (read on real files, docs/tech/skin-share.md section 1). Same table as `kind.rs`. */
export function magicOk(kind, h) {
  const starts = (s) => s.length <= h.length && [...s].every((c, i) => h[i] === c.charCodeAt(0));
  switch (kind) {
    case "sklb":
      return starts("blks");
    case "pap":
      return starts("pap ");
    case "eid":
      return h.length >= 4 && h[0] === 0x64 && h[1] === 0x69 && h[2] === 0x65 && h[3] === 0;
    case "stm":
      return starts("MS");
    case "mdl":
      return h.length >= 4 && h[1] === 0 && h[2] === 0 && h[3] === 1 && h[0] >= 3 && h[0] <= 9;
    case "mtrl":
      return h.length >= 4 && h[0] === 0 && h[1] === 0 && h[3] === 1 && h[2] >= 1 && h[2] <= 3;
    // converted skins (skinprofile.rs): glTF version 2, the PNG signature, a JSON object
    case "glb":
      return starts("glTF") && h.length >= 8 && h[4] === 2 && h[5] === 0 && h[6] === 0 && h[7] === 0;
    case "png":
      return h.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => h[i] === b);
    case "json": {
      const first = [...h].find((b) => ![0x20, 0x09, 0x0a, 0x0d].includes(b));
      return first === 0x7b;
    }
    default:
      return true;
  }
}

const DEPS = { registry: registryStub, room: roomStub, index: indexStub, hosted: hostedLookup };

/** Handles /skin/*. `deps` is for tests. */
export async function skinRoute(request, env, url, ip, deps = DEPS) {
  if (!skinOn(env)) return err(404, "skin_disabled");
  const lim = skinLimits(env);
  const nowMs = Date.now();
  const nowS = Math.floor(nowMs / 1000);
  const path = url.pathname;
  if (path === "/skin/plan") {
    if (request.method !== "POST") return err(405, "method");
    if (limited(`plan:${ip}`, num(env.RATE_SKIN_PLAN_PER_MIN, 30), nowMs)) return err(429, "rate_limited", { "retry-after": "60" });
    if (Number(request.headers.get("content-length") || 0) > 65536) return err(413, "too_large");
    let body;
    try {
      const raw = await request.text();
      if (raw.length > 65536) return err(413, "too_large");
      body = JSON.parse(raw);
    } catch {
      return err(400, "bad_request");
    }
    const p = parsePlan(body, lim);
    if (p.error && p.error !== "too_big" && p.error !== "bad_kind") return err(400, p.error);
    const live = await liveSession(env, p.code, ip, nowMs, deps);
    if (live === null) return err(429, "rate_limited", { "retry-after": "60" });
    if (!live) return err(403, "no_session");
    env = scoped(env, p.code);
    // the announced type and version are accepted and journaled (the log of the Worker, never an address or a name)
    console.log(`skin plan ${p.mode} type=${tagText(p.tag)}${p.error ? ` refused=${p.error}` : ""}`);
    if (p.error === "bad_kind") {
      // an "appearance" that holds a converted skin's files, or the reverse: not conformant (the same sanction as any other manifest that is not a character's)
      if (p.mode === "put") {
        const keys = await identityKeys(env, p.player, ip);
        const r = await deps.index(env).sanction({ keys, player: p.player, reason: "NotCharacterPath", detail: `announced ${tagText(p.tag)} does not fit its file types` }, nowS).catch(() => null);
        if (r) {
          await purge(env, deps, r.toDelete);
          rememberBan(keys, r.sanction.bannedUntil);
          if (r.sanction.bannedUntil) return bannedReply(r.sanction.bannedUntil);
        }
      }
      return err(400, "bad_kind");
    }
    if (p.error) {
      // a size announced over the limits: refused (413) and, for somebody who wants to SEND, counted against them (a live session was proven)
      if (p.mode === "put") {
        const keys = await identityKeys(env, p.player, ip);
        const r = await deps.index(env).sanction({ keys, player: p.player, reason: "TooBigAnnounced", detail: "announced size over the limit" }, nowS).catch(() => null);
        if (r) {
          await purge(env, deps, r.toDelete);
          rememberBan(keys, r.sanction.bannedUntil);
          if (r.sanction.bannedUntil) return bannedReply(r.sanction.bannedUntil);
        }
      }
      return err(413, "too_big");
    }
    const keys = p.mode === "put" ? await identityKeys(env, p.player, ip) : null;
    if (keys && localBan(keys, nowS)) return bannedReply(localBan(keys, nowS));
    // a file that a hosted pack holds is always "have": nobody sends it, nothing is reserved, nothing counts against the cache
    const hosted = isPublic(env) ? new Map() : await deps.hosted(env, p.files.map((f) => f.hash), nowMs);
    if (planCaps(lim, p.files, hosted)) return err(413, "too_big");
    const rest = p.files.filter((f) => !hosted.has(f.hash));
    const r = rest.length ? await deps.index(env).plan({ mode: p.mode, files: rest, player: p.player, code: p.code, ip: await addressHash(ip, p.code), who: keys }, nowS) : { have: [], upload: [], wait: [], missing: [], toDelete: [] };
    if (!r.error) r.have = [...hosted.keys(), ...r.have];
    if (r.error === "banned") {
      rememberBan(keys, r.until);
      return bannedReply(r.until);
    }
    if (r.error) return err(r.error === "quota_full" ? 507 : 429, r.error, r.error === "quota_full" ? { "retry-after": "300" } : {});
    await purge(env, deps, r.toDelete);
    const { token, exp } = await mintToken(env, p.code, nowS, lim.tokenTtl);
    const grants = {};
    const gexp = nowS + lim.pendingTtl;
    for (const h of r.upload) {
      const f = p.files.find((x) => x.hash === h);
      grants[h] = await mintGrant(env, h, f.size, f.kind, p.code, gexp, p.player);
    }
    return reply({ v: 1, token, exp, have: r.have, upload: r.upload, wait: r.wait, missing: r.missing, grants });
  }
  const m = path.match(/^\/skin\/blob\/([0-9a-f]{64})$/);
  if (!m) return err(404, "not_found");
  const hash = m[1];
  if (request.method === "PUT") return putBlob(request, env, ip, hash, lim, nowMs, nowS, deps);
  if (request.method === "GET") return getBlob(request, env, ip, hash, nowMs, nowS, deps);
  return err(405, "method");
}

/** Deletes evicted / refused objects from R2, then tells the index. */
async function purge(env, deps, list) {
  if (!list || !list.length) return;
  try {
    if (!isPublic(env)) await bucketOf(env).delete(list.map(keyOf));
    await deps.index(env).purged(list);
  } catch {
    /* the index keeps the tombstones: the next call retries */
  }
}

async function putBlob(request, env, ip, hash, lim, nowMs, nowS, deps) {
  if (limited(`put:${ip}`, num(env.RATE_SKIN_BLOB_PER_MIN, 600), nowMs)) return err(429, "rate_limited", { "retry-after": "60" });
  const size = Number(request.headers.get("content-length") || 0);
  if (!Number.isInteger(size) || size < 1 || size > lim.maxFile) return err(size > lim.maxFile ? 413 : 411, size > lim.maxFile ? "too_large" : "length_required");
  const grant = request.headers.get("x-skin-grant") || "";
  const code = request.headers.get("x-skin-session") || "";
  const kind = request.headers.get("x-skin-kind") || "";
  const player = request.headers.get("x-skin-player") || "";
  if (!CODE_RE.test(code) || !KINDS.includes(kind) || !PLAYER_RE.test(player)) return err(400, "bad_request");
  if (!(await checkGrant(env, grant, hash, size, kind, code, nowS, player))) return err(403, "no_grant");
  env = scoped(env, code);
  const keys = await identityKeys(env, player, ip);
  const until = localBan(keys, nowS);
  if (until) return bannedReply(until);
  if (!request.body) return err(400, "bad_request");
  // a violation: the skin is shot (reservations and objects of the sender leave), the flag is journaled, a ban may follow
  const punish = async (reason, detail, status, error) => {
    const r = await deps.index(env).sanction({ keys, player, reason, detail, hash }, nowS).catch(() => null);
    if (r) {
      await purge(env, deps, r.toDelete);
      rememberBan(keys, r.sanction.bannedUntil);
    } else if (!isPublic(env)) await bucketOf(env).delete(keyOf(hash)).catch(() => {});
    return reply({ error, ...(r && r.sanction.bannedUntil ? { banned_until: r.sanction.bannedUntil } : {}) }, status);
  };
  const outcome = { over: false, short: false };
  let local;
  try {
    const body = boundedBody(request.body, size, outcome);
    if (isPublic(env)) {
      local = await new Response(body).arrayBuffer();
      if (hex(new Uint8Array(await crypto.subtle.digest("SHA-256", local))) !== hash) throw Error("checksum mismatch");
    } else {
      await bucketOf(env).put(keyOf(hash), body, { sha256: hash });
    }
  } catch (e) {
    if (outcome.over) return punish("LargerThanAnnounced", `body longer than the ${size} bytes announced`, 400, "larger_than_announced");
    if (outcome.short) return err(408, "incomplete"); // a cut link: nothing counted, the reservation stays the sender's for the retry
    if (/digest|checksum|sha/i.test(String(e && e.message))) return punish("HashMismatch", "bytes do not hash to the announced hash", 422, "hash_mismatch");
    await deps.index(env).abort(hash, nowS).then((r) => purge(env, deps, r.toDelete)).catch(() => {});
    return err(502, "storage"); // the storage failed, not the sender: nothing counted
  }
  const head = local ? new Response(local.slice(0, 8)) : await bucketOf(env).get(keyOf(hash), { range: { offset: 0, length: 8 } });
  const bytes = head ? new Uint8Array(await head.arrayBuffer()) : new Uint8Array(0);
  const hostile = hostileMagic(bytes);
  if (hostile) return punish(hostile, `${kind}: the bytes start like ${hostile === "Executable" ? "a program" : "an archive"}`, 415, "bad_type");
  if (!magicOk(kind, bytes)) return punish("BadMagic", `${kind}: wrong start of file`, 415, "bad_type");
  const c = await deps.index(env).commit(hash, size, nowS, keys, local);
  if (!c.ok) {
    if (c.reason === "no_reservation") await deps.index(env).orphan(hash, nowS).then((r) => purge(env, deps, r.toDelete)).catch(() => {}); // the reservation was shot meanwhile: its object goes
    else await deps.index(env).abort(hash, nowS).then((r) => purge(env, deps, r.toDelete)).catch(() => {});
    if (c.reason === "banned") {
      rememberBan(keys, c.until);
      return bannedReply(c.until);
    }
    return err(409, c.reason);
  }
  return reply({ ok: true }, 201);
}

/** GET /skin/journal (the caller, index.js, has already checked the site login): the flags of the register, newest first. */
export async function skinJournal(request, env, url, deps = DEPS) {
  if (!skinOn(env)) return err(404, "skin_disabled");
  if (request.method !== "GET") return err(405, "method");
  return reply({ v: 1, journal: await deps.index(env).journal(Number(url.searchParams.get("limit") || 100)) });
}

async function getBlob(request, env, ip, hash, nowMs, nowS, deps) {
  if (limited(`get:${ip}`, num(env.RATE_SKIN_BLOB_PER_MIN, 600), nowMs)) return err(429, "rate_limited", { "retry-after": "60" });
  const token = await readToken(env, request.headers.get("authorization"), nowS);
  if (!token) return err(401, "no_token");
  env = scoped(env, token.c);
  // a file of a hosted pack comes out of the pack archive (whole, as stored: the Range of the client does not apply)
  const hosted = !isPublic(env) && (await deps.hosted(env, [hash], nowMs)).get(hash);
  if (hosted) return (await readHosted(env, hosted)) || err(404, "gone");
  let range;
  const rm = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") || "");
  if (rm) range = rm[2] === "" ? { offset: Number(rm[1]) } : { offset: Number(rm[1]), length: Number(rm[2]) - Number(rm[1]) + 1 };
  if (range && (!Number.isSafeInteger(range.offset) || (range.length !== undefined && (!Number.isSafeInteger(range.length) || range.length <= 0)))) return err(416, "bad_range");
  const obj = isPublic(env) ? await deps.index(env).readFile(hash, range) : await bucketOf(env).get(keyOf(hash), range ? { range } : undefined);
  if (!obj) {
    if (!isPublic(env)) await deps.index(env).forget(hash).catch(() => {});
    return err(404, "gone");
  }
  const total = obj.size;
  const headers = { "content-type": "application/octet-stream", "x-content-type-options": "nosniff", "content-disposition": "attachment", "cache-control": "private, max-age=31536000, immutable", etag: `"${hash}"`, "accept-ranges": "bytes" };
  if (range) {
    const start = range.offset;
    if (start >= total) return new Response(null, { status: 416, headers: { "content-range": `bytes */${total}` } });
    const end = Math.min(total - 1, range.length !== undefined ? start + range.length - 1 : total - 1);
    return new Response(obj.body, { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end}/${total}`, "content-length": String(end - start + 1) } });
  }
  return new Response(obj.body, { status: 200, headers: { ...headers, "content-length": String(total) } });
}
