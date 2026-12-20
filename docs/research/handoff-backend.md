# Research T3 integration, Phase 1: backend handoff

Branch `feat/research-t3-backend` (from `feat/research-t3-phase1`). The binding contract is `docs/research/phase1-spec.md`;
this file is what was built, the exact API, and what is and is not verified. Personal build only
(`OMB_PERSONAL_BUILD=1`, not Windows). Everything below was tested against a fixture, never a real research T3 (see
"Unverified").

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
| `server/research-t3/host.ts` | the one factory `server/index.ts` calls: visibility, call-time gate, bot-deletion hook |
| `server/routes/research-t3.ts` | owner routes |
| `server/drivers/agents-research-t3-tool.ts` | the `research_t3` tool definition and the guidance prompt |
| `server/research-t3/testing/fake-t3.ts`, `harness.ts` | the fake T3 server (identity, OAuth, `/mcp`) and a stack builder |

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
              sessionEpoch; title; status; t3Status?; lastSeenAt?; createdAt; updatedAt; error?; pendingMessage? }
status: "pending-launch"|"accepted"|"running"|"waiting-input"|"completed"|"failed"|"stopped"|"unknown"
```

Additions to the spec's types: `Binding.disabledReason`, `Task.sessionEpoch`, `Task.pendingMessage`, `Connection.baseDir/modelSelection/t3Binary`.

`workspacePath`: T3's project root, resolved by `validateBotCwd` + `realpath`, must exist as a folder and lie outside OMB's data
folder (`sharedProjectFolder`). It is informational for the owner. It is never written to `bot.cwd`, never passed to a
conversation as its folder, and binding never changes a Bot's working folder (`server/bot-cwd.ts` is untouched). T3 itself
decides the thread's cwd.

## Auth flow (connect)

`POST /api/research-t3/connect`, in order:

1. Probe `GET <baseUrl>/.well-known/t3/environment` (loopback only, port 3773 refused, no redirects) for the environment id.
2. If an environment is already pinned and differs: refuse (`environment_mismatch`) unless `confirmEnvironmentChange:true`.
3. Refuse while a launch is of unknown outcome under the current credential (`launch_outstanding`), unless `acknowledgeUnknownLaunches:true`.
4. `execFile(<t3>, ["auth","session","issue","--base-dir",<baseDir>,"--ttl","5m","--label","openmausbot-research-setup","--token-only"])`
   with `env` exactly `{HOME, PATH, T3CODE_HOME:<baseDir>}` (30 s, 64 KB). Binary: `connection.t3Binary`, else
   `~/.local/bin/t3`, `/opt/homebrew/bin/t3`, `/usr/local/bin/t3`. `baseDir` must exist and never be inside `~/.t3`.
5. register, approval, decision (access level from the connection), token (S256 PKCE, `resource=<origin>/mcp`).
6. Confirm with the new token: `initialize` + `t3_environment_read` must return the announced environment id.
7. Save credentials (new `epoch`), then pin the connection. Re-pinning a different environment disables the bindings of the old one
   (`environment-changed`).

Tokens last 30 days, no refresh grant: re-run connect. `expiringSoon` is true inside 7 days. `disconnect` forgets the token only
(pin and bindings stay) and is refused under the same unknown-launch condition.

## Routes (owner only: `auth.scopes.includes("admin")`, else `403 {error, code:"owner_required"}`)

Errors are `{error: string, code: string}` with `code` one of: `store_unavailable 503, not_connected 409, credentials_expired 409,
environment_mismatch 409, invalid_base_url 400, invalid_request 400, unreachable 502, timeout 504, unauthorized 409, unsupported 501,
t3_error 502, too_large 502, setup_failed 502, launch_outstanding 409, project_gone 404, project_taken 409, workspace_invalid 400,
no_binding 404, binding_disabled 409, task_not_found 404, conflict 409`. Bodies are strict zod objects: unknown fields are 400.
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
POST /api/research-t3/check       {}   -> 200 { ok: true, environmentId, serverVersion? }   (identity + token round trip)
GET  /api/research-t3/projects
  200 { projects: [{ id, title, archived: boolean, boundBotId: string|null }] }
  Side effect: an enabled binding whose project is no longer listed is disabled ("project-gone").

GET    /api/bots/:id/research-binding   -> 200 { binding: null | Binding(no environmentId) }
PUT    /api/bots/:id/research-binding   { projectId, expectedRevision? }
  200 { binding: { botId, projectId, workspacePath, enabled, disabledReason?, revision, createdAt, updatedAt } }
  404 invalid_request (no such Bot), 404 project_gone, 400 workspace_invalid, 409 project_taken | conflict (stale revision) |
  launch_outstanding (changing project while a launch of the current one is unknown) | not_connected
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
start_task ─ ledger row "pending-launch" (clientRequestId omb-<taskId>, sessionEpoch, pendingMessage) persisted FIRST
            └ t3_thread_launch (30 s)
                 ├ thread confirmed ─────────────── mapped status; pendingMessage cleared
                 ├ T3 answers with an error ─────── failed   (except T3 code orchestration_error → unknown)
                 └ timeout / transport / HTTP 5xx / oversize reply ── unknown (never failed)
unknown (no thread) ── get_task_status ─┬ same epoch: repeat launch with the SAME clientRequestId → thread (same one if T3 had it)
                                        ├ different epoch (re-authorized): t3_thread_list titleContains "<taskId>"; exactly one → adopt, else stays unknown
                                        └ T3 unreachable → stays unknown
process restart with "pending-launch" rows → unknown
thread known: each read maps T3 status:
   preparing|queued|starting→accepted  running→running  waiting|waitingForInput|pendingRequestCount>0→waiting-input
   completed→completed  failed→failed  interrupted|cancelled→stopped  anything else, or a read failure→unknown (next read re-maps)
```

