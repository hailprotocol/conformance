// Plain HTTP to 127.0.0.1 that keeps the `Host` header as given. The
// built in fetch replaces `Host` with the connection address, which would
// change the RFC 9421 `@target-uri` the target rebuilds.

import { request } from "node:http";
import { request as httpsRequest } from "node:https";

export interface LocalAnswer {
  status: number;
  /** Lower case names. */
  headers: Record<string, string>;
  body: Uint8Array;
}

// Live mode (HAIL_LIVE=1): port 443 means the target behind its real TLS
// endpoint. The request goes over HTTPS to the host in `Host`, with that host
// as SNI, so the target sees what a remote homeserver would send.
const live = process.env.HAIL_LIVE === "1";

export function localRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: Uint8Array,
): Promise<LocalAnswer> {
  return new Promise((ok, fail) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
    if (body && body.length > 0) out["content-length"] = String(body.length);
    const tls = live && port === 443;
    const host = tls ? (out.host ?? "").replace(/:\d+$/, "") : "127.0.0.1";
    const send = tls ? httpsRequest : request;
    const req = send({ host, port, method, path, headers: out, servername: host }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const h: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") h[k.toLowerCase()] = v;
          else if (Array.isArray(v)) h[k.toLowerCase()] = v.join(", ");
        }
        ok({
          status: res.statusCode ?? 0,
          headers: h,
          body: new Uint8Array(Buffer.concat(chunks)),
        });
      });
      res.on("error", fail);
    });
    req.on("error", fail);
    if (body && body.length > 0) req.write(body);
    req.end();
  });
}
