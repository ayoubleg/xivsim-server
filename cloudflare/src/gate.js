// The shared-password lock of the site, ported from site/serve.py (class Gate): a stateless signed cookie
// `v1.<expiry>.<hex HMAC-SHA256(key, "v1.<expiry>")>`, key = HMAC-SHA256(COOKIE_SECRET or SITE_PASSWORD,
// "xivsim-site-cookie-v1"). Same format as serve.py when only the password is set. Changing COOKIE_SECRET (or the
// password when COOKIE_SECRET is unset) voids every cookie. Fails CLOSED: without SITE_PASSWORD nothing opens.
const enc = new TextEncoder();
// The password page must work while the static assets are locked.
const icon = '<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 128 128%22%3E%3Cstyle%3E%40media(prefers-color-scheme:dark)%7B.play%7Bfill:%23f8f2e7%7D%7D%3C/style%3E%3Cpath fill=%22%23de3535%22 d=%22M21 100 A53 53 0 0 1 77 17 Q8 21 21 100Z M93 36 L124 5 L106 35Z M98 103 L112 87 Q80 137 30 110Z M8 119 L29 96 L39 102Z%22/%3E%3Cpath class=%22play%22 fill=%22%2319161b%22 d=%22M92 48 A35 35 0 1 1 47 37 L42 27 L68 35 L54 58 L51 48 A23 23 0 1 0 82 54Z M56 53 L82 68 L56 83Z%22/%3E%3C/svg%3E">';
export const COOKIE = "xs_auth";
export const COOKIE_DAYS = 30;
export const LOGIN_TRIES = 8; // failed tries per address ...
export const LOGIN_WINDOW_S = 300; // ... in this window, then 429

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s) => new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));

/** Is the lock configured? (the password secret is set and not empty) */
export const configured = (env) => typeof env.SITE_PASSWORD === "string" && env.SITE_PASSWORD.length > 0;

async function cookieKey(env) {
  const base = await crypto.subtle.importKey("raw", enc.encode(env.COOKIE_SECRET || env.SITE_PASSWORD), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const raw = await crypto.subtle.sign("HMAC", base, enc.encode("xivsim-site-cookie-v1"));
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Constant-time password check: both sides hashed to 32 bytes, compared without an early exit. */
export async function passwordOk(env, candidate) {
  if (!configured(env)) return false;
  const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(candidate ?? "")), crypto.subtle.digest("SHA-256", enc.encode(env.SITE_PASSWORD))]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let d = 0;
  for (let i = 0; i < 32; i++) d |= x[i] ^ y[i];
  return d === 0;
}

export async function issue(env, now = Date.now()) {
  const body = `v1.${Math.floor(now / 1000) + COOKIE_DAYS * 86400}`;
  return `${body}.${hex(await crypto.subtle.sign("HMAC", await cookieKey(env), enc.encode(body)))}`;
}

/** Signature checked by crypto.subtle.verify (constant time), then the expiry. */
export async function valid(env, value, now = Date.now()) {
  if (!configured(env)) return false;
  const m = /^(v1\.(\d{1,12}))\.([0-9a-f]{64})$/.exec(value || "");
  if (!m) return false;
  const ok = await crypto.subtle.verify("HMAC", await cookieKey(env), unhex(m[3]), enc.encode(m[1]));
  return ok && Number(m[2]) > now / 1000;
}

export function readCookie(request, name = COOKIE) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export const authed = async (request, env) => valid(env, readCookie(request));

