"""Tests of the site server: the gate (pages, wasm, archives, byte ranges, API), the cookie, the public profile and the
FF Logs relay (against a fake FF Logs on the loopback). No network, no real secret: the password is random, in memory.

Run: python -I -m unittest discover -s site/tests -v      (from the repository root)
"""
import http.client
import http.server
import json
import secrets
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import serve  # noqa: E402


def fake_xpk(public):
    """The head of an archive as `pack build` writes it: a stored `xpk.toml` first entry (enough for the public check)."""
    name = b"xpk.toml"
    body = f"format = 1\nid = \"tea\"\npublic = {'true' if public else 'false'}\n".encode()
    head = b"PK\x03\x04" + b"\x00" * 22 + len(name).to_bytes(2, "little") + b"\x00\x00"
    return head + name + body + bytes(range(256)) * 8


class FakeFFLogs(http.server.BaseHTTPRequestHandler):
    seen = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        FakeFFLogs.seen.append((self.path, self.headers.get("Authorization", ""), body))
        if self.path == "/oauth/token":
            ok = self.headers.get("Authorization", "").startswith("Basic ") and body == b"grant_type=client_credentials"
            good = self.headers.get("Authorization") == "Basic " + __import__("base64").b64encode(b"id-ok:sec-ok").decode()
            out = json.dumps({"access_token": "tok", "expires_in": 3600} if ok and good else {"error": "invalid_client"}).encode()
            self.send_response(200 if ok and good else 401)
        else:
            out = json.dumps({"data": {"echo": json.loads(body)["query"]}}).encode()
            self.send_response(200 if self.headers.get("Authorization") == "Bearer tok" else 401)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)


