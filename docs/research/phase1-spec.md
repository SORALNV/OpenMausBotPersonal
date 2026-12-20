# Research T3 integration — Phase 1 spec

Status: design contract for Phase 1. Implementation notes and the API as built live in `docs/research/handoff.md`.

## Goal

One OpenMausBot Personal research Bot is bound to one Project of a dedicated, isolated research T3 Code server.
Ordinary conversation stays in OpenMausBot (model, persona, memory, tools). Only real work is delegated to T3 as a
thread inside the bound Project, asynchronously; the Bot checks status and results later by task id.

Phase 1 does not include: T3 event subscription or auto completion notices, a T3 thread detail UI, harness-to-harness
context handoff, rate-limit model switching, SSH/Colab/Vast/RunPod, GPU monitoring, experiment budgets, research
memory, report generation. Keep the boundaries those need; add no dummy code for them.

## What T3 Code 0.1.16 offers (verified against an isolated probe instance)

- Interface: official MCP, `POST http://127.0.0.1:<port>/mcp`, streamable HTTP with JSON responses,
  `Authorization: Bearer <mcp token>`, protocol `2025-06-18`: `initialize` → `notifications/initialized` → reuse the
  `mcp-session-id` response header. Requests carrying an `Origin` header get 403 (server-side fetch is fine).
  Sessions are in memory: after a T3 restart, `initialize` again.
- The `/mcp` token is not a CLI session token. It comes from an OAuth 2.1 authorization-code + PKCE flow on the same
  origin, which a script can run headless with a CLI-issued session as approver:
  1. `t3 auth session issue --base-dir <research base dir> --ttl <short> --label <label> --token-only` (run with a
     scrubbed environment, see Isolation) gives an approver bearer.
  2. `POST /oauth/mcp/register` `{client_name, redirect_uris:["http://127.0.0.1:9/cb"], token_endpoint_auth_method:"none"}` → `client_id`.
  3. `POST /oauth/mcp/approval` (Bearer approver) `{response_type:"code", client_id, redirect_uri, code_challenge, code_challenge_method:"S256", state, resource:"<origin>/mcp"}` → `{csrfToken}`.
  4. `POST /oauth/mcp/decision` (Bearer approver) `{authorization:{…same…}, decision:{_tag:"browser-session", access:"<level>", csrfToken}}` → `{redirectTo}` carrying `code` (60 s).
  5. `POST /oauth/mcp/token` (form) `grant_type=authorization_code&code&redirect_uri&client_id&code_verifier&resource` → `{access_token, expires_in:2592000}`.
  Access levels: `read-only`, `approval-required`, `auto-accept-edits`, `auto`, `full-access`. The level is fixed per
  token and caps the runtime mode of every thread it launches. No refresh grant: re-run the flow before expiry.
- Tools used (all accept optional `environmentId`; omit it, the base URL already selects the environment):
  `t3_environment_read`, `t3_project_list`, `t3_project_read`, `t3_thread_launch`, `t3_thread_list`, `t3_thread_read`,
  `t3_thread_interrupt`. Not used in Phase 1: `t3_thread_wait` (would hold a call open), `t3_project_create` (Phase 2+),
  `t3_thread_send`, `t3_thread_force_stop`, `t3_pending_request`. Read the real schemas from `tools/list` and from the
  fixture; do not guess.
- `clientRequestId` on `t3_thread_launch`/`t3_thread_interrupt`: scoped per OAuth session; the same id and session
  returns the same thread (also after a T3 restart). A new OAuth session resets the namespace. `t3_thread_list` has no
  `clientRequestId` filter in 0.1.16. Therefore: keep and reuse one long-lived token; never re-authorize while a launch is
  of unknown outcome.
- Thread statuses: `idle, preparing, queued, starting, running, waiting, completed, interrupted, failed, cancelled, rolled_back`;
  thread items carry `waitingForInput`, `pendingRequestCount`.
