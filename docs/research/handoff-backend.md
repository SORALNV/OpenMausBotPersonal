# Research T3 integration, Phase 1: backend handoff

Branch `feat/research-t3-backend` (from `feat/research-t3-phase1`). The binding contract is `docs/research/phase1-spec.md`;
this file is what was built, the exact API, and what is and is not verified. Personal build only
(`OMB_PERSONAL_BUILD=1`, not Windows). Everything below was tested against a fixture; what was also checked against a throwaway real T3 Code 0.1.16, and what was not, is listed in
"What is verified against a real T3".

## Files

| Path | What |
| --- | --- |
| `server/research-t3/schemas.ts` | zod schemas, constants, `validateBaseUrl` |
| `server/research-t3/errors.ts` | `ResearchError` (code, HTTP status, `outcomeUnknown`), `scrub` |
| `server/research-t3/store.ts` | the three private files (owner-checked, 0600, atomic, fail-closed) and the binding/ledger rules |
| `server/research-t3/mcp-client.ts` | streamable-HTTP MCP client (session reuse, re-initialize, size cap, timeout, injectable fetch) |
| `server/research-t3/oauth-setup.ts` | `t3 auth session issue` via `execFile` (scrubbed env) and the OAuth 2.1 + PKCE flow |
| `server/research-t3/connector.ts` | pinned-environment guard, project list/read, project-scoped thread ops, launch, read, interrupt, status mapping |
| `server/research-t3/service.ts` | binding rules, task state machine, owner operations, the Bot-facing `call` |
| `server/research-t3/workspace-path.ts` | realpath / exists / is a folder / outside OMB's data |
| `server/research-t3/base-dir.ts` | `validResearchBaseDir` (realpath, case-insensitive, whole segments) and `environmentIdOnDisk` (read-only) |
| `server/research-t3/bounded.ts` | `readBounded`: size-capped body read while streaming |
| `server/research-t3/host.ts` | the one factory `server/index.ts` calls: visibility, call-time gate, bot-deletion hook |
| `server/routes/research-t3.ts` | owner routes |
| `server/drivers/agents-research-t3-tool.ts` | the `research_t3` tool definition and the guidance prompt |
| `server/research-t3/testing/fake-t3.ts`, `harness.ts` | the fake T3 server (identity, OAuth, `/mcp`, every call validated against the real input schemas) and a stack builder |
| `server/research-t3/testing/t3-0.1.16-tool-schemas.json` | `inputSchema` of the 7 tools we use, captured from `tools/list` of a real T3 Code 0.1.16 |
| `server/research-t3/hardening.test.ts` | regression tests for the adversarial review (H1, M1-M6, L1-L8) |

Registration edits (all minimal): `server/index.ts` (+10 lines net; listed ratchet 15486, now 15191), `server/routes/personal-internal.ts`,
`server/drivers/agents-catalog.ts`, `agents-catalog-profile.ts`, `agents-mcp-env.ts`, `agents-tool-groups.ts`, `agents-call.ts`.

## Storage

All under the app data folder's `private/` (the same folder as `native-connect.json`), mode 0700; files 0600, owner-checked,
single link, not a symlink, 8 MB cap, written with `writeFileAtomic`.

* `research-t3.json` `{version:1, connection: Connection|null, bindings: Binding[]}`
* `research-t3-credentials.json` `{version:1, credentials: Credentials|null}`: the MCP token. Never returned by any route, never
  logged, never given to a model; `scrub()` removes it from error text.
* `research-t3-tasks.json` `{version:1, tasks: ResearchTask[]}`

A malformed, foreign or group-readable file (or directory) makes the whole store unavailable: `GET /api/research-t3` says
`available:false` with a reason, every mutation answers `503 store_unavailable`, nothing is read from or written over the files.

