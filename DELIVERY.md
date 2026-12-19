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

## Multiple Codex accounts

Base `2fae523` with existing local model/effort/speed picker changes in README.md, bot.test.js, forum.js and messages.js (original binary diff hash `bb71778ee5b7bb2edff4d7039d03da55040bda97`). Preserve those changes. One bot and polling loop. No live Telegram actions, rollout, login, credential moves or live state migration. Acceptance uses isolated local fixtures. Keep the one-account flow intact.

| Task | Goal and scope | Dependencies and readiness | Acceptance and delivery | State |
| --- | --- | --- | --- | --- |
| C | Route manual links, watchers, messages and media by named Codex profile. | Existing CLI and local fixtures available. | Configurable homes, project policy, restart-safe links, safe legacy handling, unavailable-profile isolation, tests. | Accepted at `8117146` |
| D | Browse and create sessions across profiles. Document setup and old topics. | Requires accepted C routing. | Labelled lists, project-specific models and creation, recovery, two-daemon tests, complete suite and independent C+D QA. | Technically accepted at `6ebba05` |

Local commits authorized, including a separate commit for the existing picker. For both tasks use focused Node tests, `git diff --check`, then `npm test` after writer stop. Track process cleanup in each handoff. The main risk is dispatch to the wrong login. Keep bindings sticky and block conflicts. Owner C selection is gpt-6.2-sol high for cross-module routing, durable state and account isolation. Paid account check passed. Account policy and authentication stay local. No external research.

## Batch C

Technically accepted at local commit `81171461e379a9176f2abfabdcc49a6649475e49` on `3c73ffb20f91d849a4d5e41a42f47e57763a97b7`. The parent commit contains only the pre-existing picker changes and matches the original diff hash `bb71778ee5b7bb2edff4d7039d03da55040bda97`. C's committed diff hashes to `d3a30d23ad2351f90532948c48b34b85cb069963`. All seven staged blobs matched the tested worktree. Only this checkpoint remains modified.

- `.env.example` and `profiles.js` configure CLI homes, sockets, canonical project routing and optional paid identity checks. `bot.js`, `forum.js`, `incoming.js` and `use-this-session` persist the alias and route watches, controls, text, questions and media. Legacy bindings use the default alias. Pending private albums wait for their captured profile to be selected and connected.
- `node --test --test-name-pattern='profile|forum control|forum question replies|WSL helper' bot.test.js` passed 8/8, including the same UUID on two sockets, exact bindings, helper, unavailable profile, switching, restart and pending media. `node --check` passed for bot, forum, profiles, incoming and bot.test. `bash -n use-this-session` and `git diff --check` passed.
- On product diff `3f519d18c8066b980d78df6b5416e20d119b90f9` plus `profiles.js` SHA-256 `5ce3c3c2568da01d5bba731405db9ab6050789855acd7d81e4b2e9879fa6acf6`, `npm test` exited 0 with 35/35 passed, zero skips in 10.51 s on Node 24.13.1 and npm 11.8.0. Two sandbox probes failed before test launch on the `~/.aws` symlink. The supported escalation ran the suite once. No test process remained.
- Owner `/root/routing` `01a28882-cb65-7df0-8023-22dce13223b7`. Initial worker `/root/routing/implementation` `01a28883-d7c1-7441-8019-3e85d2767b7a` stopped and root confirmed archive. Repair worker `/root/routing/repair` `01a28891-ee12-7660-bbc3-8703eb1a0b96` and monitor `/root/routing/verification` `01a288a4-09e1-71f2-bc57-a81d7dc79267` stopped with no running commands. The repair worker finished its outstanding coverage in the same assignment. Paid `itronpro` confirmed. No external research.

D can reuse `ProfileRouter.aliases()`, `forPath(cwd)`, `socket(alias)`, `verifyAccount(alias, supplier)`, `ForumBridge.profileSessions(alias)` and `attach(thread, alias)`. The General catalogue and project-first picker followed in D. C used simulated services.

Root accepted C at `8117146`. The local ProfileRouter check selected the default for this repository, the assigned alias for the special root and rejected the old default there. No messages or login changes. Each of the four stopped C branches was archived individually with CLI exit 0 and confirmed absent from the active tree. Time and token telemetry unavailable. D owner selection is gpt-6.2-sol high for multi-profile catalogue, retry and session creation across independent sockets. Paid account check passed.

## Batch D

Technically accepted at local commit `6ebba0508a82cc454d9b5c480776c15822e1df1b` on `81171461e379a9176f2abfabdcc49a6649475e49`. Committed product diff `65a7799f7554753d933027a5e442c5e08e784dfb` matches the tested worktree and staged bytes. The delivery record is committed separately.

