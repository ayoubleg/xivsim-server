# xivsim-server

Server side of [xivsim](https://github.com/ayoubleg/xivsim) for the web:

- `cloudflare/` : a Cloudflare Worker (Durable Objects) that serves the site behind a shared password, relays multiplayer
  sessions, serves the pack archives from a private R2 bucket and relays FF Logs queries. Free-plan design. Tests: `npm test`.
- `python/` : the same site server as a standard-library Python program, for local use and tests.

Nothing is deployed by a script of this repository, and no account identifier, domain or secret is stored in it: secrets are
typed with `wrangler secret put`, settings live in `cloudflare/wrangler.toml`.

## Build and test

```sh
cd cloudflare && npm install && npm test                # Worker tests (local workerd); needs XIVSIM_SITE_ROOT with the built site data, see below
python -I -m unittest discover -s python/tests          # Python server tests
```

The scripts that stage static assets (`cloudflare/scripts/stage-web.mjs`) and publish a release (`upload-release.mjs`)
read the other repositories: copy `.env.example` to `.env` and set `XIVSIM_ROOT` (checkout of xivsim) and `XIVSIM_SITE_ROOT`
(checkout of xivsim-site, with its `data/` built by `python -I build.py`: the Worker tests serve it). Design notes: `docs/tech/cloudflare.md`, `docs/tech/multiplayer.md`.

## Related repositories

[xivsim](https://github.com/ayoubleg/xivsim), [xivsim-site](https://github.com/ayoubleg/xivsim-site),
[xivsim-extract](https://github.com/ayoubleg/xivsim-extract).

## Licence

GPL-3.0-only (`LICENSE`, `NOTICE.md`; the main notice is in the xivsim repository).

FINAL FANTASY is a registered trademark of Square Enix Holdings Co., Ltd. This repository contains no file from the game and is
not affiliated with or endorsed by SQUARE ENIX.
