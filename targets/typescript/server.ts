// A Hail homeserver built on hailprotocol/typescript-sdk, wrapped in the
// test mode contract of this suite (README, "Target contract"):
//
// - the federation API on one port, plain HTTP as behind a TLS proxy,
// - a control API on another port (POST /control, one JSON command),
// - one JSON line on stdout with both ports, then serve until stdin closes.
//
// Environment: HAIL_SERVER_NAME (default example.com) and HAIL_API_HOST
// (default hail.example.com; equal to the server name for no delegation).

import { createServer } from "node:http";
import type { Dns, Http, SrvAnswer } from "@hailprotocol/client";
import {
  type Approval,
  type ContactPolicy,
  type ConversationId,
  type GrantId,
  HailError,
  type Handle,
  type Opaque,
  type Part,
  type PrincipalId,
  parseServerName,
  type Scope,
  type ServerName,
  SigningKey,
  type SkillId,
  type TaskId,
} from "@hailprotocol/core";
import {
  type Agent,
  federationHandler,
  Homeserver,
  MemoryStore,
  type OwnerAnswerKind,
  type TaskInput,
  type TaskOutput,
} from "@hailprotocol/server";
import { nodeListener } from "@hailprotocol/server/node";
import { localRequest } from "../../src/http.ts";

const serverName = process.env.HAIL_SERVER_NAME ?? "example.com";
const apiHost = process.env.HAIL_API_HOST ?? "hail.example.com";

/** Network table set by the `network` command. */
interface Table {
  routes: Record<string, number>;
  addresses: Record<string, string[]>;
  srv: Record<string, SrvAnswer>;
}
const table: Table = { routes: {}, addresses: {}, srv: {} };

