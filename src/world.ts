// The suite's own homeserver (example.org, API on hail.example.org) and the
// helpers every case uses: raw signed requests, raw events, waiting, and the
// usual "knock, accept, join" setup.

import {
  buildEvent,
  type ConversationId,
  fromUtf8,
  type GrantId,
  type HailEvent,
  isObject,
  type JsonObject,
  type KnockStatus,
  type NewEvent,
  newOpaque,
  newTaskId,
  type PrincipalId,
  type Scope,
  type ServerKeys,
  SigningKey,
  type SkillId,
  sealOrigin,
  ulid,
  utf8,
  verifyServerKeys,
} from "@hailprotocol/core";
import {
  type Agent,
  federationHandler,
  Homeserver,
  MemoryStore,
  type TaskInput,
  type TaskOutput,
} from "@hailprotocol/server";
import { signRequest } from "@hailprotocol/signature";
import { localRequest } from "./http.ts";
import { SuiteNet, SuiteTransport, Zone } from "./net.ts";
import type { Pair, Target } from "./target.ts";

export const ORG = "example.org";
export const ORG_API = "hail.example.org";
export const SKILL = "schedule.find-time" as SkillId;
export const SCOPE = `skill:${SKILL}` as Scope;
export const PREFIX = "/_hail/federation/v1";

/** A case failed. */
export class Failure extends Error {}

/** The case does not apply to this target. */
export class Skip extends Error {}

export function expect(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Failure(message);
}

/** The suite's test agent, used when the target asks example.org for work. */
class Responder implements Agent {
  perform(task: TaskInput): TaskOutput {
    const asked = task.input.map((p) => p.text ?? "").join(" ");
    return {
      artifacts: [{ artifactId: "answer-1", parts: [{ text: `example.org saw: ${asked}` }] }],
      state: "TASK_STATE_COMPLETED",
    };
  }
}

/** An answer read by `raw`. */
export interface RawAnswer {
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
  /** Parsed JSON, or undefined. */
  json: unknown;
}

/** Options of a raw request to the target. */
export interface RawOptions {
  method?: string;
  /** Relative to the federation prefix, already encoded; or absolute when it starts with `/`. */
  path: string;
  body?: unknown;
  /** Default true. */
  sign?: boolean;
  key?: SigningKey;
  destination?: string;
  created?: number;
  expires?: number;
  nonce?: string;
  /** Sign this URI instead of the one sent. */
  signedUri?: string;
  /** Change the headers after signing. */
  edit?: (headers: Record<string, string>) => void;
  /** Change the body bytes after signing. */
  editBody?: (body: Uint8Array) => Uint8Array;
}

/** A suite principal pair on example.org. */
export interface SuitePair {
  owner: PrincipalId;
  agent: PrincipalId;
}

/** Result of `connect`. */
export interface Link {
  t: Pair;
  s: SuitePair;
  knockId: string;
  grantId: GrantId;
  conv: ConversationId;
  status: KnockStatus;
}

let counter = 0;
const unique = (prefix: string): string => `${prefix}${++counter}`;

export class World {
  readonly target: Target;
  readonly net = new SuiteNet();
  readonly out = new SuiteTransport();
  /** DNS of the suite itself. */
  readonly zone = new Zone();
  /** DNS the target is told to use. */
  readonly targetZone = new Zone();
  readonly key = SigningKey.generate(ORG, "ed25519:2026a");
  /** Retired an hour ago: anything it signs now is invalid. */
  readonly expiredKey = SigningKey.generate(ORG, "ed25519:2025a");
  /** Retired, but still valid for another hour (rotation overlap). */
  readonly fadingKey = SigningKey.generate(ORG, "ed25519:2025b");
  readonly org: Homeserver;
  #targetKeys: ServerKeys | undefined;

  private constructor(target: Target) {
    this.target = target;
    const now = Date.now();
    this.org = new Homeserver(
      {
        serverName: ORG,
        apiHost: ORG_API,
        key: this.key,
        oldKeys: [
          { key: this.expiredKey, expiredTs: now - 3_600_000 },
          { key: this.fadingKey, expiredTs: now + 3_600_000 },
        ],
        software: { name: "hailprotocol-conformance", version: "0.1.0" },
      },
      { store: new MemoryStore(), http: this.out, dns: this.zone },
    );
  }

  get name(): string {
    return this.target.info.serverName;
  }

  get apiHost(): string {
    return this.target.info.apiHost;
  }

