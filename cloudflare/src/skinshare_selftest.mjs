// Self-test of the appearance cache, WITHOUT wrangler, a port or a network: the index on node:sqlite (real SQL), a fake R2 that checks
// SHA-256 like the real one, fake session objects. Run:  node cloudflare/src/skinshare_selftest.mjs   (Node 22.5+)
// Also run by `npm test`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { SkinIndexCore, skinLimits } from "./skinindex.js";
import { hostedLookup, resetPackIndexes } from "./skinpacks.js";
import { resetManifestCache } from "./files.js";
import { checkGrant, magicOk, mintGrant, parsePlan, resetSkinLimits, skinJournal, skinRoute } from "./skinshare.js";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const CODE = "K7M2QX4P";
const NOHOST = "K7M2QX4Q"; // a code the registry knows whose host left
let tests = 0;
const test = async (name, fn) => {
  await fn();
  tests += 1;
  console.log("ok  ", name);
};

function newCore(over = {}) {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(q, ...b) {
      const st = db.prepare(q);
      const rows = /^\s*select/i.test(q) ? st.all(...b) : (st.run(...b), []);
      return { toArray: () => rows };
    },
  };
  const tx = (fn) => {
    db.exec("BEGIN");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  return new SkinIndexCore(sql, tx, { ...skinLimits({}), ...over });
}

const file = (n, size, kind = "tex") => ({ hash: sha(`file-${n}`), size, kind });
const put = (core, files, player = "aaaaaaaaaaaaaaaa", now = 1000, extra = {}) => core.plan({ mode: "put", files, player, ip: "ip1", code: CODE, ...extra }, now);

await test("demand is limited to a missing hash, another player, the same room and an unexpired request", () => {
  const c = newCore({ ...skinLimits({ SKIN_REQUIRE_DEMAND: "1" }), pendingTtl: 10 });
  const f = [file(1, 100), file(2, 200)];
  const get = (player, now) => c.plan({ mode: "get", files: [f[0]], player, ip: "ip2", code: CODE }, now);
  assert.deepEqual(put(c, f).upload, []);
  get("aaaaaaaaaaaaaaaa", 1001);
  assert.deepEqual(put(c, f, undefined, 1002).upload, []);
  get("bbbbbbbbbbbbbbbb", 1003);
  assert.deepEqual(put(c, f, undefined, 1004, { code: NOHOST }).upload, []);
  assert.deepEqual(put(c, f, undefined, 1013).upload, []);
  get("bbbbbbbbbbbbbbbb", 1014);
  assert.deepEqual(put(c, f, undefined, 1015).upload, [f[0].hash]);
  assert.equal(c.used(), 100);
  assert.equal(c.commit(f[0].hash, 100, 1016).ok, true);
  assert.deepEqual(get("bbbbbbbbbbbbbbbb", 1017).have, [f[0].hash]);
  assert.equal(c.rows("SELECT * FROM demand").length, 0);
});

await test("index: reserve, commit, then the files are 'have'", () => {
  const c = newCore();
  const f = [file(1, 100), file(2, 200)];
  const r = put(c, f);
  assert.deepEqual(r.upload.sort(), f.map((x) => x.hash).sort());
  assert.equal(c.used(), 300);
  assert.deepEqual(c.commit(f[0].hash, 100, 1001), { ok: true });
  assert.deepEqual(c.commit(f[1].hash, 999, 1001), { ok: false, reason: "size_mismatch" });
  assert.deepEqual(c.commit(sha("nope"), 1, 1001), { ok: false, reason: "no_reservation" });
  const g = c.plan({ mode: "get", files: f, player: "bbbbbbbbbbbbbbbb", ip: "ip2", code: CODE }, 1002);
  assert.deepEqual(g.have, [f[0].hash]);
  assert.deepEqual(g.wait, [f[1].hash], "reserved by somebody else: wait");
  assert.deepEqual(g.missing, []);
});

await test("index: my own reservation is mine again after a cut, another player's is a wait", () => {
  const c = newCore();
  const f = [file(1, 100)];
  put(c, f, "aaaaaaaaaaaaaaaa");
  assert.deepEqual(put(c, f, "aaaaaaaaaaaaaaaa", 1010).upload, [f[0].hash]);
  assert.deepEqual(put(c, f, "bbbbbbbbbbbbbbbb", 1011, { ip: "ip2" }).wait, [f[0].hash]);
  assert.equal(c.used(), 100, "reserved once");
});

await test("index: least recently used goes first, under the cap, never what the request needs or what was just used", () => {
  const c = newCore({ cap: 1000, pin: 600 });
  const old = [file(1, 300), file(2, 300), file(3, 300)];
  put(c, old, "aaaaaaaaaaaaaaaa", 1000);
  for (const f of old) c.commit(f.hash, f.size, 1000);
  // file 1 is read later (touch is coarse: 1 h), file 2 and 3 stay the oldest
  c.plan({ mode: "get", files: [old[0]], player: "cccccccccccccccc", ip: "ip3", code: CODE }, 1000 + 4000);
  const n = [file(4, 300)];
  const r = put(c, n, "bbbbbbbbbbbbbbbb", 1000 + 8000, { ip: "ip2" });
  assert.deepEqual(r.upload, [n[0].hash]);
  assert.deepEqual(r.toDelete, [old[1].hash], "oldest access first");
  assert.ok(c.used() <= 1000);
  // a request that names an old file keeps it
  const keep = [old[2], file(5, 300)];
  const r2 = put(c, keep, "bbbbbbbbbbbbbbbb", 1000 + 16000, { ip: "ip2" });
  assert.ok(!r2.toDelete.includes(old[2].hash) || r2.have.includes(old[2].hash) === false);
  assert.ok(c.used() <= 1000);
});

