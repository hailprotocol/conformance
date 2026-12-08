// The suite side of the network. One local HTTP server answers for every
// host the suite plays (example.org and its sub names), keeps a log of what
// the target asked, and an outgoing transport that reaches the target with
// the `Host` and `https://` target URI it would have in production.

import { createServer, type Server } from "node:http";
import type { Dns, Http, HttpRequest, HttpResponse, SrvAnswer } from "@hailprotocol/client";
import { localRequest } from "./http.ts";

/** One request the suite received. */
export interface Seen {
  host: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** Answers requests for one virtual host. */
export type VirtualHost = (request: Request, seen: Seen) => Promise<Response>;

/** Decides the fate of one outgoing request: send it, or fail it as if the network did. */
export type Outgoing = (request: HttpRequest) => "send" | "drop";

const hostOnly = (authority: string): string => authority.toLowerCase().replace(/:\d+$/, "");

/** The local server for all suite hosts. */
export class SuiteNet {
  readonly log: Seen[] = [];
  readonly #hosts = new Map<string, VirtualHost>();
  #server: Server | undefined;
  port = 0;

  /** Serves a host name (without port). */
  serve(host: string, handler: VirtualHost): void {
    this.#hosts.set(host.toLowerCase(), handler);
  }

  /** Requests whose `Host` names this host (port ignored). */
  seenBy(host: string): Seen[] {
    return this.log.filter((s) => hostOnly(s.host) === host.toLowerCase());
  }

  async start(): Promise<number> {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void (async () => {
          const host = req.headers.host ?? "";
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers[k] = v;
            else if (Array.isArray(v)) headers[k] = v.join(", ");
          }
          const seen: Seen = {
            host,
            method: req.method ?? "GET",
            path: req.url ?? "/",
            headers,
            body: Buffer.concat(chunks),
          };
          this.log.push(seen);
          const handler = this.#hosts.get(hostOnly(host));
          let answer: Response;
          try {
            if (!handler) answer = new Response("no such host", { status: 421 });
            else {
              const init: RequestInit = { method: seen.method, headers: new Headers(headers) };
              if (seen.method !== "GET" && seen.method !== "HEAD")
                init.body = seen.body as BodyInit;
              answer = await handler(new Request(`https://${host}${seen.path}`, init), seen);
            }
          } catch (e) {
            answer = new Response(JSON.stringify({ code: "X_SUITE", message: String(e) }), {
              status: 500,
            });
          }
          const out: Record<string, string> = {};
          answer.headers.forEach((v, k) => {
            out[k] = v;
          });
          res.writeHead(answer.status, out);
          res.end(Buffer.from(await answer.arrayBuffer()));
        })();
      });
    });
    await new Promise<void>((ok) => this.#server?.listen(0, "127.0.0.1", ok));
    const a = this.#server.address();
    this.port = typeof a === "object" && a ? a.port : 0;
    return this.port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((ok) => {
      if (!this.#server) ok();
      else {
        this.#server.closeAllConnections();
        this.#server.close(() => ok());
      }
    });
  }
}

/** Where the suite sends its own requests: host name to local port. */
export class SuiteTransport implements Http {
  readonly routes = new Map<string, number>();
  readonly sent: HttpRequest[] = [];
  #rules: Outgoing[] = [];

  /** Adds a rule that sees every outgoing request; the first `drop` wins. */
  intercept(rule: Outgoing): () => void {
    this.#rules.push(rule);
    return () => {
      this.#rules = this.#rules.filter((r) => r !== rule);
    };
  }

  async send(request: HttpRequest): Promise<HttpResponse> {
    for (const rule of this.#rules) {
      if (rule(request) === "drop") throw new Error("dropped by the conformance suite");
    }
    this.sent.push(request);
    const rest = request.url.replace(/^https:\/\//, "");
    const slash = rest.indexOf("/");
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    const path = slash < 0 ? "/" : rest.slice(slash);
    const port = this.routes.get(hostOnly(authority));
    if (port === undefined) throw new Error(`connection refused: ${authority}`);
    return localRequest(
      port,
      request.method,
      path,
      { ...request.headers, host: authority },
      request.body,
    );
  }
}

/** DNS answers the suite gives itself and the target. */
export class Zone implements Dns {
  readonly addressMap: Record<string, string[]> = {};
  readonly srvMap: Record<string, SrvAnswer> = {};

  async srv(name: string): Promise<SrvAnswer> {
    return this.srvMap[name] ?? { records: [], ttlS: 3600 };
  }

  async addresses(host: string): Promise<string[]> {
    const list = this.addressMap[host.toLowerCase()];
    if (!list) throw new Error(`NXDOMAIN ${host}`);
    return list;
  }
}
