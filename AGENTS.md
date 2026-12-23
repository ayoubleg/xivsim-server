# Contributing to hosting and multiplayer

Start in `cloudflare/src/index.js` and trace the route to its owner. Keep public downloads and guest Play on GitHub Releases. Signed-in downloads and Play read the private R2 manifest. Test both views, login, logout and an unavailable GitHub asset. Never return a private URL or reuse a cached private response for a visitor.

For session work, check the [protocol](https://github.com/ayoubleg/xivsim/blob/main/docs/design/04-session-protocol.md). Test one host, two guests and a late join. For appearance changes, cover a cache hit and one missing file. File names and hashes come first. Only a client reporting a missing file should cause its transfer.

Use local Wrangler fixtures with test credentials. Follow [the README](README.md) to prepare sibling checkouts. Run `npm test` from `cloudflare/` and `python -I -m unittest discover -s tests` from `python/` for the local server. Keep tests isolated from production. Leave deployment to the maintainer.

## Submit for review

Use a fork and a topic branch from `main`. Review the staged diff and follow the [project contribution guide](https://github.com/ayoubleg/xivsim/blob/main/CONTRIBUTING.md). Submit a pull request with reproduction steps, checks run, results and any gaps. Coding assistants should prepare the PR text and open it when authorized. Preserve unrelated edits, stop only processes you started by PID and remove your temporary files.