class Base(unittest.TestCase):
    profile = "private"

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        root = Path(cls.tmp.name)
        for d in ("pages", "data", "play/pkg", "dist"):
            (root / d).mkdir(parents=True)
        (root / "pages/index.html").write_text("<p>home</p>", encoding="utf-8")
        (root / "data/index.json").write_text("{}", encoding="utf-8")
        (root / "play/index.html").write_text("<p>play</p>", encoding="utf-8")
        (root / "play/pkg/xivsim_bg.wasm").write_bytes(b"\0asm" + b"x" * 100)
        (root / "dist/tea.xpk").write_bytes(fake_xpk(False))
        (root / "dist/tea-public.xpk").write_bytes(fake_xpk(True))
        (root / "dist/xivsim.exe").write_bytes(b"MZ" + b"e" * 50)
        (root / "secret.txt").write_text("outside the allowlist", encoding="utf-8")
        (root / "site.toml").write_text(
            f'profile = "{cls.profile}"\n[dirs]\npages = "pages"\ndata = "data"\nplay = "play"\n'
            '[[pack]]\nfight = "tea"\nfile = "dist/tea.xpk"\npublic_file = "dist/tea-public.xpk"\n'
            '[[download]]\nplatform = "windows"\nname = "xivsim.exe"\nfile = ["dist/xivsim.exe"]\n'
            '[[download]]\nplatform = "linux"\nname = "xivsim"\nfile = ["dist/none"]\n', encoding="utf-8")
        cls.fake = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeFFLogs)
        threading.Thread(target=cls.fake.serve_forever, daemon=True).start()
        fp = cls.fake.server_address[1]
        cls.password = secrets.token_urlsafe(18)
        cls.site = serve.Site(root / "site.toml", password=cls.password, root=root,
                              fflogs=serve.FFLogs(f"http://127.0.0.1:{fp}/oauth/token", f"http://127.0.0.1:{fp}/api/v2/client"))
        cls.srv = serve.serve(cls.site, "127.0.0.1", 0)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.fake.shutdown()
        cls.fake.server_close()
        cls.tmp.cleanup()

    def req(self, method, path, body=None, headers=None, cookie=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        h = dict(headers or {})
        if cookie:
            h["Cookie"] = cookie
        c.request(method, path, body=body, headers=h)
        r = c.getresponse()
        data = r.read()
        c.close()
        return r, data

    def login(self):
        r, _ = self.req("POST", "/login", body=f"password={self.password}&next=/", headers={"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(r.status, 303)
        return r.getheader("Set-Cookie").split(";")[0]


class PrivateGate(Base):
    def test_everything_is_locked_without_the_cookie(self):
        for path in ("/", "/index.html", "/play/", "/play/pkg/xivsim_bg.wasm", "/files/tea.xpk", "/files/xivsim.exe",
                     "/data/index.json", "/api/site", "/nothing"):
            r, data = self.req("GET", path)
            self.assertEqual(r.status, 401, path)
            self.assertNotIn(b"home", data)
        r, data = self.req("GET", "/files/tea.xpk", headers={"Range": "bytes=0-63"})
        self.assertEqual(r.status, 401)
        self.assertNotIn(b"xpk.toml", data)
        r, _ = self.req("HEAD", "/files/tea.xpk")
        self.assertEqual(r.status, 401)
        r, _ = self.req("POST", "/api/fflogs", body=b"{}")
        self.assertEqual(r.status, 401)

    def test_a_browser_is_sent_to_the_login_form(self):
        r, _ = self.req("GET", "/strats.html?x=1", headers={"Accept": "text/html"})
        self.assertEqual(r.status, 303)
        self.assertEqual(r.getheader("Location"), "/login?next=%2Fstrats.html%3Fx%3D1")
        r, data = self.req("GET", "/login")
        self.assertEqual(r.status, 200)
        self.assertIn(b'type="password"', data)
        self.assertNotIn(self.password.encode(), data)

    def test_wrong_password_gives_no_cookie(self):
        r, _ = self.req("POST", "/login", body="password=nope&next=/", headers={"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(r.status, 303)
        self.assertIn("e=bad", r.getheader("Location"))
        self.assertIsNone(r.getheader("Set-Cookie"))

    def test_login_opens_pages_wasm_archive_and_ranges(self):
        cookie = self.login()
        self.assertIn("HttpOnly", self.req("POST", "/login", body=f"password={self.password}", headers={"Content-Type": "application/x-www-form-urlencoded"})[0].getheader("Set-Cookie"))
        r, data = self.req("GET", "/", cookie=cookie)
        self.assertEqual((r.status, data), (200, b"<p>home</p>"))
        r, data = self.req("GET", "/play/pkg/xivsim_bg.wasm", cookie=cookie)
        self.assertEqual((r.status, r.getheader("Content-Type"), data[:4]), (200, "application/wasm", b"\0asm"))
        full = fake_xpk(False)
        r, data = self.req("GET", "/files/tea.xpk", cookie=cookie)
        self.assertEqual((r.status, data), (200, full))
        self.assertEqual(r.getheader("Accept-Ranges"), "bytes")
        r, data = self.req("GET", "/files/tea.xpk", headers={"Range": "bytes=10-49"}, cookie=cookie)
        self.assertEqual((r.status, data, r.getheader("Content-Range")), (206, full[10:50], f"bytes 10-49/{len(full)}"))
        r, data = self.req("GET", "/files/tea.xpk", headers={"Range": "bytes=-100"}, cookie=cookie)
        self.assertEqual((r.status, data), (206, full[-100:]))
        r, data = self.req("GET", "/files/tea.xpk", headers={"Range": f"bytes={len(full) - 5}-"}, cookie=cookie)
        self.assertEqual((r.status, data), (206, full[-5:]))
        r, _ = self.req("GET", "/files/tea.xpk", headers={"Range": f"bytes={len(full)}-"}, cookie=cookie)
        self.assertEqual((r.status, r.getheader("Content-Range")), (416, f"bytes */{len(full)}"))
        tag = self.req("GET", "/", cookie=cookie)[0].getheader("ETag")
        self.assertEqual(self.req("GET", "/", cookie=cookie, headers={"If-None-Match": tag})[0].status, 304)
        self.assertEqual(self.req("GET", "/", cookie=cookie, headers={"If-None-Match": '"other"'})[0].status, 200)
        r, _ = self.req("GET", "/files/xivsim.exe?dl=1", cookie=cookie)
        self.assertIn("attachment", r.getheader("Content-Disposition"))

    def test_archive_headers_are_those_of_the_worker(self):
        """`/files/*` (docs/tech/site.md "Cache"): strong ETag = SHA-256, `private, no-cache`, immutable only with `?v=<sha256>`,
        304 whatever the Range, If-Range of another tag = the whole file."""
        import hashlib
        cookie = self.login()
        full = fake_xpk(False)
        sha = hashlib.sha256(full).hexdigest()
        for _ in range(100):  # the first SHA-256 runs in the background
            r, _ = self.req("GET", "/files/tea.xpk", headers={"Range": "bytes=0-9"}, cookie=cookie)
            if r.getheader("ETag") == f'"{sha}"':
                break
            time.sleep(0.05)
        self.assertEqual(r.getheader("ETag"), f'"{sha}"')
        self.assertEqual(r.getheader("Cache-Control"), "private, no-cache")
        self.assertEqual(r.getheader("Accept-Ranges"), "bytes")
        r, data = self.req("GET", "/files/tea.xpk?v=" + sha, headers={"Range": "bytes=0-9"}, cookie=cookie)
        self.assertEqual((r.status, r.getheader("Cache-Control")), (206, "private, max-age=31536000, immutable"))
        r, _ = self.req("GET", "/files/tea.xpk?v=" + "0" * 64, headers={"Range": "bytes=0-9"}, cookie=cookie)
        self.assertEqual(r.getheader("Cache-Control"), "private, no-cache", "a ?v= that is not the current hash pins nothing")
        r, data = self.req("GET", "/files/tea.xpk", headers={"If-None-Match": f'"{sha}"', "Range": "bytes=0-9"}, cookie=cookie)
        self.assertEqual((r.status, data), (304, b""))
        r, data = self.req("GET", "/files/tea.xpk", headers={"If-Range": f'"{sha}"', "Range": "bytes=0-9"}, cookie=cookie)
        self.assertEqual((r.status, data), (206, full[:10]))
        r, data = self.req("GET", "/files/tea.xpk", headers={"If-Range": '"old"', "Range": "bytes=0-9"}, cookie=cookie)
        self.assertEqual((r.status, data), (200, full))

    def test_only_listed_files_are_reachable(self):
        cookie = self.login()
        for path in ("/files/secret.txt", "/files/../secret.txt", "/files/other.xpk", "/..%2Fsecret.txt", "/play/..%2F..%2Fsecret.txt",
                     "/data/..%2Fsite.toml", "/site.toml"):
            r, data = self.req("GET", path, cookie=cookie)
            self.assertEqual(r.status, 404, path)
            self.assertNotIn(b"allowlist", data)

    def test_forged_and_expired_cookies_are_refused(self):
        cookie = self.login()
        name, value = cookie.split("=", 1)
        v1, exp, sig = value.split(".")
        forged = f"{name}={v1}.{int(exp) + 1}.{sig}"
        self.assertEqual(self.req("GET", "/", cookie=forged)[0].status, 401)
        self.assertEqual(self.req("GET", "/", cookie=f"{name}={v1}.{exp}.{'0' * 64}")[0].status, 401)
        old = self.site.gate.issue(now=time.time() - 40 * 86400)
        self.assertEqual(self.req("GET", "/", cookie=f"{name}={old}")[0].status, 401)
        other = serve.Gate("another password").issue()
        self.assertEqual(self.req("GET", "/", cookie=f"{name}={other}")[0].status, 401)

    def test_site_info_lists_files_without_secrets(self):
        cookie = self.login()
        r, data = self.req("GET", "/api/site", cookie=cookie)
        doc = json.loads(data)
        self.assertEqual(doc["profile"], "private")
        # the private site offers the full archive first, then the public one
        self.assertEqual([(p["name"], p["public"]) for p in doc["packs"]], [("tea.xpk", False), ("tea-public.xpk", True)])
        self.assertEqual({p["platform"]: p["name"] for p in doc["programs"]}, {"windows": "xivsim.exe", "linux": None})
        self.assertNotIn(self.password, data.decode())

    def test_cross_site_post_is_refused(self):
        r, _ = self.req("POST", "/login", body=f"password={self.password}", headers={"Origin": "http://evil.example", "Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(r.status, 403)
        form = {"Content-Type": "application/x-www-form-urlencoded"}
        r, _ = self.req("POST", "/login", body=f"password={self.password}", headers={**form, "Sec-Fetch-Site": "cross-site"})
        self.assertEqual(r.status, 403)
        # a browser's own form post: same-origin, whatever the Origin header says
        r, _ = self.req("POST", "/login", body=f"password={self.password}", headers={**form, "Sec-Fetch-Site": "same-origin", "Origin": "null"})
        self.assertEqual(r.status, 303)
        self.assertIsNotNone(r.getheader("Set-Cookie"))
        self.assertEqual(self.req("GET", "/login")[0].getheader("Referrer-Policy"), "same-origin")

    def test_fflogs_relay_uses_the_key_of_the_request(self):
        cookie = self.login()
        FakeFFLogs.seen.clear()
        body = json.dumps({"query": "{ rateLimitData { limitPerHour } }"})
        r, data = self.req("POST", "/api/fflogs", body=body, cookie=cookie, headers={"X-FFLogs-Client-Id": "id-ok", "X-FFLogs-Client-Secret": "sec-ok"})
        self.assertEqual(r.status, 200)
        self.assertEqual(json.loads(data)["data"]["echo"], "{ rateLimitData { limitPerHour } }")
        self.assertEqual([p for p, _, _ in FakeFFLogs.seen], ["/oauth/token", "/api/v2/client"])
        self.req("POST", "/api/fflogs", body=body, cookie=cookie, headers={"X-FFLogs-Client-Id": "id-ok", "X-FFLogs-Client-Secret": "sec-ok"})
        self.assertEqual(len(FakeFFLogs.seen), 3, "the token is cached")
        r, data = self.req("POST", "/api/fflogs", body=body, cookie=cookie, headers={"X-FFLogs-Client-Id": "id-ok", "X-FFLogs-Client-Secret": "wrong"})
        self.assertEqual((r.status, json.loads(data)["error"]), (401, "fflogs_auth"))
        r, _ = self.req("POST", "/api/fflogs", body="not json", cookie=cookie, headers={"X-FFLogs-Client-Id": "id-ok", "X-FFLogs-Client-Secret": "sec-ok"})
        self.assertEqual(r.status, 400)


class LoginThrottle(Base):
    def test_too_many_wrong_tries_are_blocked(self):
        for _ in range(serve.LOGIN_TRIES):
            r, _ = self.req("POST", "/login", body="password=x", headers={"Content-Type": "application/x-www-form-urlencoded"})
            self.assertEqual(r.status, 303)
        r, _ = self.req("POST", "/login", body=f"password={self.password}", headers={"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(r.status, 429)


class PublicProfile(Base):
    profile = "public"

    def test_public_downloads_ignore_even_configured_local_files(self):
        r, data = self.req("GET", "/")
        self.assertEqual((r.status, data), (200, b"<p>home</p>"))
        doc = json.loads(self.req("GET", "/api/site")[1])
        self.assertEqual((doc["profile"], doc["packs"], doc["programs"]), ("public", [], []))
        self.assertEqual(doc["releases"]["sim"], "https://github.com/ayoubleg/xivsim/releases")
        self.assertEqual(doc["releases"]["extract"], "https://github.com/ayoubleg/xivsim-extract/releases")
        for path in ("/files/tea-public.xpk", "/files/tea.xpk", "/files/xivsim.exe?dl=1", "/manifest.json", "/api/xpk-url/tea.xpk"):
            self.assertEqual(self.req("GET", path)[0].status, 404)

    def test_a_private_archive_named_as_public_is_refused(self):
        p = Path(self.tmp.name) / "dist/tea-public.xpk"
        keep = p.read_bytes()
        try:
            p.write_bytes(fake_xpk(False))
            self.assertEqual(self.req("GET", "/files/tea-public.xpk")[0].status, 404)
            self.assertEqual(json.loads(self.req("GET", "/api/site")[1])["packs"], [])
        finally:
            p.write_bytes(keep)


class NoPassword(unittest.TestCase):
    def test_private_site_refuses_to_start_without_a_password(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "site.toml"
            cfg.write_text('profile = "private"\n', encoding="utf-8")
            with self.assertRaises(SystemExit):
                serve.Site(cfg, password="", root=tmp)


if __name__ == "__main__":
    unittest.main()
