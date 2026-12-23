import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { githubWasm } from '../src/github-wasm.js';

test('only the pinned GitHub WASM is served and credentials stay at the site', async () => {
  const bytes = gzipSync(Buffer.from('0061736d01000000', 'hex'));
  const release = { version: 'v0.1.29', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const env = { ASSETS: { fetch: () => Response.json(release) } };
  const request = new Request('https://sim.test/play/pkg/xivsim_bg.wasm?v=other', { headers: { cookie: 'local', authorization: 'local' } });
  const result = await githubWasm(request, env, false, (url, init) => {
    assert.equal(url, 'https://github.com/ayoubleg/xivsim/releases/download/v0.1.29/xivsim_bg.wasm.gz');
    assert.ok(!init.headers.cookie && !init.headers.authorization);
    return new Response(bytes);
  });
  assert.equal(result.status, 200);
  assert.ok(WebAssembly.validate(await result.arrayBuffer()));
  assert.equal((await githubWasm(request, env, true, () => new Response(null, { status: 404 }))).status, 404);
  assert.equal((await githubWasm(request, env, false, () => new Response(Buffer.alloc(bytes.length)))).status, 502);
});
