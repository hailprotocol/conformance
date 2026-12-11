# Hail conformance: example.com (hailprotocol-typescript 0.1.0)

Suite 0.1.0, specification 6b37923ea64b.

| Level | Passed | Failed | Skipped | Total | Result |
|---|---|---|---|---|---|
| Hail Core | 70 | 0 | 0 | 70 | conformant |
| Hail Group | 0 | 0 | 4 | 4 | not claimed |
| Hail Bridge | 0 | 0 | 2 | 2 | not claimed |

| Result | Level | Case | Kind | Section | What it checks | Note |
|---|---|---|---|---|---|---|
| pass | Core | `discovery.server-info` | positive | 04 §4, 09 §1 | GET server answers without a signature and names the server |  |
| pass | Core | `discovery.well-known-served` | positive | 04 §1 | The target serves /.well-known/hail/server for its server name |  |
| pass | Core | `discovery.client-well-known` | positive | 04 §1 step 1, §2 | The target finds example.org through its well-known file and resolves a handle there |  |
| pass | Core | `discovery.client-cache` | positive | 04 §1 rule 4 | The target caches discovery: a second principal on example.org needs no new well-known fetch |  |
| pass | Core | `discovery.client-srv` | positive | 04 §1 step 2 | Without a well-known file the target uses the SRV record, port included |  |
| pass | Core | `discovery.client-no-redirect` | positive | 04 §1 rule 2 | The target does not follow a redirect of the well-known file |  |
| pass | Core | `discovery.client-private-address` | negative | 04 §1 rule 3 | The target refuses a server that resolves to a private address |  |
| pass | Core | `keys.document` | positive | 05 §2 | GET keys answers a self signed key document for the target's name |  |
| pass | Core | `signature.unsigned` | negative | 05 §3, 04 §2 rule 1 | An unsigned resolve is refused |  |
| pass | Core | `signature.tampered-body` | negative | 05 §3.1 step 6 | A body changed after signing is refused |  |
| pass | Core | `signature.broken` | negative | 05 §3.1 step 8 | A signature by another key under the right key ID is refused |  |
| pass | Core | `signature.destination` | negative | 05 §3.1 step 3 | A request whose Hail-Destination is another server is refused |  |
| pass | Core | `signature.expired-window` | negative | 05 §3.1 step 4 | A request signed outside its time window is refused |  |
| pass | Core | `signature.replay` | negative | 05 §3.1 step 5 | A request repeated with the same nonce is refused |  |
| pass | Core | `signature.nonce-after-verify` | positive | 05 §3.1, decision 17 | A forged request that copies a nonce does not burn it |  |
| pass | Core | `signature.expired-key` | negative | 05 §2 old keys | A request signed after the key's expiredTs is refused |  |
| pass | Core | `signature.old-key-in-overlap` | positive | 05 §2 rotation | A request signed by an old key before its expiredTs is accepted |  |
| pass | Core | `signature.target-uri-as-sent` | positive | 05 §3.2, decision 16 | The target rebuilds @target-uri from Host and the raw request target, query included |  |
| pass | Core | `signature.target-uri-mismatch` | negative | 05 §3.2 rule 3 and 4 | A signature over another scheme or a decoded path is refused |  |
| pass | Core | `resolve.handle` | positive | 04 §2 | A signed resolve of a knock agent answers its principal ID |  |
| pass | Core | `policy.owner-hidden` | negative | 08 §2, 04 §2 rule 2 | An agent with policy owner looks exactly like a missing one |  |
| pass | Core | `card.signed` | positive | 10 §1, §2, 05 §5 | The card is an A2A card with the Hail extension and a JWS by the server key |  |
| pass | Core | `card.a2a-public-skill` | positive | 09 §5, 10 §3, 08 §2 | A plain A2A caller can use a public skill of an open agent |  |
| pass | Core | `card.a2a-private-skill` | negative | 08 §2 | A plain A2A caller cannot use an agent that is not open |  |
| pass | Core | `card.a2a-hail-origin-unsigned` | negative | 10 §3.1, 05 §3.1 | A request that claims a Hail origin without a valid signature is refused, not served as a bare caller |  |
| pass | Core | `card.a2a-knock-needs-grant` | negative | 10 §3.1 step 4 | A bare caller gets 403 HAIL_GRANT_REQUIRED from a knock agent, since it cannot knock |  |
| pass | Core | `card.a2a-owner-hidden` | negative | 10 §3.1 step 4, 08 §2 | A bare caller gets 404 HAIL_NOT_FOUND from an agent under the owner policy |  |
| pass | Core | `card.a2a-open-private-skill` | negative | 10 §3.1 step 6 | A bare caller reaches only publicSkills, even of an open agent |  |
| pass | Core | `knock.accept` | positive | 08 §3 | Knock, owner accepts, the sender sees accepted with a grant and a conversation |  |
| pass | Core | `knock.accept-modified` | positive | 08 §3 | acceptModified grants fewer scopes and lists them |  |
| pass | Core | `knock.accept-once` | positive | 08 §3 | acceptOnce grants exactly one task |  |
| pass | Core | `knock.decline` | positive | 08 §3 | decline is reported as declined |  |
| pass | Core | `knock.block-looks-like-decline` | positive | 08 §3, §7 | block is reported as decline, and later knocks are declined without reaching the owner |  |
| pass | Core | `knock.status-only-sender` | negative | 09 §1 | Only the server that sent a knock may read its status |  |
| pass | Core | `conversation.direct` | positive | 06 §4, §5 | A direct conversation: both copies hold the same signed events at the same depths |  |
| pass | Core | `conversation.repeated-txn` | positive | 06 §4, 09 §2 | A repeated txnId returns the stored answer and adds nothing |  |
| pass | Core | `conversation.missing-events` | positive | 06 §4 rule 4, 09 §3 | As a participant the target fills a gap with GET events before applying |  |
| pass | Core | `conversation.participant-task` | positive | 07 §1, 06 §4 | As a participant the target asks example.org for a task and records the result |  |
| pass | Core | `conversation.not-member` | negative | 08 §1 step 5 | An event from a principal that is not a member is refused |  |
| pass | Core | `conversation.broken-event-signature` | negative | 08 §1 step 2, 06 §5 | An event with a broken origin signature is refused |  |
| pass | Core | `conversation.sequenced-to-host` | negative | 09 §2, decision 19 | The host refuses a sequenced event for a conversation it hosts |  |
| pass | Core | `task.flow` | positive | 07 §1, §2, §4 | A granted task runs: only the performer reports, artifact then a terminal state |  |
| pass | Core | `task.auth-required` | positive | 07 §2.1, 08 §5 | approval ask: the task waits in AUTH_REQUIRED (ownerApproval) until the owner approves |  |
| pass | Core | `task.approval-declined` | positive | 07 §4 rule 6 | A task the owner declines while it waits for approval ends with TASK_STATE_REJECTED |  |
| pass | Core | `task.approval-deadline` | positive | 07 §4 rule 6 | A task still waiting for approval at the request's deadlineTs ends with TASK_STATE_FAILED |  |
| pass | Core | `task.artifact` | positive | 07 §1 step 3, 06 §3 | The artifact carries the agent's parts and matches its schema |  |
| pass | Core | `task.no-grant` | negative | 08 §1 step 6 | A task for a skill no grant covers is refused |  |
| pass | Core | `task.revoked-grant` | negative | 08 §5 rule 4 | After the owner revokes the grant, tasks under it are refused |  |
| pass | Core | `task.only-performer-reports` | negative | 07 §4 rule 2 | A status for a running task from someone other than the performer is refused with HAIL_FORBIDDEN |  |
| pass | Core | `task.performer-rules` | negative | 07 §5, decision 12 | A request naming the sender or a non member as performer is refused; none in direct is fine |  |
| pass | Core | `chain.too-deep` | negative | 08 §6, decision 13 | A chain of more than 4 hops is refused at step 7 |  |
| pass | Core | `chain.loop` | negative | 08 §6 | A chain that names a principal twice is refused |  |
| pass | Core | `chain.within-limit` | positive | 08 §6 | A chain of 4 distinct hops is accepted |  |
| pass | Core | `turns.limit` | negative | 08 §6, decision 14 | The host stops automatic turns from another server's agent after 30 |  |
| pass | Core | `block.silent-drop` | negative | 08 §7, decision 15 | A blocked sender gets success with the next depth's eventId, and nothing is stored |  |
| pass | Core | `media.hash-required` | positive | 06 §8, 02 | A Part with a hail:// file needs sha256 and size; with them it is accepted |  |
| pass | Core | `media.endpoint-signed` | negative | 09 §1 | GET media needs a signature and hides unknown files |  |
| pass | Core | `handle.moved-resolve` | positive | 02 §3 rule 2, 04 §2 rule 3 | After a rename the old handle answers 410 HAIL_HANDLE_MOVED with the new handle |  |
| pass | Core | `handle.moved-hidden` | negative | 04 §2 rule 3 | The old handle of a hidden principal answers exactly like a missing handle |  |
| pass | Core | `handle.card-principal-id` | positive | 04 §3, 10 §1 | The card keeps the principal ID and shows the new handle after a rename |  |
| pass | Core | `handle.update-sent` | positive | 09 §6 sending | A rename reaches a server that holds the principal as a signed handle update |  |
| pass | Core | `handle.update-received` | positive | 09 §6 receiving, 02 §3 rule 8 | The target shows the new handle of a principal it holds, keyed by principal ID |  |
| pass | Core | `handle.update-signature` | negative | 09 §6, 05 §3.1 | A handle update with a broken signature is refused and changes nothing |  |
| pass | Core | `handle.update-other-server` | negative | 09 §6 receiving step 2, decision 34 | A server may not send a handle update for a principal of another server |  |
| pass | Core | `handle.update-checks` | negative | 09 §6 receiving steps 1, 3 and 4 | Path, both handles and the clock of a handle update are checked |  |
| pass | Core | `handle.update-older-ignored` | negative | 09 §6 receiving step 6, decision 33 | An older or equal changedTs is answered 200 and changes nothing |  |
| pass | Core | `errors.body` | positive | 14 | Errors use the error body, and unknown paths answer 404 HAIL_NOT_FOUND |  |
| pass | Core | `pair.knock-reuses` | positive | 06 §1.1 rule 2, 08 §3 | A knock back is accepted into the direct conversation the pair already has |  |
| pass | Core | `pair.merge-host` | positive | 06 §1.1 rules 3 to 5 | As host of the later conversation the target merges it into the earlier one |  |
| pass | Core | `pair.merge-participant` | positive | 06 §1.1 rule 6 | As a participant the target keeps a merge tombstone and the merged history |  |
| skip | Group | `group.create` | positive | 06 §1, §3.1 | A group conversation with three members from three servers | the target does not claim Hail Group |
| skip | Group | `group.performer-required` | positive | 07 §5 rule 1, decision 12 | A group task request without performer is refused | the target does not claim Hail Group |
| skip | Group | `group.fan-out` | positive | 06 §4 rule 3 | The host delivers every event to every participant server | the target does not claim Hail Group |
| skip | Group | `group.history-visibility` | positive | 09 §3 | GET events honours historyVisibility joined and shared | the target does not claim Hail Group |
| skip | Bridge | `bridge.identity` | positive | 11 | Bridged principals are marked as such in their cards | the target does not claim Hail Bridge |
| skip | Bridge | `bridge.outside-text` | positive | 11, 08 §8 | Text from the bridged network is marked as untrusted | the target does not claim Hail Bridge |
