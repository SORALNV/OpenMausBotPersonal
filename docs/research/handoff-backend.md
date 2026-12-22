# Research T3 Phase 4 — backend implementation handoff

Current implementation on `feat/research-t3-phase4`, based on `feat/research-t3-phase3`. Phase 1 behavior is in [`phase1-spec.md`](phase1-spec.md); Phase 2 synchronization and lifecycle rules are in [`phase2-spec.md`](phase2-spec.md); Phase 3 provider/model and handoff rules are in [`phase3-spec.md`](phase3-spec.md); Phase 4 compute, experiment and budget rules are in [`phase4-spec.md`](phase4-spec.md). Validation notes are in [`phase1-final-validation.md`](phase1-final-validation.md), [`phase2-validation.md`](phase2-validation.md), [`phase3-validation.md`](phase3-validation.md) and [`phase4-validation.md`](phase4-validation.md). See [`operations.md`](operations.md) for the runbook.

## Module map

| Module | Responsibility |
| --- | --- |
| `server/research-t3/schemas.ts` | Strict persisted/API types, supported T3 modes, v1→v2 settings migration |
| `server/research-t3/store.ts` | Private atomic settings, credentials and task ledger files |
| `server/research-t3/connector.ts` | Official T3 MCP client, environment pin, project/thread reads, provider capabilities, configure, launch, queued send and interrupt |
| `server/research-t3/model-policy.ts` | T3 capability validation, option allow-list, provider failure classification and owner policy defaults |
| `server/research-t3/handoff.ts` | Bounded message plus allowlisted activity handoff JSON/Markdown, secret masking and private storage |
| `server/research-t3/mcp-client.ts` | Streamable HTTP MCP session, bounded response and unknown-outcome classification |
| `server/research-t3/oauth-setup.ts` | Scrubbed CLI approver session and OAuth PKCE exchange |
| `server/research-t3/service.ts` | Bot binding, permission caps, serialized task operations, sync schedule, state mapping, notification dedupe and owner recovery |
| `server/research-t3/compute/schemas.ts` | Strict compute resource, policy, provisioning, experiment, metric-history and cost types |
| `server/research-t3/compute/store.ts` | Owner-private resource, secret, provision and experiment persistence with unknown-state preservation |
| `server/research-t3/compute/adapters.ts` | Capability-declared SSH, Vast.ai and RunPod adapters; Colab manual-only adapter |
| `server/research-t3/compute/service.ts` | Preflight budget/TTL/idempotency enforcement, owner provisioning, separate lifecycle actions and bounded monitor reconciliation |
| `server/research-t3/health.ts` | Read-only health report |
| `server/research-t3/backup.ts` | Credential-free backup bundles and guarded restore |
| `server/research-t3/output-redaction.ts` | Masks credential-shaped text in the owner's `read` output, with the handoff patterns |
| `server/research-t3/expiry-notice.ts` | One sign-in expiry notice per bound Bot and credential |
| `server/research-t3/owner-view.ts` | The owner-facing summary of one ledger task |
| `server/research-t3/host.ts` | Bot tool/conversation checks, bounded T3/compute monitor timer and main-conversation message delivery |
| `server/routes/research-t3.ts` | Admin-only research, compute profile, policy, provision and experiment management routes |
| `server/drivers/agents-research-t3-tool.ts` | Bot-facing strict `research_t3` tool schema including safe compute submit/status/log/cost/cancel actions |
| `src/components/bot-settings/ResearchT3Section.tsx` | Owner UI for T3/model policy, per-Bot binding, task state and minimal compute policy/status panel |
| `scripts/research-t3/cli.mjs` | Dry-run-first, testable launchd service setup/status tooling |

`ResearchT3Store` is the integration's persistence API. `ResearchT3Service` depends on `ResearchConnector`; tests inject fake T3 HTTP and fake CLI runners. Future event, provider and compute adapters should stay at those boundaries rather than putting provider or compute logic into `host.ts` or the UI. T3 0.1.16 has no MCP events API; see [`phase2-spec.md`](phase2-spec.md) before changing the monitor.

