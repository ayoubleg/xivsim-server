// AWS Signature Version 4, query-string form ("presigned URL"), for a GET or HEAD on ONE object of the R2 S3 endpoint.
// WebCrypto only (works in the Worker and in Node 22). Only `host` is signed, so the browser may add its own `Range`
// header to the signed URL (docs/tech/cloudflare.md). The R2 key pair never leaves the Worker: only the URL does.
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

/** S3 URI encoding: everything but A-Z a-z 0-9 - _ . ~ is %XX (UTF-8); `/` kept when `keepSlash`. */
export function uriEncode(s, keepSlash = false) {
  const e = encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return keepSlash ? e.replaceAll("%2F", "/") : e;
}

const stamp = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/**
 * A presigned URL. `path` is the raw object path (`/bucket/key` for R2 path-style), encoded here.
 * `query` = extra signed parameters (e.g. `response-content-disposition`).
 */
export async function presign({ accessKeyId, secretAccessKey, host, path, expires, method = "GET", region = "auto", service = "s3", date = new Date(), query = {} }) {
  const amzDate = stamp(date);
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const params = {
    ...query,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": "host",
  };
  const cq = Object.entries(params)
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const cpath = uriEncode(path, true);
  const creq = `${method}\n${cpath}\n${cq}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const sts = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${hex(await crypto.subtle.digest("SHA-256", enc.encode(creq)))}`;
  let k = await hmac("AWS4" + secretAccessKey, day);
  k = await hmac(k, region);
  k = await hmac(k, service);
  k = await hmac(k, "aws4_request");
  const sig = hex(await hmac(k, sts));
  return `https://${host}${cpath}?${cq}&X-Amz-Signature=${sig}`;
}
