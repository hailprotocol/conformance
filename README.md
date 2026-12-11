<p><picture><source media="(prefers-color-scheme: dark)" srcset="https://hailprotocol.org/assets/logo-dark.svg"><img src="https://hailprotocol.org/assets/logo.svg" alt="Hail" width="80"></picture></p>

# Hail conformance suite

Tests a running Hail homeserver over HTTP and grades it against the levels of
[spec/15](https://github.com/hailprotocol/specification/blob/main/spec/15-conformance.md):
**Hail Core**, **Hail Group** and **Hail Bridge**. Every case names the section
of the specification it checks.

The suite plays a second homeserver, `example.org` (federation API on
`hail.example.org`), and federates with the target for real: it knocks, gets
answers, joins conversations, asks for tasks and receives them, both as a raw
client that can send broken requests on purpose and through a full homeserver
built on [typescript-sdk](https://github.com/hailprotocol/typescript-sdk).

## Results

CI runs the suite against both reference implementations on every push.

| Target                                                           | Hail Core                                                  | Hail Group  | Hail Bridge |
| ---------------------------------------------------------------- | ---------------------------------------------------------- | ----------- | ----------- |
| [rust-sdk](https://github.com/hailprotocol/rust-sdk)             | see [results/rust-sdk.md](results/rust-sdk.md)             | not claimed | not claimed |
| [typescript-sdk](https://github.com/hailprotocol/typescript-sdk) | see [results/typescript-sdk.md](results/typescript-sdk.md) | not claimed | not claimed |

The files in `results/` are written by `pnpm results` and checked by CI, so
they always match the pinned SDK commits.

## Running it

Node 22.18 or newer and pnpm.

```sh
git clone --recurse-submodules https://github.com/hailprotocol/conformance
cd conformance
pnpm install

# Start a target from a command and test it:
pnpm hail-conformance --target "node --conditions=source targets/typescript/server.ts"

# Or test a target that already runs (federation API port, control port):
pnpm hail-conformance --attach 8448:9000
```

Options: `--out <dir>` (default `out/`), `--name <label>`, `--only <regex>` on
case IDs. The exit code is 0 only when every Hail Core case passes.

Two environment variables let `--attach` reach a homeserver that already runs
behind real TLS, such as the servers of
[hailprotocol/testnet](https://github.com/hailprotocol/testnet):

| Variable             | Effect                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `HAIL_LIVE=1`        | A federation port of `443` means HTTPS to the host in `Host` (also the SNI), not plain HTTP to `127.0.0.1` |
| `HAIL_CONTROL_TOKEN` | Sent as `Authorization: Bearer <token>` on every control call                                              |

```sh
# The control port stays local to the server; the federation API is public.
HAIL_LIVE=1 HAIL_CONTROL_TOKEN="$(cat control.token)" \
  pnpm hail-conformance --attach 443:18470 --name ts.hailprotocol.dev
```

The suite still plays `example.org` in memory and tells the target where it
lives through the `network` command, so the target must accept that command.

Each run writes three files:

| File          | For                                                                                   |
| ------------- | ------------------------------------------------------------------------------------- |
| `report.md`   | People: a summary per level and one row per case                                      |
| `report.json` | Machines: every case with level, section, kind, outcome, time and message             |
| `badge.json`  | A [shields.io endpoint](https://shields.io/badges/endpoint-badge) badge for Hail Core |

## Target contract

A target is one homeserver process in a test mode. It needs no TLS and no
real DNS: the suite tells it where every other host lives.

1. **Start.** The suite runs the target command. The target listens on two
   local ports and prints one JSON line on stdout, `{"api": <port>, "control": <port>}`.
   It serves until its stdin closes.
2. **Federation API.** Plain HTTP on `127.0.0.1:<api>`, as if behind a TLS
   proxy. Requests carry the production `Host` header (the API host), and the
   target MUST rebuild `@target-uri` as `https://` plus `Host` plus the raw
   request target ([05 §3.2](https://github.com/hailprotocol/specification/blob/main/spec/05-identity-keys.md)).
   The same port also answers `/.well-known/hail/server` and the A2A entry point.
3. **Outgoing requests.** For every `https://host[:port]/path` the target
   sends, it connects to `http://127.0.0.1:<routes[host]>/path` and keeps
   `Host: host[:port]`. Redirects are not followed.
4. **Control API.** `POST http://127.0.0.1:<control>/control` with one JSON
   object `{"cmd": "...", ...}`. The answer is always 200 with
   `{"ok": <value>}` or `{"error": {"code"?: "HAIL_...", "message": "..."}}`.
   An error may also be a plain string that starts with the code.

| `cmd`              | Arguments                                                                                                                                     | Answer `ok`                                                                                                                                                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `info`             |                                                                                                                                               | `{serverName, apiHost, software?: {name, version}, levels: ["core", ...]}`                                                                                                                                                                                                              |
| `network`          | `routes: {host: port}`, `addresses: {host: [ip]}`, `srv: {"_hail._tcp.<name>": {records: [{priority, weight, port, target}], ttlS}}`          | `null`. Replaces the table. Unknown hosts have no address (NXDOMAIN).                                                                                                                                                                                                                   |
| `newPair`          | `localpart`, `policy` (default `knock`), `publicSkills?`                                                                                      | `{owner, agent, ownerHandle, agentHandle}`: a new person `@<localpart>:<server>` and its agent `@<localpart>.assistant:<server>`. The agent offers skill `schedule.find-time` and answers every task with one artifact whose text includes the input text, then `TASK_STATE_COMPLETED`. |
| `renameHandle`     | `principal`, `localpart`                                                                                                                      | the handle update the rename sent: `principalId`, `handle`, `previousHandle`, `changedTs` (spec/09 Section 6)                                                                                                                                                                           |
| `handleOf`         | `principal`                                                                                                                                   | the handle the target shows for that principal, or `null`; for another server's principal, the handle it keeps by principal ID                                                                                                                                                          |
| `setPolicy`        | `owner`, `agent`, `policy`, `publicSkills?`                                                                                                   | `null`                                                                                                                                                                                                                                                                                  |
| `pendingKnocks`    | `owner`                                                                                                                                       | knock IDs in the owner's inbox                                                                                                                                                                                                                                                          |
| `answerKnock`      | `owner`, `knockId`, `answer` (`accept`, `acceptModified`, `acceptOnce`, `decline`, `block`), `approval?` (`auto`, `ask`, `notify`), `scopes?` | the knock status                                                                                                                                                                                                                                                                        |
| `pendingApprovals` | `owner`                                                                                                                                       | task IDs waiting in `TASK_STATE_AUTH_REQUIRED`                                                                                                                                                                                                                                          |
| `approve`          | `owner`, `taskId`                                                                                                                             | `null`                                                                                                                                                                                                                                                                                  |
| `decline`          | `owner`, `taskId`                                                                                                                             | `null`: the owner declines a task waiting for approval                                                                                                                                                                                                                                  |
| `expireApprovals`  |                                                                                                                                               | task IDs whose approval wait ran out, ended now                                                                                                                                                                                                                                         |
| `revokeGrant`      | `owner`, `grantId`                                                                                                                            | `null`                                                                                                                                                                                                                                                                                  |
| `block`            | `owner`, `principal` or `server`                                                                                                              | `null`                                                                                                                                                                                                                                                                                  |
| `resolve`          | `handle`                                                                                                                                      | the resolve answer of the handle's server                                                                                                                                                                                                                                               |
| `card`             | `principal`                                                                                                                                   | the verified card                                                                                                                                                                                                                                                                       |
| `knock`            | `agent`, `to`, `reason?`, `scopes?`                                                                                                           | the knock status from the other server                                                                                                                                                                                                                                                  |
| `knockStatus`      | `server`, `knockId`                                                                                                                           | the knock status                                                                                                                                                                                                                                                                        |
| `join`             | `agent`, `conversation`                                                                                                                       | event ID                                                                                                                                                                                                                                                                                |
| `sendText`         | `agent`, `conversation`, `text`                                                                                                               | event ID                                                                                                                                                                                                                                                                                |
| `requestTask`      | `agent`, `conversation`, `skill`, `text`, `grantId?`, `performer?`                                                                            | `{taskId, eventId}`                                                                                                                                                                                                                                                                     |
| `events`           | `conversation`                                                                                                                                | the target's copy of the conversation, in depth order                                                                                                                                                                                                                                   |

`levels` in `info` is what the target claims. Hail Core is always tested.
Group and Bridge cases run only for a target that claims them; until their
checks are written they are reported as skipped, never as passed.

`targets/typescript` and `targets/rust` implement the contract on top of the
two SDKs and are the place to copy from.

## Cases

Positive cases show the target does what it must. Negative cases show it
refuses what it must refuse, with the status and code of
[spec/14](https://github.com/hailprotocol/specification/blob/main/spec/14-errors.md).
`report.md` of any run lists every case with its section; the IDs are stable.

| Area                        | Cases                                                                                                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery (04)              | `GET server`, well-known served, the target's own lookup through well-known and through SRV, caching, no redirects, private addresses refused                                                                                                                                               |
| Keys and signatures (05)    | key document, unsigned, broken, tampered body, wrong `Hail-Destination`, time window, replayed nonce, nonce recorded only after verification, expired key, old key in its overlap, `@target-uri` as sent and as mismatched                                                                  |
| Resolve and policy (04, 08) | resolve, `owner` policy indistinguishable from missing                                                                                                                                                                                                                                      |
| Cards (10)                  | A2A card with the Hail extension and JWS by the server key, A2A entry point for open and closed agents, bare callers in the order of checks, a claimed Hail origin without a signature                                                                                                      |
| Knocks (08 §3)              | the five answers, block reported as decline, knock status only for the sender                                                                                                                                                                                                               |
| Conversations (06)          | both copies byte equal with valid signatures, repeated `txnId`, filling a gap with `GET events`, the target as participant, non members, broken event signatures, sequenced events sent to the host                                                                                         |
| Tasks and grants (07, 08)   | state flow, `auth_required` with `ownerApproval`, a declined approval, an approval that reaches its deadline, artifacts, no grant, revoked grant, only the performer reports, performer rules                                                                                               |
| Limits (08 §6, §7)          | chain depth, chain loops, turn limit, block as silent drop with the next depth's event ID                                                                                                                                                                                                   |
| Handles (02, 04, 09 §6)     | old handle answers 410 with the new handle and stays hidden like a missing one, card keeps the principal ID, a rename reaches a server that holds the principal, a received update is shown and keyed by principal ID, broken signature, another server, bad updates, older updates ignored |
| Files (06 §8, 09)           | `sha256` and `size` on `hail://` parts, signed media endpoint                                                                                                                                                                                                                               |
| Errors (14)                 | error body, unknown paths, transaction size                                                                                                                                                                                                                                                 |

## Repository

| Path                  | What                                                                               |
| --------------------- | ---------------------------------------------------------------------------------- |
| `src/`                | The suite: `world.ts` (the example.org side), `cases/` (cases per level), `cli.ts` |
| `targets/`            | Targets for the two SDKs                                                           |
| `sdk/typescript-sdk`  | Submodule pinned to the SDK commit the suite builds on                             |
| `scripts/mutants.mjs` | Breaks the targets on purpose and checks the suite turns red                       |
| `results/`            | Latest reports of the reference implementations                                    |

## License

Apache-2.0. Created by the ara team.