/** Sends `https://host[:port]/path` to `http://127.0.0.1:<route>/path` and keeps the `Host`. */
const http: Http = {
  async send(request) {
    const rest = request.url.replace(/^https:\/\//, "");
    const slash = rest.indexOf("/");
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    const path = slash < 0 ? "/" : rest.slice(slash);
    const host = authority.replace(/:\d+$/, "");
    const port = table.routes[host];
    if (port === undefined) throw new Error(`connection refused: ${authority}`);
    const headers: Record<string, string> = { ...request.headers, host: authority };
    return localRequest(port, request.method, path, headers, request.body);
  },
};

const dns: Dns = {
  async srv(name) {
    return table.srv[name] ?? { records: [], ttlS: 3600 };
  },
  async addresses(host) {
    const list = table.addresses[host];
    if (!list) throw new Error(`NXDOMAIN ${host}`);
    return list;
  },
};

const SKILL = "schedule.find-time" as SkillId;

/** The test agent: one artifact echoing the input, then completed. */
class Scheduler implements Agent {
  perform(task: TaskInput): TaskOutput {
    const asked = task.input.map((p) => p.text ?? "").join(" ");
    return {
      artifacts: [
        {
          artifactId: "slot-1",
          name: "Proposed slot",
          parts: [{ text: `Tuesday 15:00 works. You asked: ${asked}` }],
        },
      ],
      state: "TASK_STATE_COMPLETED",
      message: [{ text: "Done." }],
    };
  }
}

const hs = new Homeserver(
  {
    serverName,
    apiHost,
    key: SigningKey.generate(serverName, "ed25519:2026a"),
    software: { name: "hailprotocol-typescript", version: "0.1.0" },
  },
  { store: new MemoryStore(), http, dns },
);

type Cmd = Record<string, unknown>;
const str = (v: Cmd, k: string): string => {
  const x = v[k];
  if (typeof x !== "string") throw new Error(`${k} is missing`);
  return x;
};
const opt = (v: Cmd, k: string): string | undefined =>
  typeof v[k] === "string" ? (v[k] as string) : undefined;

async function run(v: Cmd): Promise<unknown> {
  switch (str(v, "cmd")) {
    case "info":
      return {
        serverName: hs.serverName,
        apiHost,
        software: hs.config.software,
        levels: ["core"],
      };
    case "network": {
      table.routes = (v.routes as Table["routes"]) ?? {};
      table.addresses = (v.addresses as Table["addresses"]) ?? {};
      table.srv = (v.srv as Table["srv"]) ?? {};
      return null;
    }
    case "newPair": {
      const localpart = str(v, "localpart");
      const owner = await hs.createPerson(localpart, localpart);
      const agent = await hs.createAgent(
        `${localpart}.assistant`,
        owner,
        `Assistant of ${localpart}`,
        [
          {
            id: SKILL,
            name: "Find a meeting time",
            description: "Finds a free slot in the calendar of its owner.",
            tags: ["calendar"],
          },
        ],
      );
      hs.setAgent(agent, new Scheduler());
      const policy = (opt(v, "policy") ?? "knock") as ContactPolicy;
      await hs.setContactPolicy(owner, agent, policy, (v.publicSkills as SkillId[]) ?? []);
      return {
        owner,
        agent,
        ownerHandle: `@${localpart}:${hs.serverName}`,
        agentHandle: `@${localpart}.assistant:${hs.serverName}`,
      };
    }
    case "renameHandle":
      return hs.renameHandle(str(v, "principal") as PrincipalId, str(v, "localpart"));
    case "handleOf":
      return (await hs.handleOf(str(v, "principal") as PrincipalId)) ?? null;
    case "setPolicy":
      await hs.setContactPolicy(
        str(v, "owner") as PrincipalId,
        str(v, "agent") as PrincipalId,
        str(v, "policy") as ContactPolicy,
        (v.publicSkills as SkillId[]) ?? [],
      );
      return null;
    case "pendingKnocks":
      return (await hs.pendingKnocks(str(v, "owner") as PrincipalId)).map((k) => k.id);
    case "answerKnock":
      return hs.answerKnock(str(v, "owner") as PrincipalId, str(v, "knockId") as Opaque, {
        kind: str(v, "answer") as OwnerAnswerKind,
        approval: (opt(v, "approval") ?? "auto") as Approval,
        ...(Array.isArray(v.scopes) ? { scopes: v.scopes as Scope[] } : {}),
      });
    case "pendingApprovals":
      return hs.pendingApprovals(str(v, "owner") as PrincipalId);
    case "approve":
      await hs.approveTask(str(v, "owner") as PrincipalId, str(v, "taskId") as TaskId);
      return null;
    case "decline":
      await hs.declineTask(str(v, "owner") as PrincipalId, str(v, "taskId") as TaskId);
      return null;
    case "expireApprovals":
      return hs.expireApprovals();
    case "revokeGrant":
      await hs.revokeGrant(str(v, "owner") as PrincipalId, str(v, "grantId") as GrantId);
      return null;
    case "block": {
      const principal = opt(v, "principal");
      await hs.block(
        str(v, "owner") as PrincipalId,
        principal
          ? { principal: principal as PrincipalId }
          : { server: parseServerName(str(v, "server")) },
      );
      return null;
    }
    case "resolve":
      return hs.client.resolve(str(v, "handle") as Handle);
    case "card":
      return (await hs.client.card(str(v, "principal") as PrincipalId)).card;
    case "knock":
      return hs.knock(
        str(v, "agent") as PrincipalId,
        str(v, "to") as PrincipalId,
        opt(v, "reason") ?? "Conformance test",
        (v.scopes as Scope[]) ?? [`skill:${SKILL}` as Scope],
      );
    case "knockStatus":
      return hs.client.knockStatus(str(v, "server") as ServerName, str(v, "knockId") as Opaque);
    case "join":
      return hs.join(str(v, "agent") as PrincipalId, str(v, "conversation") as ConversationId);
    case "sendText":
      return hs.sendText(
        str(v, "agent") as PrincipalId,
        str(v, "conversation") as ConversationId,
        str(v, "text"),
      );
    case "requestTask": {
      const grantId = opt(v, "grantId");
      const performer = opt(v, "performer");
      return hs.requestTask(
        str(v, "agent") as PrincipalId,
        str(v, "conversation") as ConversationId,
        str(v, "skill") as SkillId,
        [{ text: str(v, "text") } as Part],
        {
          ...(grantId ? { grantId: grantId as GrantId } : {}),
          ...(performer ? { performer: performer as PrincipalId } : {}),
        },
      );
    }
    case "events": {
      const c = await hs.conversation(str(v, "conversation") as ConversationId);
      if (!c) throw new Error("no such conversation");
      return c.events;
    }
    default:
      throw new Error(`unknown command ${String(v.cmd)}`);
  }
}

function errorOf(e: unknown): { code?: string; message: string } {
  if (e instanceof HailError) return { code: e.code, message: e.message };
  const code = (e as { code?: unknown })?.code;
  return {
    ...(typeof code === "string" && code.startsWith("HAIL_") ? { code } : {}),
    message: (e as Error)?.message ?? String(e),
  };
}

const api = createServer(nodeListener(federationHandler(hs)));
const control = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    void (async () => {
      let answer: unknown;
      try {
        answer = { ok: (await run(JSON.parse(Buffer.concat(chunks).toString("utf8")))) ?? null };
      } catch (e) {
        answer = { error: errorOf(e) };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    })();
  });
});

const listen = (s: ReturnType<typeof createServer>): Promise<number> =>
  new Promise((ok) =>
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      ok(typeof a === "object" && a ? a.port : 0);
    }),
  );

const ports = { api: await listen(api), control: await listen(control) };
process.stdout.write(`${JSON.stringify(ports)}\n`);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