```ts
Connection  { baseUrl; access: "read-only"|"approval-required"|"auto-accept-edits"|"auto"|"full-access"; baseDir;
              environmentId? /* pinned at connect */; serverVersion?; modelSelection?: {instanceId; model};
              t3Binary? /* hand-edited in the file only */; createdAt; updatedAt }
Binding     { botId; environmentId; projectId; workspacePath /* realpath of the T3 project root */; enabled;
              disabledReason?: "unbound"|"bot-deleted"|"project-gone"|"environment-changed"; createdAt; updatedAt; revision }
Credentials { accessToken; expiresAt; issuedAt; access; environmentId; baseUrl; epoch /* names the OAuth session */ }
ResearchTask{ id /* rt_<16 hex> */; botId; environmentId; projectId; t3ThreadId?; clientRequestId /* omb-rt_… */;
              sessionEpoch; title; status; t3Status? /* ≤60, clipped */; lastSeenAt?; createdAt; updatedAt; error?; note?;
              abandonedAt? /* owner declared the unknown launch abandoned; status is then failed */; pendingMessage? }
status: "pending-launch"|"accepted"|"running"|"waiting-input"|"completed"|"failed"|"stopped"|"unknown"
```

Additions to the spec's types: `Binding.disabledReason`, `Task.sessionEpoch`, `Task.pendingMessage`, `Task.note`, `Task.abandonedAt`,
`Connection.baseDir/modelSelection/t3Binary`.

Text that comes from T3 (status, titles, item roles, identifiers) is clipped and stripped of control characters before it is stored
or shown, an identifier that is not a plain string of at most 300 characters makes the reply unusable (never clipped into a different
id), and `patchTask` validates the whole row against the ledger schema before writing, so no T3 reply can leave a file the next start
refuses. A patch that changes nothing writes nothing (a new `lastSeenAt` alone is kept in memory). The ledger is capped at 5000 rows
and about 6 MB (the loader accepts 8 MB); `start_task` over the cap fails with `ledger_full` and says how to free space.

`workspacePath`: T3's project root, resolved by `validateBotCwd` + `realpath`, must exist as a folder and lie outside OMB's data
folder (`sharedProjectFolder`). It is informational for the owner. It is never written to `bot.cwd`, never passed to a
conversation as its folder, and binding never changes a Bot's working folder (`server/bot-cwd.ts` is untouched). T3 itself
decides the thread's cwd.

## Auth flow (connect)

`POST /api/research-t3/connect`, in order:

0. One connect at a time (`conflict` otherwise).
1. Probe `GET <baseUrl>/.well-known/t3/environment` (loopback only, port 3773 refused, no redirects, body read with a 200 kB cap while streaming) for the environment id.
2. If an environment is already pinned and differs: refuse (`environment_mismatch`) unless `confirmEnvironmentChange:true`.
3. Refuse while a launch is of unknown outcome under the current credential (`launch_outstanding`), unless `acknowledgeUnknownLaunches:true`.
4. `execFile(<t3>, ["auth","session","issue","--base-dir",<baseDir>,"--ttl","5m","--label","openmausbot-research-setup","--token-only"])`
   with `env` exactly `{HOME, PATH, T3CODE_HOME:<baseDir>}` (30 s, 64 KB). Binary: `connection.t3Binary`, else
   `~/.local/bin/t3`, `/opt/homebrew/bin/t3`, `/usr/local/bin/t3`. `baseDir` must exist and must not be, lie inside, or contain `~/.t3`
   (real paths, case-insensitive, whole path segments, so `~/.t3/..x`, `~/.T3` and a link into `~/.t3` are refused).
   Before the CLI runs, `<baseDir>/userdata/environment-id` (a plain file inside the base folder, read-only, never written) must equal
   the probed environment id: absent or unreadable gives `setup_failed`, different gives `environment_mismatch`, and nothing is issued.
5. register, approval, decision (access level from the connection), token (S256 PKCE, `resource=<origin>/mcp`).
6. Confirm with the new token: `initialize` + `t3_environment_read` must return the announced environment id.
7. Re-read the saved connection; if its `baseUrl`, `baseDir` or `access` changed while the exchange ran, refuse with `conflict` and save
   nothing. Otherwise save credentials (new `epoch`), then pin the connection built on the connection as saved now (so a
   `modelSelection` saved during the exchange is kept). Re-pinning a different environment disables the bindings of the old one
   (`environment-changed`).

Tokens last 30 days, no refresh grant: re-run connect. `expiringSoon` is true inside 7 days. `disconnect` forgets the token only
(pin and bindings stay) and is refused under the same unknown-launch condition.

## Routes (owner only: `auth.scopes.includes("admin")`, else `403 {error, code:"owner_required"}`)

