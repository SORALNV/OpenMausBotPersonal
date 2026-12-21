# Research T3 Phase 2 — final validation record

Validation date: 2026-12-21 (JST)

Branch: `feat/research-t3-phase2`

Phase 1 base: `915eaa4ab5730a30423440312f713e8d4df84b81` (`feat/research-t3-phase1`)
Phase 2 changes are uncommitted. No push, merge, deployment, install or production service registration was performed.

## T3 0.1.16 protocol findings

The protocol check used the isolated Research T3 0.1.16 server and its official MCP surface. It made no model call and did not create or run a T3 Thread.

- MCP initialization and tool listing worked. `events/list` and `io.modelcontextprotocol/events/list` both returned JSON-RPC `-32601 Method not found`; the server did not advertise the MCP Events capability. There is no event cursor, lease or buffer contract available in this version.
- `t3_thread_send` accepts an existing `threadId`, `message`, optional `mode` (`auto`, `queue`, `steer`, `restart`), `freshContext`, `outputSchema` and `clientRequestId`. The implementation uses `mode: "queue"` after confirming the stored Thread belongs to the exact bound Project.
- `t3_thread_interrupt` is available with `threadId`, optional `runId`/`reason`/`stop`, and `clientRequestId`. No dedicated resume tool was present.
- `t3_pending_request` has `list`, `read` and `respond` actions. No permission approval/deny method was exposed, and the observed `respond` contract had no request-level idempotency key. OpenMausBot therefore sends an owner notice and leaves approval/question handling in the Research T3 UI; it does not proxy a response.

Because events are unavailable, a bounded server-side poller reads only already tracked tasks. It runs a 15-second scheduler, checks at most four due tasks per cycle, polls active work at about 30 seconds and waiting/unknown work at about 60 seconds, and backs off connectivity errors up to 10 minutes. T3 reads remain authoritative. Restart reconciliation never launches work.

## Focused verification

No Phase 2 full-suite run or real model call was made.

| Check | Result |
| --- | --- |
| Research T3 service, connector, host, hardening, fake end-to-end and settings DOM tests; related catalog/bridge wiring, CLI, Direct Codex, NativeConnect and MCP-access tests (`--maxWorkers=2 --testTimeout=15000`) | 13 files, 360 tests passed |
| Main-thread conversation gate and Companion credential/relay auth tests (`--maxWorkers=2 --testTimeout=15000`) | 3 files, 17 tests passed |
| `pnpm typecheck` | Passed |
| `pnpm lint` | Passed |
| `pnpm i18n:check` | Passed (19 locales) |
| `pnpm check:layers` | Passed |
| `VITE_OMB_PERSONAL=1 pnpm build` | Passed; existing bundle/CSS warning output remains |
| `pnpm build:server` | Passed; Research T3 host and routes are included in the server bundle |
| `git diff --check` | Passed |

The focused suite includes a concurrent-start fixture: two simultaneous launches against one shared Project result in one T3 launch; the other request is refused after the first is recorded. Existing hardening tests were updated to cover stop-after-lost-reply without a duplicate interrupt and the new official `t3_thread_send` input schema. They retain their safety assertions.

These checks are focused and fixture-based. They do not establish success of the full repository suite; the unrelated baseline failures and unexplained earlier parallel failures are documented in [phase1-final-validation.md](phase1-final-validation.md).

## Isolated settings UI check

The built Personal UI was shown in an isolated local browser fixture using a fake OpenMausBot server, fake T3 0.1.16 protocol responses and fake provider. No live model was called. The check showed the Research T3 section in Bot settings, connection identity/version/status, Project selection, binding save/unbind, and the per-Bot runtime mode selector. At 420 px viewport width it used vertical scrolling without horizontal overflow.

