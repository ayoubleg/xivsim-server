// One Durable Object ("main"): which sessions exist, who may create one, how many there are. A session's traffic never
// goes through it (that is the room's business); it answers three questions: may this address create a session
// (rate and cap), does this code exist (and is this address guessing codes), and which public sessions are open.
import { DurableObject } from "cloudflare:workers";
import { Window, limits, newCode } from "./util.js";
import { roomStub } from "./placement.js";

export class Registry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.L = limits(env);
    this.creates = new Window();
    this.fails = new Window();
    this.infos = new Window();
    this.sessions = null; // code -> { c: created ms, h: hosted, pub?: { host, title, guests, pack } }
  }

  async load() {
    if (!this.sessions) this.sessions = (await this.ctx.storage.get("s")) ?? {};
    return this.sessions;
  }

  async save() {
    await this.ctx.storage.put("s", this.sessions);
    if ((await this.ctx.storage.getAlarm()) == null && Object.keys(this.sessions).length) {
      await this.ctx.storage.setAlarm(Date.now() + 30000);
    }
  }

  /** `POST /sessions`: a new code, or `{ error }` (rate_limited, server_full). */
  async create(ip) {
    const s = await this.load();
    if (!this.creates.hit(ip, this.L.createPerMin)) return { error: "rate_limited" };
    if (Object.keys(s).length >= this.L.maxSessions) return { error: "server_full" };
    let code = newCode();
    while (s[code]) code = newCode();
    s[code] = { c: Date.now(), h: false };
    await this.save();
    return { code };
  }

  /** Before a socket is opened: does the code exist; an address that keeps missing is cut off. */
  async check(code, ip) {
    const s = await this.load();
    if (this.fails.over(ip, this.L.joinFailPerMin)) return "rate_limited";
    if (!s[code]) {
      this.fails.hit(ip, this.L.joinFailPerMin);
      return "session_not_found";
    }
    return "ok";
  }

  /** `GET /sessions/{code}`: same checks as `check` (an unknown code is a failed join of the address), plus a read rate of its own. */
  async peek(code, ip) {
    const s = await this.load();
    if (this.fails.over(ip, this.L.joinFailPerMin) || !this.infos.hit(ip, this.L.infoPerMin)) return "rate_limited";
    if (!s[code]) {
      this.fails.hit(ip, this.L.joinFailPerMin);
      return "session_not_found";
    }
    return "ok";
  }

  /** The room says its host is in (and, optionally, what to list). */
  async hosted(code, pub) {
    const s = await this.load();
    if (!s[code]) return;
    s[code].h = true;
    if (pub) s[code].pub = pub;
    await this.save();
  }

  async update(code, patch) {
    const s = await this.load();
    if (s[code]?.pub) Object.assign(s[code].pub, patch);
    await this.save();
  }

  /** The session is over (host left, expired). */
  async end(code) {
    const s = await this.load();
    if (s[code]) {
      delete s[code];
      await this.save();
    }
  }

  /** Site lock: failed password tries of an address in the last `windowS` seconds (memory only, like site/serve.py). */
  loginBlocked(ip, tries, windowS) {
    const now = Date.now();
    this.logins ??= new Map();
    const kept = (this.logins.get(ip) || []).filter((t) => now - t < windowS * 1000);
    if (kept.length) this.logins.set(ip, kept);
    else this.logins.delete(ip);
    return kept.length >= tries;
  }

  /** A hit of `key` (route + address): false once `max` hits fell in the last `windowS` seconds (memory only). */
  rate(key, max, windowS) {
    const now = Date.now();
    this.rates ??= new Map();
    if (this.rates.size > 5000) this.rates.clear();
    const kept = (this.rates.get(key) || []).filter((t) => now - t < windowS * 1000);
    if (kept.length >= max) {
      this.rates.set(key, kept);
      return false;
    }
    kept.push(now);
    this.rates.set(key, kept);
    return true;
  }

  loginFailed(ip) {
    this.logins ??= new Map();
    if (this.logins.size > 5000) this.logins.clear();
    this.logins.set(ip, [...(this.logins.get(ip) || []), Date.now()]);
  }

  /** Public sessions open to join (`pub` set by a host that asked to be listed). */
  async list() {
    const s = await this.load();
    return Object.entries(s)
      .filter(([, v]) => v.h && v.pub)
      .map(([code, v]) => ({ code, ...v.pub, age: Math.round((Date.now() - v.c) / 1000) }))
      .slice(0, 100);
  }

  async alarm() {
    const s = await this.load();
    const now = Date.now();
    let changed = false;
    for (const [code, v] of Object.entries(s)) {
      if ((!v.h && now - v.c > this.L.unclaimedTtlMs) || now - v.c > this.L.maxLifetimeMs) {
        delete s[code];
        changed = true;
        if (v.h) {
          try {
            await roomStub(this.env, code).shutdown();
          } catch {}
        }
      }
    }
    this.creates.sweep();
    this.fails.sweep();
    this.infos.sweep();
    if (changed) await this.ctx.storage.put("s", s);
    if (Object.keys(s).length) await this.ctx.storage.setAlarm(now + 30000);
  }
}