await test("index: a file used a minute ago is not evicted; when nothing can go, quota_full", () => {
  const c = newCore({ cap: 500, pin: 600 });
  const a = [file(1, 300)];
  put(c, a, "aaaaaaaaaaaaaaaa", 1000);
  c.commit(a[0].hash, 300, 1000);
  const r = put(c, [file(2, 300)], "bbbbbbbbbbbbbbbb", 1100, { ip: "ip2" });
  assert.deepEqual(r, { error: "quota_full" });
  assert.equal(put(c, [file(2, 300)], "bbbbbbbbbbbbbbbb", 1000 + 7200, { ip: "ip2" }).upload.length, 1, "an hour later it can go");
});

await test("index: a hash being deleted from R2 cannot be reserved until purged", () => {
  const c = newCore({ cap: 400, pin: 0 });
  const a = [file(1, 300)];
  put(c, a);
  c.commit(a[0].hash, 300, 1000);
  const r = put(c, [file(2, 300)], "bbbbbbbbbbbbbbbb", 2000, { ip: "ip2" });
  assert.deepEqual(r.toDelete, [a[0].hash]);
  assert.deepEqual(put(c, a, "cccccccccccccccc", 2001, { ip: "ip3" }).wait, [a[0].hash], "tombstoned: wait");
  c.purged([a[0].hash]);
  const after = put(c, a, "cccccccccccccccc", 2002, { ip: "ip3" });
  assert.deepEqual(after.wait ?? [], [], "after the purge it no longer waits for the deletion (here: the cap is full of a reservation)");
  assert.equal(after.error, "quota_full");
});

await test("index: reservations nobody completed expire and free their room", () => {
  const c = newCore({ pendingTtl: 900 });
  put(c, [file(1, 100)]);
  assert.equal(c.used(), 100);
  const r = put(c, [file(2, 50)], "bbbbbbbbbbbbbbbb", 1000 + 901, { ip: "ip2" });
  assert.equal(c.used(), 50);
  assert.deepEqual(r.toDelete, [file(1, 100).hash], "its object (if a late PUT landed) is deleted");
});

await test("index: quotas per player, per address and per session", () => {
  for (const [over, ids, expect] of [
    [{ playerHour: 150 }, ["aaaaaaaaaaaaaaaa", "ip1", CODE], "quota_player"],
    [{ ipHour: 150 }, ["aaaaaaaaaaaaaaaa", "ip1", CODE], "quota_ip"],
    [{ sessionHour: 150 }, ["aaaaaaaaaaaaaaaa", "ip1", CODE], "quota_session"],
  ]) {
    const c = newCore(over);
    assert.equal(put(c, [file(1, 100)], ids[0]).upload.length, 1);
    assert.deepEqual(put(c, [file(2, 100)], ids[0]), { error: expect });
    assert.equal(put(c, [file(2, 100)], ids[0], 1000 + 3600).upload.length, 1, "the next hour starts clean");
  }
});

// ---------- routes
function fakeR2() {
  const m = new Map();
  return {
    m,
    async put(key, stream, opts = {}) {
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      if (opts.sha256 && sha(bytes) !== opts.sha256) throw new Error("put: The SHA-256 checksum you specified did not match what we received. (10037)");
      m.set(key, bytes);
    },
    async get(key, o) {
      const b = m.get(key);
      if (!b) return null;
      let part = b;
      if (o && o.range) part = b.slice(o.range.offset, o.range.length === undefined ? undefined : o.range.offset + o.range.length);
      return { size: b.length, body: new Response(part).body, arrayBuffer: async () => part.buffer.slice(part.byteOffset, part.byteOffset + part.length) };
    },
    async delete(keys) {
      for (const k of [].concat(keys)) m.delete(k);
    },
  };
}

function rig(over = {}) {
  const core = newCore(skinLimits(over)); // `over` holds environment settings (SKIN_CAP_B...)
  const r2 = fakeR2();
  const env = { SKIN_SHARE: "1", SKINS: r2, SKININDEX: {}, SKIN_SECRET: "dummy-test-secret", ...over };
  let live = true;
  const deps = {
    hosted: async () => new Map(),
    registry: () => ({ peek: async (code) => (code === CODE || code === NOHOST ? "ok" : "unknown") }),
    room: (_e, code) => ({ sessionInfo: async () => (live && code !== NOHOST ? { peers: 2 } : { error: "host_absent" }) }),
    index: () => ({
      plan: async (req, now) => core.plan(req, now),
      commit: async (h, s, now, who) => core.commit(h, s, now, who),
      abort: async (h, now) => core.abort(h, now),
      purged: async (l) => core.purged(l),
      forget: async (h) => core.forget(h),
      sanction: async (req, now) => core.sanction(req, now),
      orphan: async (h, now) => core.orphan(h, now),
      journal: async (n) => core.journal(n),
    }),
  };
  const call = (path, init = {}, ip = "203.0.113.7") => skinRoute(new Request(`https://x.invalid${path}`, init), env, new URL(`https://x.invalid${path}`), ip, deps);
  return { core, r2, env, deps, call, setLive: (v) => (live = v) };
}
const planBody = (files, mode = "put", code = CODE, player = "aaaaaaaaaaaaaaaa") => JSON.stringify({ v: 1, code, player, mode, files });
const postPlan = (r, files, mode, code, player, ip) => r.call("/skin/plan", { method: "POST", body: planBody(files, mode, code, player) }, ip);
const sendBlob = (r, hash, bytes, kind, grant, extra = {}, ip) =>
  r.call(`/skin/blob/${hash}`, { method: "PUT", body: bytes, headers: { "content-length": String(bytes.length), "x-skin-grant": grant, "x-skin-session": CODE, "x-skin-kind": kind, "x-skin-player": "aaaaaaaaaaaaaaaa", ...extra } }, ip);