The T3 thread title is `"<title> (<taskId>)"` so a launch can be found by `titleContains` when its credential is gone. A thread T3
reports under another project, or an id not in this Bot's ledger for its current binding, is refused (`task_not_found`).
`stop_task` calls `t3_thread_interrupt` with `clientRequestId omb-<taskId>-stop`, then re-reads.
The ledger holds the instruction text only while no thread is known.

## Invalidation rules (all keep records and tasks)

Bot deleted (store `bot.deleted` change), `DELETE binding`, project missing (project list, `project_status`, `start_task`, or a
`thread_not_found` followed by a project check), environment id change on re-pin → binding `enabled:false` with a reason. Tasks of an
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

Also: `server/routes/research-t3.test.ts` (owner scope, no secret in any body), catalog wire/bridge goldens (new profile
`default+research-t3`, purely additive), `agents-tool-groups.test.ts`, `server/bot-box/env.test.ts`.

## Unverified (fixture only)

The fixture's shapes were taken from one throwaway probe of T3 Code 0.1.16 (own base dir and port, stopped, no model run) that
exercised OAuth, `t3_project_create/list/read`, an idle `t3_thread_launch` with a repeated `clientRequestId`, `t3_thread_list`,
`t3_thread_read`, `t3_thread_interrupt` and the not-found errors. The connector code itself was never run against a real T3. Not
exercised against a real T3, and only assumed or fixture-tested:

* A launch **with a `message`** (the status it returns, `running`/`queued` timing, real model use and cost).
* How T3 answers an unknown MCP session after restart (assumed HTTP 404 or 400 mentioning "session"); `notifications/initialized` status.
* `t3_thread_read` message item `type`/`createdBy` values and default ordering; paging with `afterPosition`; `maxCharsPerItem`.
* `titleContains` semantics in `t3_thread_list`; `pendingRequestCount`/`waitingForInput` on list items vs read.
* `capability_denied` for a read-only token on launch/interrupt; the effect of each access level on the thread's runtime mode.
* Token expiry (30 days) and revocation behaviour (assumed 401 → `unauthorized`).
* `orchestration_error` as an ambiguous failure (treated as unknown).
* Same-`clientRequestId` replay after a real T3 restart (documented by the spec, not re-checked).
* The CLI's real output of `auth session issue --token-only` beyond one probe (the last whitespace-separated token is used).

## Open questions and decisions to confirm

1. Default `access` is `approval-required` (spec lists levels, no default). Higher levels let a thread run unattended.
2. Only a turn the person's own message started may call the tool (routine, webhook, hand-off and Bot API turns are refused). Spec is silent.
3. Rebinding to another project is refused while a launch of the current one is unknown; unbinding is always allowed.
4. `connect`/`disconnect` refuse while a launch is unknown (to protect T3's per-session request namespace), with an explicit owner override.
5. `t3Binary` is hand-edited in `research-t3.json` only (like NativeConnect's `binary`); no route sets it. Decide if the UI needs it.
6. No `activity.tool.team.*` label was added for `research_t3` (no i18n key was touched in this branch); the activity feed shows the tool name.
7. No T3 event subscription: completion is only learned by `get_task_status`. Waiting-input needs the owner in the research T3.
8. Windows is unsupported (private-file checks are POSIX); the host is simply not created there.