Errors are `{error: string, code: string}` with `code` one of: `store_unavailable 503, not_connected 409, credentials_expired 409,
environment_mismatch 409, invalid_base_url 400, invalid_request 400, unreachable 502, timeout 504, unauthorized 409, unsupported 501,
t3_error 502, too_large 502, setup_failed 502, launch_outstanding 409, project_gone 404, project_taken 409, workspace_invalid 400,
no_binding 404, binding_disabled 409, task_not_found 404, conflict 409, ledger_full 409, not_available 409`. Bodies are strict zod objects: unknown fields are 400.
`Cache-Control: no-store`.

```
GET  /api/research-t3
  200 { available: boolean, unavailableReason?: string,
        defaults: { baseUrl: "http://127.0.0.1:3774", baseDir: "<home>/.t3-research", access: "approval-required" },
        connection: null | { baseUrl, baseDir, access, environmentId: string|null, serverVersion: string|null,
            modelSelection: {instanceId, model}|null, connected: boolean, grantedAccess: string|null,
            credentialExpiresAt: number|null /* ms */, expiringSoon: boolean, needsReconnect: boolean },
        bindings: [{ botId, projectId, workspacePath, enabled, disabledReason?, revision, updatedAt }],
        tasks: { total, unknown, pendingLaunch } }          // no network call, no secret

PUT  /api/research-t3     { baseUrl?, access?, baseDir?, modelSelection?: {instanceId, model} | null }
  200 same snapshot. Creates the connection from defaults on first save. Validates: http, loopback IP literal, explicit port 1024-65535,
  not 3773; baseDir absolute and not ~/.t3. Does NOT connect; a changed baseUrl/access shows needsReconnect.

POST /api/research-t3/connect     { confirmEnvironmentChange?: boolean, acknowledgeUnknownLaunches?: boolean }   -> 200 snapshot
POST /api/research-t3/disconnect  { acknowledgeUnknownLaunches?: boolean }                                      -> 200 snapshot
POST /api/research-t3/check       {}
  200 { ok: true, environmentId, serverVersion?, disabledBindings?: [botId] }
  Identity + token round trip, then a `t3_project_read` for each enabled binding; a binding is disabled ("project-gone") only when
  T3 confirms that project is gone. An unreachable T3 or any unrecognised error never disables a binding.
GET  /api/research-t3/projects
  200 { projects: [{ id, title, archived: boolean, boundBotId: string|null }], truncated: boolean }
  No side effects. `truncated` means the list stopped at 10 pages of 100: a project missing from it is NOT known to be gone.

GET  /api/research-t3/tasks
  200 { tasks: [{ taskId, botId, projectId, title, status, t3Status?, hasThread, retryable /* instructions still held */, error?,
                  abandoned?, createdAt, updatedAt }] }     // newest first, at most 500; never the held instructions
POST /api/research-t3/tasks/:taskId/abandon   {}
  200 { taskId, status: "failed", error }
  The owner asserts that a launch of unknown outcome (status unknown or pending-launch) is to be given up: it becomes `failed`
  ("Abandoned by the owner ... T3 may still hold a thread titled "<title> (<taskId>)""), `abandonedAt` is set, the held instructions
  are dropped and it is never repeated. It then no longer blocks rebinding, `connect` or `disconnect`. 409 conflict for any other
  status or a launch in flight; 404 task_not_found; 400 invalid_request for a malformed id. T3 may still hold a thread: the owner should look.
POST /api/research-t3/tasks/prune   { olderThanDays?: 0..3650 (default 0), botId? }
  200 { removed, remaining }
  Removes completed, failed and stopped tasks (optionally only those last updated before the cutoff, or one Bot's). Unknown, pending
  and active tasks are never removed.

GET    /api/bots/:id/research-binding   -> 200 { binding: null | Binding(no environmentId) }
PUT    /api/bots/:id/research-binding   { projectId, expectedRevision? }
  200 { binding: { botId, projectId, workspacePath, enabled, disabledReason?, revision, createdAt, updatedAt } }
  404 invalid_request (no such Bot), 404 project_gone, 400 workspace_invalid, 409 project_taken | conflict (stale revision) |
  launch_outstanding (changing project while a launch of the current one is unknown; the message names the task and the abandon route) | not_connected
DELETE /api/bots/:id/research-binding   -> 200 { binding } (enabled:false, disabledReason:"unbound"); 404 no_binding
```