The fixture also showed the owner task panel with an `unknown` task, ran the read-only reconciliation control, and released OpenMausBot tracking. The task remained unknown and the UI stated that tracking release does not stop T3. A simulated project-list error rendered an actionable error and retry; retry cleared the error and reloaded the fixture projects. This verified the visible control paths, not production auth or real T3 task behavior.

## Boundaries and unverified behavior

- Every connector MCP session checks the configured base URL and pinned Environment ID. Calls derive Project/Thread IDs from the server-side Bot binding and ledger; T3 responses for a different Project are rejected. There is no fallback to development T3 at port 3773 or `~/.t3`.
- Polling and notification delivery are read/sync-only. New task start and Bot follow-up are separate explicit tool actions. There is no event-driven restart that launches work.
- Notifications use the matching research Bot's existing main conversation and the standard Store/Companion path. No room or other Bot is targeted. No OS-level push is claimed for a closed iPhone app.
- Owner routes are admin-only and do not return OAuth tokens. Token refresh/expiry, connection loss and environment mismatch are covered by fake connector/service tests, but were not exercised against live OAuth in Phase 2.
- The protocol probe verified method/tool availability and schemas, not a live `t3_thread_send`, `t3_thread_interrupt`, real approval race, or a restart with a running external Thread.
- The Phase 2 branch was typechecked, bundled and built with the Personal flag. A new signed Personal `.app` package was not produced or installed. The existing signing/runtime update pipeline was left unchanged.
- The launchd plist and service were not loaded. Phase 1's temporary-path plist syntax check remains the only plist validation; real launchd restart, sleep/logout behavior and runtime environment remain unverified.
- Separate T3 base directories, database, Environment IDs and pinned endpoints are data/configuration boundaries, not an OS sandbox. T3 and provider harnesses still run under the same macOS user and may share credentials/files. A separate macOS account or VM remains the OS-level isolation path.

## Deploy and rollback notes

No main merge, push, production install/deploy, launchd registration, development T3 setting change or user-data migration occurred. Before any separately approved deployment, preserve the OpenMausBot data directory and Research T3 base directory, record the Environment/Project bindings, and reconcile every `unknown` launch/operation. Do not update the app or OAuth session while an uncertain operation still needs same-session idempotency.

For an app-only rollback, restore the previously saved Personal app using the existing Personal runtime/update mechanism and keep both OpenMausBot data and Research T3 data in place. An app rollback does not stop a T3 Thread. Stop/cancel, untrack, app rollback and Research T3 service rollback are separate actions; no production launchd service currently exists to roll back.

## One-scenario isolated live attempt (2026-12-21)

This was the single specifically authorized Phase 2 live scenario. A temporary T3 0.1.16 server ran on `127.0.0.1:3774` with a new temporary base directory and generated Environment ID `96079907-08ed-48fd-bb3c-38bee305b237`. An empty verification Project was created there. The isolated OpenMausBot host completed OAuth connection, pinned that Environment ID, bound the verification Bot to the Project at `approval-required`, and started its lightweight poller.

The one `start_task` dispatch was rejected by T3 with: `Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.` The OMB ledger recorded a definite `failed` result with no T3 Thread. The official T3 CLI showed zero Threads in the verification Project. No provider/model turn ran, no `t3_thread_send` was called, and no completion notification was emitted. In particular, no model was selected after this failure and the operation was not retried. The temporary T3 process was stopped and its base directory and fixture data were removed.

The development T3 on port 3773 was not a connector or CLI target; its listener PID remained `41699` before and after the attempt. No project/thread operation was sent to it. Its object inventory was not queried, consistent with the no-touch restriction, so this is a process/target non-interference check rather than a direct before/after inventory comparison.

One T3 identity-response field was unexpected: `serverInstallation.baseDir` reported `/Users/sora/.t3` even though the server process was explicitly started with the temporary base directory, its generated Environment ID was in that directory, and the Research Connector read the temporary Project on port 3774. This appears to be installation metadata, but its meaning was not verified. Treat it as an open isolation question and resolve it before relying on T3 launcher metadata as proof of active data-directory separation.