  static async create(target: Target): Promise<World> {
    const w = new World(target);
    await w.net.start();
    w.net.serve(ORG, federationHandler(w.org, { wellKnownOnly: true }));
    w.net.serve(ORG_API, federationHandler(w.org));
    // The suite reaches the target on its server name and API host.
    for (const [i, host] of [w.name, w.apiHost].entries()) {
      const h = host.replace(/:\d+$/, "");
      w.out.routes.set(h, target.apiPort);
      w.zone.addressMap[h] = [`34.64.20.${i + 1}`];
    }
    w.zone.addressMap[ORG] = ["34.64.30.1"];
    w.zone.addressMap[ORG_API] = ["34.64.30.2"];
    w.out.routes.set(ORG, w.net.port);
    w.out.routes.set(ORG_API, w.net.port);
    w.targetZone.addressMap[ORG] = ["34.64.30.1"];
    w.targetZone.addressMap[ORG_API] = ["34.64.30.2"];
    await w.pushNetwork();
    return w;
  }

  /** Sends the target its DNS table and routes (every suite host goes to the suite port). */
  async pushNetwork(): Promise<void> {
    const routes: Record<string, number> = {};
    for (const host of Object.keys(this.targetZone.addressMap)) routes[host] = this.net.port;
    for (const a of Object.values(this.targetZone.srvMap))
      for (const r of a.records) routes[r.target] = this.net.port;
    await this.target.call("network", {
      routes,
      addresses: this.targetZone.addressMap,
      srv: this.targetZone.srvMap,
    });
  }

  async stop(): Promise<void> {
    await this.net.stop();
  }

  // ---- principals ---------------------------------------------------------

  /** A fresh person and agent on the target. */
  async targetPair(policy = "knock", publicSkills: string[] = []): Promise<Pair> {
    return (await this.target.call("newPair", {
      localpart: unique("t"),
      policy,
      publicSkills,
    })) as Pair;
  }

  /** A fresh person and agent on example.org. */
  async suitePair(policy: "knock" | "open" | "owner" = "knock"): Promise<SuitePair> {
    const lp = unique("s");
    const owner = await this.org.createPerson(lp, lp);
    const agent = await this.org.createAgent(`${lp}.assistant`, owner, `Assistant of ${lp}`, [
      { id: SKILL, name: "Find a meeting time", description: "Answers with one slot.", tags: [] },
    ]);
    this.org.setAgent(agent, new Responder());
    await this.org.setContactPolicy(owner, agent, policy);
    return { owner, agent };
  }

  // ---- target keys ----------------------------------------------------------

  async targetKeys(): Promise<ServerKeys> {
    if (!this.#targetKeys) {
      const a = await this.raw({ path: "keys", sign: false });
      this.#targetKeys = verifyServerKeys(a.json, this.name);
    }
    return this.#targetKeys;
  }

  // ---- raw requests -----------------------------------------------------------

  /** A request straight to the target's API port, signed by example.org unless told not to. */
  async raw(o: RawOptions): Promise<RawAnswer> {
    const method = o.method ?? (o.body === undefined ? "GET" : "PUT");
    const path = o.path.startsWith("/") ? o.path : `${PREFIX}/${o.path}`;
    const uri = `https://${this.apiHost}${path}`;
    let bytes =
      o.body === undefined
        ? new Uint8Array()
        : o.body instanceof Uint8Array
          ? o.body
          : utf8(JSON.stringify(o.body));
    const headers: Record<string, string> = { accept: "application/json" };
    if (bytes.length > 0) headers["content-type"] = "application/json";
    if (o.sign !== false) {
      const key = o.key ?? this.key;
      const now = Math.floor(Date.now() / 1000);
      const created = o.created ?? now;
      const signed = signRequest(
        {
          method,
          targetUri: o.signedUri ?? uri,
          body: bytes,
          destination: o.destination ?? this.name,
        },
        key,
        { created, expires: o.expires ?? created + 300, nonce: o.nonce ?? newNonce() },
      );
      Object.assign(headers, signed);
    }
    o.edit?.(headers);
    if (o.editBody) bytes = o.editBody(bytes);
    const answer = await localRequest(
      this.target.apiPort,
      method,
      path,
      { ...headers, host: this.apiHost },
      bytes,
    );
    const out = answer.headers;
    const body = answer.body;
    let json: unknown;
    try {
      json = JSON.parse(fromUtf8(body));
    } catch {
      json = undefined;
    }
    return { status: answer.status, headers: out, bytes: body, json };
  }