`expectedRevision` is the revision the UI last read (0 when it saw no binding). Unbind keeps the record; binding again from
`disabled` re-enables it with `revision + 1`. A project is held by at most one *enabled* binding.

**Launch needs a model.** T3 refuses `t3_thread_launch` with "Pass modelSelection: the project has no default model" when the project
has no default. Set `modelSelection` in `PUT /api/research-t3` (or give the project a default in T3), or `start_task` ends in
`failed` with T3's message. The UI should offer this field.

No route is reachable by a Bot: they are admin-scoped only (default-deny in `request-auth.ts`), and no tool or `/api/internal`
route can create, change or remove a binding.

## The Bot tool `research_t3`

`POST /api/internal/research-t3` (agents capability), tool `research_t3` with `action` in `project_status, list_tasks, start_task
{title ≤120, instructions ≤20000}, get_task_status {taskId}, read_task {taskId, after?}, stop_task {taskId}`; `additionalProperties:false`;
there is no URL, token, environment, project, thread, runtime-mode or binary field. Success is `200 {ok:true, ...}`; refusals are 4xx
`{error, code}` (the tool result is then an error).

Listed (env `OMB_RESEARCH_T3=1`, plus the prompt part `research-t3`) only when: the Bot has an enabled binding on the pinned
environment, the thread is not a room, the thread is the Bot's own (its main thread or its own task), not opened by another Bot, the
Bot API or a routine, and the build is not automated. Unbound Bots get no env key, no tool and an empty prompt part: their tool
list, goldens and prompt are byte-identical to before. Checked again at call time: binding still active, same conversation rules,
the Bot's own tool selection allows `research_t3`, `turnOrigin(capability).kind === "user"` (the turn was started by the person's own
message: routines, webhooks, hand-offs and Bot API turns are refused), and the run capability is still active (`readInternalBody`
plus a `stillActive` check right before the ledger write). The tool is not in the main-thread gate (it only delegates).
It cannot address another Bot (no Bot field; `bot-talk-gate.ts` is untouched).

Results never contain a thread id, project id, token, address or folder. `read_task` text is T3 output, marked as external
(`source`, `interpretation`) and capped (4000 chars an item, ~24000 a read, 20 items).

## State machine

```
start_task ─ read the binding, t3_project_read, read the binding AGAIN (project, environment and revision must be unchanged, else conflict)
            ─ ledger row "pending-launch" (clientRequestId omb-<taskId>, sessionEpoch, pendingMessage) persisted FIRST
            └ t3_thread_launch (30 s); the binding is checked a third time right before the request leaves (after any handshake)
                 ├ thread confirmed ─────────────── mapped status; pendingMessage cleared
                 ├ failure BEFORE the request left (not_connected, credentials_expired, environment_mismatch, binding changed) ── failed
                 ├ T3 refused it: tool error code invalid_request | capability_denied | runtime_mode_escalation_denied | target_required,
                 │   HTTP 401/403, or JSON-RPC -32602 "Invalid parameters" (arguments rejected before anything ran) ── failed, instructions dropped
                 └ EVERYTHING else after the request left ── unknown, instructions and clientRequestId kept:
                     timeout, transport error, HTTP 4xx/5xx, a reply that cannot be read or validated (not JSON, wrong shape, unusable thread id),
                     an unknown session that stays unknown after a fresh handshake, any other tool error code (orchestration_error, ...)
unknown (no thread) ── get_task_status ─┬ same epoch: repeat launch with the SAME clientRequestId → thread (the same one if T3 had it)
                                        │     retry refused outright (definite error as above, or credentials expired / not connected) → failed,
                                        │     text keeps "an earlier attempt had an unknown outcome ... look in the research T3"
                                        │     retry unknown again → stays unknown
                                        ├ different epoch (re-authorized): t3_thread_list titleContains "<taskId>"; adopt only a thread whose title is
                                        │     EXACTLY "<title> (<taskId>)", that no other task owns, and when it is the only one; else stays unknown
                                        └ T3 unreachable → stays unknown
owner: POST /api/research-t3/tasks/:id/abandon → failed ("Abandoned by the owner")
process restart with "pending-launch" rows → unknown
thread known: each read maps T3 status (a finished run wins over any waiting flag):
   completed→completed  failed→failed  interrupted|cancelled→stopped  rolled_back→stopped (+ note: the run was undone)
   waiting|waitingForInput|pendingRequestCount>0→waiting-input  preparing|queued|starting→accepted  running→running
   idle→ completed / failed / stopped when the NEWEST run in t3_thread_read.recentRuns says so;
         accepted + note when no run is listed or the runs were not read; unknown + note when the newest run is still active
   anything else, or a read failure→unknown (next read re-maps); an unknown task with a thread id always carries a note
```