The accepted asynchronous receipt, running-to-complete poll transition, main-conversation completion notice, same-Thread follow-up, notification dedupe after a real completion, two-run T3 history, and result-message parsing remain unverified in this live attempt. A new real attempt would need a fresh approval because this scenario stopped at the first T3 launch error.

## Base-directory investigation (2026-12-21)

The unexpected `serverInstallation.baseDir` value was investigated without making a model call.

- The installed CLI reports `t3 v0.1.16`. Its `serve --help` describes `--base-dir` as the explicit **T3 Code data directory**, says runtime state is stored under its `userdata` directory, and equates this to `T3CODE_HOME`. The CLI wrapper at `/Users/sora/.local/bin/t3` executes `/Users/sora/.t3/runtime/versions/0.1.16/t3`; the reported `/Users/sora/.t3` therefore matches the T3 installation root.
- T3 v0.1.16's official `ServerInstallation` contract is separate metadata: `kind: "t3-launcher"`, `launcher`, and `baseDir`. The source comment says the recorded path must match the installed one so update commands do not update the wrong home. It is not a report of the active server data directory. See the [v0.1.16 environment contract](https://github.com/pingdotgg/t3code/blob/v0.1.16/packages/contracts/src/environment.ts#L64-L75) and the [official CLI reference](https://t3.codes/docs/cli).
- OpenMausBot does not use `serverInstallation.baseDir` as a separation signal. It rejects a configured research base directory that is equal to, inside, or an ancestor of `~/.t3`; invokes session issuance with both `T3CODE_HOME=<configured research base>` and `--base-dir <configured research base>`; then compares `<research base>/userdata/environment-id` with the server identity and confirms the same Environment ID through MCP. The connector accepts extra identity fields but only returns and checks Environment ID and server version. No code change was warranted from this finding.
- In the earlier unsandboxed, model-free setup attempt, the server wrote its Environment ID and the official CLI added the verification Project under the temporary base directory, and the Research connector read that Project from port 3774. No Thread was created. This confirms those observed paths, but it was not a filesystem-wide write trace.

A fresh, model-free filesystem check was attempted with `sandbox-exec`, allowing writes only beneath a new temporary directory. The simple confinement probe worked after canonicalizing the temporary path, but T3 itself exited before listening with exit status 134 and a native allocator error (`LowLevelAlloc arithmetic overflow`). A direct `fs_usage` trace was unavailable because `sudo -n` reported that a password is required. The temporary test directories were removed, and no port-3774 process remained. These checks did not produce evidence that T3 wrote to `~/.t3`, but they also cannot prove that it did not.

**Safety gate result: not passed.** The CLI contract, launcher path, Environment ID checks, and previously observed temporary Project location support the intended separation. However, the requested filesystem-wide empirical non-write confirmation remains unavailable. To follow the user's stop condition, no provider/model enumeration or real-model `start_task`/`t3_thread_send` was run in this follow-up. Added model turns: 0. The Project default model and live `modelSelection` values remain unverified; the earlier T3 error only established that launch requires `modelSelection` when a Project has no default.

The prior temporary server did not target port 3773 and the new sandboxed attempt never reached server startup. No development T3 command or project/thread operation was issued during this investigation. A fresh successful two-turn scenario remains unverified and needs another explicit run after the filesystem-write gate can be observed reliably.

## Phase 3 handoff

Phase 3 can use the existing `ResearchConnector`, `ResearchT3Store`, task ledger and admin UI boundaries. Before adding event subscriptions, re-probe MCP capabilities and schemas on the target T3 version. Treat the 0.1.16 polling result as the current contract, not a promise for future versions. Multi-harness context transfer, durable handoff records, compute adapters, GPU/job monitoring and cost controls are not implemented here. Approval remains a notice plus owner action in the Research T3 UI unless a future official API provides a verified owner-authenticated, one-time, race-safe operation.
