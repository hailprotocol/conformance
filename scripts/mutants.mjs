// Breaks the typescript-sdk target on purpose, one rule at a time, and checks
// that the case guarding the rule turns red. Each row: [name, file under
// sdk/typescript-sdk/packages, text to replace (must occur exactly once),
// new text, case IDs to run]. The file is restored in `finally`.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const PKG = join(ROOT, "sdk/typescript-sdk/packages");
const TARGET = "node --conditions=source targets/typescript/server.ts";

const MUTANTS = [
  [
    "expired signature accepted",
    "signature/src/index.ts",
    `    nowS > params.expires ||\n`,
    ``,
    "signature.expired-window",
  ],
  [
    "nonce never recorded",
    "signature/src/index.ts",
    `    this.#seen.set(\`\${origin} \${nonce}\`, nowS);`,
    ``,
    "signature.replay",
  ],
  [
    "nonce recorded before verifying",
    "signature/src/index.ts",
    `if (!nonceOk(params.nonce) || (await nonces.seen(origin, params.nonce, nowS)))`,
    `if (!nonceOk(params.nonce) || (await nonces.seen(origin, params.nonce, nowS)) || ((await nonces.record(origin, \`\${params.nonce}\`, nowS)), false))`,
    "signature.nonce-after-verify",
  ],
  [
    "expired key accepted",
    "core/src/keys.ts",
    `old.expiredTs <= signedAtMs`,
    `old.expiredTs <= 0`,
    "signature.expired-key",
  ],
  [
    "chain of 5 hops accepted",
    "core/src/chain.ts",
    `if (chain.via.length > MAX_HOPS)`,
    `if (chain.via.length > MAX_HOPS + 1)`,
    "chain.too-deep",
  ],
  [
    "chain loop accepted",
    "core/src/chain.ts",
    `if (new Set(chain.via).size !== chain.via.length)`,
    `if (false)`,
    "chain.loop",
  ],
  [
    "one turn too many",
    "server/src/homeserver.ts",
    `if (turns >= limit)`,
    `if (turns > limit)`,
    "turns.limit",
  ],
  [
    "blocked event gets another depth",
    "server/src/homeserver.ts",
    `sequenceEvent(ev, nextDepth(conv), this.config.key).eventId as EventId,`,
    `sequenceEvent(ev, nextDepth(conv) + 1, this.config.key).eventId as EventId,`,
    "block.silent-drop",
  ],
  [
    "sender may name itself performer",
    "server/src/homeserver.ts",
    `if (named === sender) throw badEvent`,
    `if (named === "-") throw badEvent`,
    "task.performer-rules",
  ],
  [
    "revoked grant still works",
    "server/src/homeserver.ts",
    `g.grant.revokedTs === undefined &&`,
    `true &&`,
    "task.revoked-grant",
  ],
  [
    "anyone reports on a task",
    "server/src/homeserver.ts",
    `if (task.performer !== sender) throw forbidden("only the performer reports on a task");`,
    ``,
    "task.only-performer-reports",
  ],
  [
    "private addresses allowed",
    "client/src/net.ts",
    `export function isNonPublic(ip: string): boolean {`,
    `export function isNonPublic(ip: string): boolean {\n  if (ip.length > 0) return false;`,
    "discovery.client-private-address",
  ],
  [
    "discovery not cached",
    "client/src/discovery.ts",
    `this.#cache.set(server, { ok: true, target, until: now + ttl });`,
    `this.#cache.set(server, { ok: true, target, until: now });`,
    "discovery.client-cache",
  ],
  [
    "a2a hail origin not verified",
    "server/src/handler.ts",
    'if (request.headers.has("hail-origin") || request.headers.has("signature")) await signed();',
    "",
    "card.a2a-hail-origin-unsigned",
  ],
  [
    "knock agent hidden from bare callers",
    "server/src/homeserver.ts",
    `    if (!p || !this.#visibleTo(p, undefined)) throw notFound();`,
    `    if (!p || !this.#visibleTo(p, undefined) || p.contactPolicy === "knock") throw notFound();`,
    "card.a2a-knock-needs-grant",
  ],
  [
    "decline ends failed",
    "server/src/homeserver.ts",
    'await this.#endWaiting(convId, task, "TASK_STATE_REJECTED",',
    'await this.#endWaiting(convId, task, "TASK_STATE_FAILED",',
    "task.approval-declined",
  ],
  [
    "approval deadline ignored",
    "server/src/homeserver.ts",
    "untilTs: deadline ?? this.#now() + APPROVAL_WAIT_MS,",
    "untilTs: this.#now() + APPROVAL_WAIT_MS,",
    "task.approval-deadline",
  ],
  [
    "moved handle answers not found",
    "server/src/homeserver.ts",
    "if (!moved || moved.untilTs <= this.#now()) throw notFound();",
    "throw notFound();",
    "handle.moved-resolve",
  ],
  [
    "moved handle leaks a hidden agent",
    "server/src/homeserver.ts",
    "if (!now || !this.#visibleTo(now, origin)) throw notFound();",
    "if (!now) throw notFound();",
    "handle.moved-hidden",
  ],
  [
    "card keeps the old handle",
    "server/src/homeserver.ts",
    "store.renameHandle(rename);",
    "store.renameHandle({ ...rename, handle: rename.previousHandle });",
    "handle.card-principal-id",
  ],
  [
    "rename sends no update",
    "server/src/homeserver.ts",
    "for (const server of await this.peersOf(p.id)) {",
    "for (const server of [] as ServerName[]) {",
    "handle.update-sent",
  ],
  [
    "handle update never applied",
    "server/src/homeserver.ts",
    "await this.#learnHandle(update.principalId, update.handle, update.changedTs);",
    "",
    "handle.update-received",
  ],
  [
    "handle update from any server",
    "server/src/homeserver.ts",
    'if (server !== origin) throw forbidden("the principal is not on the origin server");',
    "",
    "handle.update-other-server",
  ],
  [
    "handle update path unchecked",
    "server/src/homeserver.ts",
    "if (update.principalId !== principal)",
    "if (false)",
    "handle.update-checks",
  ],
  [
    "handle update in the future",
    "server/src/homeserver.ts",
    "if (update.changedTs > this.#now() + HANDLE_CLOCK_SKEW_MS)",
    "if (false)",
    "handle.update-checks",
  ],
  [
    "older handle update wins",
    "server/src/homeserver.ts",
    "if (kept && (kept.changedTs >= changedTs || kept.handle === handle)) return false;",
    "if (kept && kept.handle === handle) return false;",
    "handle.update-older-ignored",
  ],
  [
    "unknown principal stored",
    "server/src/homeserver.ts",
    "if (await this.#holds(update.principalId))",
    "if (true)",
    "handle.update-older-ignored",
  ],
  [
    "knock back makes a new conversation",
    "server/src/homeserver.ts",
    "(await this.#reuseDirect(agent.id, k.knock.from)) ??",
    "",
    "pair.knock-reuses",
  ],
  [
    "host never merges",
    "server/src/homeserver.ts",
    "      if (serverNameOf(loser.id) !== this.serverName) continue;",
    "      if (loser) continue;",
    "pair.merge-host",
  ],
  [
    "merged conversation takes events",
    "server/src/homeserver.ts",
    "if (merged !== undefined) throw forbidden(",
    "if (merged === null) throw forbidden(",
    "pair.merge-host",
  ],
  [
    "knock status names the merged conversation",
    "server/src/homeserver.ts",
    "status.conversation = await this.#followMerges(k.conversation);",
    "status.conversation = k.conversation;",
    "pair.merge-host",
  ],
  [
    "participant refuses the merge tombstone",
    "server/src/homeserver.ts",
    "if (sender !== pairOf(conv)?.[0])",
    "if (sender !== undefined)",
    "pair.merge-participant",
  ],
];

