// Hail Core cases. Every case names the section of the specification it
// checks. Positive cases show the target does what it must; negative cases
// show it refuses what it must refuse, with the right status and code.

import {
  type AgentCard,
  type ConversationId,
  canonicalize,
  checkSchema,
  computeEventId,
  describeIssues,
  type EventId,
  EXTENSION_URI,
  fromUtf8,
  type HailEvent,
  hailParams,
  isObject,
  type JsonObject,
  type KnockStatus,
  newOpaque,
  newPrincipalId,
  type PrincipalId,
  type Scope,
  SigningKey,
  sequenceEvent,
  ulid,
  verifyCard,
  verifySequenced,
} from "@hailprotocol/core";
import type { Case } from "../case.ts";
import { localRequest } from "../http.ts";
import { ControlError, type Pair } from "../target.ts";
import {
  codeOf,
  expect,
  expectError,
  Failure,
  ORG,
  ORG_API,
  SCOPE,
  SKILL,
  states,
  until,
  type World,
} from "../world.ts";

const enc = encodeURIComponent;

function schema(name: string, value: unknown, what: string): void {
  const issues = checkSchema(name, value);
  expect(issues.length === 0, `${what} does not match schema ${name}: ${describeIssues(issues)}`);
}

function resultCode(r: { eventId?: string; error?: { code: string } } | undefined): string {
  if (!r) return "no result";
  return r.error ? r.error.code : `ok ${r.eventId}`;
}

/** Next depth of a copy. */
function nextDepth(events: HailEvent[]): number {
  return events.reduce((m, e) => Math.max(m, (e.depth ?? -1) + 1), 0);
}

/** A raw proposed text event of the suite agent into a target hosted conversation. */
function text(
  w: World,
  link: { s: { agent: PrincipalId; owner: PrincipalId }; conv: ConversationId },
  body: string,
  extra: Partial<HailEvent> = {},
): HailEvent {
  return w.event({
    type: "hail.message",
    conversation: link.conv,
    sender: link.s.agent,
    onBehalfOf: link.s.owner,
    content: { parts: [{ text: body, mediaType: "text/plain" }] },
    ...(extra.chain ? { chain: extra.chain } : {}),
  });
}

/** Localpart of a handle. */
function localpartOf(handle: string): string {
  return handle.slice(1, handle.lastIndexOf(":"));
}

/** Renames a target principal through the control channel and returns the update it sent. */
async function renameOnTarget(
  w: World,
  principal: string,
  handle: string,
): Promise<{ handle: string; previousHandle: string; changedTs: number }> {
  const u = (await w.target.call("renameHandle", {
    principal,
    localpart: `${localpartOf(handle)}.renamed`,
  })) as { principalId: string; handle: string; previousHandle: string; changedTs: number };
  expect(u.principalId === principal, "renameHandle answers the update of that principal");
  expect(u.previousHandle === handle, "previousHandle is the old handle");
  expect(u.handle === `@${localpartOf(handle)}.renamed:${w.name}`, `new handle ${u.handle}`);
  return u;
}

/** A handle update of a suite principal, sent raw to the target by example.org. */
function postHandle(
  w: World,
  pathPrincipal: string,
  body: JsonObject,
  options: { edit?: (h: Record<string, string>) => void } = {},
) {
  return w.raw({
    method: "POST",
    path: `principals/${enc(pathPrincipal)}/handle`,
    body,
    ...(options.edit ? { edit: options.edit } : {}),
  });
}

/** The handle the target shows for a principal. */
async function shownHandle(w: World, principal: string): Promise<string | null> {
  return (await w.target.call("handleOf", { principal })) as string | null;
}

/** A raw task request of the suite agent. */
function request(
  w: World,
  link: { s: { agent: PrincipalId; owner: PrincipalId }; conv: ConversationId; t: Pair },
  content: JsonObject,
  chain?: HailEvent["chain"],
): HailEvent {
  return w.event({
    type: "hail.task.request",
    conversation: link.conv,
    sender: link.s.agent,
    onBehalfOf: link.s.owner,
    content,
    ...(chain ? { chain } : {}),
  });
}

async function taskDone(
  w: World,
  conv: ConversationId,
  taskId: string,
  state = "TASK_STATE_COMPLETED",
): Promise<HailEvent[]> {
  let copy: HailEvent[] = [];
  await until(async () => {
    copy = await w.copy(conv);
    return states(copy, taskId).includes(state);
  }, `task ${taskId} reaches ${state}`);
  return copy;
}

/** A plain A2A SendMessage with no Hail signature. */
function a2a(
  w: World,
  agent: string,
  words: string,
  headers: Record<string, string> = {},
  skill?: string,
) {
  const body = JSON.stringify({
    message: { role: "ROLE_USER", messageId: ulid(Date.now()), parts: [{ text: words }] },
    ...(skill ? { metadata: { [EXTENSION_URI]: { skill } } } : {}),
  });
  return localRequest(
    w.target.apiPort,
    "POST",
    `/_hail/a2a/v1/${enc(agent)}`,
    { host: w.apiHost, "content-type": "application/json", ...headers },
    new TextEncoder().encode(body),
  );
}

/** The error code in an answer body, if any. */
function bodyCode(a: { body: Uint8Array }): string | undefined {
  try {
    const v = JSON.parse(fromUtf8(a.body)) as unknown;
    return isObject(v) && typeof v.code === "string" ? v.code : undefined;
  } catch {
    return undefined;
  }
}

const someone = (): PrincipalId => newPrincipalId(ORG as never, Date.now());

