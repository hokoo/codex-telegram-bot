# Telegram session controls

Base `f33ef4e`. One forum feature, two sequential implementation batches, followed by independent acceptance. Delivery boundary is verified local commits. No live Telegram recipient or separate test forum was supplied. Use the simulated Bot API and isolated Unix sockets for the automated acceptance scenario, and record the outstanding phone check.

| Batch | Scope and acceptance | State |
| --- | --- | --- |
| A | Current-account session catalogue, General text/commands open four-button panel, filter/page/select and reuse or reopen topics. Preserve private mode, routing and owner checks. | Accepted at `271ddb0` |
| B | Recent/default project selection, once-only session creation with recoverable binding, and dynamic topic indicators from Codex activity with startup/reconnect reconciliation. Update usage and verify the complete journey. | Accepted at `98d11a2` |

Owner A model selection: gpt-6.2-sol, high reasoning, for pagination, callback authorization and routing across shared modules. One writer at a time; root technical review at each boundary. Test monitor runs the full npm suite on a stable diff. Root launches fresh independent QA after B.

## Batch A

Technically accepted at `271ddb0e74dee631aeb3776134fd3035918c6f56`, based on `f33ef4e`. `bot.js`, `forum.js` and `bot.test.js` add the General menu and authorized callback routing, recent current-account session filters and pagination, fresh account checks before attachment, and topic reuse, explicit reopening and a link. The General menu opens even when the catalogue is unavailable. The new-session button calls `ForumBridge.newSession()`, the entry point for batch B.

- `node --check bot.js && node --check forum.js && node --check bot.test.js` and `git diff --check` exited 0.
- `node --test --test-name-pattern='forum question replies|forum panel|forum inbox' bot.test.js` passed 3/3 with isolated sockets. The earlier focused pattern `forum inbox|forum panel|forum control|ambiguous topic` passed 4/4 outside the sandbox after its Node test runner failed to initialize inside the sandbox.
- The first escalated `npm test` passed 13/14. The existing question fixture's synthetic outside-General reply lacked `is_topic_message: true`. Adding that field preserved the unknown-topic assertion and the new General reply test with the field omitted. The rerun passed 14/14 with no skips on Node 24.13.1 and Codex CLI 0.172.0. The committed diff hash is `8aaa28d7cb7c072a609fb1b9aeb92ac21e134a15`.
- `/root/panel` `01a227c9-4bcd-7201-8782-7308611fe931`, worker `/root/panel/worker` `01a227c9-c5c3-7b91-a886-7a8b01ab1e84`, monitor `/root/panel/monitor` `01a227d0-64c5-7622-bc4d-f067e7691baa`. The worker and monitor completed with no running test or writer processes.

Live Telegram and phone interaction remain unverified. After a bot restart previously sent panels ask the user to reopen `/sessions`. Next ready work is batch B after root acceptance of this boundary.

Root accepted A. The serving daemon confirmed archive of each A specialist and then its owner (three successful CLI exits). Batch B owner model: gpt-6.2-astra, high reasoning, for crash recovery and concurrent RPC/Telegram lifecycle events. Read-only live Telegram icon lookup returned 112 entries and no green/grey circle pair; support the agreed title fallback.

## Batch B

Technically accepted at local commit `98d11a2931799b10b1d146696601c01747a1d54f`, based on `271ddb0`. The committed product diff hashes to `6063043ac6f974454d5992f3289fdc16971f10fc`. `bot.js`, `forum.js`, `bot.test.js`, `README.md` and `.env.example` implement and document the project picker, session creation, recovery and activity markers. The only untracked file at handoff is this delivery checkpoint.

- The simulated owner journey covers General, concurrent picker buttons, current-account folder revalidation, default folder, one session, retry against the confirmed UUID, topic link and the first real user prompt through the installed `codex queue` client. An uncertain start keeps its reservation across a bridge restart. An authorized `/recover UUID` in a topic binds an uncertain Telegram creation.
- Resume snapshots and status notifications drive 🟢/⚪ title prefixes. Tests exercise reconnection, stale or error status, startup, slow binding, title preservation, Telegram rate limits and uncertain title edits across restarts. `node --check bot.js`, `node --check forum.js`, `node --check bot.test.js` and `git diff --check` passed. A temporary real Codex CLI 0.172.0 app-server probe without provider traffic resumed the same empty UUID after `thread/start`, UUID save, `thread/name/set` on the start socket and app-server restart. Without naming, resume after restart failed with `no rollout found`.
- On frozen diff `14cd972e257d9703dd76fc5ba8660190fb19eb68`, `npm test` passed 17/17 in 9.20 seconds. Owner review identified a lost Telegram edit response that could leave the wrong marker. The repair writes an unknown marker before dispatch and reconciles confirmed, unchanged and concurrent rename outcomes. Two focused regressions passed. On the final frozen diff, a fresh `npm test` passed 19/19 with zero skips or failures in 9.55 seconds on Node 24.13.1 and npm 11.8.0. Both monitors confirmed unchanged tested product bytes and stopped processes.
- `/root/activity` `01a227d3-6fb0-7c40-ac26-57aecb6a5bbd`, `/root/activity/implementation` `01a227d3-d2ee-7d43-9912-585dd61a679d` (worker stopped with no probes running), `/root/activity/verification` `01a227e4-577e-73c2-bb07-78267eb71958` (first monitor, archive confirmed by root), `/root/activity/gate` `01a227e8-8fa0-77b1-aa27-d5c18db69517` (final monitor stopped).

The daemon may lose an unnamed empty UUID if both processes fail before the naming RPC. The reservation prevents a duplicate and requires inspection if the original UUID can no longer be resumed. Live Telegram and phone interaction remain unverified. Next gate is independent epic QA on the committed A+B boundary.

Root accepted B and the daemon confirmed archival of its stopped specialists and owner, individually (CLI exit 0). A read-only probe for the calling session on the installed daemon returned one matching session with status active. Product frozen at `98d11a2` for independent QA.

## Independent acceptance

`pass_with_notes` from fresh read-only reviewer `/root/acceptance` (`01a227ea-833d-7782-954c-9125d83fe69b`) for `f33ef4e..98d11a2931799b10b1d146696601c01747a1d54f`. All scoped implementation and automated verification criteria passed. The reviewer recorded two non-blocking notes: on-device appearance awaits a live phone check, and a simultaneous bridge/daemon failure before naming an empty thread can require manual reconciliation. The reviewer stopped with no running commands and the daemon confirmed archival (exit 0). Local implementation and QA are complete. The running bot instance was not restarted or deployed.
