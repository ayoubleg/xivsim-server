# XIVSim · Multiplayer and website hosting

[Play](https://xivsim.raidslop.workers.dev/play/) · [Simulator](https://github.com/ayoubleg/xivsim) · [Contributing](AGENTS.md)

The desktop release and the hosted web player use the public relay at `wss://xivsim.raidslop.workers.dev`.
Create a session and share the invitation link or code. Hosting your own server is optional.
The standalone Rust relay source lives in [xivsim/server](https://github.com/ayoubleg/xivsim/tree/main/server).

Server side of [xivsim](https://github.com/ayoubleg/xivsim) for the web:

- `cloudflare/` : a Cloudflare Worker (Durable Objects) that serves the site behind a shared password, relays multiplayer
  sessions, serves the pack archives from a private R2 bucket and relays FF Logs queries. Free-plan design. Tests: `npm test`.
- `python/` : the same site server as a standard-library Python program, for local use and tests.

The private profile uses `cloudflare/wrangler.toml`. Keep secrets in Wrangler.

## Combined website

Run `npm run stage:shared` and `npm run check:shared` in `cloudflare/` after preparing the site and web build.
Use `npm run dev:shared` with a local `SITE_PASSWORD` to preview both views. The deployment command
`npm run deploy:shared` targets the existing `xivsim` Worker. Guests see GitHub Releases. Signing in
enables the private R2 catalog and loads Play from R2 even if GitHub is offline. Guests load
`xivsim_bg.wasm.gz` from GitHub Releases. Missing releases return 404 for guests. Check that the
two builds have identical `xivsim.js` bindings before deployment. Staging records the compressed size
and SHA-256 alongside the JS and excludes the WASM from the upload.

## Standalone public website

The separate `xivsim-public` Worker has its own relay and static assets. It uses no R2 bucket or shared password.
Both public views use `cloudflare/src/public-releases.json`. Its tags and asset names determine the direct
download URLs and release pages. Verify the files on GitHub before changing `pending` to `false`.

Set a separate `SKIN_SECRET` for the public Worker to enable appearance sharing. Without it, sessions use
default characters. Each session has a 128 MiB SQLite cache that expires after one hour without a plan request.
Both profiles require another viewer in the session to report a missing hash before granting a new upload.

Build the site data and run `tools/build-web.ps1 -Manifests` in the simulator checkout using
[xivsim-tools](https://github.com/ayoubleg/xivsim-tools). Set `XIVSIM_ROOT` and `XIVSIM_SITE_ROOT` as described below.
Then run these commands from `cloudflare/`.

```sh
npm run stage:public
npm run check:public
npm run dev:public
```

Use `npm run deploy:public` only when ready to publish. For Python preview from the repository root run
`python -I python/serve.py --config python/site.public.toml`.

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
