"""Local server of the xivsim site: password gate, pages, the browser build, the pack archives (HTTP Range) and the
FF Logs relay. Standard library only (Python 3.11+).

Usage: python -I site/serve.py [port] [--config site/site.toml] [--bind 127.0.0.1] [--verbose]
       then open http://127.0.0.1:8770/

Private profile (default): every route but the login form needs the signed cookie given by `POST /login`. The password
is read from the environment variable XIVSIM_SITE_PASSWORD (on Windows also from the user's environment in the
registry, so a shell opened before `setx` works); it is never written, logged nor sent back. Without it the server
refuses to start. The public profile has no gate. Downloads link to GitHub Releases.
"""
import base64
import gzip
import hashlib
import hmac
import http.server
import io
import json
import mimetypes
import os
import re
import sys
import threading
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent  # site/ in the monorepo, python/ in the xivsim-server repository
WORKER = HERE.parent / "cloudflare"


def _load_env(path):
    """KEY=VALUE lines of a `.env` (same format as tools/env.py of the sim); an already-set variable always wins."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        m = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$", line)
        if m:
            k, v = m.groups()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                v = v[1:-1]
            if v and not os.environ.get(k):
                os.environ[k] = v


_MONO = HERE.parent if (HERE.parent / "packs").is_dir() and (HERE.parent / "crates").is_dir() else None
_load_env(HERE.parent / ".env")
# XIVSIM_ROOT: checkout of the xivsim repository (dist/, web/, packs/, target*/). XIVSIM_SITE_ROOT: checkout of
# xivsim-site (public/, data/). Unset: the monorepo layout (this file in site/).
ROOT = Path(os.environ.get("XIVSIM_ROOT") or _MONO or HERE.parent)
SITE = Path(os.environ.get("XIVSIM_SITE_ROOT") or (ROOT / "site"))
COOKIE = "xs_auth"
COOKIE_DAYS = 30
LOGIN_TRIES = 8          # failed tries per address ...
LOGIN_WINDOW_S = 300     # ... in this window, then 429
FFLOGS_TOKEN_URL = "https://www.fflogs.com/oauth/token"
FFLOGS_API_URL = "https://www.fflogs.com/api/v2/client"
TEXT = (".html", ".js", ".mjs", ".json", ".css", ".svg", ".txt", ".toml")
MIME = {".wasm": "application/wasm", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
        ".xpk": "application/octet-stream", ".exe": "application/octet-stream", ".svg": "image/svg+xml",
        ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".ttf": "font/ttf"}


def read_setting(name):
    """An environment variable; on Windows, falls back to the user's environment in the registry (a variable set with
    `setx` is not seen by processes started before). The value is returned to the caller only."""
    v = os.environ.get(name)
    if v:
        return v
    if sys.platform == "win32":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as k:
                v, _ = winreg.QueryValueEx(k, name)
                return str(v) if v else None
        except OSError:
            return None
    return None


class Gate:
    """Shared password, stateless signed cookie: `v1.<expiry>.<HMAC-SHA256(key, "v1.<expiry>")>` with
    key = HMAC-SHA256(password, "xivsim-site-cookie-v1"). Changing the password voids every cookie. The same check is
    a few lines of WebCrypto in a Cloudflare Worker (docs/tech/site.md)."""

    def __init__(self, password):
        self._pw_hash = hashlib.sha256(password.encode()).digest()
        self._key = hmac.new(password.encode(), b"xivsim-site-cookie-v1", hashlib.sha256).digest()
        self._fails = {}
        self._lock = threading.Lock()

    def password_ok(self, candidate):
        return hmac.compare_digest(hashlib.sha256(candidate.encode()).digest(), self._pw_hash)

    def issue(self, now=None):
        exp = int((now or time.time()) + COOKIE_DAYS * 86400)
        body = f"v1.{exp}"
        return body + "." + hmac.new(self._key, body.encode(), hashlib.sha256).hexdigest()

    def valid(self, value, now=None):
        m = re.fullmatch(r"(v1\.(\d{1,12}))\.([0-9a-f]{64})", value or "")
        if not m:
            return False
        good = hmac.new(self._key, m.group(1).encode(), hashlib.sha256).hexdigest()
        return hmac.compare_digest(good, m.group(3)) and int(m.group(2)) > (now or time.time())

    def blocked(self, addr):
        with self._lock:
            now = time.time()
            tries = [t for t in self._fails.get(addr, []) if now - t < LOGIN_WINDOW_S]
            self._fails[addr] = tries
            return len(tries) >= LOGIN_TRIES

    def failed(self, addr):
        with self._lock:
            self._fails.setdefault(addr, []).append(time.time())


class FFLogs:
    """Relay to the FF Logs v2 public API (client credentials flow: the token endpoint does not accept browser calls,
    https://www.fflogs.com/api/docs). Credentials come with each request from the browser (the user's own key, kept in
    the browser) or, when absent, from XIVSIM_FFLOGS_CLIENT_ID / XIVSIM_FFLOGS_CLIENT_SECRET. Nothing is stored on
    disk nor logged; tokens are cached in memory under a hash of the credentials."""

    def __init__(self, token_url=FFLOGS_TOKEN_URL, api_url=FFLOGS_API_URL):
        self.token_url, self.api_url = token_url, api_url
        self._tokens = {}
        self._lock = threading.Lock()

    @staticmethod
    def server_key():
        cid, sec = read_setting("XIVSIM_FFLOGS_CLIENT_ID"), read_setting("XIVSIM_FFLOGS_CLIENT_SECRET")
        return (cid, sec) if cid and sec else None

    def _token(self, cid, secret):
        h = hashlib.sha256(f"{cid}\0{secret}".encode()).hexdigest()
        with self._lock:
            tok = self._tokens.get(h)
            if tok and tok[1] > time.time() + 60:
                return tok[0]
        basic = base64.b64encode(f"{cid}:{secret}".encode()).decode()
        req = urllib.request.Request(self.token_url, data=b"grant_type=client_credentials", method="POST",
                                     headers={"Authorization": "Basic " + basic, "Content-Type": "application/x-www-form-urlencoded",
                                              "User-Agent": "xivsim-site"})
        with urllib.request.urlopen(req, timeout=30) as r:
            doc = json.loads(r.read())
        token = doc["access_token"]
        with self._lock:
            self._tokens[h] = (token, time.time() + float(doc.get("expires_in", 3600)))
        return token

    def query(self, cid, secret, payload):
        """(status, body bytes). 401 = the key was refused, 429 = out of points, 502 = FF Logs unreachable."""
        try:
            token = self._token(cid, secret)
        except urllib.error.HTTPError as e:
            return (401 if e.code in (400, 401) else 502), json.dumps({"error": "fflogs_auth", "status": e.code}).encode()
        except (urllib.error.URLError, OSError, KeyError, ValueError):
            return 502, json.dumps({"error": "fflogs_unreachable"}).encode()
        req = urllib.request.Request(self.api_url, data=json.dumps(payload).encode(), method="POST",
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json",
                                              "Accept": "application/json", "User-Agent": "xivsim-site"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return 200, r.read()
        except urllib.error.HTTPError as e:
            if e.code == 401:
                with self._lock:
                    self._tokens.clear()
            return (e.code if e.code in (401, 429) else 502), json.dumps({"error": "fflogs_http", "status": e.code}).encode()
        except (urllib.error.URLError, OSError):
            return 502, json.dumps({"error": "fflogs_unreachable"}).encode()


def xpk_is_public(path):
    """`public = true` in the `xpk.toml` of an archive: its first entry, stored uncompressed (docs/tech/pack-format.md)."""
    try:
        with open(path, "rb") as f:
            head = f.read(2048)
    except OSError:
        return False
    return head[:4] == b"PK\x03\x04" and b"xpk.toml" in head[:64] and re.search(rb"^public\s*=\s*true\s*$", head, re.M) is not None


def check_update(query, root=ROOT):
    """Preview the Worker's public feed using only the tracked, translated release notes."""
    packs = ("dsr", "tea", "dsr-audio", "tea-audio", "chara")

    def version(value):
        m = re.fullmatch(r"v?(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})([a-z]?)", value)
        if not m:
            raise ValueError
        return (int(m[1]), int(m[2]), int(m[3]), m[4])

    try:
        params = urllib.parse.parse_qs(query, keep_blank_values=True, max_num_fields=len(packs) + 2)
        if any(len(v) != 1 or k not in ("version", "lang", *packs) for k, v in params.items()):
            raise ValueError
        lang = params.pop("lang", ["en"])[0]
        if lang not in ("en", "fr", "de", "ja"):
            raise ValueError
        installed = {key: version(v[0]) for key, v in params.items()}
    except ValueError:
        return 400, {"error": "invalid_query"}

    try:
        history = json.loads((WORKER / "src/changelog.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return 503, {"error": "unavailable"}
    latest = {"simulator": history[0]["version"]}
    changes = []
    for release in history:
        number = release["version"]
        newer = not installed or ("version" in installed and version(number) > installed["version"])
        notes = []
        for note in release["changes"]:
            key = note["id"]
            if key not in ("simulator", *packs):
                continue
            v = note.get("version", number)
            latest.setdefault(key, v)
            if (version(v) > installed[key] if key in installed else newer):
                notes.append({"id": key, "version": v, "text": note[lang]})
        if notes:
            changes.append({"version": number, "notes": notes})
    for key in packs:
        latest.setdefault(key, "0.1.0")
    update = not installed or any(version(latest["simulator" if k == "version" else k]) > v for k, v in installed.items())
    return 200, {"update": update, "latest": latest, "changes": changes}


class Site:
    """Configuration and the files the site may serve (an allowlist: nothing else of the repository is reachable)."""

    def __init__(self, config_path=None, password=None, root=ROOT, fflogs=None):
        self.root = Path(root)
        cfg_path = Path(config_path) if config_path else HERE / "site.toml"
        with open(cfg_path, "rb") as f:
            self.cfg = tomllib.load(f)
        self.profile = self.cfg.get("profile", "private")
        if self.profile not in ("private", "public"):
            raise SystemExit(f"{cfg_path}: profile must be \"private\" or \"public\"")
        site_dir = SITE if self.root == ROOT else self.root / "site"
        self.public_dir = self._dir(self.cfg.get("dirs", {}).get("pages", site_dir / "public"))
        self.data_dir = self._dir(self.cfg.get("dirs", {}).get("data", site_dir / "data"))
        self.play_dir = self._dir(self.cfg.get("dirs", {}).get("play", "web"))
        if self.profile == "public":
            self.play_dir = WORKER / "public-site/play"
            self.releases = json.loads((WORKER / "src/public-releases.json").read_text(encoding="utf-8"))
        self.gate = None
        if self.profile == "private":
            pw = password if password is not None else read_setting("XIVSIM_SITE_PASSWORD")
            if not pw:
                raise SystemExit("XIVSIM_SITE_PASSWORD is not set: the private site does not start without a password "
                                 "(set the environment variable, or use a config with profile = \"public\").")
            self.gate = Gate(pw)
        self.fflogs = fflogs or FFLogs()
        self._sha = {}
        self._sha_lock = threading.Lock()
        self._gz = {}

    def _dir(self, rel):
        p = Path(rel)
        return p if p.is_absolute() else self.root / p

    def _newest(self, patterns):
        found = []
        for pat in patterns if isinstance(patterns, list) else [patterns]:
            p = Path(pat)
            found += [p] if p.is_absolute() and p.is_file() else [q for q in self.root.glob(pat) if q.is_file()]
        return max(found, key=lambda q: q.stat().st_mtime) if found else None

    def files(self):
        """{served name: (path, kind, entry)}: pack archives and program downloads of the profile."""
        out = {}
        if self.profile == "public":
            return out
        for pack in self.cfg.get("pack", []):
            for key in ("file", "public_file"):
                p = self._newest(pack.get(key, "")) if pack.get(key) else None
                if not p or (key == "public_file" and not xpk_is_public(p)):
                    continue
                name = (pack.get("name") if key != "public_file" else None) or p.name
                out.setdefault(name, (p, "pack", pack))
        for d in self.cfg.get("download", []):
            p = self._newest(d.get("file", "")) if d.get("file") else None
            if p:
                out[d.get("name") or p.name] = (p, "program", d)
        return out

    def sha256(self, path):
        """SHA-256 of a served file, cached by size and date; `None` while a first computation runs in the background."""
        st = path.stat()
        key = (str(path), st.st_size, st.st_mtime_ns)
        with self._sha_lock:
            v = self._sha.get(key)
            if v is not None:
                return v or None
            self._sha[key] = ""

        def work():
            h = hashlib.sha256()
            with open(path, "rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
            with self._sha_lock:
                self._sha[key] = h.hexdigest()

        threading.Thread(target=work, daemon=True).start()
        return None

    def info(self):
        if self.profile == "public":
            return {"profile": "public", "play": (self.play_dir / "index.html").is_file(), "releases": self.releases,
                    "packs": [], "programs": [], "fflogs_server_key": False}
        packs, programs = [], []
        files = self.files()
        for name, (p, kind, e) in files.items():
            row = {"name": name, "url": "/files/" + urllib.parse.quote(name), "size": p.stat().st_size,
                   "modified": int(p.stat().st_mtime), "sha256": self.sha256(p)}
            if kind == "pack":
                # version of the pack: the one of its pack.toml (`<fight>-audio` for the audio archive)
                pid = e.get("fight", "") + ("-audio" if name.lower().endswith("-audio.xpk") else "")
                try:
                    m = re.search(r'^version\s*=\s*"([^"]+)"', (self.root / "packs" / pid / "pack.toml").read_text(encoding="utf-8"), re.M)
                    row["version"] = m.group(1) if m else None
                except OSError:
                    row["version"] = None
                # the audio archive of a fight (`<fight>-audio.xpk`) is flagged: the simulator reads it for the sound, it is not a fight
                packs.append({**row, "fight": e.get("fight"), "public": xpk_is_public(p), "audio": name.lower().endswith("-audio.xpk")})
            else:
                programs.append({**row, "platform": e.get("platform"), "label": e.get("label"), "role": e.get("role", "sim"), "version": e.get("version")})
        # the programs in the order of the configuration, a missing one without name nor link
        built = {(pr["platform"], pr["role"], pr["label"]): pr for pr in programs}
        programs = []
        for d in self.cfg.get("download", []):
            key = (d.get("platform"), d.get("role", "sim"), d.get("label"))
            programs.append(built.get(key) or {"platform": key[0], "role": key[1], "label": key[2], "name": None})
        return {"profile": self.profile, "packs": packs, "programs": programs,
                "fflogs_server_key": FFLogs.server_key() is not None}


LOGIN_PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>xivsim</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 128 128%22%3E%3Cstyle%3E%40media(prefers-color-scheme:dark)%7B.play%7Bfill:%23f8f2e7%7D%7D%3C/style%3E%3Cpath fill=%22%23de3535%22 d=%22M21 100 A53 53 0 0 1 77 17 Q8 21 21 100Z M93 36 L124 5 L106 35Z M98 103 L112 87 Q80 137 30 110Z M8 119 L29 96 L39 102Z%22/%3E%3Cpath class=%22play%22 fill=%22%2319161b%22 d=%22M92 48 A35 35 0 1 1 47 37 L42 27 L68 35 L54 58 L51 48 A23 23 0 1 0 82 54Z M56 53 L82 68 L56 83Z%22/%3E%3C/svg%3E">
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
/* ffxiv theme of the site, in line and with system fonts: this page comes before the lock */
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
<label><span data-k="pw"></span>
<input type="password" name="password" autocomplete="current-password" autofocus required></label>
<input type="hidden" name="next" value="__NEXT__">
<button type="submit" data-k="enter"></button>
<p role="alert" id="err"></p>
</form>
<script>
/* the language of the site (key xivsim.site.lang, set by the header of the pages), else the browser's, else English */
const LOGIN_T = {
en: { pw: 'Site password', enter: 'Enter', bad: 'Wrong password.', wait: 'Too many tries. Wait a few minutes.' },
fr: { pw: 'Mot de passe du site', enter: 'Entrer', bad: 'Mot de passe incorrect.', wait: "Trop d'essais. Attends quelques minutes." },
de: { pw: 'Passwort der Website', enter: 'Anmelden', bad: 'Falsches Passwort.', wait: 'Zu viele Versuche. Bitte warte einige Minuten.' },
ja: { pw: 'サイトのパスワード', enter: 'ログイン', bad: 'パスワードが違います。', wait: '試行回数が多すぎます。数分待ってから、もう一度お試しください。' } };
let loginLang = 'en';
try { loginLang = localStorage.getItem('xivsim.site.lang') || ''; } catch (e) { loginLang = ''; }
if (!LOGIN_T[loginLang]) loginLang = (navigator.language || 'en').toLowerCase().slice(0, 2);
if (!LOGIN_T[loginLang]) loginLang = 'en';
const loginText = LOGIN_T[loginLang];
document.documentElement.lang = loginLang;
for (const e of document.querySelectorAll('[data-k]')) e.textContent = loginText[e.dataset.k];
const loginErr = new URLSearchParams(location.search).get('e');
if (loginErr === 'bad' || loginErr === 'wait') document.getElementById('err').textContent = loginText[loginErr];
</script>
</body></html>"""


def safe_next(target):
    """A local path to go back to after the login (never another site)."""
    return target if target and re.fullmatch(r"/[A-Za-z0-9_\-./?=&%]*", target) and not target.startswith("//") else "/"


def make_handler(site, verbose=False):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "xivsim-site"
        sys_version = ""

        def log_message(self, fmt, *args):
            if verbose:  # method, path (no query), status: never a header, a cookie nor a body
                sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

        def log_request(self, code="-", size="-"):
            self.log_message("%s %s %s", self.command, self.path.split("?")[0], str(code))

        # ---- answers ----
        def _send(self, status, body=b"", ctype="text/plain; charset=utf-8", headers=None, head_only=False):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "same-origin")  # not "no-referrer": it turns the Origin of the login POST into "null"
            self.send_header("X-Frame-Options", "SAMEORIGIN")
            hs = headers or {}
            if "Cache-Control" not in hs:
                self.send_header("Cache-Control", "no-store")
            for k, v in hs.items():
                self.send_header(k, v)
            self.end_headers()
            if body and not head_only and self.command != "HEAD":
                self.wfile.write(body)

        def _json(self, status, doc):
            self._send(status, json.dumps(doc).encode(), "application/json")

        def _redirect(self, to, headers=None):
            self._send(303, b"", headers={"Location": to, **(headers or {})})

        def _authed(self):
            if site.gate is None:
                return True
            for part in (self.headers.get("Cookie") or "").split(";"):
                k, _, v = part.strip().partition("=")
                if k == COOKIE and site.gate.valid(v):
                    return True
            return False

        def _same_origin(self):
            # browsers say where a request comes from (Sec-Fetch-Site); older ones and scripts only send Origin, or nothing
            sfs = self.headers.get("Sec-Fetch-Site")
            if sfs is not None:
                return sfs in ("same-origin", "none")
            o = self.headers.get("Origin")
            return o is None or urllib.parse.urlsplit(o).netloc == self.headers.get("Host")

        def _body(self, limit):
            try:
                n = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                n = -1
            if n < 0 or n > limit:
                return None
            return self.rfile.read(n) if n else b""

        # ---- files ----
        def _file(self, path, download=False, immutable=False, etag=None):
            """`etag`: the strong validator to announce (the SHA-256 of an archive, as the Worker does); `immutable`: the URL names
            these bytes (`/files/<name>?v=<sha256>`), so the browser may keep them for a year; otherwise the browser keeps what it
            read but asks again each time (`private, no-cache`: If-None-Match -> 304) : the content is behind the password."""
            try:
                st = path.stat()
            except OSError:
                return self._send(404, b"not found")
            ext = path.suffix.lower()
            ctype = MIME.get(ext) or mimetypes.guess_type(path.name)[0] or "application/octet-stream"
            base = {"Accept-Ranges": "bytes", "ETag": etag or f'"{st.st_mtime_ns:x}-{st.st_size:x}"',
                    "Cache-Control": "private, max-age=31536000, immutable" if immutable else "private, no-cache"}
            if download:
                base["Content-Disposition"] = f'attachment; filename="{path.name}"'
            # revalidation by exact tag (date + size, or SHA-256), not "modified since": putting an older build back must be seen too;
            # whatever the Range: the client that sends the tag holds these bytes
            if self.headers.get("If-None-Match") == base["ETag"]:
                self.send_response(304)
                for k, v in base.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            rng = self.headers.get("Range")
            # If-Range: the range only applies while the validator is still the current one, else the whole (new) file
            if rng and self.headers.get("If-Range") and self.headers.get("If-Range").strip() != base["ETag"]:
                rng = None
            m = re.fullmatch(r"bytes=(\d*)-(\d*)", rng.strip()) if rng else None
            if m and (m.group(1) or m.group(2)):
                size = st.st_size
                if m.group(1) == "":
                    start, end = max(0, size - int(m.group(2))), size - 1
                else:
                    start = int(m.group(1))
                    end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
                if start >= size or start > end:
                    return self._send(416, b"", headers={**base, "Content-Range": f"bytes */{size}"})
                self.send_response(206)
                for k, v in {**base, "Content-Type": ctype, "Content-Range": f"bytes {start}-{end}/{size}",
                             "Content-Length": str(end - start + 1), "X-Content-Type-Options": "nosniff"}.items():
                    self.send_header(k, v)
                self.end_headers()
                if self.command != "HEAD":
                    self._copy(path, start, end - start + 1)
                return
            gz_ok = "gzip" in (self.headers.get("Accept-Encoding") or "")
            side = Path(str(path) + ".gz")
            if gz_ok and side.is_file() and side.stat().st_mtime >= st.st_mtime:
                self.send_response(200)
                for k, v in {**base, "Content-Type": ctype, "Content-Encoding": "gzip", "Vary": "Accept-Encoding",
                             "X-Raw-Length": str(st.st_size), "Content-Length": str(side.stat().st_size)}.items():
                    self.send_header(k, v)
                self.end_headers()
                if self.command != "HEAD":
                    self._copy(side, 0, side.stat().st_size)
                return
            if gz_ok and ext in TEXT and st.st_size < 8_000_000:
                key = (str(path), st.st_mtime_ns)
                data = site._gz.get(key)
                if data is None:
                    data = site._gz[key] = gzip.compress(path.read_bytes(), 5)
                return self._send(200, data, ctype, {**base, "Content-Encoding": "gzip", "Vary": "Accept-Encoding", "X-Raw-Length": str(st.st_size)})
            self.send_response(200)
            for k, v in {**base, "Content-Type": ctype, "Content-Length": str(st.st_size), "X-Content-Type-Options": "nosniff"}.items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self._copy(path, 0, st.st_size)

        def _copy(self, path, start, length):
            with open(path, "rb") as f:
                f.seek(start)
                left = length
                while left > 0:
                    chunk = f.read(min(1 << 18, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)

        def _static(self, base, rel):
            """A file under `base` (no escape from it; a folder gives its index.html)."""
            rel = urllib.parse.unquote(rel).lstrip("/")
            target = (base / rel).resolve()
            if base.resolve() not in [target, *target.parents]:
                return self._send(404, b"not found")
            if target.is_dir():
                target = target / "index.html"
            if not target.is_file():
                return self._send(404, b"not found")
            return self._file(target)

        # ---- routes ----
        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            url = urllib.parse.urlsplit(self.path)
            path = url.path
            if path == "/api/check-update":
                status, body = check_update(url.query, site.root)
                return self._send(status, json.dumps(body).encode(), "application/json", headers={"Access-Control-Allow-Origin": "*"})
            if path == "/login":
                if site.gate is None or self._authed():
                    return self._redirect("/")
                q = urllib.parse.parse_qs(url.query)
                page = LOGIN_PAGE.replace("__NEXT__", safe_next((q.get("next") or ["/"])[0]))
                return self._send(200, page.encode(), "text/html; charset=utf-8")
            if not self._authed():
                wants_page = "text/html" in (self.headers.get("Accept") or "") and not path.startswith(("/api/", "/files/", "/data/"))
                if wants_page:
                    return self._redirect("/login?next=" + urllib.parse.quote(safe_next(self.path), safe=""))
                return self._send(401, b"login required", headers={"WWW-Authenticate": 'Cookie realm="xivsim"'})
            if path == "/api/site":
                return self._json(200, site.info())
            if site.profile == "public":
                if path.startswith("/packs/"):
                    return self._static(site.play_dir.parent / "packs", path[len("/packs/"):])
                if path.startswith("/data/") and path not in ("/data/index.json", "/data/help.json", "/data/tea.json", "/data/dsr.json"):
                    return self._send(404, b"not found")
                if path == "/play/pkg/xivsim_bg.wasm":
                    module = site.play_dir / "pkg/xivsim_bg.wasm.gz"
                    if not module.is_file():
                        return self._send(404, b"not found")
                    return self._send(200, module.read_bytes(), "application/wasm", {"Content-Encoding": "gzip"})
                if path in ("/play", "/play/") and not (site.play_dir / "index.html").is_file():
                    return self._redirect("/download.html")
            if path.startswith("/files/"):
                name = urllib.parse.unquote(path[len("/files/"):])
                entry = site.files().get(name)
                if not entry:
                    return self._send(404, b"not found")
                # same rule as the Worker (cloudflare/src/files.js): the SHA-256 is the strong ETag; `?v=<sha256>` pins the URL
                sha = site.sha256(entry[0])
                pinned = bool(sha) and urllib.parse.parse_qs(url.query).get("v") == [sha]
                return self._file(entry[0], download="dl=1" in url.query, immutable=pinned, etag=f'"{sha}"' if sha else None)
            if path.startswith("/data/"):
                return self._static(site.data_dir, path[len("/data/"):])
            if path == "/play":
                return self._redirect("/play/" + (("?" + url.query) if url.query else ""))
            if path.startswith("/play/"):
                return self._static(site.play_dir, path[len("/play/"):])
            return self._static(site.public_dir, path)

        def do_POST(self):
            url = urllib.parse.urlsplit(self.path)
            path = url.path
            if not self._same_origin():
                return self._send(403, b"cross-site request refused")
            if path == "/login" and site.gate is not None:
                addr = self.client_address[0]
                raw = self._body(4096)
                if raw is None:
                    return self._send(413, b"too large")
                form = urllib.parse.parse_qs(raw.decode("utf-8", "replace"))
                nxt = safe_next((form.get("next") or ["/"])[0])
                if site.gate.blocked(addr):
                    return self._send(429, b"too many tries", headers={"Retry-After": str(LOGIN_WINDOW_S)})
                if not site.gate.password_ok((form.get("password") or [""])[0]):
                    site.gate.failed(addr)
                    return self._redirect("/login?e=bad&next=" + urllib.parse.quote(nxt, safe=""))
                secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
                cookie = f"{COOKIE}={site.gate.issue()}; Path=/; Max-Age={COOKIE_DAYS * 86400}; HttpOnly; SameSite=Lax{secure}"
                return self._redirect(nxt, {"Set-Cookie": cookie})
            if path == "/logout":
                return self._redirect("/login", {"Set-Cookie": f"{COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"})
            if not self._authed():
                return self._send(401, b"login required")
            if path == "/api/fflogs":
                raw = self._body(65536)
                if raw is None:
                    return self._send(413, b"too large")
                try:
                    doc = json.loads(raw)
                    payload = {"query": str(doc["query"]), "variables": doc.get("variables") or {}}
                except (ValueError, KeyError, TypeError):
                    return self._json(400, {"error": "bad_request"})
                cid, sec = self.headers.get("X-FFLogs-Client-Id"), self.headers.get("X-FFLogs-Client-Secret")
                if not (cid and sec):
                    key = FFLogs.server_key() if site.gate else None
                    if not key:
                        return self._json(400, {"error": "no_key"})
                    cid, sec = key
                status, body = site.fflogs.query(cid, sec, payload)
                return self._send(status, body, "application/json")
            return self._send(404, b"not found")

    return Handler


def serve(site, bind="127.0.0.1", port=8770, verbose=False):
    srv = http.server.ThreadingHTTPServer((bind, port), make_handler(site, verbose))
    srv.daemon_threads = True
    return srv


def main():
    args = sys.argv[1:]
    port = next((int(a) for a in args if a.isdigit()), 8770)
    cfg = args[args.index("--config") + 1] if "--config" in args else None
    bind = args[args.index("--bind") + 1] if "--bind" in args else "127.0.0.1"
    site = Site(cfg)
    if not (site.data_dir / "index.json").is_file():
        print("site/data/index.json is missing: run `python -I site/build.py` first (the pages need it).", file=sys.stderr)
    srv = serve(site, bind, port, "--verbose" in args)
    files = site.files()
    print(f"xivsim site ({site.profile}) on http://{bind}:{port}/  -  {len(files)} file(s): {', '.join(files) or 'none'}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