/** `Set-Cookie` of the lock. Host-only unless COOKIE_DOMAIN is set (custom domain later: configuration, not code). */
export function setCookie(env, url, value, maxAge) {
  const domain = env.COOKIE_DOMAIN ? `; Domain=${env.COOKIE_DOMAIN}` : "";
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}${domain}`;
}

/** A POST must come from this site (Sec-Fetch-Site, else Origin against the host; no header = a script, allowed). */
export function sameOrigin(request, url) {
  const sfs = request.headers.get("sec-fetch-site");
  if (sfs !== null) return sfs === "same-origin" || sfs === "none";
  const o = request.headers.get("origin");
  if (o === null) return true;
  try {
    return new URL(o).host === url.host;
  } catch {
    return false;
  }
}

/** A local path to go back to after the login (never another site). */
export function safeNext(target) {
  return target && /^\/[A-Za-z0-9_\-./?=&%]*$/.test(target) && !target.startsWith("//") ? target : "/";
}

const ERRORS = {
  "": ["", ""],
  bad: ["Wrong password.", "Mot de passe incorrect."],
  wait: ["Too many tries. Wait a few minutes.", "Trop d'essais. Attends quelques minutes."],
  closed: ["The site is not configured yet (no password set).", "Le site n'est pas encore configuré (aucun mot de passe défini)."],
  bot: ["The human check failed. Try again.", "La vérification anti-robot a échoué. Réessaie."],
};
const escAttr = (s) => s.replace(/[&"<>]/g, (c) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[c]);

/** The login page of site/serve.py (LOGIN_PAGE), same look and texts. */
export function loginPage(next, err, turnstileSiteKey = null) {
  const [en, fr] = ERRORS[err] || ERRORS[""];
  const ts = turnstileSiteKey
    ? `<div class="cf-turnstile" data-sitekey="${escAttr(turnstileSiteKey)}" data-theme="dark"></div>\n<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>xivsim</title>${icon}
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0e11 radial-gradient(ellipse 90% 60% at 50% 0,#2a2a30,transparent 70%);color:#f6f2e9;font:15px/1.5 system-ui,sans-serif}
form{width:min(340px,86vw);display:grid;gap:14px}
h1{margin:0;font:italic 700 32px "Arial Narrow",sans-serif;color:#f0c45a;letter-spacing:.08em;text-transform:uppercase}
label{font-size:13px;color:#c9c2b3}
input{width:100%;box-sizing:border-box;margin-top:6px;padding:10px 12px;background:#1b1d22;border:1px solid #3a3d45;color:inherit;font:inherit;border-radius:2px}
input:focus-visible,button:focus-visible{outline:3px solid #f0c45a;outline-offset:2px}
button{padding:10px 12px;background:linear-gradient(#f8d673,#d6a032);border:1px solid #fff3c4;color:#1a1407;font:italic 700 16px "Arial Narrow",sans-serif;text-transform:uppercase;letter-spacing:.05em;box-shadow:3px 3px 0 rgba(0,0,0,.6);cursor:pointer}
p{margin:0;font-size:13px;color:#ff6a57;min-height:1.5em}
:root[data-theme="ffxiv"] body{background:#0d0e11 radial-gradient(ellipse 80% 60% at 50% 0,#3a3f4a,transparent 70%);color:#f1ece0;text-shadow:0 1px 2px #000}
:root[data-theme="ffxiv"] form{box-sizing:border-box;padding:0 20px 20px;background:linear-gradient(#3a3a3c,#252527);border:1px solid #8d7a52;border-radius:10px;box-shadow:0 0 0 1px #0a0908,inset 0 0 0 1px rgba(236,218,170,.17),0 10px 26px rgba(0,0,0,.55)}
:root[data-theme="ffxiv"] h1{margin:0 -20px;padding:8px 20px;font:600 26px "Barlow Condensed","Arial Narrow",sans-serif;color:#eddcab;text-transform:none;letter-spacing:.03em;border-radius:9px 9px 0 0;border-bottom:1px solid rgba(205,182,128,.5);background:linear-gradient(rgba(255,255,255,.13),rgba(0,0,0,.16))}
:root[data-theme="ffxiv"] label{color:#cbc4b2}
:root[data-theme="ffxiv"] input{background:linear-gradient(#17171a,#232326);border-color:rgba(196,184,156,.4);border-radius:6px;box-shadow:inset 0 2px 5px rgba(0,0,0,.6)}
:root[data-theme="ffxiv"] input:focus-visible,:root[data-theme="ffxiv"] button:focus-visible{outline:2px solid #f6e2a4}
:root[data-theme="ffxiv"] button{justify-self:center;min-width:60%;padding:7px 24px;background:linear-gradient(#8a7338,#654f20 45%,#483714 55%,#392b0e);border-color:#e3bf6c;border-radius:999px;color:#fff0c8;font:600 14px system-ui,sans-serif;text-transform:none;letter-spacing:0;text-shadow:0 1px 2px #000;box-shadow:0 0 0 1px rgba(0,0,0,.75),inset 0 1px 0 rgba(255,255,255,.17)}
</style>
<script>try{if(localStorage.getItem('xivsim.site.theme')==='ffxiv')document.documentElement.dataset.theme='ffxiv'}catch(e){}</script></head><body>
<form method="post" action="/login">
<h1>xivsim</h1>
<label><span data-en="Site password" data-fr="Mot de passe du site">Site password</span>
<input type="password" name="password" autocomplete="current-password" autofocus required></label>
<input type="hidden" name="next" value="${escAttr(safeNext(next))}">
${ts}
<button type="submit" data-en="Enter" data-fr="Entrer">Enter</button>
<p role="alert" data-en="${escAttr(en)}" data-fr="${escAttr(fr)}">${escAttr(en)}</p>
</form>
<script>if((localStorage.getItem('xivsim.site.lang')||navigator.language||'en').startsWith('fr')){document.documentElement.lang='fr';for(const e of document.querySelectorAll('[data-fr]'))e.textContent=e.dataset.fr}</script>
</body></html>`;
}

/** The Play page when the manifest announces no simulator build: a clean "coming soon", no error. */
export function comingSoonPage() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>xivsim</title>${icon}
<style>:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0e11;color:#f6f2e9;font:15px/1.5 system-ui,sans-serif;text-align:center}
h1{margin:0 0 8px;font:italic 700 28px "Arial Narrow",sans-serif;color:#f0c45a;text-transform:uppercase;letter-spacing:.08em}a{color:#f0c45a}</style></head>
<body><main id="play-coming-soon"><h1 data-fr="Bientôt disponible">Coming soon</h1>
<p data-fr="Le simulateur n'est pas encore publié sur ce site. Les stratégies, l'analyse et les téléchargements restent ouverts.">The simulator is not published on this site yet. Strats, analysis and downloads are open.</p>
<p><a href="/" data-fr="Retour">Back</a></p></main>
<script>if((localStorage.getItem('xivsim.site.lang')||navigator.language||'en').startsWith('fr')){document.documentElement.lang='fr';for(const e of document.querySelectorAll('[data-fr]'))e.textContent=e.dataset.fr}</script>
</body></html>`;
}
