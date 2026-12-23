// Index of the appearance cache (docs/tech/skin-share.md section 3): which files are available, how big, when last
// used, and who may still be sending. The rule of the cache lives HERE, in SQL, in one place that is serialised by a Durable
// Object (skinshare_do.js): room is reserved before a file is sent, the total never goes over the cap, the least recently used
// files go first, and two senders of the same file cannot both win. No Cloudflare import: tests run it on node:sqlite
// (skinshare_selftest.mjs).
//
// blob.state: 0 = reserved (a sender was granted the upload, the bytes are not committed yet), 1 = ready (readable).
// `meta.used` = bytes of every row, reserved ones included (the cap counts what is promised). `tomb` = objects to delete from R2:
// the rows are gone from the index first, the Worker deletes the objects then calls purged(); a hash in `tomb` cannot be
// reserved again until it is purged (so a late delete never removes a file that was just re-sent).

import { SkinLedgerCore, ledgerPolicy } from "./skinledger.js";
const PART = 512 * 1024; // keep SQLite rows well below the size of a texture

// Two profiles (docs/tech/skin-share.md section 11): the game's own files (14 kinds, under `chara/`) and a converted skin
// (`glb png json toml`, files relative to the skin's root). The Worker checks size, kind and the start of the file; the full
// analysis of a converted skin is the client's (`skinprofile.rs`), the Worker's CPU budget does not allow it.
export const GAME_KINDS = ["mdl", "mtrl", "tex", "sklb", "pap", "imc", "eid", "atch", "wtd", "pbd", "cmp", "eqp", "est", "stm"];
export const SKIN_KINDS = ["glb", "png", "json", "toml"];
export const KINDS = [...GAME_KINDS, ...SKIN_KINDS];
const KIND_MAX = { tex: 8 << 20, mdl: 8 << 20, sklb: 2 << 20, pap: 2 << 20, cmp: 2 << 20, stm: 2 << 20, pbd: 2 << 20, atch: 2 << 20, glb: 8 << 20, png: 8 << 20, json: 1 << 20, toml: 64 << 10 };
export const kindMax = (k) => KIND_MAX[k] ?? 1 << 20;
export const HASH_RE = /^[0-9a-f]{64}$/;

export const sessionCache = env => env.SITE_PROFILE === "public" || env.SITE_PROFILE === "shared";