The exact-title rule is the unforgeable marker: the title is `"<title> (<taskId>)"` and the task id is 64 random bits the Bot learns only
after the launch, so a Bot-chosen title cannot collide with another task's. A thread T3 reports under another project, or an id not in
this Bot's ledger for its current binding, is refused (`task_not_found`). A thread is "gone" only on T3's tool error `thread_not_found`.
`stop_task` calls `t3_thread_interrupt` with `clientRequestId omb-<taskId>-stop`, then re-reads. A failed interrupt after the request
left is reported with `outcomeUnknown: true` unless T3's own answer proves it did not run (then false); the tool result then says the
stop may have been applied. The ledger holds the instruction text only while no thread is known.

## Invalidation rules (all keep records and tasks)

Bot deleted (store `bot.deleted` change), `DELETE binding`, project missing (only after a confirmed `t3_project_read` answer, tool error
`invalid_request` reading exactly "The project was not found.": in `project_status`, `start_task`, `POST /check`, or after a `thread_not_found`;
never from absence in a project list, and never for an unrecognised or transport error), environment id change on re-pin → binding
`enabled:false` with a reason. The binding is disabled only if it is still the one that was checked (same project and revision). Tasks of an
old or another project stay in the ledger but are not operable until the same project is bound again. Every Bot operation after that
is refused before any T3 request (`binding_disabled`).

## Isolation

Loopback IP literal only, port 3773 refused (at save, at connect, and again on every call from the stored file), redirects are errors,
no fallback URL anywhere, the pinned environment id is re-read with `t3_environment_read` whenever an MCP session starts (including after
a T3 restart) and a mismatch refuses everything. The t3 CLI only ever runs for `auth session issue` with the scrubbed env.
Not done: `t3 service install`, `t3 up`, `t3 connect`, relay registration. Data separation is not credential or OS separation: the
research T3's provider CLIs share this user's `$HOME` configuration.

## Boundaries with NativeConnect

Separate store (own files), separate tool, separate env switch (`OMB_RESEARCH_T3`), separate internal route, separate prompt part.
NativeConnect is synchronous, owner-global, requires Full access, and is gated off the main thread; `research_t3` is asynchronous,
per-Bot, needs no Full access, and works on the main thread. Neither changes a Bot's model. The two share only the private folder.

## Tests

| Spec item | Test |
| --- | --- |
| 1 isolation (3773, wrong env id, no fallback) | `connector.test.ts` "research vs development T3 isolation" |
| 2 save + restart restore | `service.test.ts` "restores the connection…", `research-t3.e2e.test.ts` restart test |
| 3 unbound Bot has no tool | `host.test.ts`, e2e "shows an unbound Bot neither…", catalog goldens |
| 4 other project refused | `service.test.ts` (binding uniqueness, launch only in bound project) |
| 5 wrong bot/thread ids refused | `service.test.ts` "refuses another Bot's task…", `host.test.ts` "takes no address, id or secret…" |
| 6 thread in the right project | `service.test.ts`, e2e |
| 7 ordinary chat creates no thread | e2e "keeps ordinary chat in OpenMausBot" |
| 8 start returns immediately (long-running) | `service.test.ts` |
| 9 status and result by task id | `service.test.ts`, e2e "reads the result later" |
| 10 after unbind new ops refused | `service.test.ts`, e2e restart/unbind test |
| 11 timeout → one thread, unknown, same id | `service.test.ts` "a launch of unknown outcome" |
| 12 connection failure never touches another URL | `connector.test.ts` |
| 13 ALL-room gate intact | `server/bot-talk-gate.test.ts`, `bot-talk-room.test.ts` unchanged and passing; e2e room test; `host.test.ts` (no Bot field) |
| 14 NativeConnect / Direct Codex | `native-connect.test.ts`, `native-antigravity.e2e.test.ts`, `direct-codex-*.test.ts` unchanged and passing |
| 15 settings UI | not in this branch (UI agent) |

