// Worker of xivsim, the whole deployment (docs/tech/cloudflare.md):
// - the session relay (same protocol as `xivsim-server`, Durable Objects), open to the native program;
// - the private site behind a shared password (signed cookie, src/gate.js), its pages as static assets;
// - the game files: read from R2 through the bucket binding, behind the lock, ranges supported, one R2 read per
//   request at most (src/files.js). Presigned URLs (/api/xpk-url) exist but are off unless XPK_SIGNED_URLS=1;
// - the FF Logs relay (the user's own key, nothing stored).
// Fails CLOSED: without the SITE_PASSWORD secret, only the login page (and /health) answers; the rest is refused.
import { CODE_RE, CORS, RELAY_PROTOCOL, json, refuse, validateNick } from "./util.js";
import { COOKIE_DAYS, LOGIN_TRIES, LOGIN_WINDOW_S, authed, comingSoonPage, configured, issue, loginPage, passwordOk, safeNext, sameOrigin, setCookie } from "./gate.js";
import { fflogs, fileRedirect, jsonPrivate, manifest, playReady, publicManifest, signedOn, siteInfo, wasmFile, xpkUrl } from "./site.js";
import { fileLimited, serveFile } from "./files.js";
import { checkUpdate } from "./updates.js";
import releases from "./public-releases.json" with { type: "json" };
import { githubWasm } from "./github-wasm.js";
import { registryStub, roomStub } from "./placement.js";

import { skinJournal, skinRoute } from "./skinshare.js";

export { Room } from "./room.js";
export { Registry } from "./registry.js";
// the appearance cache's index (off unless SKIN_SHARE = "1" and the bindings exist: docs/tech/skin-share.md section 3)
export { SkinIndex } from "./skinshare_do.js";

const registry = registryStub;
const isRelay = (path) => path === "/sessions" || path.startsWith("/sessions/");

const PAGE_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "x-frame-options": "SAMEORIGIN" };
const html = (body, status = 200, extra = {}) => new Response(body, { status, headers: { ...PAGE_HEADERS, ...extra } });
const redirect = (to, extra = {}) => new Response(null, { status: 303, headers: { location: to, "cache-control": "no-store", ...extra } });
const text = (body, status) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
const wantsPage = (request, path) => (request.headers.get("accept") || "").includes("text/html") && !/^\/(api|files|data)\//.test(path);

/**
 * Security headers of every non-relay answer. CSP: the site's own files, inline scripts/styles (the login page and
 * download.html carry some), wasm compilation for the simulator, presigned R2 reads, Turnstile when enabled.
 */