function suite(only) {
  const r = spawnSync(
    "node",
    [
      "--conditions=source",
      "src/cli.ts",
      "--target",
      TARGET,
      "--only",
      `^(${only})$`,
      "--out",
      join(ROOT, "out/mutants"),
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const all = MUTANTS.map((m) => m[4]).join("|");
const base = suite(all);
if (base.code !== 0) {
  process.stdout.write(base.out);
  throw new Error("the cases fail without any mutant");
}

let survived = 0;
for (const [name, file, from, to, cases] of MUTANTS) {
  const path = join(PKG, file);
  const original = readFileSync(path, "utf8");
  const count = original.split(from).length - 1;
  if (count !== 1) throw new Error(`${name}: expected the text once in ${file}, found ${count}`);
  try {
    writeFileSync(path, original.replace(from, to));
    const r = suite(cases);
    const red = r.code !== 0 && /FAIL/.test(r.out);
    if (!red) survived++;
    process.stdout.write(`${red ? "RED     " : "SURVIVED"}  ${name.padEnd(36)} ${cases}\n`);
  } finally {
    writeFileSync(path, original);
  }
}
process.stdout.write(
  `\n${MUTANTS.length - survived}/${MUTANTS.length} mutants turned the suite red\n`,
);
if (survived > 0) process.exit(1);