- `forum.js`, `bot.js`, `profiles.js` and `messages.js` merge profile-labelled current-account sessions, retain partial results, route each callback by alias, and start sessions with project-first model, effort and speed choices. The reservation retains alias and project on retry or restart. Old topic history stays linked to its original profile. Conflicts and failed validation block dispatch. `bot.test.js` uses two local sockets to verify callbacks, a failed model list followed by successful selection on the other profile, paid mismatch, reopening, removed UUIDs, duplicate speed, restart recovery, text and voice, and legacy reservations. `README.md` describes local binding and explicit profiles, daemons, private chat, old topics and rollback.
- `node --test --test-name-pattern='forum panel|new forum session|profile routing|two Codex sockets|multi-profile forum panels|single configured profile' bot.test.js` passed 6/6 before the final repair. Earlier focused attempts exposed repeated single-profile project selection and a misplaced voice fixture, then passed after correction. After the final repair, `node --test --test-name-pattern='forum control keeps|forum inbox accepts|multi-profile forum panels|single configured profile|new forum session' bot.test.js` passed 5/5. After an additional test assertion, `node --test --test-name-pattern='multi-profile forum panels' bot.test.js` passed 1/1. `node --check` passed for `bot.js`, `forum.js`, `profiles.js`, `messages.js` and `bot.test.js`. `git diff --check` and `git diff --cached --check` passed.
- On `5c03f2eb991fb2ef56659e841db479ae9f3d0e25` the first `npm test` exited 1 with 35/37 passed. Direct-socket startup returned before watcher results and the single-profile offline picker returned the wrong response. Both were repaired. The failed run remains in `/tmp/catalogue-batch-d-npm-test.log`. On the final frozen boundary, `npm test` ran once, exited 0 and passed 37/37 with zero skips in 10.6 s on Node 24.13.1 and npm 11.8.0. The passing log is `/tmp/catalogue-independent-batch-d-npm-test.log`. Its initial sandbox attempt failed before command launch on the `~/.aws` symlink. The supported escalation ran the suite. Both monitors confirmed unchanged product bytes and stopped processes.
- Owner `/root/catalogue` `01a288a7-867a-7e93-88f6-4a6f8e194c2a`, worker `/root/catalogue/implementation` `01a288a8-7b60-76d3-96d0-34f7fa632efb`, first monitor `/root/catalogue/verification` `01a288b8-f3d4-7f31-86d5-35a785d4dbea`, final monitor `/root/catalogue/final_verification` (native ID unconfirmed). Both monitor branches and the worker stopped. The first monitor branch was retained after automatic review rejected archival. Paid `itronpro` confirmed. GLM was recommended by quota and stayed unused because this batch concerns account routing. Agent timing and token telemetry are unavailable.

The batch used simulated Telegram and Codex services. A conflicting UUID or ambiguous start keeps its reservation for operator review. The independent gate below covers both batches.

Root accepted D at `6ebba05` and verified the product diff hash and final log. `git diff --check 2fae523 6ebba05` passed. Local smoke check used `ProfileRouter.load()`, `socket(alias)` and `verifyAccount` via `account/read` with `refreshToken: false`. Both configured aliases verified on separate running Codex 0.179.0 sockets. No prompts, credentials or messages were sent to Telegram. The second socket was absent during initial diagnosis and available at final verification. The service was not restarted. The D worker was archived with exit 0 and disappeared from the active tree. The first monitor archive request was denied after its unsuccessful suite. The final monitor's identity was uncertain, so its archive and parent cleanup were left alone. No running processes remain from the assignments.

### Independent acceptance of multiple accounts

`pass_with_notes` for `3c73ffb → 8117146 → 6ebba0508a82cc454d9b5c480776c15822e1df1b` from independent reviewer `/root/profile_qa` (`01a288be-ae47-7842-b1f3-9a12fb912a1e`). Both batches are accepted. The reviewer checked the code, committed hashes and final 37/37 result. Live Telegram delivery remains untested. An uncertain start or a UUID collision may need manual reconciliation of the saved reservation. The reviewer stopped with no running commands and was archived with exit 0, confirmed absent from the active tree. Local commits only. No push, deployment, live topic migration or service restart.

## Session icons and live follow-ups · 2026-12-18

Accepted and running locally on `27cd689` plus the uncommitted changes in `README.md`, `bot.js`, `bot.test.js`, `forum.js` and `messages.js`. Their binary diff SHA-256 is `4e94cae1cd14d3a9fad44d802ce6cc2ca16e3a6c8a3154b2471baf73f3e2be18`. The list uses seven status icons. Follow-ups target the current turn. Unconfirmed steers are never submitted again automatically.

- Worker `/root/telegram_input` (`01a28a7d-af0e-7241-ad09-4dd7c1d97160`) stopped with no processes or descendants. Accepted and archived with CLI exit 0, confirmed absent. `node --check` passed on all changed JavaScript, 11 focused tests passed and `git diff --check` passed. On Node 24.13.1, `npm test` passed 38/38 with zero skips (10.58 s, `/tmp/telegram-session-suite.vnWhUA.log`).
- Both profiles populated the local panel. A read-only check against an active Codex 0.179.0 session matched the correct turn at a simulated write endpoint. No live test prompt or phone check. The bot restarted at 22:55 +04 with the Codex daemon preserved. The temporary systemd setting was removed and polling resumed.
- Nine open subscriptions connected. Of the remaining links, 24 were already archived and five failed the profile check after their projects changed ownership. Telegram rejected one topic icon update with `TOPIC_ID_INVALID`. No links were migrated or removed.