Review fixes (`server/research-t3/hardening.test.ts` unless noted; 30 of its 31 tests fail against the pre-fix sources):

| Finding | Test |
| --- | --- |
| H1 unreadable launch reply is unknown and retried with the same id | "keeps an unreadable launch reply as unknown…", "treats a reply in the wrong shape…" |
| H1 HTTP error, persistent session error, unrecognised tool code | "is unknown for an HTTP error, a persistent unknown-session answer…" |
| H1 definite set and pre-send failures | "is failed only for T3's own refusals…", "covers every T3 error kind in the outcomeUnknown getter" |
| H1 interrupt | "reports an interrupt whose reply is lost as outcome-unknown…" |
| M1 binding re-read | "refuses start_task when the binding changed during the project read…", "re-checks the binding right before the request leaves…" |
| M2 session exposure | "makes a concurrent caller wait for the same handshake…", "shows no session before initialize…" |
| M3 abandon / prune / cap / retry terminal | "abandons a launch of unknown outcome…", "refuses to abandon anything but…", "prunes finished tasks only…", "refuses a launch with a clear message when the ledger is full…", "makes a retry that T3 or this side refuses outright final…"; routes in `server/routes/research-t3.test.ts` |
| M4 no substring match | "does not disable a binding for an error that merely says 'not found'", "takes only the thread_not_found code…" |
| M5 truncated, GET without side effects | "returns truncated when the list is cut…", `service.test.ts` "lists projects… without side effects" |
| M6/L7 status mapping and notes | "lets a finished run win over a stale waiting flag…", "adds a note to every task that has a thread id and is unknown" |
| L1 environment-id file | "refuses, before issuing any session, when the folder has no environment id…" |
| L2 base folder | "compares real paths, ignoring case, by whole segments"; `scripts/research-t3/cli.test.ts` "compares case-insensitively…" |
| L3 connect lost update | "keeps a model selection saved during the OAuth exchange…", "refuses to save a credential when the access level changed…" |
| L4 T3 text | "clips an over-long status and keeps the ledger loadable", "cannot be bricked by a status or note…" |
| L6 no-op writes | "leaves the file alone when nothing but the poll time changed" |
| L8 reconcile, streaming, redaction | "adopts a lost launch's thread only by the exact title…", "stops reading an oversized identity reply while it streams", "masks a bare bearer token…"; `cli.test.ts` "redactLine masks a bare bearer token" |
| Fake T3 validates real schemas | "rejects unknown arguments, missing required ones…"; every fixture closes with no rejected call |

Also: `server/routes/research-t3.test.ts` (owner scope, no secret in any body), catalog wire/bridge goldens (new profile
`default+research-t3`, purely additive), `agents-tool-groups.test.ts`, `server/bot-box/env.test.ts`.

## What is verified against a real T3, and what is not

Verified against a real T3 Code 0.1.16, in two throwaway probes (own base folder under the scratchpad, `--host 127.0.0.1`, a private
port, started with `env -i HOME PATH T3CODE_HOME`, then stopped and deleted; the development T3 on 3773 and `~/.t3` were never touched).
**No model run, and `t3_thread_launch` was never called with a `message`.**

* The connector's own code path, end to end: `ResearchT3Service.connect` ran the real `t3 auth session issue` (`execFile`, scrubbed
  env) and the real OAuth register/approval/decision/token exchange, pinned the environment, then `check`, `projects` (`truncated:false`),
  `bind` (workspace path = the project root), `project_status`, `list_tasks`, `listThreads`, `get_task_status`, `read_task` ran against it.
* `<baseDir>/userdata/environment-id` holds the environment id plus a newline and equals `/.well-known/t3/environment`.
* Real error shapes: a missing project on `t3_project_read` is a tool error `invalid_request` "The project was not found."; on
  `t3_thread_list`/`t3_thread_launch` also `invalid_request`; a missing thread on `t3_thread_read`/`t3_thread_interrupt` is
  `thread_not_found`. Three `t3_thread_launch` calls with a non-existent project (or no title) and no message were refused (`invalid_request`, `-32602`); nothing was created.