- Errors: result `isError:true`, `content[0].text` JSON `{_tag:"OrchestratorMcpFailure", code, message}`; codes seen:
  `invalid_request, orchestration_error, target_required, capability_denied, runtime_mode_escalation_denied`.
- T3 has no per-project token scope. Project and thread restrictions are enforced by OpenMausBot (below).
- `t3 mcp url` is documented but absent in 0.1.16. Docs run ahead of the installed version; always state unsupported features.

## Isolation (hard rules)

- The development T3 listens on `*:3773` with `~/.t3`. Research T3: base dir `~/.t3-research`, host `127.0.0.1`, port `3774`
  (configurable, validated), its own `environment-id`, db, secrets, logs. Never stop/modify/query the dev T3.
- The connector accepts only a loopback host, rejects port 3773, and pins the research server's `environmentId` (from
  `GET /.well-known/t3/environment`, confirmed by `t3_environment_read`) at setup. Every call re-checks the pinned id at
  session start; a mismatch refuses everything. There is no fallback URL anywhere. A failed research server yields an
  explicit error and nothing else.
- The `t3` CLI is run only for `auth session issue`, always with `--base-dir <research dir>` and a scrubbed environment
  (`env -i` plus explicit `HOME`, `PATH`, `T3CODE_HOME=<research dir>`): the Mac thread environment exports
  `T3CODE_HOME=~/.t3`, `T3CODE_LAN`, `T3CODE_THREAD_ID`, which must never leak in.
- Do not use `t3 service install`, `t3 up`, `t3 connect`, or register the research server with T3 Connect/relay.
- Data separation is not credential or OS separation: provider CLIs (claude, codex) use `$HOME` config and the same OS
  user. Say this in the handoff doc; do not claim more.
- launchd: hand-written plist, label `com.sora.t3code.research` (the dev service is `com.t3tools.t3code.service`).

## OpenMausBot design

Personal-only (`process.env.OMB_PERSONAL_BUILD === "1"`); builds without it are unchanged. New code lives in new modules
(`server/research-t3/`, `server/routes/research-t3.ts`, `server/drivers/agents-research-t3-tool.ts`, UI under
`src/components/bot-settings/`), not in the listed large files; `server/index.ts` gets only registration lines and
`scripts/testing/file-size-ratchet.test.ts` listed sizes may only go down.

### Persistence (private files in the data dir, 0600, atomic writes, owner-checked like `server/native-connect.ts`)

- `research-t3.json`: connection (`baseUrl`, pinned `environmentId`, `access` level, `createdAt`) and bindings.
- `research-t3-credentials.json`: the MCP access token and expiry (never returned by any route, never logged, never
  given to a model; scrub it from any error text).
- `research-t3-tasks.json`: the task ledger.

```ts
ResearchBinding { botId; environmentId; projectId; workspacePath /* realpath of T3 project root */; enabled; createdAt; updatedAt; revision }
ResearchTask {
  id /* OMB task id, rt_… */; botId; environmentId; projectId; t3ThreadId?: string; clientRequestId; title;
  status: "pending-launch" | "accepted" | "running" | "waiting-input" | "completed" | "failed" | "stopped" | "unknown";
  t3Status?: string; lastSeenAt?; createdAt; updatedAt; error?
}
```

- A binding is unique per bot and a projectId may be bound to one bot only. Bot ID is the key. Department never matters.
  Project name changes do not matter (Project ID). Bot deletion, unbind, project disappearance, environment id change →
  binding disabled (not silently rewritten); tasks stay, new operations are refused.
- Validate every stored file with zod; a malformed file fails closed (feature unavailable, existing data untouched,
  nothing overwritten).