export function skinLimits(env = {}) {
  const n = (k, d) => (env[k] !== undefined && env[k] !== "" && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  return {
    sessionCache: sessionCache(env),
    requireDemand: sessionCache(env) || env.SKIN_REQUIRE_DEMAND === "1",
    cap: sessionCache(env) ? n("SKIN_SESSION_CAP_B", 128 << 20) : n("SKIN_CAP_B", 2 * 1024 ** 3),
    maxFile: n("SKIN_MAX_FILE_B", 8 << 20),
    maxFiles: n("SKIN_MAX_FILES", 400),
    maxAppearance: n("SKIN_MAX_APPEARANCE_B", 64 << 20),
    // the files a HOSTED pack serves (8.0 character files) are not sent by the player, so they are outside the three send caps above;
    // they have a download cap of their own, per appearance (values to validate: docs/tech/skin-share.md section 15.5)
    hostedFiles: n("SKIN_HOSTED_FILES", 128),
    hostedBytes: n("SKIN_HOSTED_B", 32 << 20),
    playerHour: n("SKIN_PLAYER_HOUR_B", 128 << 20),
    ipHour: n("SKIN_IP_HOUR_B", 256 << 20),
    sessionHour: n("SKIN_SESSION_HOUR_B", 512 << 20),
    pendingTtl: n("SKIN_PENDING_TTL_S", 900),
    pin: n("SKIN_PIN_S", 600),
    touch: n("SKIN_TOUCH_S", 3600),
    idleDays: n("SKIN_IDLE_DAYS", 180),
    tokenTtl: n("SKIN_TOKEN_TTL_S", 3600),
    // sanctions (skinledger.js): the same environment object feeds both
    policy: ledgerPolicy(env),
  };
}

export class SkinIndexCore {
  /** @param sql {exec(query, ...binds) -> {toArray()}}  @param tx (fn) => fn() inside a transaction  @param lim skinLimits() */
  constructor(sql, tx, lim) {
    this.sql = sql;
    this.tx = tx;
    this.lim = lim;
    this.ledger = new SkinLedgerCore(sql, lim.policy || ledgerPolicy({}));
    for (const q of [
      "CREATE TABLE IF NOT EXISTS blob (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, kind TEXT NOT NULL, state INTEGER NOT NULL, owner TEXT, at INTEGER NOT NULL, last INTEGER NOT NULL)",
      "CREATE INDEX IF NOT EXISTS blob_lru ON blob (state, last)",
      "CREATE TABLE IF NOT EXISTS tomb (hash TEXT PRIMARY KEY, at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS quota (scope TEXT NOT NULL, win INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (scope, win))",
      "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)",
      "INSERT OR IGNORE INTO meta (k, v) VALUES ('used', 0)",
    ]) this.sql.exec(q);
    if (lim.requireDemand) {
      this.sql.exec("CREATE TABLE IF NOT EXISTS demand (hash TEXT, code TEXT, viewer TEXT, expires INTEGER NOT NULL, PRIMARY KEY(hash,code,viewer))");
      this.sql.exec("CREATE INDEX IF NOT EXISTS demand_expiry ON demand(expires)");
    }
    if (lim.sessionCache) {
      this.sql.exec("CREATE TABLE IF NOT EXISTS part (hash TEXT, n INTEGER, data BLOB NOT NULL, PRIMARY KEY (hash,n), FOREIGN KEY(hash) REFERENCES blob(hash) ON DELETE CASCADE)");
    }
  }

  rows(q, ...b) {
    return this.sql.exec(q, ...b).toArray();
  }
  used() {
    return this.rows("SELECT v FROM meta WHERE k = 'used'")[0].v;
  }
  addUsed(d) {
    this.sql.exec("UPDATE meta SET v = v + ? WHERE k = 'used'", d);
  }
  tombs() {
    return this.rows("SELECT hash FROM tomb ORDER BY at LIMIT 100").map((r) => r.hash);
  }

  /** Drops reservations nobody completed: their objects (if a late PUT landed) are deleted too. */
  reap(now) {
    for (const r of this.rows("SELECT hash, size FROM blob WHERE state = 0 AND at < ? LIMIT 200", now - this.lim.pendingTtl)) {
      this.sql.exec("DELETE FROM blob WHERE hash = ?", r.hash);
      this.sql.exec("INSERT OR IGNORE INTO tomb (hash, at) VALUES (?, ?)", r.hash, now);
      this.addUsed(-r.size);
    }
    // long life: a file nobody used for `idleDays` goes (a few per call, the oldest first)
    for (const r of this.rows("SELECT hash, size FROM blob WHERE state = 1 AND last < ? ORDER BY last LIMIT 50", now - this.lim.idleDays * 86400)) {
      this.sql.exec("DELETE FROM blob WHERE hash = ?", r.hash);
      this.sql.exec("INSERT OR IGNORE INTO tomb (hash, at) VALUES (?, ?)", r.hash, now);
      this.addUsed(-r.size);
    }
  }

  /** A read found the object gone from R2 (lost, or deleted by hand): forget the row so nobody is told "available" again. */
  forget(hash) {
    return this.tx(() => {
      const r = this.rows("SELECT size FROM blob WHERE hash = ? AND state = 1", hash)[0];
      if (!r) return { ok: false };
      this.sql.exec("DELETE FROM blob WHERE hash = ?", hash);
      this.addUsed(-r.size);
      return { ok: true };
    });
  }

  /**
   * req = { mode: "put"|"get", files: [{hash, size, kind}], player, ip, code }, already shape-checked by the Worker.
   * Returns { have, upload, wait, missing, toDelete } or { error } (quota_full, quota_player, quota_ip, quota_session).
   */
  plan(req, now) {
    return this.tx(() => this.planTx(req, now));
  }

  planTx(req, now) {
    // a banned sender gets no room reserved and no grant: a clear refusal at the door (reads stay open)
    if (req.mode === "put" && req.who) {
      const until = this.ledger.bannedUntil(req.who, now);
      if (until) return { error: "banned", until };
    }
    this.reap(now);
    const L = this.lim;
    if (L.requireDemand) this.sql.exec("DELETE FROM demand WHERE expires <= ?", now);
    const have = [];
    const upload = [];
    const wait = [];
    const missing = [];
    const fresh = [];
    const mine = new Set(req.files.map((f) => f.hash));
    for (const f of req.files) {
      const r = this.rows("SELECT state, owner, last, size FROM blob WHERE hash = ?", f.hash)[0];
      if (r && r.state === 1) {
        if (now - r.last >= L.touch) this.sql.exec("UPDATE blob SET last = ? WHERE hash = ? AND last < ?", now, f.hash, now);
        have.push(f.hash);
      } else if (r) {
        if (r.owner === req.player && req.mode === "put") {
          this.sql.exec("UPDATE blob SET at = ? WHERE hash = ?", now, f.hash); // my own reservation, I was cut: still mine
          upload.push(f.hash);
        } else wait.push(f.hash);
      } else if (this.rows("SELECT 1 AS x FROM tomb WHERE hash = ?", f.hash).length) {
        wait.push(f.hash); // being deleted from R2: reserve again once it is gone
      } else if (req.mode === "put") {
        if (L.requireDemand && !this.rows("SELECT 1 FROM demand WHERE hash = ? AND code = ? AND viewer != ? LIMIT 1", f.hash, req.code, req.player).length) {
          wait.push(f.hash);
        } else fresh.push(f);
      } else {
        missing.push(f.hash);
        if (L.requireDemand) {
          this.sql.exec("INSERT OR IGNORE INTO demand (hash,code,viewer,expires) VALUES (?,?,?,?)", f.hash, req.code, req.player, now + L.pendingTtl);
        }
      }
    }
    if (fresh.length) {
      const need = fresh.reduce((s, f) => s + f.size, 0);
      const win = Math.floor(now / 3600);
      const scopes = [
        [`p:${req.player}`, L.playerHour, "quota_player"],
        [`i:${req.ip}`, L.ipHour, "quota_ip"],
        [`c:${req.code}`, L.sessionHour, "quota_session"],
      ];
      for (const [scope, max, err] of scopes) {
        const q = this.rows("SELECT bytes FROM quota WHERE scope = ? AND win = ?", scope, win)[0];
        if ((q ? q.bytes : 0) + need > max) return { error: err };
      }
      // room: drop the least recently used READY files that are not in this request and were not used lately
      let free = L.cap - this.used();
      const victims = [];
      if (free < need) {
        for (const r of this.rows("SELECT hash, size FROM blob WHERE state = 1 AND last < ? ORDER BY last LIMIT 2000", now - L.pin)) {
          if (mine.has(r.hash)) continue;
          victims.push(r);
          free += r.size;
          if (free >= need) break;
        }
        if (free < need) return { error: "quota_full" };
      }
      for (const v of victims) {
        this.sql.exec("DELETE FROM blob WHERE hash = ?", v.hash);
        this.sql.exec("INSERT OR IGNORE INTO tomb (hash, at) VALUES (?, ?)", v.hash, now);
        this.addUsed(-v.size);
      }
      for (const [scope] of scopes) {
        this.sql.exec("INSERT INTO quota (scope, win, bytes) VALUES (?, ?, ?) ON CONFLICT (scope, win) DO UPDATE SET bytes = bytes + excluded.bytes", scope, win, need);
      }
      if (Math.random() < 0.02) this.sql.exec("DELETE FROM quota WHERE win < ?", win - 1);
      for (const f of fresh) {
        this.sql.exec("INSERT INTO blob (hash, size, kind, state, owner, at, last) VALUES (?, ?, ?, 0, ?, ?, ?)", f.hash, f.size, f.kind, req.player, now, now);
        upload.push(f.hash);
      }
      this.addUsed(need);
    }
    return { have, upload, wait, missing, toDelete: this.tombs() };
  }

  /** Private bytes are already in R2. Public bytes and the ready flag are committed atomically. */
  commit(hash, size, now, who, bytes) {
    return this.tx(() => {
      if (who) {
        const until = this.ledger.bannedUntil(who, now); // banned between the plan and the end of the PUT
        if (until) return { ok: false, reason: "banned", until };
      }
      const r = this.rows("SELECT state, size FROM blob WHERE hash = ?", hash)[0];
      if (!r) return { ok: false, reason: "no_reservation" };
      if (r.state === 1) return { ok: true, dup: true };
      if (r.size !== size) return { ok: false, reason: "size_mismatch" };
      if (this.lim.sessionCache) {
        if (bytes?.byteLength !== size) return { ok: false, reason: "size_mismatch" };
        for (let i = 0; i < size; i += PART) {
          this.sql.exec("INSERT INTO part (hash,n,data) VALUES (?,?,?)", hash, i / PART, bytes.slice(i, i + PART));
        }
      }
      if (this.lim.requireDemand) this.sql.exec("DELETE FROM demand WHERE hash = ?", hash);
      this.sql.exec("UPDATE blob SET state = 1, last = ? WHERE hash = ?", now, hash);
      return { ok: true };
    });
  }

  /** Read just the SQLite chunks overlapping the requested range. */
  readFile(hash, range) {
    if (!this.lim.sessionCache) return null;
    const row = this.rows("SELECT size FROM blob WHERE hash = ? AND state = 1", hash)[0];
    if (!row) return null;
    const size = row.size;
    const start = Math.min(range?.offset ?? 0, size);
    const end = Math.min(start + (range?.length ?? size), size);
    const body = new Uint8Array(end - start);
    for (const { n, data } of this.rows("SELECT n,data FROM part WHERE hash = ? AND n BETWEEN ? AND ?", hash, Math.floor(start / PART), Math.floor((end - 1) / PART))) {
      const offset = n * PART;
      body.set(new Uint8Array(data).subarray(Math.max(0, start - offset), end - offset), Math.max(0, offset - start));
    }
    return { size, body };
  }

  /** The sender failed (bad type, bad hash): the reservation is released and the object, if any, deleted. */
  abort(hash, now) {
    return this.tx(() => {
      this.abortTx(hash, now);
      return { toDelete: this.tombs() };
    });
  }

  abortTx(hash, now) {
    const r = this.rows("SELECT state, size FROM blob WHERE hash = ?", hash)[0];
    if (!r || r.state !== 0) return;
    this.sql.exec("DELETE FROM blob WHERE hash = ?", hash);
    this.sql.exec("INSERT OR IGNORE INTO tomb (hash, at) VALUES (?, ?)", hash, now);
    this.addUsed(-r.size);
  }

  /** An object landed in R2 whose reservation no longer exists (the sender was sanctioned meanwhile): delete it. A row, even a reserved one, protects it. */
  orphan(hash, now) {
    return this.tx(() => {
      this.orphanTx(hash, now);
      return { toDelete: this.tombs() };
    });
  }

  orphanTx(hash, now) {
    if (!this.rows("SELECT 1 AS x FROM blob WHERE hash = ?", hash).length) this.sql.exec("INSERT OR IGNORE INTO tomb (hash, at) VALUES (?, ?)", hash, now);
  }

  // ---- sanctions (skinledger.js): the answer to a violation is decided and applied in ONE transaction

  /**
   * req = { keys: [digests of the sender], player, reason, detail, hash, stray? }. The offending reservation is dropped; for a
   * malicious case every reservation of the player, and every file he completed within `purgeWindow`, goes too (the skin is shot).
   * Returns { sanction, toDelete } (objects to delete from R2: the caller does it, then calls `purged`).
   */
  sanction(req, now) {
    return this.tx(() => {
      const v = { reason: req.reason, detail: req.detail || "" };
      const sanction = req.stray ? this.ledger.stray(req.keys, req.hash, now) : this.ledger.report(req.keys, v, req.hash || null, now);
      if (req.hash) {
        this.abortTx(req.hash, now);
        this.orphanTx(req.hash, now);
      }
      if (req.player) this.purgeOwner(req.player, now, sanction.bannedUntil !== null);
      return { sanction, toDelete: this.tombs() };
    });
  }

  purgeOwner(player, now, withReady) {
    const since = now - this.lim.policy.purgeWindow;
    const rows = this.rows("SELECT hash, size FROM blob WHERE owner = ? AND (state = 0 OR (? = 1 AND state = 1 AND at >= ?)) LIMIT 400", player, withReady ? 1 : 0, since);
    for (const r of rows) {
      this.sql.exec("DELETE FROM blob WHERE hash = ?", r.hash);
      this.sql.exec("INSERT OR IGNORE INTO tomb (hash, at) VALUES (?, ?)", r.hash, now);
      this.addUsed(-r.size);
    }
  }

  banned(keys, now) {
    return { until: this.ledger.bannedUntil(keys, now) };
  }

  journal(limit) {
    return this.ledger.journal(limit);
  }

  /** The Worker deleted these objects from R2. */
  purged(hashes) {
    for (const h of hashes) this.sql.exec("DELETE FROM tomb WHERE hash = ?", h);
  }

  stats() {
    const c = (q) => this.rows(q)[0].n;
    return { used: this.used(), cap: this.lim.cap, ready: c("SELECT COUNT(*) AS n FROM blob WHERE state = 1"), reserved: c("SELECT COUNT(*) AS n FROM blob WHERE state = 0"), tombs: c("SELECT COUNT(*) AS n FROM tomb"), banned: this.ledger.activeBans(Math.floor(Date.now() / 1000)) };
  }
}