const SKLB = new Uint8Array([0x62, 0x6c, 0x6b, 0x73, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
const meta = (b, kind) => ({ hash: sha(b), size: b.length, kind });

await test("routes: off by default", async () => {
  resetSkinLimits();
  const env = { SKINS: {}, SKININDEX: {} };
  const res = await skinRoute(new Request("https://x.invalid/skin/plan", { method: "POST", body: "{}" }), env, new URL("https://x.invalid/skin/plan"), "1.2.3.4");
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "skin_disabled" });
  const on = { SKIN_SHARE: "1", SKININDEX: {} }; // no bucket bound
  assert.equal((await skinRoute(new Request("https://x.invalid/skin/plan", { method: "POST" }), on, new URL("https://x.invalid/skin/plan"), "1.2.3.4")).status, 404);
});

await test("routes: plan, send with a grant, read with a token and a range", async () => {
  resetSkinLimits();
  const r = rig();
  const f = meta(SKLB, "sklb");
  const res = await postPlan(r, [f]);
  assert.equal(res.status, 200);
  const plan = await res.json();
  assert.deepEqual(plan.upload, [f.hash]);
  assert.ok(plan.token && plan.grants[f.hash]);
  const put1 = await sendBlob(r, f.hash, SKLB, "sklb", plan.grants[f.hash]);
  assert.equal(put1.status, 201);
  assert.ok(r.r2.m.has(`skins/${f.hash}`));
  const again = await (await postPlan(r, [f], "get")).json();
  assert.deepEqual(again.have, [f.hash]);
  const full = await r.call(`/skin/blob/${f.hash}`, { headers: { authorization: `Bearer ${plan.token}` } });
  assert.equal(full.status, 200);
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), SKLB);
  assert.equal(full.headers.get("content-disposition"), "attachment");
  const part = await r.call(`/skin/blob/${f.hash}`, { headers: { authorization: `Bearer ${plan.token}`, range: "bytes=4-7" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 4-7/${SKLB.length}`);
  assert.deepEqual([...new Uint8Array(await part.arrayBuffer())], [1, 2, 3, 4]);
  assert.equal((await r.call(`/skin/blob/${f.hash}`, { headers: { authorization: `Bearer ${plan.token}`, range: "bytes=99-" } })).status, 416);
});

await test("routes: no session, no token, no grant, nothing", async () => {
  resetSkinLimits();
  const r = rig();
  const f = meta(SKLB, "sklb");
  assert.equal((await postPlan(r, [f], "put", "ZZZZZZZZ")).status, 403, "unknown session");
  assert.equal((await postPlan(r, [f], "put", NOHOST)).status, 403, "session without its host");
  assert.equal(r.core.stats().reserved, 0, "nothing reserved for a refused request");
  assert.equal((await r.call("/skin/plan", { method: "POST", body: JSON.stringify({ v: 1, code: "short", player: "aaaaaaaaaaaaaaaa", mode: "put", files: [f] }) })).status, 400);
});

await test("routes: an object lost from R2 is forgotten by the index on the first failed read", async () => {
  resetSkinLimits();
  const r = rig();
  const f = meta(SKLB, "sklb");
  const plan = await (await postPlan(r, [f])).json();
  await sendBlob(r, f.hash, SKLB, "sklb", plan.grants[f.hash]);
  r.r2.m.clear(); // deleted by hand, or by a lifecycle rule
  const gone = await r.call(`/skin/blob/${f.hash}`, { headers: { authorization: `Bearer ${plan.token}` } });
  assert.equal(gone.status, 404);
  assert.equal(r.core.used(), 0);
  const again = await (await postPlan(r, [f])).json();
  assert.deepEqual(again.upload, [f.hash], "it can be sent again");
});

await test("index: a file nobody used for 180 days expires", () => {
  const c = newCore();
  const f = [file(1, 100)];
  put(c, f, "aaaaaaaaaaaaaaaa", 1000);
  c.commit(f[0].hash, 100, 1000);
  const r = put(c, [file(2, 10)], "bbbbbbbbbbbbbbbb", 1000 + 181 * 86400, { ip: "ip2" });
  assert.deepEqual(r.toDelete, [f[0].hash]);
  assert.equal(c.used(), 10);
});

await test("routes: a PUT without a valid grant never reaches R2", async () => {
  resetSkinLimits();
  const r = rig();
  const f = meta(SKLB, "sklb");
  const plan = await (await postPlan(r, [f])).json();
  const g = plan.grants[f.hash];
  assert.equal((await sendBlob(r, f.hash, SKLB, "sklb", "")).status, 403);
  assert.equal((await sendBlob(r, f.hash, SKLB, "sklb", g.replace(/\.(.)/, (_, c) => `.${c === "A" ? "B" : "A"}`))).status, 403, "forged mac");
  assert.equal((await sendBlob(r, f.hash, new Uint8Array([...SKLB, 1]), "sklb", g)).status, 403, "another size than the reserved one");
  assert.equal((await sendBlob(r, f.hash, SKLB, "tex", g)).status, 403, "another type than the reserved one");
  assert.equal((await sendBlob(r, f.hash, SKLB, "sklb", g, { "x-skin-session": "ABCDEFGH" })).status, 403, "another session");
  assert.equal(r.r2.m.size, 0);
  const exp = await mintGrant(r.env, f.hash, SKLB.length, "sklb", CODE, 5);
  assert.equal(await checkGrant(r.env, exp, f.hash, SKLB.length, "sklb", CODE, 100), false, "expired");
  assert.equal((await r.call(`/skin/blob/${f.hash}`)).status, 401, "no token, no read");
  assert.equal((await r.call(`/skin/blob/${f.hash}`, { headers: { authorization: "Bearer x.y" } })).status, 401);
});

await test("routes: a false hash is refused by R2 and the reservation is released", async () => {
  resetSkinLimits();
  const r = rig();
  const f = meta(SKLB, "sklb");
  const plan = await (await postPlan(r, [f])).json();
  const forged = new Uint8Array(SKLB);
  forged[12] ^= 1; // same size, other content: the grant is valid, the hash is not
  const res = await sendBlob(r, f.hash, forged, "sklb", plan.grants[f.hash]);
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: "hash_mismatch" });
  assert.equal(r.r2.m.size, 0);
  assert.equal(r.core.stats().reserved, 0);
});

await test("routes: bytes that do not look like their type are deleted", async () => {
  resetSkinLimits();
  const r = rig();
  const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 4, 0]); // "MZ": a program, declared as a skeleton
  const f = meta(exe, "sklb");
  const plan = await (await postPlan(r, [f])).json();
  const res = await sendBlob(r, f.hash, exe, "sklb", plan.grants[f.hash]);
  assert.equal(res.status, 415);
  assert.equal(r.r2.m.size, 0, "object deleted");
  assert.equal(r.core.stats().ready, 0);
  assert.equal(r.core.stats().tombs, 0, "and the index is clean");
});

await test("routes: shape and size limits of a plan", async () => {
  resetSkinLimits();
  const r = rig();
  const lim = skinLimits({});
  const bad = (f) => parsePlan({ v: 1, code: CODE, player: "aaaaaaaaaaaaaaaa", mode: "put", files: [f] }, lim);
  assert.equal(bad({ hash: "A".repeat(64), size: 1, kind: "tex" }).error, "bad_request");
  assert.equal(bad({ hash: sha("x"), size: 1, kind: "exe" }).error, "bad_request");
  assert.equal(bad({ hash: sha("x"), size: 0, kind: "tex" }).error, "bad_request");
  assert.equal(bad({ hash: sha("x"), size: 9 << 20, kind: "tex" }).error, "too_big");
  assert.equal(bad({ hash: sha("x"), size: 2 << 20, kind: "imc" }).error, "too_big", "per-type cap");
  assert.equal((await postPlan(r, Array.from({ length: 401 }, (_, i) => file(i, 10)))).status, 400, "too many files");
  const over = Array.from({ length: 10 }, (_, i) => file(i, 8 << 20));
  assert.equal((await postPlan(r, over)).status, 413, "appearance over 64 MiB");
  assert.equal((await r.call("/skin/plan", { method: "POST", body: "{not json" })).status, 400);
  assert.equal((await r.call("/skin/plan", { method: "GET" })).status, 405);
  assert.equal((await r.call("/skin/blob/../../etc/passwd")).status, 404);
});

await test("routes: the cap holds through the routes, evicted objects leave R2", async () => {
  resetSkinLimits();
  const r = rig({ SKIN_CAP_B: "30" });
  const mk = (n) => new Uint8Array([0x62, 0x6c, 0x6b, 0x73, n, 0, 0, 0, 0, 0]);
  // three files of 10 bytes, filled a day ago, the cap is 30
  const old = [mk(1), mk(2), mk(3)];
  old.forEach((b, i) => {
    const m = meta(b, "sklb");
    const at = Math.floor(Date.now() / 1000) - 86400 + 1000 * i; // a day ago, a few minutes apart
    r.core.plan({ mode: "put", files: [m], player: "dddddddddddddddd", ip: `old${i}`, code: CODE }, at);
    r.core.commit(m.hash, m.size, at);
    r.r2.m.set(`skins/${m.hash}`, b);
  });
  assert.equal(r.core.used(), 30);
  const b4 = mk(4);
  const plan = await (await postPlan(r, [meta(b4, "sklb")])).json();
  assert.deepEqual(plan.upload, [meta(b4, "sklb").hash], "room was made");
  assert.equal(r.r2.m.has(`skins/${meta(old[0], "sklb").hash}`), false, "the least recently used object left R2");
  assert.equal(r.r2.m.has(`skins/${meta(old[1], "sklb").hash}`), true);
  assert.equal(r.core.stats().tombs, 0, "and the index was told");
  assert.ok(r.core.used() <= 30);
  const sent = await sendBlob(r, meta(b4, "sklb").hash, b4, "sklb", plan.grants[meta(b4, "sklb").hash]);
  assert.equal(sent.status, 201);
  assert.equal(r.core.used(), 30);
});

await test("hosted packs: indexed hashes are 'have', never uploaded, read from the archive by one ranged read", async () => {
  resetSkinLimits();
  resetPackIndexes();
  resetManifestCache();
  const r = rig();
  // an archive (fake bytes) with two files at known places, and its index
  const inA = new Uint8Array([6, 0, 0, 1, 9, 9, 9, 9]);
  const inB = SKLB;
  const archive = new Uint8Array(100);
  archive.set(inA, 10);
  archive.set(inB, 40);
  const idx = { v: 1, pack: "chara_8.0", version: "0.1.0", archive: "x", files: { [sha(inA)]: { offset: 10, stored: inA.length, size: inA.length, method: 0 }, [sha(inB)]: { offset: 40, stored: inB.length, size: 99, method: 93 } } };
  const reads = [];
  const priv = {
    async get(key, o) {
      reads.push([key, o && o.range]);
      if (key === "manifest.json") return { json: async () => ({ packs: [{ name: "chara.xpk", key: "xpk/t1/chara.xpk", size: 100, skin_index: "xpk/t1/chara.xpk.skinidx.json" }] }) };
      if (key === "xpk/t1/chara.xpk.skinidx.json") return { json: async () => idx };
      if (key === "xpk/t1/chara.xpk") return { body: new Response(archive.slice(o.range.offset, o.range.offset + o.range.length)).body };
      return null;
    },
  };
  r.env.PRIVATE = priv;
  r.deps.hosted = hostedLookup;
  const own = new Uint8Array([6, 0, 0, 1, 1, 2, 3]);
  const files = [meta(inA, "mdl"), meta(inB, "sklb"), meta(own, "mdl")];
  const plan = await (await postPlan(r, files)).json();
  assert.deepEqual(plan.have.sort(), [files[0].hash, files[1].hash].sort(), "hosted files are have");
  assert.deepEqual(plan.upload, [files[2].hash], "only the file no pack holds is sent");
  assert.equal(r.core.used(), own.length, "hosted files reserve nothing");
  const got = await r.call(`/skin/blob/${files[1].hash}`, { headers: { authorization: `Bearer ${plan.token}` } });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("x-skin-codec"), "zstd");
  assert.equal(got.headers.get("x-skin-size"), "99");
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), inB);
  assert.deepEqual(reads.filter(([k]) => k === "xpk/t1/chara.xpk").map(([, rg]) => rg), [{ offset: 40, length: inB.length }], "one ranged read, exactly the entry");
  assert.equal(reads.filter(([k]) => k.endsWith("skinidx.json")).length, 1, "the index is read once, then kept");
  const stored = await r.call(`/skin/blob/${files[0].hash}`, { headers: { authorization: `Bearer ${plan.token}` } });
  assert.equal(stored.headers.get("x-skin-codec"), "stored");
  assert.equal((await r.call(`/skin/blob/${files[0].hash}`)).status, 401, "no token, no file");
  // a replaced pack: the manifest names a new archive and a new index, nothing of the old one is answered
  resetPackIndexes();
  resetManifestCache();
  priv.get = async (key) => (key === "manifest.json" ? { json: async () => ({ packs: [] }) } : null);
  const gone = await (await postPlan(r, [files[0]], "get")).json();
  assert.deepEqual(gone.missing, [files[0].hash]);
});

// ---------- sanctions (skinledger.js): the server twin of guard::Ledger
const mkSklb = (n) => new Uint8Array([0x62, 0x6c, 0x6b, 0x73, n, 0, 0, 0, 0, 0]);
const tampered = (b) => Uint8Array.from(b, (x, i) => (i === b.length - 1 ? x ^ 1 : x)); // same length, other content: a false hash
const journalOf = async (r) => (await (await skinJournal(new Request("https://x.invalid/skin/journal"), r.env, new URL("https://x.invalid/skin/journal"), r.deps)).json()).journal;

await test("sanctions: a ban at the 3rd fault, not before; the banned cannot send, can still read; others are untouched", async () => {
  resetSkinLimits();
  const r = rig();
  const sent = [];
  for (let i = 1; i <= 3; i++) {
    const b = mkSklb(i);
    const plan = await (await postPlan(r, [meta(b, "sklb")])).json();
    assert.deepEqual(plan.upload, [meta(b, "sklb").hash], `plan ${i} is still accepted`);
    const res = await sendBlob(r, meta(b, "sklb").hash, tampered(b), "sklb", plan.grants[meta(b, "sklb").hash]);
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.banned_until !== undefined, i === 3, `ban only at fault ${i} of 3`);
    sent.push(body);
  }
  assert.equal(r.core.stats().reserved, 0, "the faulty reservations are gone");
  const refused = await postPlan(r, [meta(mkSklb(9), "sklb")]);
  assert.equal(refused.status, 403);
  const rb = await refused.json();
  assert.equal(rb.error, "banned");
  assert.ok(rb.banned_until > Math.floor(Date.now() / 1000) + 23 * 3600, "24 h");
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  assert.equal((await postPlan(r, [meta(mkSklb(9), "sklb")], "get")).status, 200, "reading stays open");
  assert.equal((await postPlan(r, [meta(mkSklb(9), "sklb")], "put", CODE, "bbbbbbbbbbbbbbbb", "198.51.100.9")).status, 200, "another player, another address");
  const j = await journalOf(r);
  assert.equal(j.length, 3);
  assert.ok(j.every((e) => e.reason === "HashMismatch" && /^[0-9a-f]{32}$/.test(e.who)));
  assert.equal(j[0].bannedUntil, rb.banned_until);
  assert.ok(!JSON.stringify(j).includes("203.0.113.7"), "no address in clear in the register");
});

await test("sanctions: the threshold and the length of a ban are settings", async () => {
  resetSkinLimits();
  const r = rig({ SKIN_BAN_AFTER: "1", SKIN_BAN_SECS: "100" });
  const b = mkSklb(1);
  const plan = await (await postPlan(r, [meta(b, "sklb")])).json();
  const res = await sendBlob(r, meta(b, "sklb").hash, tampered(b), "sklb", plan.grants[meta(b, "sklb").hash]);
  const until = (await res.json()).banned_until;
  assert.ok(until > Math.floor(Date.now() / 1000) && until <= Math.floor(Date.now() / 1000) + 100);
});

await test("sanctions: a program renamed as a file is an immediate ban, the object and every reservation of the sender are purged", async () => {
  resetSkinLimits();
  const r = rig();
  const good = mkSklb(1);
  const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 4, 0]);
  const other = mkSklb(2);
  const plan = await (await postPlan(r, [meta(good, "sklb"), meta(exe, "sklb"), meta(other, "sklb")])).json();
  assert.equal((await sendBlob(r, meta(good, "sklb").hash, good, "sklb", plan.grants[meta(good, "sklb").hash])).status, 201);
  assert.equal(r.r2.m.size, 1);
  const res = await sendBlob(r, meta(exe, "sklb").hash, exe, "sklb", plan.grants[meta(exe, "sklb").hash]);
  assert.equal(res.status, 415);
  assert.ok((await res.json()).banned_until, "banned at the first one");
  assert.equal(r.r2.m.size, 0, "the program and the skin it belonged to are gone from R2");
  assert.deepEqual([r.core.used(), r.core.stats().ready, r.core.stats().reserved, r.core.stats().tombs], [0, 0, 0, 0]);
  assert.equal((await postPlan(r, [meta(good, "sklb")])).status, 403);
  // the grant that was still valid is useless: no write
  assert.equal((await sendBlob(r, meta(other, "sklb").hash, other, "sklb", plan.grants[meta(other, "sklb").hash])).status, 403);
  assert.equal(r.r2.m.size, 0);
  const j = await journalOf(r);
  assert.deepEqual(j.map((e) => e.reason), ["Executable"]);
  assert.equal(j[0].hash, meta(exe, "sklb").hash);
  // the journal is read through the route of its own, which refuses anything but GET and is off with the feature
  assert.equal((await skinJournal(new Request("https://x.invalid/skin/journal", { method: "POST", body: "{}" }), r.env, new URL("https://x.invalid/skin/journal"), r.deps)).status, 405);
  assert.equal((await skinJournal(new Request("https://x.invalid/skin/journal"), { SKINS: {} }, new URL("https://x.invalid/skin/journal"), r.deps)).status, 404);
});

await test("sanctions: a ban expires, strikes are forgotten after the memory window", () => {
  const c = newCore({ policy: { ...skinLimits({}).policy, banSecs: 100, memorySecs: 1000 } });
  const keys = ["k".repeat(32), "a".repeat(32)];
  const hit = (reason, now, k = keys) => c.sanction({ keys: k, player: "aaaaaaaaaaaaaaaa", reason, detail: "", hash: sha(`h${now}`) }, now);
  hit("HashMismatch", 10);
  hit("HashMismatch", 20);
  assert.equal(c.banned(keys, 25).until, 0, "two faults: no ban");
  const third = hit("HashMismatch", 30);
  assert.equal(third.sanction.bannedUntil, 130);
  assert.equal(c.banned(keys, 129).until, 130);
  assert.equal(c.banned(["a".repeat(32)], 129).until, 130, "the address key alone is banned too");
  assert.equal(c.banned(["z".repeat(32)], 129).until, 0, "somebody else is not");
  assert.equal(put(c, [file(1, 10)], "aaaaaaaaaaaaaaaa", 129, { who: keys }).error, "banned");
  assert.equal(put(c, [file(1, 10)], "aaaaaaaaaaaaaaaa", 131, { who: keys }).upload.length, 1, "after 24 h (here 100 s) he can send again");
  // old faults are forgotten: two faults a long time ago do not make the third a ban
  const d = newCore({ policy: { ...skinLimits({}).policy, memorySecs: 1000 } });
  const ks = ["m".repeat(32)];
  d.sanction({ keys: ks, reason: "HashMismatch", hash: sha("1") }, 0);
  d.sanction({ keys: ks, reason: "HashMismatch", hash: sha("2") }, 1);
  assert.equal(d.sanction({ keys: ks, reason: "HashMismatch", hash: sha("3") }, 5000).sanction.bannedUntil, null);
  // a malicious reason bans at once
  assert.ok(d.sanction({ keys: ["n".repeat(32)], reason: "Archive", hash: sha("4") }, 6000).sanction.bannedUntil);
  // a hash nobody announced: refused, flagged; the third distinct one is a drop box
  const e = newCore({ policy: { ...skinLimits({}).policy, banAfter: 99 } });
  const sk = ["s".repeat(32)];
  const reasons = [1, 2, 3].map((n) => e.sanction({ keys: sk, reason: "Unreferenced", hash: sha(`s${n}`), stray: true }, 10 + n).sanction.flag.reason);
  assert.deepEqual(reasons, ["Unreferenced", "Unreferenced", "DropBox"]);
  assert.equal(e.journal(10).length, 3);
  assert.equal(e.journal(2).length, 2);
});

await test("sanctions: the journal keeps the newest entries only", () => {
  const c = newCore({ policy: { ...skinLimits({}).policy, journalMax: 5, banAfter: 99 } });
  for (let i = 0; i < 12; i++) c.sanction({ keys: ["j".repeat(32)], reason: "HashMismatch", hash: sha(`j${i}`) }, 100 + i);
  const j = c.journal(100);
  assert.equal(j.length, 5);
  assert.equal(j[0].at, 111);
});

await test("sanctions: a cut link, a short body or a storage fault is never counted", async () => {
  resetSkinLimits();
  const r = rig();
  const b = mkSklb(1);
  const f = meta(b, "sklb");
  const plan = await (await postPlan(r, [f])).json();
  const grant = plan.grants[f.hash];
  const headers = { "content-length": String(b.length), "x-skin-grant": grant, "x-skin-session": CODE, "x-skin-kind": "sklb", "x-skin-player": "aaaaaaaaaaaaaaaa" };
  for (let i = 0; i < 5; i++) {
    // announced 10 bytes, 7 arrive and the stream ends
    const short = await r.call(`/skin/blob/${f.hash}`, { method: "PUT", body: b.slice(0, 7), headers });
    assert.equal(short.status, 408);
    // the connection breaks in the middle of the body
    const broken = await r.call(`/skin/blob/${f.hash}`, {
      method: "PUT",
      duplex: "half",
      headers,
      body: new ReadableStream({
        start(c) {
          c.enqueue(b.slice(0, 4));
        },
        pull(c) {
          c.error(new Error("connection reset"));
        },
      }),
    });
    assert.equal(broken.status, 502);
    // R2 itself fails
    const keep = r.r2.put;
    r.r2.put = async () => {
      throw new Error("R2 is down (10001)");
    };
    assert.equal((await sendBlob(r, f.hash, b, "sklb", grant)).status, 502);
    r.r2.put = keep;
    await postPlan(r, [f]); // the sender asks again: his own reservation is his again (an abort on storage failure released it)
  }
  assert.equal((await journalOf(r)).length, 0, "nothing journaled");
  assert.equal(r.core.ledger.activeBans(Math.floor(Date.now() / 1000)), 0);
  const again = await (await postPlan(r, [f])).json();
  assert.deepEqual(again.upload, [f.hash], "he can still send");
  assert.equal((await sendBlob(r, f.hash, b, "sklb", again.grants[f.hash])).status, 201);
});

await test("worker: a stream longer than announced is cut WHILE it arrives, not read to the end, and the sender is banned", async () => {
  resetSkinLimits();
  const r = rig();
  const f = { hash: sha("over"), size: 10, kind: "sklb" };
  const plan = await (await postPlan(r, [f])).json();
  let pulled = 0;
  const body = new ReadableStream({
    pull(c) {
      pulled += 1;
      if (pulled > 100000) c.close();
      else c.enqueue(new Uint8Array(10));
    },
  });
  const res = await r.call(`/skin/blob/${f.hash}`, {
    method: "PUT",
    duplex: "half",
    body,
    headers: { "content-length": "10", "x-skin-grant": plan.grants[f.hash], "x-skin-session": CODE, "x-skin-kind": "sklb", "x-skin-player": "aaaaaaaaaaaaaaaa" },
  });
  assert.equal(res.status, 400);
  const out = await res.json();
  assert.equal(out.error, "larger_than_announced");
  assert.ok(out.banned_until, "an overrun is malicious: immediate ban");
  assert.ok(pulled < 20, `the source was read ${pulled} times, not to its end`);
  assert.equal(r.r2.m.size, 0, "nothing was stored");
  assert.equal(r.core.used(), 0);
  assert.equal((await journalOf(r))[0].reason, "LargerThanAnnounced");
});

await test("worker: a hosted entry that promises more than a file may weigh is not served (decompression bomb in the index)", async () => {
  resetSkinLimits();
  resetPackIndexes();
  resetManifestCache();
  const r = rig();
  const small = new Uint8Array([6, 0, 0, 1, 1, 1, 1, 1]);
  const bomb = new Uint8Array([6, 0, 0, 1, 2, 2, 2, 2]);
  const idx = {
    v: 1,
    pack: "p",
    version: "1",
    archive: "x",
    files: {
      [sha(small)]: { offset: 0, stored: 8, size: 8, method: 0 },
      [sha(bomb)]: { offset: 8, stored: 8, size: 4 * 1024 ** 3, method: 93 }, // 8 bytes that claim 4 GiB
    },
  };
  r.env.PRIVATE = {
    async get(key) {
      if (key === "manifest.json") return { json: async () => ({ packs: [{ name: "p.xpk", key: "p.xpk", size: 16, skin_index: "p.idx" }] }) };
      if (key === "p.idx") return { json: async () => idx };
      return null;
    },
  };
  r.deps.hosted = hostedLookup;
  const plan = await (await postPlan(r, [meta(small, "mdl"), meta(bomb, "mdl")], "get")).json();
  assert.deepEqual(plan.have, [sha(small)]);
  assert.deepEqual(plan.missing, [sha(bomb)], "the bomb is not offered");
});

await test("converted skins: the four kinds of the second profile are accepted by size and start of file", async () => {
  resetSkinLimits();
  const r = rig();
  const glb = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 1, 2, 3, 4]);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const json = new TextEncoder().encode('  {"GenderRace":801}');
  const toml = new TextEncoder().encode("[player.x]\n");
  const files = [meta(glb, "glb"), meta(png, "png"), meta(json, "json"), meta(toml, "toml")];
  const plan = await (await postPlan(r, files)).json();
  assert.equal(plan.upload.length, 4);
  for (const [b, k] of [[glb, "glb"], [png, "png"], [json, "json"], [toml, "toml"]]) assert.equal((await sendBlob(r, sha(b), b, k, plan.grants[sha(b)])).status, 201, k);
  assert.equal(parsePlan({ v: 1, code: CODE, player: "aaaaaaaaaaaaaaaa", mode: "put", files: [{ hash: sha("g"), size: 9 << 20, kind: "glb" }] }, skinLimits({})).error, "too_big");
  assert.equal(parsePlan({ v: 1, code: CODE, player: "aaaaaaaaaaaaaaaa", mode: "put", files: [{ hash: sha("g"), size: 70000, kind: "toml" }] }, skinLimits({})).error, "too_big", "toml: 64 KiB");
  assert.equal(parsePlan({ v: 1, code: CODE, player: "aaaaaaaaaaaaaaaa", mode: "put", files: [{ hash: sha("g"), size: 100, kind: "exe" }] }, skinLimits({})).error, "bad_request");
  // a program under the name of a texture, a glTF of the wrong version
  const r2 = rig();
  const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 4, 0]);
  const p2 = await (await postPlan(r2, [meta(exe, "png")])).json();
  const res = await sendBlob(r2, sha(exe), exe, "png", p2.grants[sha(exe)]);
  assert.equal(res.status, 415);
  assert.ok((await res.json()).banned_until, "a renamed program: banned at once");
  resetSkinLimits(); // the isolate remembers the ban just told
  const r3 = rig();
  const old = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 1, 0, 0, 0, 9, 9]);
  const p3 = await (await postPlan(r3, [meta(old, "glb")])).json();
  const res3 = await sendBlob(r3, sha(old), old, "glb", p3.grants[sha(old)]);
  assert.equal(res3.status, 415);
  assert.equal((await res3.json()).banned_until, undefined, "a wrong start is a strike, not an immediate ban");
  assert.equal((await journalOf(r3))[0].reason, "BadMagic");
});

await test("type: the announced type is accepted, checked against the file types, and the hosted files have a cap of their own", async () => {
  resetSkinLimits();
  const tagged = (r, files, kind, mode = "put") => r.call("/skin/plan", { method: "POST", body: JSON.stringify({ v: 1, code: CODE, player: "aaaaaaaaaaaaaaaa", mode, files, kind }) });
  const GAME = { kind: 0, format: 0, schema: 1 }, G80 = { kind: 1, format: 0, schema: 1 }, SKIN = { kind: 2, format: 1, schema: 1 };
  const glb = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 1, 2, 3, 4]);
  // each known type, a type of the future, and a plan without the field (an older program) are all accepted
  for (const [k, f] of [[GAME, [meta(SKLB, "sklb")]], [G80, [meta(SKLB, "sklb")]], [SKIN, [meta(glb, "glb")]], [{ kind: 9, format: 0, schema: 7 }, [meta(SKLB, "sklb")]], [undefined, [meta(SKLB, "sklb")]]]) {
    const res = await tagged(rig(), f, k);
    assert.equal(res.status, 200, JSON.stringify(k));
  }
  assert.equal((await tagged(rig(), [meta(SKLB, "sklb")], { kind: "x" })).status, 400, "present but not a tag");
  // an appearance with a converted skin's files, and the reverse: not conformant, sanctioned like any manifest that is not a character's
  resetSkinLimits();
  const r = rig();
  const bad = await tagged(r, [meta(glb, "glb")], G80);
  assert.equal(bad.status, 403, "a malicious case: banned at once");
  assert.equal((await journalOf(r))[0].reason, "NotCharacterPath");
  assert.match((await journalOf(r))[0].detail, /game80/, "the journal says which type was announced");
  resetSkinLimits();
  assert.equal((await tagged(rig(), [meta(SKLB, "sklb")], SKIN, "get")).status, 400, "reads are refused too, nobody is sanctioned for a read");
  // caps: the send caps are on what the cache would hold, the hosted files have their own
  resetSkinLimits();
  resetPackIndexes();
  resetManifestCache();
  const big = Array.from({ length: 12 }, (_, i) => {
    const b = new Uint8Array(6 << 20);
    b.set([6, 0, 0, 1, i]);
    return b;
  });
  const idx = { v: 1, pack: "p", version: "1", archive: "x", files: Object.fromEntries(big.map((b, i) => [sha(b), { offset: i * 8, stored: 8, size: b.length, method: 93 }])) };
  const withPack = () => {
    const x = rig();
    x.env.PRIVATE = {
      async get(key) {
        if (key === "manifest.json") return { json: async () => ({ packs: [{ name: "p.xpk", key: "p.xpk", size: 16, skin_index: "p.idx" }] }) };
        if (key === "p.idx") return { json: async () => idx };
        return null;
      },
    };
    x.deps.hosted = hostedLookup;
    return x;
  };
  const all = big.map((b) => meta(b, "mdl"));
  const files = all.slice(0, 5); // 30 MiB: under the hosted cap (32 MiB)
  assert.equal((await tagged(withPack(), files, G80, "get")).status, 200, "30 MiB of hosted files");
  assert.equal((await tagged(withPack(), files, GAME, "get")).status, 200, "an appearance of the current game may use hosted files too");
  assert.equal((await tagged(withPack(), all, G80, "get")).status, 413, "72 MiB of hosted files: over the hosted cap");
  assert.equal((await tagged(rig(), all, G80, "get")).status, 413, "the same files with no hosted pack: they would be the cache's, over the send cap (64 MiB)");
  assert.equal((await tagged(withPack(), files, SKIN, "get")).status, 400, "a converted skin holds no game file types");
  // a plan without a type (an older program) keeps the send caps for everything
  assert.equal((await tagged(withPack(), files, undefined, "get")).status, 200);
});

await test("share inside the EXISTING private bucket: prefix skins/, nothing else touched, never public, read needs a token", async () => {
  resetSkinLimits();
  const r = rig();
  const priv = fakeR2(); // the one bucket of the packs
  priv.m.set("manifest.json", new Uint8Array([1, 2, 3]));
  priv.m.set("xpk/1/tea.xpk", new Uint8Array([4, 5, 6]));
  delete r.env.SKINS;
  r.env.PRIVATE = priv;
  const f = meta(SKLB, "sklb");
  const plan = await (await postPlan(r, [f])).json();
  assert.equal((await sendBlob(r, f.hash, SKLB, "sklb", plan.grants[f.hash])).status, 201);
  assert.deepEqual([...priv.m.keys()].sort(), ["manifest.json", `skins/${f.hash}`, "xpk/1/tea.xpk"].sort(), "only skins/<hash> was added");
  // no token = no file; with the token: private, never cached by a shared cache, never sniffed
  assert.equal((await r.call(`/skin/blob/${f.hash}`)).status, 401);
  const got = await r.call(`/skin/blob/${f.hash}`, { headers: { authorization: `Bearer ${plan.token}` } });
  assert.equal(got.status, 200);
  const cc = got.headers.get("cache-control") || "";
  assert.ok(/no-store|private/.test(cc) && !/public/.test(cc), `cache-control ${cc}`);
  assert.equal(got.headers.get("x-content-type-options"), "nosniff");
  assert.ok(!got.headers.get("access-control-allow-origin"), "no CORS opening: never a public file");
  // a purge of the deposited files (eviction, orphans) goes through the same prefix: the packs stay
  assert.ok(priv.m.has("manifest.json") && priv.m.has("xpk/1/tea.xpk"), "the packs are untouched");
});

assert.equal(magicOk("mdl", [6, 0, 0, 1]), true);
assert.equal(magicOk("mdl", [0x4d, 0x5a, 0x90, 0]), false);
assert.equal(magicOk("tex", [0, 0, 0, 0]), true);
console.log(`\n${tests} test groups passed`);