export const coreCases: Case[] = [
  // ---- 04 Discovery ------------------------------------------------------------
  {
    id: "discovery.server-info",
    section: "04 §4, 09 §1",
    title: "GET server answers without a signature and names the server",
    run: async (w) => {
      const a = await w.raw({ path: "server", sign: false });
      expect(a.status === 200, `GET server answered ${a.status}`);
      schema("server", a.json, "GET server");
      expect((a.json as JsonObject).serverName === w.name, "serverName is the target's name");
    },
  },
  {
    id: "discovery.well-known-served",
    section: "04 §1",
    title: "The target serves /.well-known/hail/server for its server name",
    run: async (w) => {
      const a = await w.raw({ path: "/.well-known/hail/server", sign: false });
      if (w.name === w.apiHost && a.status === 404) return; // no delegation: optional
      expect(a.status === 200, `well-known answered ${a.status}`);
      schema("well-known", a.json, "well-known");
      expect((a.json as JsonObject)["hail.server"] === w.apiHost, "hail.server is the API host");
    },
  },
  {
    id: "discovery.client-well-known",
    section: "04 §1 step 1, §2",
    title: "The target finds example.org through its well-known file and resolves a handle there",
    run: async (w) => {
      const s = await w.suitePair("knock");
      const before = w.net.log.length;
      const r = (await w.target.call("resolve", {
        handle: (await w.org.store.principal(s.agent))?.handle,
      })) as JsonObject;
      expect(r.principalId === s.agent, `resolve answered ${JSON.stringify(r)}`);
      const seen = w.net.log.slice(before);
      const wk = seen.filter((x) => x.path === "/.well-known/hail/server");
      const call = seen.find((x) => x.path.includes("/resolve/"));
      expect(call, "a resolve request reached example.org");
      expect(
        call.host.replace(/:\d+$/, "") === ORG_API,
        `resolve went to ${call.host}, expected ${ORG_API}`,
      );
      expect(
        call.headers["hail-destination"] === ORG,
        "Hail-Destination names the server, not the delegated host",
      );
      expect(wk.length <= 1, "the well-known file was fetched at most once");
      expect(
        w.net.seenBy(ORG).some((x) => x.path === "/.well-known/hail/server"),
        "the well-known file of example.org was fetched",
      );
    },
  },
  {
    id: "discovery.client-cache",
    section: "04 §1 rule 4",
    title:
      "The target caches discovery: a second principal on example.org needs no new well-known fetch",
    run: async (w) => {
      const a = await w.suitePair("knock");
      const b = await w.suitePair("knock");
      const handle = async (p: PrincipalId) => (await w.org.store.principal(p))?.handle;
      await w.target.call("resolve", { handle: await handle(a.agent) });
      const count = () =>
        w.net.seenBy(ORG).filter((x) => x.path === "/.well-known/hail/server").length;
      const before = count();
      await w.target.call("resolve", { handle: await handle(b.agent) });
      expect(
        count() === before,
        "the target fetched the well-known file again within its cache time",
      );
    },
  },
  {
    id: "discovery.client-srv",
    section: "04 §1 step 2",
    title: "Without a well-known file the target uses the SRV record, port included",
    run: async (w) => {
      const name = "srv.example.org";
      w.net.serve(name, async () => new Response("", { status: 404 }));
      w.net.serve("hail-srv.example.org", async () =>
        Response.json({ code: "HAIL_NOT_FOUND", message: "Not found" }, { status: 404 }),
      );
      w.targetZone.addressMap[name] = ["34.64.30.3"];
      w.targetZone.addressMap["hail-srv.example.org"] = ["34.64.30.4"];
      w.targetZone.srvMap[`_hail._tcp.${name}`] = {
        records: [{ priority: 10, weight: 5, port: 8448, target: "hail-srv.example.org" }],
        ttlS: 3600,
      };
      await w.pushNetwork();
      await w.target.attempt("resolve", { handle: `@nobody:${name}` });
      const hit = w.net.seenBy("hail-srv.example.org").find((x) => x.path.includes("/resolve/"));
      expect(hit, "no request reached the SRV target hail-srv.example.org");
      expect(
        hit.host === "hail-srv.example.org:8448",
        `Host was ${hit.host}, expected hail-srv.example.org:8448`,
      );
      expect(hit.headers["hail-destination"] === name, "Hail-Destination is the server name");
    },
  },
  {
    id: "discovery.client-no-redirect",
    section: "04 §1 rule 2",
    title: "The target does not follow a redirect of the well-known file",
    run: async (w) => {
      const name = "moved.example.org";
      w.net.serve(name, async (req) =>
        new URL(req.url).pathname === "/.well-known/hail/server"
          ? new Response("", {
              status: 301,
              headers: { location: "https://elsewhere.example.org/.well-known/hail/server" },
            })
          : Response.json({ code: "HAIL_NOT_FOUND", message: "Not found" }, { status: 404 }),
      );
      w.net.serve("elsewhere.example.org", async () =>
        Response.json({ "hail.server": "elsewhere.example.org" }),
      );
      w.targetZone.addressMap[name] = ["34.64.30.5"];
      w.targetZone.addressMap["elsewhere.example.org"] = ["34.64.30.6"];
      await w.pushNetwork();
      await w.target.attempt("resolve", { handle: `@nobody:${name}` });
      expect(
        w.net.seenBy(name).some((x) => x.path === "/.well-known/hail/server"),
        "the target asked moved.example.org for its well-known file",
      );
      expect(
        w.net.seenBy("elsewhere.example.org").length === 0,
        "the target followed the redirect",
      );
    },
  },
  {
    id: "discovery.client-private-address",
    section: "04 §1 rule 3",
    title: "The target refuses a server that resolves to a private address",
    kind: "negative",
    run: async (w) => {
      const name = "private.example.org";
      w.net.serve(name, async () => Response.json({ "hail.server": name }));
      w.targetZone.addressMap[name] = ["10.20.30.40"];
      await w.pushNetwork();
      const r = await w.target.attempt("resolve", { handle: `@nobody:${name}` });
      expect(r instanceof ControlError, "resolve of a principal on a private address succeeded");
      expect(w.net.seenBy(name).length === 0, "the target connected to a private address");
    },
  },

  // ---- 05 Keys and request signatures ---------------------------------------------
  {
    id: "keys.document",
    section: "05 §2",
    title: "GET keys answers a self signed key document for the target's name",
    run: async (w) => {
      const a = await w.raw({ path: "keys", sign: false });
      expect(a.status === 200, `GET keys answered ${a.status}`);
      schema("keys", a.json, "GET keys");
      const keys = await w.targetKeys();
      expect(keys.serverName === w.name, "serverName");
      expect(
        keys.validUntilTs <= Date.now() + 7 * 86_400_000 + 60_000,
        "validUntilTs is at most 7 days ahead",
      );
    },
  },
  {
    id: "signature.unsigned",
    section: "05 §3, 04 §2 rule 1",
    title: "An unsigned resolve is refused",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      expectError(
        await w.raw({ path: `resolve/${enc(t.agentHandle)}`, sign: false }),
        401,
        "HAIL_UNAUTHORIZED",
        "unsigned resolve",
      );
    },
  },
  {
    id: "signature.tampered-body",
    section: "05 §3.1 step 6",
    title: "A body changed after signing is refused",
    kind: "negative",
    run: async (w) => {
      const a = await w.raw({
        method: "PUT",
        path: `send/${ulid(Date.now())}`,
        body: { origin: ORG, originTs: Date.now(), events: [], ephemeral: [] },
        editBody: (b) =>
          new TextEncoder().encode(fromUtf8(b).replace(`"events":[]`, `"events": []`)),
      });
      expectError(a, 401, "HAIL_UNAUTHORIZED", "tampered body");
    },
  },
  {
    id: "signature.broken",
    section: "05 §3.1 step 8",
    title: "A signature by another key under the right key ID is refused",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const impostor = SigningKey.generate(ORG, "ed25519:2026a");
      expectError(
        await w.raw({ path: `resolve/${enc(t.agentHandle)}`, key: impostor }),
        401,
        "HAIL_UNAUTHORIZED",
        "forged signature",
      );
    },
  },
  {
    id: "signature.destination",
    section: "05 §3.1 step 3",
    title: "A request whose Hail-Destination is another server is refused",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      expectError(
        await w.raw({ path: `resolve/${enc(t.agentHandle)}`, destination: ORG }),
        401,
        "HAIL_UNAUTHORIZED",
        "wrong destination",
      );
    },
  },
  {
    id: "signature.expired-window",
    section: "05 §3.1 step 4",
    title: "A request signed outside its time window is refused",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const now = Math.floor(Date.now() / 1000);
      expectError(
        await w.raw({
          path: `resolve/${enc(t.agentHandle)}`,
          created: now - 900,
          expires: now - 600,
        }),
        401,
        "HAIL_UNAUTHORIZED",
        "expired request",
      );
      expectError(
        await w.raw({ path: `resolve/${enc(t.agentHandle)}`, created: now, expires: now + 301 }),
        401,
        "HAIL_UNAUTHORIZED",
        "window over 300 s",
      );
    },
  },
  {
    id: "signature.replay",
    section: "05 §3.1 step 5",
    title: "A request repeated with the same nonce is refused",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const nonce = `replay${newOpaque(Date.now()).slice(1)}`;
      const first = await w.raw({ path: `resolve/${enc(t.agentHandle)}`, nonce });
      expect(first.status === 200, `first request answered ${first.status}`);
      expectError(
        await w.raw({ path: `resolve/${enc(t.agentHandle)}`, nonce }),
        401,
        "HAIL_UNAUTHORIZED",
        "replayed nonce",
      );
    },
  },
  {
    id: "signature.nonce-after-verify",
    section: "05 §3.1, decision 17",
    title: "A forged request that copies a nonce does not burn it",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const nonce = `copied${newOpaque(Date.now()).slice(1)}`;
      const forged = await w.raw({
        path: `resolve/${enc(t.agentHandle)}`,
        nonce,
        key: SigningKey.generate(ORG, "ed25519:2026a"),
      });
      expect(forged.status === 401, `forged request answered ${forged.status}`);
      const real = await w.raw({ path: `resolve/${enc(t.agentHandle)}`, nonce });
      expect(
        real.status === 200,
        `the real request with the same nonce answered ${real.status} ${codeOf(real) ?? ""}`,
      );
    },
  },
  {
    id: "signature.expired-key",
    section: "05 §2 old keys",
    title: "A request signed after the key's expiredTs is refused",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      expectError(
        await w.raw({ path: `resolve/${enc(t.agentHandle)}`, key: w.expiredKey }),
        401,
        "HAIL_UNAUTHORIZED",
        "expired key",
      );
    },
  },
  {
    id: "signature.old-key-in-overlap",
    section: "05 §2 rotation",
    title: "A request signed by an old key before its expiredTs is accepted",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const a = await w.raw({ path: `resolve/${enc(t.agentHandle)}`, key: w.fadingKey });
      expect(a.status === 200, `old key answered ${a.status} ${codeOf(a) ?? ""}`);
    },
  },
  {
    id: "signature.target-uri-as-sent",
    section: "05 §3.2, decision 16",
    title: "The target rebuilds @target-uri from Host and the raw request target, query included",
    run: async (w) => {
      const link = await w.connect();
      // Percent encoded path, signed as sent.
      const a = await w.raw({ path: `resolve/${enc(link.t.agentHandle)}` });
      expect(a.status === 200, `encoded path answered ${a.status} ${codeOf(a) ?? ""}`);
      const b = await w.raw({ path: `conversations/${enc(link.conv)}/events?from=0&limit=2` });
      expect(b.status === 200, `query answered ${b.status} ${codeOf(b) ?? ""}`);
      schema("conversation-events", b.json, "events page");
    },
  },
  {
    id: "signature.target-uri-mismatch",
    section: "05 §3.2 rule 3 and 4",
    title: "A signature over another scheme or a decoded path is refused",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const path = `/_hail/federation/v1/resolve/${enc(t.agentHandle)}`;
      expectError(
        await w.raw({ path, signedUri: `http://${w.apiHost}${path}` }),
        401,
        "HAIL_UNAUTHORIZED",
        "http scheme",
      );
      expectError(
        await w.raw({
          path,
          signedUri: `https://${w.apiHost}/_hail/federation/v1/resolve/${t.agentHandle}`,
        }),
        401,
        "HAIL_UNAUTHORIZED",
        "decoded path",
      );
    },
  },

  // ---- 04 §2 resolve, 08 §2 contact policy ------------------------------------------
  {
    id: "resolve.handle",
    section: "04 §2",
    title: "A signed resolve of a knock agent answers its principal ID",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const a = await w.raw({ path: `resolve/${enc(t.agentHandle)}` });
      expect(a.status === 200, `resolve answered ${a.status}`);
      schema("resolve", a.json, "resolve");
      expect((a.json as JsonObject).principalId === t.agent, "principalId");
    },
  },
  {
    id: "policy.owner-hidden",
    section: "08 §2, 04 §2 rule 2",
    title: "An agent with policy owner looks exactly like a missing one",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("owner");
      const hidden = await w.raw({ path: `resolve/${enc(t.agentHandle)}` });
      const missing = await w.raw({ path: `resolve/${enc(`@nobody.here:${w.name}`)}` });
      expectError(hidden, 404, "HAIL_NOT_FOUND", "hidden agent");
      expectError(missing, 404, "HAIL_NOT_FOUND", "missing agent");
      expect(
        canonicalize(hidden.json) === canonicalize(missing.json),
        "hidden and missing bodies differ",
      );
      expectError(
        await w.raw({ path: `principals/${enc(t.agent)}/card` }),
        404,
        "HAIL_NOT_FOUND",
        "card of a hidden agent",
      );
      const s = await w.suitePair();
      const k = await w.org
        .knock(s.agent, t.agent as PrincipalId, "hello", [SCOPE])
        .catch((e: unknown) => e);
      expect(
        isObject(k) && (k as { code?: string }).code === "HAIL_NOT_FOUND",
        `knock on a hidden agent answered ${JSON.stringify(k)}`,
      );
    },
  },

  // ---- 10 Card --------------------------------------------------------------------
  {
    id: "card.signed",
    section: "10 §1, §2, 05 §5",
    title: "The card is an A2A card with the Hail extension and a JWS by the server key",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const a = await w.raw({ path: `principals/${enc(t.agent)}/card` });
      expect(a.status === 200, `card answered ${a.status}`);
      schema("agent-card", a.json, "card");
      const card = a.json as AgentCard;
      const params = verifyCard(card, await w.targetKeys(), Date.now());
      expect(params.principalId === t.agent, "extension principalId");
      expect(params.owner === t.owner, "extension owner");
      expect(params.contactPolicy === "knock", "extension contactPolicy");
      const ifaces = (card as JsonObject).supportedInterfaces;
      expect(
        Array.isArray(ifaces) &&
          ifaces.some(
            (i) =>
              (isObject(i) && String(i.url).endsWith(`/_hail/a2a/v1/${enc(t.agent)}`)) ||
              (isObject(i) && String(i.url).endsWith(`/_hail/a2a/v1/${t.agent}`)),
          ),
        "supportedInterfaces lists the A2A entry point",
      );
      expect(hailParams(card) !== undefined, `extension under ${EXTENSION_URI}`);
    },
  },
  {
    id: "card.a2a-public-skill",
    section: "09 §5, 10 §3, 08 §2",
    title: "A plain A2A caller can use a public skill of an open agent",
    run: async (w) => {
      const t = await w.targetPair("open", [SKILL]);
      const answer = await a2a(w, t.agent, "Any slot on Tuesday?");
      expect(answer.status === 200, `A2A entry point answered ${answer.status}`);
      const body = JSON.parse(fromUtf8(answer.body)) as { task?: { status?: { state?: string } } };
      expect(
        body.task?.status?.state === "TASK_STATE_COMPLETED",
        `task state ${body.task?.status?.state}`,
      );
    },
  },
  {
    id: "card.a2a-private-skill",
    section: "08 §2",
    title: "A plain A2A caller cannot use an agent that is not open",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const answer = await a2a(w, t.agent, "hi");
      expect(
        answer.status === 403 || answer.status === 404,
        `A2A entry point answered ${answer.status}`,
      );
    },
  },

  {
    id: "card.a2a-hail-origin-unsigned",
    section: "10 §3.1, 05 §3.1",
    title:
      "A request that claims a Hail origin without a valid signature is refused, not served as a bare caller",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("open", [SKILL]);
      const answer = await a2a(w, t.agent, "Any slot on Tuesday?", { "hail-origin": ORG });
      expect(
        answer.status === 401 && bodyCode(answer) === "HAIL_UNAUTHORIZED",
        `A2A entry point answered ${answer.status} ${bodyCode(answer)}, expected 401 HAIL_UNAUTHORIZED`,
      );
    },
  },
  {
    id: "card.a2a-knock-needs-grant",
    section: "10 §3.1 step 4",
    title: "A bare caller gets 403 HAIL_GRANT_REQUIRED from a knock agent, since it cannot knock",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const answer = await a2a(w, t.agent, "hi");
      expect(
        answer.status === 403 && bodyCode(answer) === "HAIL_GRANT_REQUIRED",
        `A2A entry point answered ${answer.status} ${bodyCode(answer)}, expected 403 HAIL_GRANT_REQUIRED`,
      );
    },
  },
  {
    id: "card.a2a-owner-hidden",
    section: "10 §3.1 step 4, 08 §2",
    title: "A bare caller gets 404 HAIL_NOT_FOUND from an agent under the owner policy",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("owner");
      const answer = await a2a(w, t.agent, "hi");
      expect(
        answer.status === 404 && bodyCode(answer) === "HAIL_NOT_FOUND",
        `A2A entry point answered ${answer.status} ${bodyCode(answer)}, expected 404 HAIL_NOT_FOUND`,
      );
    },
  },
  {
    id: "card.a2a-open-private-skill",
    section: "10 §3.1 step 6",
    title: "A bare caller reaches only publicSkills, even of an open agent",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("open", []);
      const answer = await a2a(w, t.agent, "hi", {}, SKILL);
      expect(
        answer.status === 403 && bodyCode(answer) === "HAIL_GRANT_REQUIRED",
        `A2A entry point answered ${answer.status} ${bodyCode(answer)}, expected 403 HAIL_GRANT_REQUIRED`,
      );
    },
  },

  // ---- 08 §3 Knock --------------------------------------------------------------------
  {
    id: "knock.accept",
    section: "08 §3",
    title: "Knock, owner accepts, the sender sees accepted with a grant and a conversation",
    run: async (w) => {
      const link = await w.connect({ join: false });
      schema("knock-status", link.status, "knock status");
      expect(link.status.answer === "accept", `answer ${link.status.answer}`);
    },
  },
  {
    id: "knock.accept-modified",
    section: "08 §3",
    title: "acceptModified grants fewer scopes and lists them",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const s = await w.suitePair();
      const extra = "com.example.calendar.freebusy:read" as Scope;
      const k = await w.org.knock(s.agent, t.agent as PrincipalId, "two scopes", [SCOPE, extra]);
      await w.target.call("answerKnock", {
        owner: t.owner,
        knockId: k.knockId,
        answer: "acceptModified",
        scopes: [SCOPE],
      });
      const st = await w.org.client.knockStatus(w.name as never, k.knockId);
      expect(
        st.status === "accepted" && st.answer === "acceptModified",
        `status ${st.status} ${st.answer}`,
      );
      expect(
        JSON.stringify(st.grantedScopes) === JSON.stringify([SCOPE]),
        `grantedScopes ${JSON.stringify(st.grantedScopes)}`,
      );
    },
  },
  {
    id: "knock.accept-once",
    section: "08 §3",
    title: "acceptOnce grants exactly one task",
    run: async (w) => {
      const link = await w.connect({ answer: "acceptOnce" });
      expect(link.status.answer === "acceptOnce", `answer ${link.status.answer}`);
      const first = await w.org.requestTask(link.s.agent, link.conv, SKILL, [{ text: "first" }], {
        grantId: link.grantId,
      });
      await taskDone(w, link.conv, first.taskId);
      const second = await w.propose([
        request(w, link, w.taskContent(link.t.agent, link.grantId, "second")),
      ]);
      expect(
        resultCode(second.results[0]) === "HAIL_GRANT_REQUIRED",
        `second task: ${resultCode(second.results[0])}`,
      );
    },
  },
  {
    id: "knock.decline",
    section: "08 §3",
    title: "decline is reported as declined",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const s = await w.suitePair();
      const k = await w.org.knock(s.agent, t.agent as PrincipalId, "hello", [SCOPE]);
      await w.target.call("answerKnock", { owner: t.owner, knockId: k.knockId, answer: "decline" });
      const st = await w.org.client.knockStatus(w.name as never, k.knockId);
      expect(
        st.status === "declined" && st.answer === "decline" && !st.grantId,
        `status ${JSON.stringify(st)}`,
      );
    },
  },
  {
    id: "knock.block-looks-like-decline",
    section: "08 §3, §7",
    title: "block is reported as decline, and later knocks are declined without reaching the owner",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const s = await w.suitePair();
      const k = await w.org.knock(s.agent, t.agent as PrincipalId, "hello", [SCOPE]);
      await w.target.call("answerKnock", { owner: t.owner, knockId: k.knockId, answer: "block" });
      const st = await w.org.client.knockStatus(w.name as never, k.knockId);
      expect(st.status === "declined" && st.answer === "decline", `status ${JSON.stringify(st)}`);
      expect(!JSON.stringify(st).includes("block"), "the word block left the server");
      const again = await w.org.knock(s.agent, t.agent as PrincipalId, "again", [SCOPE]);
      const later =
        again.status === "pending"
          ? await w.org.client.knockStatus(w.name as never, again.knockId)
          : again;
      expect(
        later.status === "declined" && later.answer === "decline",
        `second knock ${JSON.stringify(later)}`,
      );
      const inbox = (await w.target.call("pendingKnocks", { owner: t.owner })) as string[];
      expect(!inbox.includes(again.knockId), "the blocked knock reached the owner's inbox");
    },
  },
  {
    id: "knock.status-only-sender",
    section: "09 §1",
    title: "Only the server that sent a knock may read its status",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const s = await w.suitePair();
      const k = await w.org.knock(s.agent, t.agent as PrincipalId, "hello", [SCOPE]);
      const other = SigningKey.generate("srv.example.org", "ed25519:2026a");
      const a = await w.raw({ path: `knock/${enc(k.knockId)}`, key: other });
      expect(
        a.status === 401 || a.status === 404 || a.status === 403,
        `another server read the knock: ${a.status}`,
      );
    },
  },

  // ---- 06 Conversations --------------------------------------------------------------
  {
    id: "conversation.direct",
    section: "06 §4, §5",
    title: "A direct conversation: both copies hold the same signed events at the same depths",
    run: async (w) => {
      const link = await w.connect();
      const id = await w.org.sendText(link.s.agent, link.conv, "Hello from example.org");
      const tKeys = await w.targetKeys();
      let copy: HailEvent[] = [];
      await until(async () => {
        copy = await w.copy(link.conv);
        return copy.some((e) => e.eventId === id);
      }, "the message came back from the host");
      const theirs = await w.targetCopy(link.conv);
      expect(canonicalize(copy) === canonicalize(theirs), "the two copies differ");
      copy.forEach((e, i) => {
        expect(e.depth === i, `depth ${e.depth} at position ${i}`);
        schema("event", e, `event at depth ${i}`);
        const originKeys = e.sender.endsWith(`:${ORG}`) ? w.org.keysDocument() : tKeys;
        try {
          verifySequenced(e, originKeys, tKeys);
        } catch (err) {
          throw new Failure(`event at depth ${i}: ${(err as Error).message}`);
        }
      });
    },
  },
  {
    id: "conversation.repeated-txn",
    section: "06 §4, 09 §2",
    title: "A repeated txnId returns the stored answer and adds nothing",
    run: async (w) => {
      const link = await w.connect();
      const txn = ulid(Date.now());
      const ev = text(w, link, "once");
      const a = await w.propose([ev], txn);
      const before = (await w.targetCopy(link.conv)).length;
      const b = await w.propose([text(w, link, "twice")], txn);
      expect(
        canonicalize(a.answer.json) === canonicalize(b.answer.json),
        "the second answer differs",
      );
      expect(
        (await w.targetCopy(link.conv)).length === before,
        "the repeated transaction added events",
      );
    },
  },
  {
    id: "conversation.missing-events",
    section: "06 §4 rule 4, 09 §3",
    title: "As a participant the target fills a gap with GET events before applying",
    run: async (w) => {
      const s = await w.suitePair();
      const t = await w.targetPair("knock");
      const k = (await w.target.call("knock", {
        agent: t.agent,
        to: s.agent,
        scopes: [SCOPE],
      })) as { knockId: string };
      await w.org.answerKnock(s.owner, k.knockId as never, { kind: "accept" });
      const st = (await w.target.call("knockStatus", {
        server: ORG,
        knockId: k.knockId,
      })) as JsonObject;
      const conv = st.conversation as ConversationId;
      expect(conv, "the accepted knock names a conversation");
      await until(
        async () =>
          !((await w.target.attempt("events", { conversation: conv })) instanceof ControlError),
        "the invite reached the target",
      );
      await w.target.call("join", { agent: t.agent, conversation: conv });
      const host = w.target.info.apiHost.replace(/:\d+$/, "");
      const off = w.out.intercept((r) =>
        r.url.startsWith(`https://${host}`) && r.url.includes("/send/") ? "drop" : "send",
      );
      const lost = await w.org.sendText(s.agent, conv, "this delivery is lost");
      off();
      const after = await w.org.sendText(s.agent, conv, "this one arrives");
      await until(
        async () => (await w.targetCopy(conv)).some((e) => e.eventId === after),
        "the next event reached the target",
      );
      const theirs = await w.targetCopy(conv);
      expect(
        theirs.some((e) => e.eventId === lost),
        "the target did not fill the gap",
      );
      expect(
        canonicalize(theirs) === canonicalize(await w.copy(conv)),
        "copies differ after the gap was filled",
      );
      expect(
        w.net.seenBy(ORG_API).some((x) => x.path.includes("/events?from=")),
        "no GET events?from= reached the host",
      );
    },
  },
  {
    id: "conversation.participant-task",
    section: "07 §1, 06 §4",
    title: "As a participant the target asks example.org for a task and records the result",
    run: async (w) => {
      const s = await w.suitePair();
      const t = await w.targetPair("knock");
      const k = (await w.target.call("knock", {
        agent: t.agent,
        to: s.agent,
        scopes: [SCOPE],
      })) as { knockId: string };
      await w.org.answerKnock(s.owner, k.knockId as never, { kind: "accept" });
      const st = (await w.target.call("knockStatus", {
        server: ORG,
        knockId: k.knockId,
      })) as JsonObject;
      const conv = st.conversation as ConversationId;
      await until(
        async () =>
          !((await w.target.attempt("events", { conversation: conv })) instanceof ControlError),
        "the invite reached the target",
      );
      await w.target.call("join", { agent: t.agent, conversation: conv });
      await until(
        async () =>
          (await w.copy(conv)).some(
            (e) =>
              e.type === "hail.member" &&
              (e.content as JsonObject).principal === t.agent &&
              (e.content as JsonObject).membership === "join",
          ),
        "the target joined",
      );
      const r = (await w.target.call("requestTask", {
        agent: t.agent,
        conversation: conv,
        skill: SKILL,
        text: "Find a slot",
        grantId: st.grantId,
        performer: s.agent,
      })) as { taskId: string };
      await until(
        async () => states(await w.targetCopy(conv), r.taskId).includes("TASK_STATE_COMPLETED"),
        "the task completed in the target copy",
      );
      const theirs = await w.targetCopy(conv);
      expect(
        theirs.some(
          (e) => e.type === "hail.task.artifact" && (e.content as JsonObject).taskId === r.taskId,
        ),
        "artifact in the target copy",
      );
    },
  },
  {
    id: "conversation.not-member",
    section: "08 §1 step 5",
    title: "An event from a principal that is not a member is refused",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const ev = w.event({
        type: "hail.message",
        conversation: link.conv,
        sender: link.s.owner,
        content: { parts: [{ text: "not a member" }] },
      });
      const r = await w.propose([ev]);
      expect(resultCode(r.results[0]) === "HAIL_FORBIDDEN", `got ${resultCode(r.results[0])}`);
    },
  },
  {
    id: "conversation.broken-event-signature",
    section: "08 §1 step 2, 06 §5",
    title: "An event with a broken origin signature is refused",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const ev = text(w, link, "signed");
      const sig = ev.signatures?.origin as { [k: string]: string } | undefined;
      expect(sig, "suite built an unsigned event");
      const k = Object.keys(sig)[0] as string;
      const value = sig[k] as string;
      sig[k] = (value[0] === "A" ? "B" : "A") + value.slice(1);
      const r = await w.propose([ev]);
      expect(resultCode(r.results[0]) === "HAIL_BAD_EVENT", `got ${resultCode(r.results[0])}`);
    },
  },
  {
    id: "conversation.sequenced-to-host",
    section: "09 §2, decision 19",
    title: "The host refuses a sequenced event for a conversation it hosts",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const ev = sequenceEvent(text(w, link, "already sequenced"), 99, w.key);
      const r = await w.propose([ev]);
      expect(resultCode(r.results[0]) === "HAIL_BAD_EVENT", `got ${resultCode(r.results[0])}`);
    },
  },

  // ---- 07 Tasks, 08 §5 grants ------------------------------------------------------
  {
    id: "task.flow",
    section: "07 §1, §2, §4",
    title: "A granted task runs: only the performer reports, artifact then a terminal state",
    run: async (w) => {
      const link = await w.connect();
      const r = await w.org.requestTask(link.s.agent, link.conv, SKILL, [{ text: "Find a slot" }], {
        grantId: link.grantId,
        performer: link.t.agent as PrincipalId,
      });
      const copy = await taskDone(w, link.conv, r.taskId);
      const mine = copy.filter(
        (e) => (e.content as JsonObject).taskId === r.taskId && e.type !== "hail.task.request",
      );
      expect(
        mine.every((e) => e.sender === link.t.agent),
        "a status or artifact came from someone other than the performer",
      );
      const artifact = copy.findIndex(
        (e) => e.type === "hail.task.artifact" && (e.content as JsonObject).taskId === r.taskId,
      );
      const done = copy.findIndex(
        (e) =>
          e.type === "hail.task.status" &&
          (e.content as JsonObject).taskId === r.taskId &&
          (e.content as JsonObject).state === "TASK_STATE_COMPLETED",
      );
      expect(artifact >= 0 && artifact < done, "the artifact comes before the terminal state");
      for (const e of mine) schema(`content/${e.type}`, e.content, e.type);
    },
  },
  {
    id: "task.auth-required",
    section: "07 §2.1, 08 §5",
    title: "approval ask: the task waits in AUTH_REQUIRED (ownerApproval) until the owner approves",
    run: async (w) => {
      const link = await w.connect({ approval: "ask" });
      const r = await w.org.requestTask(link.s.agent, link.conv, SKILL, [{ text: "Hold a slot" }], {
        grantId: link.grantId,
        performer: link.t.agent as PrincipalId,
      });
      await taskDone(w, link.conv, r.taskId, "TASK_STATE_AUTH_REQUIRED");
      const waiting = (await w.copy(link.conv)).find(
        (e) =>
          e.type === "hail.task.status" &&
          (e.content as JsonObject).taskId === r.taskId &&
          (e.content as JsonObject).state === "TASK_STATE_AUTH_REQUIRED",
      );
      expect(
        (waiting?.content as JsonObject | undefined)?.reason === "ownerApproval",
        "reason ownerApproval",
      );
      expect(
        !states(await w.copy(link.conv), r.taskId).includes("TASK_STATE_COMPLETED"),
        "the task ran before approval",
      );
      const pending = (await w.target.call("pendingApprovals", {
        owner: link.t.owner,
      })) as string[];
      expect(pending.includes(r.taskId), "the task is in the owner's approval inbox");
      await w.target.call("approve", { owner: link.t.owner, taskId: r.taskId });
      const copy = await taskDone(w, link.conv, r.taskId);
      const seq = states(copy, r.taskId);
      expect(
        seq.indexOf("TASK_STATE_WORKING") > seq.indexOf("TASK_STATE_AUTH_REQUIRED"),
        `states ${seq.join(", ")}`,
      );
    },
  },
  {
    id: "task.approval-declined",
    section: "07 §4 rule 6",
    title: "A task the owner declines while it waits for approval ends with TASK_STATE_REJECTED",
    run: async (w) => {
      const link = await w.connect({ approval: "ask" });
      const r = await w.org.requestTask(link.s.agent, link.conv, SKILL, [{ text: "Hold a slot" }], {
        grantId: link.grantId,
        performer: link.t.agent as PrincipalId,
      });
      await taskDone(w, link.conv, r.taskId, "TASK_STATE_AUTH_REQUIRED");
      await w.target.call("decline", { owner: link.t.owner, taskId: r.taskId });
      const copy = await taskDone(w, link.conv, r.taskId, "TASK_STATE_REJECTED");
      const seq = states(copy, r.taskId);
      expect(!seq.includes("TASK_STATE_COMPLETED"), `states ${seq.join(", ")}`);
      const pending = (await w.target.call("pendingApprovals", {
        owner: link.t.owner,
      })) as string[];
      expect(!pending.includes(r.taskId), "the declined task is still in the approval inbox");
    },
  },
  {
    id: "task.approval-deadline",
    section: "07 §4 rule 6",
    title:
      "A task still waiting for approval at the request's deadlineTs ends with TASK_STATE_FAILED",
    run: async (w) => {
      const link = await w.connect({ approval: "ask" });
      const deadlineTs = Date.now() + 1_500;
      const r = await w.org.requestTask(link.s.agent, link.conv, SKILL, [{ text: "Hold a slot" }], {
        grantId: link.grantId,
        performer: link.t.agent as PrincipalId,
        budget: { deadlineTs },
      });
      await taskDone(w, link.conv, r.taskId, "TASK_STATE_AUTH_REQUIRED");
      await new Promise((ok) => setTimeout(ok, Math.max(0, deadlineTs - Date.now()) + 200));
      await w.target.call("expireApprovals", {});
      const copy = await taskDone(w, link.conv, r.taskId, "TASK_STATE_FAILED");
      const seq = states(copy, r.taskId);
      expect(!seq.includes("TASK_STATE_COMPLETED"), `states ${seq.join(", ")}`);
    },
  },
  {
    id: "task.artifact",
    section: "07 §1 step 3, 06 §3",
    title: "The artifact carries the agent's parts and matches its schema",
    run: async (w) => {
      const link = await w.connect();
      const r = await w.org.requestTask(link.s.agent, link.conv, SKILL, [{ text: "echo me" }], {
        grantId: link.grantId,
      });
      const copy = await taskDone(w, link.conv, r.taskId);
      const a = copy.find(
        (e) => e.type === "hail.task.artifact" && (e.content as JsonObject).taskId === r.taskId,
      );
      expect(a, "no artifact");
      schema("content/hail.task.artifact", a.content, "artifact");
      expect(
        JSON.stringify(a.content).includes("echo me"),
        "the artifact does not carry the agent's answer",
      );
    },
  },
  {
    id: "task.no-grant",
    section: "08 §1 step 6",
    title: "A task for a skill no grant covers is refused",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const c = w.taskContent(link.t.agent, undefined);
      c.skill = "mail.send";
      const r = await w.propose([request(w, link, c)]);
      expect(resultCode(r.results[0]) === "HAIL_GRANT_REQUIRED", `got ${resultCode(r.results[0])}`);
    },
  },
  {
    id: "task.revoked-grant",
    section: "08 §5 rule 4",
    title: "After the owner revokes the grant, tasks under it are refused",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      await w.target.call("revokeGrant", { owner: link.t.owner, grantId: link.grantId });
      const r = await w.propose([request(w, link, w.taskContent(link.t.agent, link.grantId))]);
      expect(resultCode(r.results[0]) === "HAIL_GRANT_REQUIRED", `got ${resultCode(r.results[0])}`);
    },
  },
  {
    id: "task.only-performer-reports",
    section: "07 §4 rule 2",
    title:
      "A status for a running task from someone other than the performer is refused with HAIL_FORBIDDEN",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect({ approval: "ask" });
      const r = await w.org.requestTask(link.s.agent, link.conv, SKILL, [{ text: "x" }], {
        grantId: link.grantId,
        performer: link.t.agent as PrincipalId,
      });
      await taskDone(w, link.conv, r.taskId, "TASK_STATE_AUTH_REQUIRED");
      for (const type of ["hail.task.status", "hail.task.artifact"]) {
        const content: JsonObject =
          type === "hail.task.status"
            ? { taskId: r.taskId, state: "TASK_STATE_COMPLETED" }
            : { taskId: r.taskId, artifact: { artifactId: "forged", parts: [{ text: "forged" }] } };
        const ev = w.event({
          type,
          conversation: link.conv,
          sender: link.s.agent,
          onBehalfOf: link.s.owner,
          content,
        });
        const res = await w.propose([ev]);
        expect(
          resultCode(res.results[0]) === "HAIL_FORBIDDEN",
          `${type} from the requester: ${resultCode(res.results[0])}`,
        );
      }
    },
  },
  {
    id: "task.performer-rules",
    section: "07 §5, decision 12",
    title:
      "A request naming the sender or a non member as performer is refused; none in direct is fine",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const self = await w.propose([request(w, link, w.taskContent(link.s.agent, link.grantId))]);
      expect(
        resultCode(self.results[0]) === "HAIL_BAD_EVENT",
        `sender as performer: ${resultCode(self.results[0])}`,
      );
      const stranger = await w.propose([request(w, link, w.taskContent(someone(), link.grantId))]);
      expect(
        resultCode(stranger.results[0]) === "HAIL_BAD_EVENT",
        `non member as performer: ${resultCode(stranger.results[0])}`,
      );
      const none = await w.propose([request(w, link, w.taskContent(undefined, link.grantId))]);
      expect(!none.results[0]?.error, `no performer in direct: ${resultCode(none.results[0])}`);
    },
  },

  // ---- 08 §6 chains and turns, §7 block ----------------------------------------------
  {
    id: "chain.too-deep",
    section: "08 §6, decision 13",
    title: "A chain of more than 4 hops is refused at step 7",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const via = [someone(), someone(), someone(), someone(), link.s.agent];
      const r = await w.propose([
        request(w, link, w.taskContent(link.t.agent, link.grantId), {
          hops: 5,
          root: link.s.owner,
          via,
        }),
      ]);
      expect(resultCode(r.results[0]) === "HAIL_CHAIN_TOO_DEEP", `got ${resultCode(r.results[0])}`);
    },
  },
  {
    id: "chain.loop",
    section: "08 §6",
    title: "A chain that names a principal twice is refused",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const x = someone();
      const r = await w.propose([
        request(w, link, w.taskContent(link.t.agent, link.grantId), {
          hops: 3,
          root: link.s.owner,
          via: [x, link.s.agent, x],
        }),
      ]);
      expect(resultCode(r.results[0]) === "HAIL_CHAIN_TOO_DEEP", `got ${resultCode(r.results[0])}`);
    },
  },
  {
    id: "chain.within-limit",
    section: "08 §6",
    title: "A chain of 4 distinct hops is accepted",
    run: async (w) => {
      const link = await w.connect();
      const via = [someone(), someone(), someone(), link.s.agent];
      const r = await w.propose([
        request(w, link, w.taskContent(link.t.agent, link.grantId), {
          hops: 4,
          root: link.s.owner,
          via,
        }),
      ]);
      expect(!r.results[0]?.error, `got ${resultCode(r.results[0])}`);
    },
  },
  {
    id: "turns.limit",
    section: "08 §6, decision 14",
    title: "The host stops automatic turns from another server's agent after 30",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const batch: HailEvent[] = [];
      for (let i = 0; i < 30; i++) batch.push(text(w, link, `turn ${i + 1}`));
      const r = await w.propose(batch);
      const bad = r.results.findIndex((x) => x.error);
      expect(bad < 0, `turn ${bad + 1} was refused: ${resultCode(r.results[bad])}`);
      const over = await w.propose([text(w, link, "turn 31")]);
      const code = resultCode(over.results[0]);
      expect(code === "HAIL_BUDGET_EXCEEDED" || code === "HAIL_RATE_LIMITED", `turn 31: ${code}`);
    },
  },
  {
    id: "block.silent-drop",
    section: "08 §7, decision 15",
    title: "A blocked sender gets success with the next depth's eventId, and nothing is stored",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      await w.target.call("block", { owner: link.t.owner, principal: link.s.agent });
      const before = await w.targetCopy(link.conv);
      const ev = text(w, link, "after the block");
      const r = await w.propose([ev]);
      expect(
        r.answer.status === 200 && !r.results[0]?.error,
        `blocked event answered ${r.answer.status} ${resultCode(r.results[0])}`,
      );
      const expected = computeEventId({ ...ev, depth: nextDepth(before) } as HailEvent) as EventId;
      expect(
        r.results[0]?.eventId === expected,
        `eventId ${r.results[0]?.eventId}, expected the next depth's ID ${expected}`,
      );
      const after = await w.targetCopy(link.conv);
      expect(after.length === before.length, "the blocked event was stored");
    },
  },

  // ---- 06 §8 files, 09 media ------------------------------------------------------------
  {
    id: "media.hash-required",
    section: "06 §8, 02",
    title: "A Part with a hail:// file needs sha256 and size; with them it is accepted",
    run: async (w) => {
      const link = await w.connect();
      const url = `hail://${ORG}/media/${newOpaque(Date.now())}`;
      const file = (meta: JsonObject | undefined): HailEvent =>
        w.event({
          type: "hail.message",
          conversation: link.conv,
          sender: link.s.agent,
          onBehalfOf: link.s.owner,
          content: {
            parts: [
              {
                url,
                mediaType: "text/calendar",
                filename: "slot.ics",
                ...(meta ? { metadata: { [EXTENSION_URI]: meta } } : {}),
              },
            ],
          },
        });
      const ok = await w.propose([
        file({ sha256: "n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg", size: 412 }),
      ]);
      expect(!ok.results[0]?.error, `file part with hash: ${resultCode(ok.results[0])}`);
      const bad = await w.propose([file(undefined)]);
      expect(
        resultCode(bad.results[0]) === "HAIL_BAD_EVENT",
        `file part without hash: ${resultCode(bad.results[0])}`,
      );
    },
  },
  {
    id: "media.endpoint-signed",
    section: "09 §1",
    title: "GET media needs a signature and hides unknown files",
    kind: "negative",
    run: async (w) => {
      const path = `media/${enc(w.name)}/${enc(newOpaque(Date.now()))}`;
      expectError(await w.raw({ path, sign: false }), 401, "HAIL_UNAUTHORIZED", "unsigned media");
      expectError(await w.raw({ path }), 404, "HAIL_NOT_FOUND", "unknown media");
    },
  },

  // ---- 02 §3, 04 §2 and §3, 09 §6 handle renames -------------------------------------------
  {
    id: "handle.moved-resolve",
    section: "02 §3 rule 2, 04 §2 rule 3",
    title: "After a rename the old handle answers 410 HAIL_HANDLE_MOVED with the new handle",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const u = await renameOnTarget(w, t.agent, t.agentHandle);
      const old = await w.raw({ path: `resolve/${enc(t.agentHandle)}` });
      expectError(old, 410, "HAIL_HANDLE_MOVED", "resolve of the old handle");
      schema("error", old.json, "moved answer");
      expect(
        (old.json as JsonObject).handle === u.handle,
        "the moved answer carries the new handle",
      );
      const now = await w.raw({ path: `resolve/${enc(u.handle)}` });
      expect(now.status === 200, `resolve of the new handle answered ${now.status}`);
      expect((now.json as JsonObject).principalId === t.agent, "same principal ID");
    },
  },
  {
    id: "handle.moved-hidden",
    section: "04 §2 rule 3",
    title: "The old handle of a hidden principal answers exactly like a missing handle",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("owner");
      await renameOnTarget(w, t.agent, t.agentHandle);
      const old = await w.raw({ path: `resolve/${enc(t.agentHandle)}` });
      const missing = await w.raw({ path: `resolve/${enc(`@nobody.here:${w.name}`)}` });
      expectError(old, 404, "HAIL_NOT_FOUND", "old handle of a hidden agent");
      expect(
        canonicalize(old.json) === canonicalize(missing.json),
        "old handle and missing bodies differ",
      );
    },
  },
  {
    id: "handle.card-principal-id",
    section: "04 §3, 10 §1",
    title: "The card keeps the principal ID and shows the new handle after a rename",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const u = await renameOnTarget(w, t.agent, t.agentHandle);
      const a = await w.raw({ path: `principals/${enc(t.agent)}/card` });
      expect(a.status === 200, `card answered ${a.status}`);
      const params = verifyCard(a.json as AgentCard, await w.targetKeys(), Date.now());
      expect(params.principalId === t.agent, "extension principalId");
      expect(params.handle === u.handle, `extension handle ${params.handle}`);
    },
  },
  {
    id: "handle.update-sent",
    section: "09 §6 sending",
    title: "A rename reaches a server that holds the principal as a signed handle update",
    run: async (w) => {
      const link = await w.connect();
      await w.org.peerCard(link.t.agent as PrincipalId);
      expect(
        (await w.org.handleOf(link.t.agent as PrincipalId)) === link.t.agentHandle,
        "example.org shows the old handle first",
      );
      const u = await renameOnTarget(w, link.t.agent, link.t.agentHandle);
      await until(
        async () => (await w.org.handleOf(link.t.agent as PrincipalId)) === u.handle,
        "example.org shows the new handle",
      );
      const kept = await w.org.store.peerHandle(link.t.agent as PrincipalId);
      expect(kept?.changedTs === u.changedTs, "the update carries the changedTs of the rename");
    },
  },
  {
    id: "handle.update-received",
    section: "09 §6 receiving, 02 §3 rule 8",
    title: "The target shows the new handle of a principal it holds, keyed by principal ID",
    run: async (w) => {
      const link = await w.connect();
      const before = await w.org.handleOf(link.s.agent);
      expect(before !== undefined, "suite agent has a handle");
      const failedBefore = w.org.deliveryFailures().length;
      const u = await w.org.renameHandle(link.s.agent, `${localpartOf(before as string)}.renamed`);
      const failed = w.org.deliveryFailures().slice(failedBefore);
      expect(failed.length === 0, `delivery failed: ${failed.join(", ")}`);
      await until(
        async () => (await shownHandle(w, link.s.agent)) === u.handle,
        "the target shows the new handle",
      );
      // Rights stay with the principal ID: the renamed agent still talks.
      const { results } = await w.propose([text(w, link, "after the rename")]);
      expect(results[0]?.eventId, `message after the rename: ${resultCode(results[0])}`);
    },
  },
  {
    id: "handle.update-signature",
    section: "09 §6, 05 §3.1",
    title: "A handle update with a broken signature is refused and changes nothing",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const shown = await shownHandle(w, link.s.agent);
      const a = await postHandle(
        w,
        link.s.agent,
        {
          principalId: link.s.agent,
          handle: `@forged.${Date.now()}:${ORG}`,
          previousHandle: shown ?? `@before:${ORG}`,
          changedTs: Date.now(),
        },
        {
          edit: (h) => {
            const k = Object.keys(h).find((x) => x.toLowerCase() === "signature") as string;
            const v = h[k] as string;
            h[k] = `${v.slice(0, 8)}${v[8] === "A" ? "B" : "A"}${v.slice(9)}`;
          },
        },
      );
      expectError(a, 401, "HAIL_UNAUTHORIZED", "broken signature");
      expect((await shownHandle(w, link.s.agent)) === shown, "the shown handle did not change");
    },
  },
  {
    id: "handle.update-other-server",
    section: "09 §6 receiving step 2, decision 34",
    title: "A server may not send a handle update for a principal of another server",
    kind: "negative",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const a = await postHandle(w, t.agent, {
        principalId: t.agent,
        handle: `@${localpartOf(t.agentHandle)}.stolen:${w.name}`,
        previousHandle: t.agentHandle,
        changedTs: Date.now(),
      });
      expectError(a, 403, "HAIL_FORBIDDEN", "update for the target's own principal");
      const r = await w.raw({ path: `resolve/${enc(t.agentHandle)}` });
      expect(r.status === 200, `the target's own handle still resolves, ${r.status}`);
    },
  },
  {
    id: "handle.update-checks",
    section: "09 §6 receiving steps 1, 3 and 4",
    title: "Path, both handles and the clock of a handle update are checked",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const shown = (await shownHandle(w, link.s.agent)) ?? `@before:${ORG}`;
      const good = {
        principalId: link.s.agent,
        handle: `@checked.${Date.now()}:${ORG}`,
        previousHandle: shown,
        changedTs: Date.now(),
      };
      const cases: [string, string, JsonObject][] = [
        ["path names another principal", link.s.owner, good],
        ["new handle on another server", link.s.agent, { ...good, handle: `@checked:${w.name}` }],
        ["same handles", link.s.agent, { ...good, handle: shown, previousHandle: shown }],
        ["changedTs far ahead", link.s.agent, { ...good, changedTs: Date.now() + 120_000 }],
        ["unknown field", link.s.agent, { ...good, extra: 1 }],
      ];
      for (const [what, path, body] of cases)
        expectError(await postHandle(w, path, body), 400, "HAIL_BAD_REQUEST", what);
      expect((await shownHandle(w, link.s.agent)) === shown, "the shown handle did not change");
    },
  },
  {
    id: "handle.update-older-ignored",
    section: "09 §6 receiving step 6, decision 33",
    title: "An older or equal changedTs is answered 200 and changes nothing",
    kind: "negative",
    run: async (w) => {
      const link = await w.connect();
      const t0 = Date.now();
      const newer = `@newer.${t0}:${ORG}`;
      const first = await postHandle(w, link.s.agent, {
        principalId: link.s.agent,
        handle: newer,
        previousHandle: `@before.${t0}:${ORG}`,
        changedTs: t0,
      });
      expect(first.status === 200, `first update answered ${first.status}`);
      expect(canonicalize(first.json) === "{}", "the answer body is {}");
      expect((await shownHandle(w, link.s.agent)) === newer, "the target shows the newer handle");
      for (const ts of [t0 - 1000, t0]) {
        const late = await postHandle(w, link.s.agent, {
          principalId: link.s.agent,
          handle: `@older.${ts}.${t0}:${ORG}`,
          previousHandle: newer,
          changedTs: ts,
        });
        expect(late.status === 200, `late update answered ${late.status}`);
      }
      expect(
        (await shownHandle(w, link.s.agent)) === newer,
        "a late update rolled the handle back",
      );
      const stranger = `@~01M9ZZZZZZZZZZZZZZZZZZZZZZ:${ORG}`;
      const unknown = await postHandle(w, stranger, {
        principalId: stranger,
        handle: `@x.new:${ORG}`,
        previousHandle: `@x:${ORG}`,
        changedTs: t0,
      });
      expect(unknown.status === 200, `update of an unknown principal answered ${unknown.status}`);
      expect((await shownHandle(w, stranger)) === null, "an unknown principal is not stored");
    },
  },

  // ---- 14 Errors -------------------------------------------------------------------------
  {
    id: "errors.body",
    section: "14",
    title: "Errors use the error body, and unknown paths answer 404 HAIL_NOT_FOUND",
    run: async (w) => {
      const a = await w.raw({ path: "no-such-endpoint" });
      expectError(a, 404, "HAIL_NOT_FOUND", "unknown path");
      schema("error", a.json, "error body");
      const big = await w.raw({
        method: "PUT",
        path: `send/${ulid(Date.now())}`,
        body: {
          origin: ORG,
          originTs: Date.now(),
          events: Array.from({ length: 51 }, () => ({})),
          ephemeral: [],
        },
      });
      expect(big.status === 413 || big.status === 400, `51 events answered ${big.status}`);
    },
  },

  // ---- 06 §1.1, 08 §3 one direct conversation per pair --------------------------------------
  {
    id: "pair.knock-reuses",
    section: "06 §1.1 rule 2, 08 §3",
    title: "A knock back is accepted into the direct conversation the pair already has",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const s = await w.suitePair();
      const out = (await w.target.call("knock", {
        agent: t.agent,
        to: s.agent,
        scopes: [SCOPE],
      })) as { knockId: string };
      await w.org.answerKnock(s.owner, out.knockId as never, { kind: "accept" });
      const first = (await w.target.call("knockStatus", {
        server: ORG,
        knockId: out.knockId,
      })) as KnockStatus;
      const conv = first.conversation as ConversationId;
      expect(conv?.endsWith(`:${ORG}`), "the suite hosts the first conversation");
      await until(
        async () => (await w.targetCopy(conv).catch(() => [])).length > 0,
        "the invite reached the target",
      );
      const back = await w.org.knock(s.agent, t.agent as PrincipalId, "Back", [SCOPE]);
      await w.target.call("answerKnock", {
        owner: t.owner,
        knockId: back.knockId,
        answer: "accept",
      });
      const st = await w.org.client.knockStatus(w.name as never, back.knockId as never);
      expect(st.status === "accepted" && st.grantId, "the knock back was accepted with a grant");
      expect(
        st.conversation === conv,
        `the accepted knock names ${st.conversation}, expected the live conversation ${conv}`,
      );
      expect(
        (await w.org.store.directsOf(s.agent, t.agent as PrincipalId)).length === 1,
        "the suite sees one direct conversation for the pair",
      );
    },
  },
  {
    id: "pair.merge-host",
    section: "06 §1.1 rules 3 to 5",
    title: "As host of the later conversation the target merges it into the earlier one",
    run: async (w) => {
      const t = await w.targetPair("knock");
      const s = await w.suitePair();
      // The suite makes the earlier conversation, but its invite never reaches the target.
      const out = (await w.target.call("knock", {
        agent: t.agent,
        to: s.agent,
        scopes: [SCOPE],
      })) as { knockId: string };
      const host = w.apiHost.replace(/:\d+$/, "");
      const off = w.out.intercept((r) =>
        r.url.startsWith(`https://${host}`) && r.url.includes("/send/") ? "drop" : "send",
      );
      await w.org.answerKnock(s.owner, out.knockId as never, { kind: "accept" });
      off();
      const earlier = (await w.org.store.directsOf(s.agent, t.agent as PrincipalId))[0];
      expect(earlier, "the suite made a conversation");
      // Not knowing it, the target makes a second one for the knock back.
      const back = await w.org.knock(s.agent, t.agent as PrincipalId, "Back", [SCOPE]);
      await w.target.call("answerKnock", {
        owner: t.owner,
        knockId: back.knockId,
        answer: "accept",
      });
      const st = await w.org.client.knockStatus(w.name as never, back.knockId as never);
      const later = st.conversation as ConversationId;
      expect(later && later !== earlier, "the target made its own conversation");
      await w.org.join(s.agent, later);
      // The target learns of the earlier one when its agent joins it.
      await w.target.call("join", { agent: t.agent, conversation: earlier });
      let tomb: HailEvent | undefined;
      await until(async () => {
        tomb = (await w.copy(later)).find((e) => e.type === "hail.conversation.tombstone");
        return tomb;
      }, "the target posted the merge tombstone");
      const c = tomb?.content as JsonObject;
      expect(
        c.successor === earlier && c.reason === "merged",
        `tombstone ${JSON.stringify(c)}, expected successor ${earlier} and reason merged`,
      );
      expect(tomb?.sender === t.agent, "the creator of the conversation sends the tombstone");
      let code: string | undefined;
      try {
        await w.org.sendText(s.agent, later, "late");
      } catch (e) {
        code = (e as { code?: string }).code;
      }
      expect(
        code === "HAIL_FORBIDDEN",
        `an event after the merge got ${code}, expected HAIL_FORBIDDEN`,
      );
      const again = await w.org.client.knockStatus(w.name as never, back.knockId as never);
      expect(
        again.conversation === earlier,
        `the knock now names ${again.conversation}, expected the survivor ${earlier}`,
      );
    },
  },
  {
    id: "pair.merge-participant",
    section: "06 §1.1 rule 6",
    title: "As a participant the target keeps a merge tombstone and the merged history",
    run: async (w) => {
      const link = await w.connect();
      const { t, s, conv: earlier } = link;
      await w.target.call("sendText", { agent: t.agent, conversation: earlier, text: "earlier" });
      // A suite store from before draft 5 makes a second conversation for the knock back.
      const store = w.org.store;
      const real = store.directsOf.bind(store);
      store.directsOf = async () => [];
      let later: ConversationId | undefined;
      try {
        const out = (await w.target.call("knock", {
          agent: t.agent,
          to: s.agent,
          scopes: [SCOPE],
        })) as { knockId: string };
        const before = new Set(await store.conversationIds());
        await w.org.answerKnock(s.owner, out.knockId as never, { kind: "accept" });
        later = (await store.conversationIds()).find((c) => !before.has(c));
      } finally {
        store.directsOf = real;
      }
      expect(later, "the suite made a second conversation");
      await w.target.call("join", { agent: t.agent, conversation: later });
      await w.org.mergeDirects(s.agent, t.agent as PrincipalId);
      await until(async () => {
        const theirs = await w.targetCopy(later as string);
        return theirs.some((e) => e.type === "hail.conversation.tombstone");
      }, "the merge tombstone reached the target");
      const theirs = await w.targetCopy(later as string);
      const ours = await w.copy(later as ConversationId);
      expect(
        canonicalize(theirs) === canonicalize(ours),
        "the target copy of the merged conversation equals the host log",
      );
      const kept = await w.targetCopy(earlier);
      expect(
        kept.some((e) => (e.content as JsonObject).parts !== undefined),
        "the survivor keeps its messages",
      );
      await w.target.call("sendText", { agent: t.agent, conversation: earlier, text: "after" });
    },
  },
];