- Task states: the launch writes `pending-launch` with a fresh `clientRequestId` BEFORE the network call. On timeout or
  transport error the task becomes `unknown`, never `failed`; a later `get_task_status` may retry the launch with the
  SAME `clientRequestId` (same token/session namespace) or reconcile by `t3_thread_list`. Never mint a new id for the
  same task. Unknown stays `unknown` until proven. Map T3 statuses: `preparing|queued|starting`→accepted,
  `running`→running, `waiting`/waitingForInput/pendingRequestCount>0→waiting-input (approval is done by the owner in
  the research T3 UI), `completed`→completed, `failed`→failed, `interrupted|cancelled`→stopped, anything else or a
  read failure→unknown.
- T3 is the source of truth for thread content and state; the ledger keeps only the mapping and last known state.

### Connector (`server/research-t3/`)

Independent module with an injectable `fetch` and clock so tests use a fixture. Operations: connection check,
environment check, project list/exists, thread list (project-scoped), launch, status, read, interrupt. It enforces:
the pinned environment, the bound project id only, thread ownership (a thread id must be in the ledger for this bot and
a `t3_thread_read` must report the same project), time-outs, response size caps, and scrubbed errors. Surface
"unsupported by this T3 version" explicitly.

### Tool `research_t3` (Bot-facing; one tool, `action` enum)

`project_status`, `list_tasks`, `start_task {title, instructions}`, `get_task_status {taskId}`, `read_task {taskId, after?}`,
`stop_task {taskId}`. Inputs never carry URL, token, environment id, project id, thread id, runtime mode or binaries; the
model refers to OMB task ids only. Visibility: only for a Bot with an enabled binding, and not in a group/room/guest
or sub-thread context that is not the bot's own conversation; check at tool-list generation AND at call time (a stale or
expired run capability is refused; binding removed → refused). Bot id comes from the trusted server execution context.
`start_task` returns immediately with the task id and status; it never waits for work to finish. Prompt guidance (added
only for bound Bots): ordinary consultation is answered by the Bot itself; use the tool only for real coding/work.
The tool is not a bot-to-bot path: the ALL-room-only gate (`server/bot-talk-gate.ts`) stays untouched and a test proves
the tool cannot address another bot.

### Routes (owner only: `auth.scopes.includes("admin")`, same as `/api/native-connect`)

Settings: `GET /api/research-t3` (status, no secrets), `PUT` connection settings, `POST /api/research-t3/connect`
(runs the OAuth setup), `POST …/disconnect`, `GET …/projects`, `PUT/DELETE /api/bots/:id/research-binding`,
`GET /api/bots/:id/research-binding`. The model/bot cannot grant itself a binding (no tool, no bot-capability route).
Never expose credentials. Keep these unlisted from bots' own capability routes.

### UI

Bot settings: a "Research T3" section (placed beside the existing access/NativeConnect settings; reuse its
components and styles, English + i18n keys per repo rules): connection state, project picker (from the server), current
binding, save, unbind, and clear errors (not connected, project gone, project already bound to another Bot, version
unsupported). No dashboard, no sidebar, no per-thread OMB chats.

## Tests (isolated; never the live app, the dev T3, or `~/.openmausbot-personal`)

Fixture: a fake T3 MCP/OAuth/environment HTTP server (in the test helpers) built from the verified schemas; fake engine
for Bot turns; `launchVerificationServer`/`verificationServerEnvironment` for server-level tests.
Required: (1) research vs dev isolation (port 3773, wrong environment id, no fallback); (2) binding save + restart restore;
(3) unbound Bot has no research tool; (4) another project is refused; (5) wrong bot/thread ids refused; (6) thread is
created in the right project; (7) ordinary chat creates no T3 thread; (8) start returns immediately for a long-running
fixture thread; (9) status and result by task id; (10) after unbind new ops refused; (11) timeout → one thread, `unknown`,
same clientRequestId on retry; (12) connection failure never touches another URL; (13) ALL-room gate intact;
(14) NativeConnect/Direct Codex regression tests pass; (15) settings UI save/unbind/error rendering.
Also: ratchets, typecheck, lint, check:layers, i18n:check, catalog goldens when tool catalog changes.
