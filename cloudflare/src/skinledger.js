// Register of sanctions of the appearance cache (docs/tech/skin-share.md section 11.3), the server twin of `guard::Ledger`
// (crates/skinshare/src/guard.rs): faults and bans per IDENTITY, a journal of every flag. An identity is a salted digest
// (see `identityKeys` in skinshare.js): no address is ever stored in clear. The rules:
//   - every violation shoots the skin (the caller purges it), is journaled, and counts one strike;
//   - a MALICIOUS case (isMalicious) bans at once; any other case bans at the N-th strike inside the memory window;
//   - a ban lasts `banSecs` and refuses new uploads; reads stay open;
//   - a transport fault (cut link, short body, storage error) is NEVER reported here: the callers do not call `report`.
// Like skinindex.js this file has no Cloudflare import: it runs on node:sqlite in skinshare_selftest.mjs. The methods do
// not open a transaction themselves, the caller (SkinIndexCore) wraps them in one.

/** Same names as `guard::Reason` in Rust. */
export const REASONS = ["TooBigAnnounced", "LargerThanAnnounced", "BadExtension", "BadMagic", "ParseFailed", "HashMismatch", "BadPath", "Executable", "Archive", "TrailingData", "TrailingExecutable", "Unreferenced", "NotCharacterPath", "Bomb", "DropBox"];
const MALICIOUS = new Set(["LargerThanAnnounced", "BadPath", "Executable", "Archive", "TrailingExecutable", "Unreferenced", "NotCharacterPath", "Bomb", "DropBox"]);
export const isMalicious = (reason) => MALICIOUS.has(reason);

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const HOSTILE = [
  ["Executable", ascii("MZ")],
  ["Executable", [0x7f, 0x45, 0x4c, 0x46]],
  ["Executable", [0xca, 0xfe, 0xba, 0xbe]],
  ["Executable", [0xfe, 0xed, 0xfa, 0xce]],
  ["Executable", [0xfe, 0xed, 0xfa, 0xcf]],
  ["Executable", [0xce, 0xfa, 0xed, 0xfe]],
  ["Executable", [0xcf, 0xfa, 0xed, 0xfe]],
  ["Executable", ascii("#!")],
  ["Executable", [0, 0x61, 0x73, 0x6d]],
  ["Executable", [0x4c, 0, 0, 0, 1, 0x14, 2, 0]],
  ["Archive", ascii("PK\x03\x04")],
  ["Archive", ascii("PK\x05\x06")],
  ["Archive", [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]],
  ["Archive", ascii("Rar!")],
  ["Archive", ascii("MSCF")],
  ["Archive", [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]],
  ["Archive", [0x1f, 0x8b]],
  ["Archive", ascii("BZh")],
  ["Archive", [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0]],
  ["Archive", [0x28, 0xb5, 0x2f, 0xfd]],
];

/** What an executable or a container looks like at its start, whatever the announced type: "Executable" | "Archive" | null. Same table as `guard::hostile_magic`. */
export function hostileMagic(head) {
  for (const [reason, p] of HOSTILE) if (p.length <= head.length && p.every((b, i) => head[i] === b)) return reason;
  return null;
}

