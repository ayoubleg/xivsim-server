// Shared by the Worker, the room and the registry. The protocol is the one of `server/src/lib.rs`
// (docs/tech/multiplayer.md): same routes, same refusal tokens, same frames.

export const RELAY_PROTOCOL = 1;
/** Target of a host frame meaning "every guest". */
export const BROADCAST = 0xffffffff;
export const NICK_MIN = 2;
export const NICK_MAX = 20;
/** Unambiguous alphabet: no 0/O, 1/I/L (31 symbols). 31^8 = 8.5e11 codes, drawn with crypto.getRandomValues. */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_LEN = 8;
export const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LEN}}$`);

/** Limits, overridable by `[vars]` of wrangler.toml (strings there, hence the Number()). */
export function limits(env) {
  const n = (k, d) => (env && env[k] !== undefined && env[k] !== "" ? Number(env[k]) : d);
  return {
    maxSessions: n("MAX_SESSIONS", 500),
    maxPeers: n("MAX_PEERS", 16),
    hostFrame: n("HOST_FRAME", 8 << 20),
    guestFrame: n("GUEST_FRAME", 256 << 10),
    guestMsgsPerSec: n("GUEST_MSGS_PER_SEC", 400),
    guestBytesPerSec: n("GUEST_BYTES_PER_SEC", 512 << 10),
    hostMsgsPerSec: n("HOST_MSGS_PER_SEC", 4000),
    hostBytesPerSec: n("HOST_BYTES_PER_SEC", 24 << 20),
    createPerMin: n("CREATE_PER_MIN", 20),
    joinFailPerMin: n("JOIN_FAIL_PER_MIN", 30),
    unclaimedTtlMs: n("UNCLAIMED_TTL_S", 120) * 1000,
    idleSessionMs: n("IDLE_SESSION_S", 600) * 1000,
    maxLifetimeMs: n("MAX_LIFETIME_S", 12 * 3600) * 1000,
  };
}

export function validateNick(raw) {
  const n = (raw ?? "").trim();
  if (!n) return [null, "nickname_missing"];
  const chars = [...n];
  const ok = chars.length >= NICK_MIN && chars.length <= NICK_MAX && chars.every((c) => /[\p{L}\p{N}]/u.test(c) || " -_.".includes(c));
  return ok ? [n, null] : [null, "nickname_invalid"];
}

export function dedupe(base, taken) {
  const t = new Set(taken);
  if (!t.has(base)) return base;
  for (let i = 2; ; i++) {
    const c = `${base} (${i})`;
    if (!t.has(c)) return c;
  }
}

export function newCode() {
  const out = [];
  const buf = new Uint8Array(1);
  // rejection sampling: 31 symbols, 248 = 8 * 31 is the largest multiple of 31 under 256
  while (out.length < CODE_LEN) {
    crypto.getRandomValues(buf);
    if (buf[0] < 248) out.push(CODE_ALPHABET[buf[0] % 31]);
  }
  return out.join("");
}

export const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
};

/** A refusal: HTTP status and the token as the body, like the native relay. */
export function refuse(status, reason) {
  return new Response(reason, { status, headers: { ...CORS, "content-type": "text/plain" } });
}

export function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "content-type": "application/json" } });
}

export function welcome(code, role, peer, nick) {
  return JSON.stringify({ t: "welcome", code, role, peer, nick, v: RELAY_PROTOCOL });
}

/** Token bucket of a connection: `rate` per second, a second of burst plus a second of debt before the cut. */
export class Bucket {
  constructor(rate) {
    this.rate = rate;
    this.tokens = rate;
    this.last = Date.now();
  }
  take(n) {
    const now = Date.now();
    this.tokens = Math.min(this.rate, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
    this.tokens -= n;
    return this.tokens >= -this.rate;
  }
}

/** Events per key in a one-minute window. */
export class Window {
  constructor() {
    this.map = new Map();
  }
  hit(key, max) {
    const now = Date.now();
    let e = this.map.get(key);
    if (!e || now - e.t >= 60000) e = { t: now, n: 0 };
    e.n += 1;
    this.map.set(key, e);
    if (this.map.size > 5000) this.sweep();
    return e.n <= max;
  }
  over(key, max) {
    const e = this.map.get(key);
    return !!e && Date.now() - e.t < 60000 && e.n >= max;
  }
  sweep() {
    const now = Date.now();
    for (const [k, e] of this.map) if (now - e.t >= 60000) this.map.delete(k);
  }
}

/** Constant-time string comparison. */
export function safeEqual(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return d === 0;
}
