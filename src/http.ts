// Plain HTTP to 127.0.0.1 that keeps the `Host` header as given. The
// built in fetch replaces `Host` with the connection address, which would
// change the RFC 9421 `@target-uri` the target rebuilds.

import { request } from "node:http";

export interface LocalAnswer {
  status: number;
  /** Lower case names. */
  headers: Record<string, string>;
  body: Uint8Array;
}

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
    const req = request({ host: "127.0.0.1", port, method, path, headers: out }, (res) => {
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
