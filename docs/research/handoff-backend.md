# Research T3 Phase 1 — backend implementation handoff

Current implementation on `feat/research-t3-phase1`. See [`phase1-spec.md`](phase1-spec.md) for the authoritative behavior contract, [`operations.md`](operations.md) for the research server runbook, and [`phase1-final-validation.md`](phase1-final-validation.md) for test comparison, live verification and remaining limits.

## Module map

| Module | Responsibility |
| --- | --- |
| `server/research-t3/schemas.ts` | Strict persisted/API types, supported T3 modes, v1→v2 settings migration |
| `server/research-t3/store.ts` | Private atomic settings, credentials and task ledger files |
| `server/research-t3/connector.ts` | Official T3 MCP client, environment pin, project/thread reads and launch/interrupt |
| `server/research-t3/mcp-client.ts` | Streamable HTTP MCP session, bounded response and unknown-outcome classification |
| `server/research-t3/oauth-setup.ts` | Scrubbed CLI approver session and OAuth PKCE exchange |
| `server/research-t3/service.ts` | Bot binding, effective permission cap, task state and explicit owner recovery operations |
| `server/research-t3/host.ts` | Bot tool listing and call-time OpenMausBot conversation/turn checks |
| `server/routes/research-t3.ts` | Admin-only settings and task-management routes |
| `server/drivers/agents-research-t3-tool.ts` | Bot-facing strict `research_t3` tool schema and prompt |
| `src/components/bot-settings/ResearchT3Section.tsx` | Owner UI for OAuth setup, per-Bot binding/runtime mode and uncertain task management |
| `scripts/research-t3/cli.mjs` | Dry-run-first, testable launchd service setup/status tooling |

`ResearchT3Store` is the integration's persistence API. `ResearchT3Service` depends on `ResearchConnector`; tests inject fake T3 HTTP and fake CLI runners. Phase 2 should add separate modules at those boundaries rather than putting provider or compute logic into `host.ts` or the UI.

## Data model

- Settings file v2: `connection.oauthAccess` (connector OAuth ceiling), `bindings[].runtimeMode` (one of T3 0.1.16's four `t3_thread_launch.runtimeMode` values), environment and Project IDs, normalized workspace path, enabled flag and revision.
- Credentials file v2: access token, grant ceiling, issued/expiry times, base URL, environment id and a random `epoch`. Epoch protects the T3 per-OAuth-session `clientRequestId` namespace.
- Task file v1: OpenMausBot task id, Bot/environment/Project IDs, T3 Thread ID when known, client request id, session epoch, title, state, runtime modes, timestamps, bounded error/note and a pending message only until T3 Thread adoption or owner tracking release.

Legacy settings v1 (`access`, no binding mode, credentials v1) are strictly transformed in memory to v2. The default runtime mode is `approval-required`. The first subsequent save writes v2. No migration alters conversations or existing Bot configuration.

Task mode fields have different meanings:

- `runtimeMode`: owner's requested Bot policy when the task was created.
- `effectiveRuntimeMode`: mode sent to T3 after taking the strictest OAuth cap.
- `t3RuntimeMode`: optional mode T3 reports back from the returned/listed Thread.

The saved/current OAuth ceiling and the issued credential grant are separate. Both cap the launch. `read-only` denies `start_task` before writing a ledger row. Provider/harness and T3 server enforcement remain authoritative ceilings after this integration check.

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

## API contract

All routes are `admin` scope only and return `Cache-Control: no-store`. Bodies use strict Zod schemas; unknown fields fail. No route includes OAuth tokens.

| Method/path | Contract |
| --- | --- |
| `GET /api/research-t3` | Settings snapshot, connection facts, mode-independent task counts; no network request |
| `PUT /api/research-t3` | `{baseUrl?, oauthAccess?, baseDir?, modelSelection?}`; save only, reconnect required for OAuth changes |
| `POST /api/research-t3/connect` | `{confirmEnvironmentChange?}`; unresolved launch blocks until reconcile or tracking release |
| `POST /api/research-t3/disconnect` | `{}`; unresolved launch blocks until reconcile or tracking release |
| `POST /api/research-t3/check` | Identity and credential check; disables only projects T3 confirms missing |
| `GET /api/research-t3/projects` | `{projects:[{id,title,archived,boundBotId}],truncated}` |
| `GET /api/bots/:botId/research-binding` | One Bot's binding or null |
| `PUT /api/bots/:botId/research-binding` | `{projectId,expectedRevision?,runtimeMode?}`; mode is from the supported four-value enum |
| `DELETE /api/bots/:botId/research-binding` | Disable binding, keep record and tasks |
| `GET /api/bots/:botId/research-tasks` | Up to 100 newest task summaries for that Bot; no instructions |
| `GET /api/research-t3/tasks` | Up to 500 newest owner summaries |
| `POST /api/research-t3/tasks/:id/reconcile` | Read-only exact-title T3 lookup |
| `POST /api/research-t3/tasks/:id/retry` | Owner-confirmed same-id retry, only under the same OAuth epoch |
| `POST /api/research-t3/tasks/:id/release-tracking` | Clear OMB retry payload, preserve `unknown`, report `t3Stopped:false` |
| `POST /api/research-t3/tasks/prune` | Terminal-only pruning |

The Bot tool is registered only if a binding is active and the conversation belongs to that Bot, is not a room, and was started by a person's turn. Call-time checks repeat those gates and the selected-tool capability. The model cannot supply project/environment/thread ids or runtime permissions.

## Failure and security notes

- T3 `t3_thread_list` is scoped by explicit `projectId`; client code drops any thread whose reported `projectId` differs.
- The pinned environment id is checked after MCP initialization, including reconnect after a T3 restart. There is no fallback host.
- A transport timeout or invalid launch response is outcome-unknown. Only a small allow-list of T3 refusals proves the individual call wasn't acted on.
- `clientRequestId` idempotency is treated as safe only inside the original saved OAuth epoch. Credentials are not renewed for retry.
- T3 thread history is not copied into the OMB ledger. `read_task` output is clipped and marked external.
- User-level T3/harness processes and provider configuration are still shared with the same macOS user. Dedicated base-dir data separation is not an OS sandbox.

## Tests

Run focused coverage with:

```sh
pnpm exec vitest run server/research-t3 server/routes/research-t3.test.ts src/components/bot-settings/ResearchT3Section.dom.test.ts
```

`server/research-t3/testing/t3-0.1.16-tool-schemas.json` was captured from an isolated real T3 0.1.16 tool listing; `fake-t3.ts` validates the integration calls against those schemas. The one owner-authorized real model run and fixture checks are distinguished in the [final validation report](phase1-final-validation.md); no further model invocation was made during final regression verification.