  /** Builds an event of a suite principal, seals it as example.org and returns it. */
  event(fields: Omit<NewEvent, "originTs"> & { originTs?: number }, key = this.key): HailEvent {
    return sealOrigin(buildEvent({ originTs: Date.now(), ...fields }), key);
  }

  /** Proposes events to the target as host in one transaction and returns the results. */
  async propose(
    events: HailEvent[],
    txnId = ulid(Date.now()),
  ): Promise<{ answer: RawAnswer; results: { eventId?: string; error?: { code: string } }[] }> {
    const answer = await this.raw({
      method: "PUT",
      path: `send/${txnId}`,
      body: { origin: ORG, originTs: Date.now(), events, ephemeral: [] },
    });
    const results =
      isObject(answer.json) && Array.isArray(answer.json.results)
        ? (answer.json.results as { eventId?: string; error?: { code: string } }[])
        : [];
    return { answer, results };
  }

  /** A `hail.task.request` content for a task of example.org. */
  taskContent(performer: string | undefined, grantId?: string, text = "Find a slot"): JsonObject {
    const c: JsonObject = {
      taskId: newTaskId(ORG as never, Date.now()),
      skill: SKILL,
      input: [{ text, mediaType: "text/plain" }],
    };
    if (performer) c.performer = performer;
    if (grantId) c.grantId = grantId;
    return c;
  }

  // ---- flows --------------------------------------------------------------

  /** example.org knocks on a fresh target agent, the target owner answers, the agent joins. */
  async connect(
    options: { approval?: "auto" | "ask"; answer?: string; scopes?: Scope[]; join?: boolean } = {},
  ): Promise<Link> {
    const t = await this.targetPair("knock");
    const s = await this.suitePair();
    const first = await this.org.knock(s.agent, t.agent as PrincipalId, "Conformance test", [
      ...(options.scopes ?? [SCOPE]),
    ]);
    expect(first.status === "pending", `knock answered ${first.status}, expected pending`);
    const pending = (await this.target.call("pendingKnocks", { owner: t.owner })) as string[];
    expect(pending.includes(first.knockId), "the knock reached the owner's inbox");
    await this.target.call("answerKnock", {
      owner: t.owner,
      knockId: first.knockId,
      answer: options.answer ?? "accept",
      approval: options.approval ?? "auto",
    });
    const status = await this.org.client.knockStatus(this.name as never, first.knockId as never);
    expect(status.status === "accepted", `knock status ${status.status}, expected accepted`);
    expect(status.grantId, "accepted knock carries a grantId");
    expect(status.conversation, "accepted knock carries the conversation (spec/08 Section 3)");
    const conv = status.conversation as ConversationId;
    if (options.join !== false) {
      await this.org.join(s.agent, conv);
      await until(async () => {
        const c = await this.org.conversation(conv);
        return c?.events.some(
          (e) => e.type === "hail.member" && (e.content as JsonObject).principal === s.agent,
        );
      }, "the join came back from the host");
    }
    return { t, s, knockId: first.knockId, grantId: status.grantId as GrantId, conv, status };
  }

  /** The suite's copy of a conversation hosted elsewhere. */
  async copy(conv: ConversationId): Promise<HailEvent[]> {
    return (await this.org.conversation(conv))?.events ?? [];
  }

  /** The target's copy of a conversation. */
  async targetCopy(conv: string): Promise<HailEvent[]> {
    return (await this.target.call("events", { conversation: conv })) as HailEvent[];
  }
}

function newNonce(): string {
  return newOpaque(Date.now()).replace("~", "n").padEnd(16, "0");
}

/** Polls `check` until it is true, or fails the case after `ms`. */
export async function until(
  check: () => Promise<unknown> | unknown,
  what: string,
  ms = 10_000,
): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Failure(`timed out waiting: ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

/** Task states seen in a copy of a conversation, in order. */
export function states(events: HailEvent[], taskId: string): string[] {
  return events
    .filter((e) => e.type === "hail.task.status" && (e.content as JsonObject).taskId === taskId)
    .map((e) => String((e.content as JsonObject).state));
}

/** The error code of a raw answer. */
export function codeOf(a: RawAnswer): string | undefined {
  return isObject(a.json) && typeof a.json.code === "string" ? a.json.code : undefined;
}

/** Checks a raw answer is an error with this status and code. */
export function expectError(a: RawAnswer, status: number, code: string, what: string): void {
  expect(
    a.status === status && codeOf(a) === code,
    `${what}: got ${a.status} ${codeOf(a) ?? fromUtf8(a.bytes).slice(0, 120)}, expected ${status} ${code}`,
  );
}