Compute uses a separate `ComputeStore` beside the Research T3 state. Its monitor shares the existing host timer but only reads and reconciles persisted experiment IDs; it never submits or provisions on recovery. Provider capabilities are not uniform. In particular Colab declares no automated operations, and absent GPU telemetry/cost/artifacts remain unavailable or `unknown`. See [`phase4-spec.md`](phase4-spec.md) before adding an adapter or UI operation.

## Data model

- Settings file v2: `connection.oauthAccess` (connector OAuth ceiling), `bindings[].runtimeMode` (one of T3 0.1.16's four `t3_thread_launch.runtimeMode` values), optional purpose and model policy, environment and Project IDs, normalized workspace path, enabled flag and revision. New policy fields are optional for backward readability.
- Credentials file v2: access token, grant ceiling, issued/expiry times, base URL, environment id and a random `epoch`. Epoch protects the T3 per-OAuth-session `clientRequestId` namespace.
- Task file v1: OpenMausBot task id, Bot/environment/Project IDs, T3 Thread ID when known, client request id, session epoch, title, state, runtime modes, timestamps, bounded error/note and a pending launch message only until T3 Thread adoption or owner tracking release. Phase 2 fields add sync state, evidence, run ids, notification keys, pending notification flags and follow-up operation records. Phase 3 fields add model/provider selection, a bounded result excerpt, failure category and handoff lineage. These fields are optional, so existing task files remain readable.

Legacy settings v1 (`access`, no binding mode, credentials v1) are strictly transformed in memory to v2. The default runtime mode is `approval-required`. The first subsequent save writes v2. No migration alters conversations or existing Bot configuration.

Task mode fields have different meanings:

- `runtimeMode`: owner's requested Bot policy when the task was created.
- `effectiveRuntimeMode`: mode sent to T3 after taking the strictest OAuth cap.
- `t3RuntimeMode`: optional mode T3 reports back from the returned/listed Thread.

The saved/current OAuth ceiling and the issued credential grant are separate. Both cap the launch. `read-only` denies `start_task` before writing a ledger row. Provider/harness and T3 server enforcement remain authoritative ceilings after this integration check.

## Phase 3 model selection and handoff

See [`phase3-spec.md`](phase3-spec.md) for the T3 0.1.16 schemas and switching contract. `orchestrator_capabilities` is called against the pinned Environment ID; a 60-second cache is keyed by Environment and search. `omittedModels` is retained and searched rather than treating an abbreviated model list as complete. Provider availability is independent of the returned model count.

Owner-managed Bot policy stores a default model, exact allowed selections/options, priority, Bot-request permission, automatic-selection toggle and explicit failure conditions. All candidates are checked against T3's reported provider/model/options on save and again before use. No unreported balance is estimated; it remains unknown. Automatic selection is off by default and only applies when a pre-launch capability failure is positively classified and an owner-approved backup is confirmed. An accepted or uncertain task is never automatically retried. Runtime errors are reported for owner review; any later handoff is an explicit owner action.

`t3_thread_configure` changes the selected model on an existing terminal Thread only when a fresh pinned Project/Thread read confirms the current provider and the target provider is the same. Running, waiting-input, unknown, unresolved follow-up and binding-change cases are refused. A different or unconfirmed provider requires explicit cross-provider handoff: after a terminal source and with no competing active/unknown work in the shared Project workspace, the service writes an owner-private redacted JSON and Markdown package from the user-visible message and activity views, launches one new Thread in that same pinned Project, and records both task ids plus the package id. Activity is filtered by a fixed allowlist because the T3 activity view also includes reasoning. Command lines and error messages are masked; command outputs, file diffs and arbitrary tool I/O are omitted. The original Thread stays intact; the captured-but-unverified `t3_thread_transfer` behavior is not used.

## Launch lifecycle

1. Read the active Bot binding and T3 Project; read the binding again after the Project request.
2. Reject a new task while that Bot/Project has an untracked unknown launch.
3. Determine the effective permission mode from the binding, saved OAuth cap and issued credential.
4. Write a task row (`pending-launch`, original message, `clientRequestId`, `sessionEpoch`, mode metadata) before calling T3.
5. Revalidate the binding right before `t3_thread_launch` leaves the process.
6. On a valid response, verify `projectId`, adopt the Thread and clear `pendingMessage`. A definite refusal on the first request can be `failed`; an uncertain response remains `unknown`.

For a task without a Thread ID, `refresh()` never launches. It lists Threads from the saved Project, using the task id as a title filter, then adopts only one exact integration title match not owned by another task. Truncation, multiple matches, no match or any transport error stays `unknown`.

Owner `retryUnknownTask()` serializes on task id, requires a held payload and no prior tracking release, verifies the same active Bot binding, same OAuth epoch and a current grant at least as permissive as the task's original effective mode, then reconciles read-only before reusing the original `clientRequestId`. Any retry error returns to `unknown`, preserving the payload and id. A retry never changes `unknown` to `failed` just because T3 rejected the retry.

Owner `releaseTracking()` clears the payload, sets `trackingReleasedAt` and keeps status `unknown`. It doesn't call `t3_thread_interrupt`. This blocks retries in OpenMausBot and no longer blocks bind/connect/disconnect. T3 stop remains a distinct action.

Interrupted `pending-launch` rows become `unknown` at service construction. No automatic launch replay follows.

## Phase 2/3 task and notification lifecycle

The installed 0.1.16 server advertises tools but not the MCP events extension. The host starts one 15-second scheduler; `syncTrackedTasks(4)` only reads due ledger tasks, with per-task intervals/backoff and no LLM calls. A Thread read or exact Project/title lookup is the source of state. Recovery only reconciles existing tasks.

`start_task` checks/launches serialize on the exact Environment/Project key, then a per-task queue protects state transitions. This prevents two simultaneous launches from both seeing an idle shared workspace. `send_message` is Bot-facing but still uses the task's saved binding. It serializes by task, checks the latest T3 state, refuses waiting/unknown state, writes an operation record before calling `t3_thread_send` with `mode: "queue"`, and reuses a deterministic request id for identical text. Ambiguous sends stay unknown after restart. Owner routes reconcile, retry with the same id after a complete history read, or release OMB tracking separately from T3 interruption.

Main-conversation notifications are sent by the standard Store message path after rechecking the active binding and Bot main thread. Persisted hashed keys and an embedded message marker suppress duplicate notifications through restart. No room or other Bot is targeted. T3 has no dedicated resume tool in 0.1.16; approval and question handling stays in the Research T3 UI.

## API contract

All routes are `admin` scope only, refuse a paired Companion device with 403 `owner_required` (`fromPairedDevice`), and return `Cache-Control: no-store`. This covers `/api/research-t3*`, `/api/research-compute/*` and `/api/bots/:botId/research-*`. Bodies use strict Zod schemas; unknown fields fail. No route includes OAuth tokens.

| Method/path | Contract |
| --- | --- |
| `GET /api/research-t3` | Settings snapshot, connection facts, mode-independent task counts; no network request |
| `PUT /api/research-t3` | `{baseUrl?, oauthAccess?, baseDir?, modelSelection?}`; save only, reconnect required for OAuth changes |
| `POST /api/research-t3/connect` | `{confirmEnvironmentChange?}`; unresolved launch blocks until reconcile or tracking release |
| `POST /api/research-t3/disconnect` | `{}`; unresolved launch blocks until reconcile or tracking release |
| `POST /api/research-t3/check` | Identity and credential check; disables only projects T3 confirms missing |
| `GET /api/research-t3/projects` | `{projects:[{id,title,archived,boundBotId}],truncated}` |
| `GET /api/research-t3/capabilities?search=&refresh=1` | Cached/refreshed provider capabilities for the pinned Environment; omitted-model count and availability included |
| `GET /api/bots/:botId/research-binding` | One Bot's binding or null |
| `PUT /api/bots/:botId/research-binding` | `{projectId,expectedRevision?,runtimeMode?,purpose?,modelPolicy?}`; explicit null clears purpose/policy |
| `DELETE /api/bots/:botId/research-binding` | Disable binding, keep record and tasks |
| `GET /api/bots/:botId/research-tasks` | Up to 100 newest task summaries for that Bot; no instructions |
| `GET /api/research-t3/tasks` | Up to 500 newest owner summaries |
| `POST /api/research-t3/tasks/:id/reconcile` | Read-only exact-title T3 lookup |
| `POST /api/research-t3/tasks/:id/retry` | Owner-confirmed same-id retry, only under the same OAuth epoch |
| `POST /api/research-t3/tasks/:id/release-tracking` | Clear OMB retry payload, preserve `unknown`, report `t3Stopped:false` |
| `POST /api/research-t3/tasks/:taskId/switch` | Owner-selected allowed selection plus `same-thread` or `handoff` strategy; only after a terminal, freshly read Thread |
| `POST /api/research-t3/tasks/:taskId/message` | `{message}` (1–4000 chars) queued on the task's Thread; the Bot comes from the ledger. Returns that task's owner summary plus `operation` (the follow-up result) |
| `POST /api/research-t3/tasks/:taskId/stop` | `{}`; interrupts the Thread only, never compute jobs. Returns the owner summary plus `interrupt` |
| `GET /api/research-t3/tasks/:taskId/read?after=` | Task view plus up to 20 message items after the position, 4000 chars each and 24000 in total; `nextPosition`, `hasMore` |
| `GET /api/research-t3/tasks/:taskId/handoff` | Owner-only redacted JSON and Markdown package, scoped to the current Bot binding |
| `POST /api/research-t3/tasks/:taskId/operations/:operationId/reconcile` | Read the existing Thread; never sends |
| `POST /api/research-t3/tasks/:taskId/operations/:operationId/retry` | Owner-confirmed same-id retry after complete-history reconciliation |
| `POST /api/research-t3/tasks/:taskId/operations/:operationId/release-tracking` | Clear only OMB follow-up tracking; T3 may still have received it |
| `POST /api/research-t3/tasks/prune` | Terminal-only pruning |
| `GET /api/research-t3/health` | `{ok, checkedAt, checks:[{id,status:ok\|warn\|fail\|unknown,detail}]}`; `ok` only if every check is `ok`. Probes only the pinned loopback address |
| `GET /api/research-t3/backups` | `{backups:[{name,size,createdAt}]}` |
| `POST /api/research-t3/backups` | `{}` → `{backup:{name,size,createdAt}}`; no path input |
| `POST /api/research-t3/restore` | `{bundle,dryRun,overwrite?}` → `{bundle,dryRun,requiresOverwrite,files:[{file,action,backup?}],available?}`; `bundle` is a listed file name. 400 bad name or damaged bundle, 404 unknown name, 409 `conflict` without `overwrite` or while a request is in flight |

The Bot tool is registered only if a binding is active and the conversation belongs to that Bot, is not a room, and was started by a person's turn. Call-time checks repeat those gates and the selected-tool capability. The model cannot supply project/environment/thread ids, change policy or runtime permissions, or select outside the approved candidates. Actions are `project_status`, `list_tasks`, `start_task`, `send_message`, `switch_task_model`, `get_task_status`, `read_task`, and `stop_task`.

## Failure and security notes

- The owner `read` route masks credential-shaped item text and adds `redaction:{applied:true,count}`. Pattern masking is not a guarantee. The Bot-facing `read_task` and other fields (title, error, note) are not masked by it.
- Not covered by the owner follow-up routes: `read` returns the messages view only, not activity; answering a T3 approval or question still happens in the Research T3 UI; an admin session that is not a Companion device (a paired owner browser or Cloud session) is still accepted.

- T3 `t3_thread_list` is scoped by explicit `projectId`; client code drops any thread whose reported `projectId` differs.
- The pinned environment id is checked after MCP initialization, including reconnect after a T3 restart. There is no fallback host.
- A transport timeout or invalid launch response is outcome-unknown. Only a small allow-list of T3 refusals proves the individual call wasn't acted on.
- `clientRequestId` idempotency is treated as safe only inside the original saved OAuth epoch. Credentials are not renewed for retry.
- T3 thread history is not copied into the OMB ledger. `read_task` output is clipped and marked external.
- User-level T3/harness processes and provider configuration are still shared with the same macOS user. Dedicated base-dir data separation is not an OS sandbox.

## Recovery

Already true, now covered by `recovery.test.ts`: a restart launches nothing again; an interrupted launch becomes `unknown` and an owner retry reuses its `clientRequestId`; persisted notification keys and message markers prevent a second completion notice; a damaged file makes the store unavailable and is never written over; an expired credential is refused before any request and there is no fallback address.

Added:

- While the task or compute store is unavailable, research routes answer 503 `store_unavailable` (before, task lists and bindings read as empty). `GET /api/research-t3`, health, backups and restore still answer.
- `needsReconnect` is true for an expired credential.
- The monitor sends one expiry notice per bound Bot and credential, in place of per-task connection notices.
- Restored unfinished tasks and experiments carry `restoredHold` (also shown in owner summaries); see the restore steps in [operations.md](operations.md#restore).

## Tests

Run focused coverage with:

```sh
pnpm exec vitest run server/research-t3 server/routes/research-t3.test.ts server/routes/research-t3-recovery.test.ts src/components/bot-settings/ResearchT3Section.dom.test.ts
```

`server/research-t3/testing/t3-0.1.16-tool-schemas.json` contains the real input schemas used by the integration, captured from an isolated T3 0.1.16 MCP probe. `fake-t3.ts` validates fixture behavior against them. This probe does not prove a live provider run or the behavior of T3 versions that have a newer events extension. The focused Phase 2 results and exact limits are in [phase2-validation.md](phase2-validation.md).

## Phase 6 additions

Module map (new files; `service.ts` is unchanged at 1051 lines and its ratchet entry is still 1055):

| Path | Role |
| --- | --- |
| `server/research-t3/health.ts` | `buildHealth`: the owner health checks; `ok` only when every check is `ok` |
| `server/research-t3/backup.ts` | Credential-free export, 0600 bundles, dry-run and overwrite-with-`.bak` restore, `restoredHold` |
| `server/research-t3/output-redaction.ts` | `maskOutput` for one string and `maskDeep` for every string in a result |
| `server/research-t3/records/` | Standard layout, non-destructive init, index, selective redacted read, path containment |
| `server/research-t3/repro/` | Reproducibility manifest (JSON and Markdown) and its non-overwriting writer |
| `server/routes/research-t3-records.ts` | Owner routes for records and manifests (see [operations.md](operations.md#project-records-and-manifests)) |
| `scripts/research-t3/health.mjs`, `rotate.mjs`, `stage-check.mjs` | Operator scripts; `cli.mjs` gains `health` and `rotate-logs` |

Wiring: `server/research-t3/host.ts` composes the existing owner route with the records route. The Bot-facing
`research_t3` tool masks every string in a result before the Bot reads it (`host.ts`, `internal()`), and masks its error
messages too. The owner's raw output route (`/tasks/:id/read`) masks server-side and reports `redaction: {applied, count}`.

Shared redaction: `shared/redact.ts` has two profiles in one module. `redactSecretsInText` is the Bot profile the rest of the
app uses; its output and rules are unchanged. `redactRecordText` (returns `{text, redactions}`) is the record profile. It
is used by handoff, records, manifests, research output masking, compute logs and research error text. It is stricter
(quoted values with spaces, short tokens, half-written keys) and uses `[redacted…]` markers. Both share the key prefixes
and the held-secret scrubbers. `holdsUnterminatedPrivateKey` refuses a half-written key before a record is read.

Fixed in this phase: a quoted value with spaces (`PASSWORD="a b"`) is masked whole (it was partly left visible); a
half-written PRIVATE KEY block is refused by the records reader before masking runs.

Routes added (owner-only; each refuses a paired device with 403 `owner_required`):

- `GET /api/research-t3/health`, `GET|POST /api/research-t3/backups`, `POST /api/research-t3/restore`. These answer while storage is damaged.
- `GET /api/bots/:botId/research-records`, `POST .../research-records/init|read|manifest`.

Not built: a UI for health, backups, restore, records or the manifest; a Bot-facing tool for records.

Tests added: `server/routes/research-t3-records.test.ts`, `server/research-t3/redaction.test.ts`,
`server/research-t3/output-redaction.test.ts` (nested masking), a Bot `read_task` masking case in `host.test.ts`,
`server/research-t3/records/{index,init,paths}.test.ts`, `repro/{manifest,write}.test.ts`,
`server/research-t3/health.test.ts`, `backup.test.ts`, and `server/routes/research-t3-recovery.test.ts`. Run them with:

```sh
pnpm exec vitest run server/research-t3 server/routes/research-t3 scripts/research-t3
```