* `tools/list` (67 tools). The input schemas of the 7 tools we use are saved in `testing/t3-0.1.16-tool-schemas.json`; the fake T3 validates
  every call against them. Real T3 rejects an unknown argument ("Unknown argument ... Accepted arguments: ..."), a missing required key and
  an out-of-range value with JSON-RPC `-32602` "Invalid parameters for tool '<name>': ...", before running anything (client kind `rejected`,
  definite). An unknown tool is `-32602` "Tool '<name>' not found". Pagination `cursor` is an integer, `limit` ≥ 1.
* Session loss: after killing and restarting T3 on the same base folder, the token still worked and the old `mcp-session-id` was answered
  **HTTP 404** with JSON-RPC `-32600` "Unknown or expired MCP-Session-Id; send initialize without an MCP-Session-Id header to start a new
  session". A call without a session id is HTTP 400, `-32600` "MCP-Session-Id header is required". The connector re-handshook, re-checked the
  pinned environment and carried on (`project_status` after the restart).
* `t3_thread_list`/`t3_thread_read` on the project's default thread: `createdBy:"system"`, `creationSource:"server"`, `status:"idle"`,
  `runtimeMode:"full-access"`, `recentRuns:[]` (mapped to `accepted` with a note). `titleContains` with no match returns `[]`.
* `t3_thread_interrupt` with exactly our arguments (`threadId`, `clientRequestId`) is accepted by the schema; on that thread (full-access)
  with an `approval-required` token T3 answered tool error `runtime_mode_escalation_denied` "... runs in full-access/default, above this
  caller's approval-required/default limit" (definite; `outcomeUnknown:false`).
* Earlier probe: tool results carry `structuredContent` plus a JSON text part; `t3_thread_launch` needs `modelSelection` when the project has
  no default model; a repeated `clientRequestId` returns the same thread; a bad token is HTTP 401.

Still **unverified** (fixture only):

* A launch **with a `message`**: the status it returns, timing, model use and cost; and **which runtime mode a launched thread gets when
  `runtimeMode` is omitted**. The default thread above is `full-access`; if T3 gave a launched thread the project default and the token is
  lower, the launch (or a later `stop_task`) would be refused with `runtime_mode_escalation_denied` and `start_task` would end `failed`.
  If that happens, the connector must pass `runtimeMode` equal to the granted access (not `read-only`); the schema accepts it.
* `creationSource`/`createdBy` of a thread an MCP launch creates (exact-title reconcile does not depend on them), `titleContains` on a
  launched title, and message `type`/`createdBy` values, ordering and paging (`afterPosition`) of `t3_thread_read` with real messages.
* The status/`recentRuns` of a launched thread after its run ends or is rolled back (idle and `rolled_back` mapping is from the schema's
  enums, not observed).
* `capability_denied` for a read-only token; token expiry (30 days) and revocation (assumed 401 → `unauthorized`).
* `orchestration_error` (treated as unknown, like every code not in the definite set), and same-`clientRequestId` replay after a real T3 restart.

## Open questions and decisions to confirm

1. Default `access` is `approval-required` (spec lists levels, no default). Higher levels let a thread run unattended.
2. Only a turn the person's own message started may call the tool (routine, webhook, hand-off and Bot API turns are refused). Spec is silent.
3. Rebinding to another project is refused while a launch of the current one is unknown; unbinding is always allowed.
4. `connect`/`disconnect` refuse while a launch is unknown (to protect T3's per-session request namespace), with an explicit owner override.
5. A retry that is refused outright after an earlier attempt of unknown outcome ends `failed` (so it stops blocking), with the earlier uncertainty
   in the text. If the first attempt did create a thread, the Bot may start the work again and the owner then sees two threads. The abandon route
   (owner-asserted) is the other way out; confirm this trade-off.
6. JSON-RPC `-32602` "Invalid parameters" is treated as definite (T3 refused the arguments before running anything), in addition to the four tool codes
   and HTTP 401/403 the review listed.
7. `t3Binary` is hand-edited in `research-t3.json` only (like NativeConnect's `binary`); no route sets it. Decide if the UI needs it.
8. No `activity.tool.team.*` label was added for `research_t3` (no i18n key was touched in this branch); the activity feed shows the tool name.
9. No T3 event subscription: completion is only learned by `get_task_status`. Waiting-input needs the owner in the research T3.
10. Windows is unsupported (private-file checks are POSIX); the host is simply not created there.