export function securityHeaders(res, url, env = {}) {
  if (res.status === 101 || res.webSocket) return res;
  const out = new Response(res.body, res);
  const h = out.headers;
  h.set("content-security-policy", [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://challenges.cloudflare.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    signedOn(env) ? "connect-src 'self' https://*.r2.cloudflarestorage.com" : "connect-src 'self'",
    // Only the player embeds a same-origin WebGPU character preview.
    url.pathname === "/play" || url.pathname.startsWith("/play/") ? "frame-src 'self' https://challenges.cloudflare.com" : "frame-src https://challenges.cloudflare.com",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; "));
  h.set("x-content-type-options", "nosniff");
  h.set("referrer-policy", "same-origin");
  h.set("x-frame-options", "SAMEORIGIN");
  h.set("cross-origin-opener-policy", "same-origin");
  h.set("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
  if (url.protocol === "https:") h.set("strict-transport-security", "max-age=31536000");
  return out;
}

/** Per-address limit through the registry object (free plan: no zone rate limiting on workers.dev). */
const limited = async (env, what, ip, max) => !(await registry(env).rate(`${what}:${ip}`, max, 60));
const num = (v, d) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const tooLarge = (request, max) => Number(request.headers.get("content-length") || 0) > max;

/** Turnstile on the login form: on only when both the site key (var) and the secret (secret) are set. */
const turnstileOn = (env) => !!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET);
async function turnstileOk(env, token, ip) {
  if (!token) return false;
  try {
    const r = await fetch(env.TURNSTILE_VERIFY_URL || "https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip }),
    });
    return r.ok && (await r.json()).success === true;
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const res = await handle(request, env, url);
    return isRelay(url.pathname) ? res : securityHeaders(res, url, env);
  },
};

async function handle(request, env, url) {
    const path = url.pathname;
    const ip = request.headers.get("cf-connecting-ip") || "0.0.0.0";
    if (path === "/health") return new Response("ok", { headers: CORS });
    if (request.method === "OPTIONS") return isRelay(path) ? new Response(null, { status: 204, headers: CORS }) : text("method", 405);

    // --- fail closed: no password secret, nothing but the login page
    const isPublic = env.SITE_PROFILE === "public";
    const shared = env.SITE_PROFILE === "shared";
    if (!isPublic && !configured(env)) {
      if (path === "/login" && request.method === "GET") return html(loginPage("/", "closed"), 503);
      if (isRelay(path)) return refuse(503, "site_locked");
      return wantsPage(request, path) ? redirect("/login") : text("site_locked", 503);
    }

    // Exact match. No R2, session, or private download fields in this response.
    if (path === "/api/check-update") return checkUpdate(request, url);
    if (isRelay(path)) return relay(request, env, url, ip);
    const accountRoute = path === "/login" || path === "/logout";
    const visitor = shared && !accountRoute && !(await authed(request, env));
    // Guest Play must never fall back to the private manifest, even when GitHub is down.
    // Signed-in requests use the regular R2 player below, including its readiness check.
    if (visitor && (path === "/play" || path.startsWith("/play/"))) {
      if (!["GET", "HEAD"].includes(request.method)) return text("method", 405);
      if (path === "/play") return redirect("/play/" + url.search);
      if (path === "/play/pkg/xivsim_bg.wasm") return githubWasm(request, env, request.method === "HEAD");
      if (path === "/play/pkg/xivsim_bg.wasm.gz") return text("not found", 404);
      if (path === "/play/" || path === "/play/index.html") {
        const probe = await githubWasm(request, env, true);
        if (!probe.ok) return html(comingSoonPage(), probe.status);
      }
      return staticAsset(request, env, url);
    }
    // Keep this branch independent of the private gate, manifest, storage and signing services.
    if (isPublic || visitor) {
      if (path.startsWith("/skin/") && path !== "/skin/journal") return skinRoute(request, env, url, ip);
      if (request.method === "POST" && path === "/api/fflogs") return logs(request, env, url, ip);
      if (!["GET", "HEAD"].includes(request.method)) return text("method", 405);
      if (path === "/api/site") return jsonPrivate({ profile: "public", login: shared, play: true, programs: [], packs: [], releases, fflogs_server_key: false });
      if (path === "/manifest.json" || /^\/(?:api|files|skin|login|logout)(?:\/|$)/.test(path)) return text("not found", 404);
      if (path === "/play") return redirect("/play/" + url.search);
      if (path === "/play/pkg/xivsim_bg.wasm") {
        const asset = await env.ASSETS.fetch(new Request(new URL(path + ".gz", url), { method: request.method }));
        if (!asset.ok) return text("not found", 404);
        const headers = new Headers({ "content-type": "application/wasm", "cache-control": "no-cache", vary: "Accept-Encoding" });
        if (/gzip/.test(request.headers.get("accept-encoding") || "")) {
          headers.set("content-encoding", "gzip");
          return new Response(asset.body, { headers, encodeBody: "manual" });
        }
        return new Response(asset.body?.pipeThrough(new DecompressionStream("gzip")), { headers });
      }
      return staticAsset(request, env, url);
    }
    // the appearance cache: open to the native program like the relay (the session code is its proof, src/skinshare.js); 404 while off
    // the register of flags (skinledger.js) is for the site's own users only: behind the login, unlike the rest of /skin/
    if (path === "/skin/journal") return (await authed(request, env)) ? skinJournal(request, env, url) : new Response("login required", { status: 401, headers: { "cache-control": "no-store" } });
    if (path.startsWith("/skin/")) return skinRoute(request, env, url, ip);

    // --- the lock
    if (path === "/login") {
      if (request.method === "GET") {
        if (await authed(request, env)) return redirect("/");
        return html(loginPage(url.searchParams.get("next") || "/", url.searchParams.get("e") || "", turnstileOn(env) ? env.TURNSTILE_SITE_KEY : null));
      }
      if (request.method !== "POST") return text("method", 405);
      if (!sameOrigin(request, url)) return text("cross-site request refused", 403);
      if (tooLarge(request, 4096)) return text("too large", 413);
      const raw = await request.text();
      if (raw.length > 4096) return text("too large", 413);
      const form = new URLSearchParams(raw);
      const next = safeNext(form.get("next") || "/");
      const reg = registry(env);
      const wait = { status: 429, headers: { "retry-after": String(LOGIN_WINDOW_S), "cache-control": "no-store" } };
      if (await limited(env, "login", ip, num(env.RATE_LOGIN_PER_MIN, 20))) return new Response("too many tries", wait);
      if (await reg.loginBlocked(ip, LOGIN_TRIES, LOGIN_WINDOW_S)) return new Response("too many tries", wait);
      if (turnstileOn(env) && !(await turnstileOk(env, form.get("cf-turnstile-response"), ip))) {
        return redirect("/login?e=bot&next=" + encodeURIComponent(next));
      }
      if (!(await passwordOk(env, form.get("password") || ""))) {
        await reg.loginFailed(ip);
        // a slower answer to a wrong password (wall time, no CPU): guessing costs more
        await new Promise((r) => setTimeout(r, num(env.LOGIN_FAIL_DELAY_MS, 750)));
        return redirect("/login?e=bad&next=" + encodeURIComponent(next));
      }
      return redirect(next, { "set-cookie": setCookie(env, url, await issue(env), COOKIE_DAYS * 86400) });
    }
    if (path === "/logout" && request.method === "POST") {
      if (!sameOrigin(request, url)) return text("cross-site request refused", 403);
      if (tooLarge(request, 4096)) return text("too large", 413);
      const next = shared ? safeNext(new URLSearchParams(await request.text()).get("next") || "/") : "/login";
      return redirect(next, { "set-cookie": setCookie(env, url, "", 0) });
    }
    if (!(await authed(request, env))) {
      if (wantsPage(request, path)) return redirect("/login?next=" + encodeURIComponent(safeNext(path + url.search)));
      return new Response("login required", { status: 401, headers: { "www-authenticate": 'Cookie realm="xivsim"', "cache-control": "no-store" } });
    }

    // --- behind the lock
    if (request.method === "POST") {
      if (!sameOrigin(request, url)) return text("cross-site request refused", 403);
      if (path === "/api/fflogs") return logs(request, env, url, ip);
      return text("not found", 404);
    }
    if (request.method !== "GET" && request.method !== "HEAD") return text("method", 405);
    if (tooLarge(request, 0)) return text("unexpected body", 413);
    if (path === "/api/site") return jsonPrivate(siteInfo(await manifest(env), signedOn(env)));
    if (path === "/manifest.json") return jsonPrivate(publicManifest(await manifest(env)));
    if (path.startsWith("/api/xpk-url/")) {
      if (!signedOn(env)) return jsonPrivate({ error: "not_found" }, 404);
      if (await limited(env, "sign", ip, num(env.RATE_SIGN_PER_MIN, 30))) return jsonPrivate({ error: "rate_limited" }, 429);
      return xpkUrl(env, decodeURIComponent(path.slice("/api/xpk-url/".length)));
    }
    if (path.startsWith("/files/")) {
      // in the isolate's memory: a Durable Object call per range would be a second Worker-plan request per range
      if (fileLimited(ip, num(env.RATE_FILES_PER_MIN, 300))) return new Response("rate_limited", { status: 429, headers: { "retry-after": "60", "cache-control": "no-store" } });
      let name;
      try {
        name = decodeURIComponent(path.slice("/files/".length));
      } catch {
        return text("not found", 404);
      }
      if (signedOn(env)) return fileRedirect(env, name, url.searchParams.get("dl") === "1");
      return serveFile(request, env, name, url.searchParams.get("dl") === "1");
    }
    if (path === "/play") return redirect("/play/" + url.search);
    if (path === "/play/pkg/xivsim_bg.wasm") {
      // The module request may hit a different isolate from the HTML request.
      if (shared) await manifest(env);
      return wasmFile(request, env);
    }
    if (path.startsWith("/play/")) {
      const ready = playReady(await manifest(env));
      if (!ready) return path === "/play/" || path === "/play/index.html" ? html(comingSoonPage()) : text("not found", 404);
    }
    return staticAsset(request, env, url);
}

async function logs(request, env, url, ip) {
    if (!sameOrigin(request, url)) return text("cross-site request refused", 403);
    if (tooLarge(request, 65536)) return jsonPrivate({ error: "too_large" }, 413);
    if (await limited(env, "fflogs", ip, num(env.RATE_FFLOGS_PER_MIN, 60))) return jsonPrivate({ error: "rate_limited" }, 429);
    return fflogs(request, env);
}

async function staticAsset(request, env, url) {
    if (!env.ASSETS) return text("not found", 404);
    const path = url.pathname;
    // the site links to /strats.html: ask the assets for /strats directly (their html_handling would answer a 307 first)
    let assetReq = request;
    if (path.endsWith(".html")) {
      const u = new URL(url);
      u.pathname = path.endsWith("/index.html") ? path.slice(0, -"index.html".length) : path.slice(0, -".html".length);
      assetReq = new Request(u, request);
    }
    const res = await env.ASSETS.fetch(assetReq);
    const out = new Response(res.body, res);
    out.headers.set("cache-control", "private, no-cache");
    return out;
}

/** The session relay: create, list, join (unchanged protocol). Open to the native program (no cookie): docs §6. */
async function relay(request, env, url, ip) {
  const path = url.pathname;
  if (path === "/sessions" && request.method === "POST") {
    const r = await registry(env).create(ip);
    if (r.error) return refuse(r.error === "rate_limited" ? 429 : 503, r.error);
    await roomStub(env, r.code).init(r.code);
    return json({ code: r.code });
  }
  if (path === "/sessions" && request.method === "GET") return json({ sessions: await registry(env).list() });
  // what is this session? (the code alone): the registry checks the code and the rates, the room serves its last info
  const mi = path.match(/^\/sessions\/([^/]+)$/);
  if (mi && request.method === "GET") {
    let code = "?";
    try {
      code = decodeURIComponent(mi[1]).toUpperCase();
    } catch {}
    const verdict = CODE_RE.test(code) ? await registry(env).peek(code, ip) : await registry(env).peek("?", ip);
    if (verdict === "rate_limited") return refuse(429, "rate_limited");
    if (verdict !== "ok") return refuse(404, verdict);
    const r = await roomStub(env, code).sessionInfo();
    if (r.error) return refuse(409, r.error);
    const body = `{"code":"${code}","v":${RELAY_PROTOCOL},"peers":${r.peers},"info":${r.info ?? "null"}}`;
    return new Response(body, { headers: { ...CORS, "content-type": "application/json", "cache-control": "no-store" } });
  }
  const m = path.match(/^\/sessions\/([^/]+)\/ws$/);
  if (m && request.method === "GET") {
    if (Number(url.searchParams.get("v")) !== RELAY_PROTOCOL) return refuse(426, "protocol_version");
    const role = url.searchParams.get("role");
    if (role !== "host" && role !== "guest") return refuse(400, "role_invalid");
    const [, nickErr] = validateNick(url.searchParams.get("nick"));
    if (nickErr) return refuse(400, nickErr);
    const code = decodeURIComponent(m[1]).toUpperCase();
    if (!CODE_RE.test(code)) return refuse(404, "session_not_found");
    const verdict = await registry(env).check(code, ip);
    if (verdict === "rate_limited") return refuse(429, "rate_limited");
    if (verdict !== "ok") return refuse(404, verdict);
    const fwd = new Request(request);
    fwd.headers.set("x-xivsim-code", code);
    return roomStub(env, code).fetch(fwd);
  }
  return refuse(404, "not_found");
}
