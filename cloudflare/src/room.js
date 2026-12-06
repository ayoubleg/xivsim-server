// One Durable Object per session (named by its code): the relay of `server/src/lib.rs`, with hibernatable WebSockets.
// The sockets, their role, peer number and nickname are what the runtime keeps across hibernation (attachments);
// nothing else about the session lives in memory, and no frame content is ever stored or logged.
import { DurableObject } from "cloudflare:workers";
import { BROADCAST, Bucket, dedupe, limits, refuse, validateNick, welcome } from "./util.js";
import { registryStub } from "./placement.js";

async function addressHash(ip, salt) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}|${ip}`));
  return [...new Uint8Array(d).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.L = limits(env);
    this.buckets = new WeakMap();
    this.gone = new WeakSet();
    this.lastWrite = 0;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.np = (await ctx.storage.get("np")) ?? 0;
      this.banned = new Set((await ctx.storage.get("banned")) ?? []);
      this.code = (await ctx.storage.get("code")) ?? null;
      this.info = (await ctx.storage.get("info")) ?? null;
    });
  }

  live(tag) {
    return this.ctx.getWebSockets(tag).filter((w) => !this.gone.has(w) && w.readyState === 1);
  }

  /** Called by the Worker once the registry has a code for it. */
  async init(code) {
    await this.ready;
    this.code = code;
    await this.ctx.storage.put("code", code);
    await this.ctx.storage.put("last", Date.now());
    await this.ctx.storage.setAlarm(Date.now() + 60000);
  }

  /** `GET /sessions/{code}` (through the Worker, after the registry): the last info the host pushed and the peer count. */
  async sessionInfo() {
    await this.ready;
    if (!this.live("host").length) return { error: "host_absent" };
    return { peers: this.ctx.getWebSockets().filter((w) => !this.gone.has(w) && w.readyState === 1).length, info: this.info };
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const code = request.headers.get("x-xivsim-code") || this.code;
    const ip = request.headers.get("cf-connecting-ip") || "0.0.0.0";
    const q = url.searchParams;
    const host = q.get("role") === "host";
    const [nick, nickErr] = validateNick(q.get("nick"));
    if (nickErr) return refuse(400, nickErr);
    const hostWs = this.live("host")[0];
    const peers = this.ctx.getWebSockets().filter((w) => !this.gone.has(w) && w.readyState === 1);
    const h = await addressHash(ip, code);
    if (host && hostWs) return refuse(409, "host_taken");
    if (!host && !hostWs) return refuse(409, "host_absent");
    if (!host && this.banned.has(h)) return refuse(403, "banned");
    if (!host && peers.length >= this.L.maxPeers) return refuse(409, "session_full");
    // a plain GET: a browser asking why its WebSocket was refused (same checks, nobody registered)
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") return refuse(200, "ok");

    let peer = 0;
    let finalNick = nick;
    if (!host) {
      finalNick = dedupe(nick, peers.map((w) => w.deserializeAttachment()?.nick));
      peer = ++this.np;
      await this.ctx.storage.put("np", this.np);
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [host ? "host" : "guest"]);
    server.serializeAttachment({ peer, role: host ? "host" : "guest", nick: finalNick, h });
    server.send(welcome(code, host ? "host" : "guest", peer, finalNick));
    if (host) {
      const pub = q.get("public") === "1" ? { host: finalNick, title: (q.get("title") || "").slice(0, 40), guests: 0, pack: (q.get("pack") || "").slice(0, 24) } : null;
      registryStub(this.env).hosted(code, pub).catch(() => {});
    } else {
      hostWs.send(JSON.stringify({ t: "joined", peer, nick: finalNick }));
    }
    this.touch();
    return new Response(null, { status: 101, webSocket: client });
  }

  touch() {
    const now = Date.now();
    if (now - this.lastWrite > 30000) {
      this.lastWrite = now;
      this.ctx.storage.put("last", now);
    }
  }

  bucketsOf(ws, role) {
    let b = this.buckets.get(ws);
    if (!b) {
      const host = role === "host";
      b = {
        msgs: new Bucket(host ? this.L.hostMsgsPerSec : this.L.guestMsgsPerSec),
        bytes: new Bucket(host ? this.L.hostBytesPerSec : this.L.guestBytesPerSec),
      };
      this.buckets.set(ws, b);
    }
    return b;
  }

  cut(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {}
    this.leave(ws);
  }

  async webSocketMessage(ws, message) {
    if (this.gone.has(ws)) return;
    const a = ws.deserializeAttachment();
    if (!a) return;
    const len = typeof message === "string" ? message.length : message.byteLength;
    if (len > (a.role === "host" ? this.L.hostFrame : this.L.guestFrame)) return this.cut(ws, 1009, "frame_too_big");
    const b = this.bucketsOf(ws, a.role);
    if (!b.msgs.take(1) || !b.bytes.take(len)) return this.cut(ws, 1008, "rate_limited");
    this.touch();
    if (typeof message !== "string") {
      if (a.role === "guest") {
        const host = this.live("host")[0];
        if (!host) return;
        const f = new Uint8Array(4 + len);
        new DataView(f.buffer).setUint32(0, a.peer, true);
        f.set(new Uint8Array(message), 4);
        host.send(f);
      } else {
        if (len < 4) return;
        const target = new DataView(message).getUint32(0, true);
        const payload = message.slice(4);
        for (const g of this.live("guest")) {
          if (target === BROADCAST || g.deserializeAttachment()?.peer === target) g.send(payload);
        }
      }
    } else if (a.role === "host") {
      let v;
      try {
        v = JSON.parse(message);
      } catch {
        return;
      }
      if (v.t === "info" && v.info && typeof v.info === "object" && !Array.isArray(v.info)) {
        // kept as text and served as is; over the cap or unchanged: nothing is written
        const text = JSON.stringify(v.info);
        if (text.length <= this.L.infoMax && text !== this.info) {
          this.info = text;
          this.ctx.storage.put("info", text);
        }
      } else if (v.t === "kick" && Number.isInteger(v.peer)) {
        const g = this.live("guest").find((w) => w.deserializeAttachment()?.peer === v.peer);
        if (g) {
          if (v.ban === true) {
            this.banned.add(g.deserializeAttachment().h);
            this.ctx.storage.put("banned", [...this.banned]);
          }
          this.gone.add(g);
          try {
            g.close(1000, "closed");
          } catch {}
          // the host is told "left" like for any departure (the native relay does not for a kick: the host already knows)
        }
      }
    }
  }

  async webSocketClose(ws) {
    this.leave(ws);
  }

  async webSocketError(ws) {
    this.leave(ws);
  }

  leave(ws) {
    if (this.gone.has(ws)) return;
    this.gone.add(ws);
    const a = ws.deserializeAttachment();
    if (!a) return;
    if (a.role === "host") return this.end();
    const host = this.live("host")[0];
    if (host) host.send(JSON.stringify({ t: "left", peer: a.peer }));
  }

  /** The host left (or the session expired): everybody is told and the room forgets everything. */
  end() {
    const code = this.code;
    for (const w of this.ctx.getWebSockets()) {
      if (w.readyState !== 1) continue;
      this.gone.add(w);
      try {
        if (w.deserializeAttachment()?.role === "guest") w.send(JSON.stringify({ t: "closed" }));
        w.close(1000, "closed");
      } catch {}
    }
    this.ctx.storage.deleteAll().catch(() => {});
    this.ctx.storage.deleteAlarm().catch(() => {});
    this.info = null;
    this.code = null;
    if (code) registryStub(this.env).end(code).catch(() => {});
  }

  async shutdown() {
    await this.ready;
    this.end();
  }

  async alarm() {
    await this.ready;
    const hostIn = this.live("host").length > 0;
    const last = (await this.ctx.storage.get("last")) ?? 0;
    if (!hostIn && Date.now() - last > this.L.unclaimedTtlMs) return this.end();
    if (Date.now() - last > this.L.idleSessionMs) return this.end();
    await this.ctx.storage.setAlarm(Date.now() + 60000);
  }
}