/** The policy, from the environment (defaults: ban at the 3rd fault for 24 h, strikes remembered 7 days). */
export function ledgerPolicy(env = {}) {
  const n = (k, d) => (env[k] !== undefined && env[k] !== "" && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  return {
    banAfter: n("SKIN_BAN_AFTER", 3),
    banSecs: n("SKIN_BAN_SECS", 24 * 3600),
    memorySecs: n("SKIN_STRIKE_MEMORY_S", 7 * 24 * 3600),
    dropBoxAfter: n("SKIN_DROPBOX_AFTER", 3),
    journalMax: n("SKIN_JOURNAL_MAX", 500),
    purgeWindow: n("SKIN_PURGE_WINDOW_S", 3600),
  };
}

export class SkinLedgerCore {
  /** @param sql {exec(query, ...binds) -> {toArray()}}  @param policy ledgerPolicy() */
  constructor(sql, policy) {
    this.sql = sql;
    this.policy = policy;
    for (const q of [
      "CREATE TABLE IF NOT EXISTS strike (who TEXT NOT NULL, at INTEGER NOT NULL)",
      "CREATE INDEX IF NOT EXISTS strike_who ON strike (who)",
      "CREATE TABLE IF NOT EXISTS ban (who TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS stray (who TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (who, hash))",
      "CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT NOT NULL, hash TEXT, reason TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL, banned_until INTEGER, strikes INTEGER NOT NULL)",
    ]) this.sql.exec(q);
  }

  rows(q, ...b) {
    return this.sql.exec(q, ...b).toArray();
  }

  /** Ban end (seconds) of the longest ban any of the keys is under, or 0. */
  bannedUntil(keys, now) {
    let until = 0;
    for (const k of keys) {
      const r = this.rows("SELECT until FROM ban WHERE who = ?", k)[0];
      if (r && r.until > now && r.until > until) until = r.until;
    }
    return until;
  }

  /**
   * One violation by an identity (`keys`: the digests that identify the sender, the first one is the name in the journal).
   * `v` = { reason, detail }. Returns { shoot: true, flag, bannedUntil: number|null, strikes }.
   */
  report(keys, v, hash, now) {
    const p = this.policy;
    let strikes = 0;
    for (const k of keys) {
      this.sql.exec("DELETE FROM strike WHERE who = ? AND at <= ?", k, now - p.memorySecs);
      this.sql.exec("INSERT INTO strike (who, at) VALUES (?, ?)", k, now);
      strikes = Math.max(strikes, this.rows("SELECT COUNT(*) AS n FROM strike WHERE who = ?", k)[0].n);
    }
    const ban = isMalicious(v.reason) || strikes >= p.banAfter;
    const bannedUntil = ban ? now + p.banSecs : null;
    if (ban) for (const k of keys) this.sql.exec("INSERT INTO ban (who, until, reason) VALUES (?, ?, ?) ON CONFLICT (who) DO UPDATE SET until = max(until, excluded.until), reason = excluded.reason", k, bannedUntil, v.reason);
    const flag = { who: keys[0], hash: hash || null, reason: v.reason, detail: v.detail || "", at: now };
    this.sql.exec("INSERT INTO journal (who, hash, reason, detail, at, banned_until, strikes) VALUES (?, ?, ?, ?, ?, ?, ?)", flag.who, flag.hash, flag.reason, flag.detail, now, bannedUntil, strikes);
    this.sql.exec("DELETE FROM journal WHERE id <= (SELECT MAX(id) FROM journal) - ?", p.journalMax);
    if (Math.random() < 0.05) {
      this.sql.exec("DELETE FROM ban WHERE until < ?", now - p.memorySecs);
      this.sql.exec("DELETE FROM stray WHERE at < ?", now - p.memorySecs);
    }
    return { shoot: true, flag, bannedUntil, strikes };
  }

  /** A hash sent that nobody announced: refused and flagged; the third distinct one is a drop box (ban). */
  stray(keys, hash, now) {
    this.sql.exec("INSERT OR REPLACE INTO stray (who, hash, at) VALUES (?, ?, ?)", keys[0], hash, now);
    const n = this.rows("SELECT COUNT(*) AS n FROM stray WHERE who = ?", keys[0])[0].n;
    return this.report(keys, { reason: n >= this.policy.dropBoxAfter ? "DropBox" : "Unreferenced", detail: `${n} unreferenced hashes` }, hash, now);
  }

  /** The journal, newest first. Digests, hashes and reasons only. */
  journal(limit = 100) {
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 100));
    return this.rows("SELECT who, hash, reason, detail, at, banned_until AS bannedUntil, strikes FROM journal ORDER BY id DESC LIMIT ?", n);
  }

  activeBans(now) {
    return this.rows("SELECT COUNT(*) AS n FROM ban WHERE until > ?", now)[0].n;
  }
}
