// Same-origin delivery lets the browser compile a GitHub release without requiring CORS
// on GitHub's redirect. The release tag and checksum come from the deployed JS build.
const fail = status => new Response(null, { status, headers: { "cache-control": "no-store" } });

export async function githubWasm(request, env, head, get = fetch) {
  try {
    const meta = await env.ASSETS.fetch(new URL("/play/pkg/wasm-release.json", request.url).href);
    if (!meta.ok) return fail(404);
    const { version, size, sha256 } = await meta.json();
    if (!/^v\d+\.\d+\.\d+$/.test(version) || !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(size) || size <= 0 || size > 25 * 1024 * 1024) return fail(502);
    const url = "https://github.com/ayoubleg/xivsim/releases/download/" + version + "/xivsim_bg.wasm.gz";
    // Never forward the browser's cookie, credentials, query or range to the upstream.
    const upstream = await get(url, {
      method: head ? "HEAD" : "GET", redirect: "follow",
      headers: { "user-agent": "xivsim-web", "accept-encoding": "identity" },
    });
    if (upstream.status !== 200) {
      await upstream.body?.cancel();
      return fail(upstream.status === 404 ? 404 : 502);
    }
    if (upstream.headers.has("content-length") && Number(upstream.headers.get("content-length")) !== size) {
      await upstream.body?.cancel();
      return fail(502);
    }
    const headers = new Headers({ "content-type": "application/wasm", "cache-control": "no-cache", vary: "Cookie, Accept-Encoding" });
    if (head) return new Response(null, { headers });
    const bytes = await upstream.arrayBuffer();
    if (bytes.byteLength !== size) return fail(502);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (Array.from(digest, b => b.toString(16).padStart(2, "0")).join("") !== sha256) return fail(502);
    if (/gzip/.test(request.headers.get("accept-encoding") || "")) {
      headers.set("content-encoding", "gzip");
      return new Response(bytes, { headers, encodeBody: "manual" });
    }
    return new Response(new Response(bytes).body.pipeThrough(new DecompressionStream("gzip")), { headers });
  } catch {
    return fail(502);
  }
}
