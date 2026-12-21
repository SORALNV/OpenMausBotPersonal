# Research T3 integration — Phase 1 contract

Status: current branch implementation contract (`feat/research-t3-phase1`). The final focused validation and known limitations are recorded in [phase1-final-validation.md](phase1-final-validation.md). This document supersedes earlier Phase 1 notes where they describe automatic unknown-task retries or use one access field for both OAuth and thread runtime modes.

## Scope

One OpenMausBot Personal research Bot is bound to one Project on an independently configured Research T3 Code server. Normal conversation stays in OpenMausBot. The `research_t3` tool delegates work asynchronously, then reads status and results by the OpenMausBot task id.

Phase 1 does not implement event subscriptions, automatic completion notices, harness-to-harness context transfer, SSH/Colab/Vast/RunPod, GPU monitoring, budgets, research memory or reporting.

## T3 contract and permission layers

The integration uses T3 Code's official MCP over Streamable HTTP. It confirms the pinned environment id at setup and when each MCP session is initialized. Project and Thread operations use stable IDs. The real T3 Code 0.1.16 tool schema captured in `server/research-t3/testing/t3-0.1.16-tool-schemas.json` supports `approval-required`, `auto-accept-edits`, `auto`, and `full-access` for `t3_thread_launch.runtimeMode`.

There are separate permission layers:

1. OpenMausBot's owner scope protects integration setup and per-Bot binding changes. Its Bot-facing tool has no runtime-mode, project, environment, URL, token or binary argument.
2. The Research T3 OAuth grant is a connector-wide ceiling. `read-only` is an OAuth access choice, not a thread runtime mode. Changing the saved ceiling requires a new OAuth connection.
3. Each Bot binding stores one T3 runtime mode. It defaults to `approval-required` and is changed only by an owner/admin through Bot settings.
4. T3 Code and the selected harness/provider still enforce their own permissions, auth scopes, policies and approvals. The integration does not claim to override them.

At launch, OpenMausBot uses the least permissive of the Bot's selected runtime mode, the issued OAuth grant and the currently saved OAuth ceiling. A read-only grant refuses task creation. A stricter connection change applies immediately; a more permissive change does not grant more access until the owner reconnects. T3 can still refuse a requested mode. The effective OpenMausBot launch mode and, when T3 returns it, T3's reported runtime mode are recorded separately in the task ledger.

Official references: [T3 permission modes](https://t3.codes/docs/permission-modes), [T3 outside agents](https://t3.codes/docs/outside-agents), and the [T3 auth contract](https://github.com/pingdotgg/t3code/blob/main/packages/contracts/src/auth.ts).

## Persistence and migration

Private files are owner-only and atomically written in the OpenMausBot data directory:

- `research-t3.json`, version 2: pinned connection with `oauthAccess`; bindings with `runtimeMode`.
- `research-t3-credentials.json`, version 2: OAuth token, grant ceiling, expiry, pinned environment and session epoch. The token is never returned by a route, passed to a model or written to logs.
- `research-t3-tasks.json`, version 1: minimal task correspondence and lifecycle state. T3 remains the source of Thread history.

Version 1 connection records using `access` and bindings without `runtimeMode` are read through a strict migration. Legacy Bot bindings become `approval-required`; they are not elevated. The next save writes version 2. Malformed or non-private files fail closed and are left untouched.

## Unknown launch and duplicate prevention

The ledger row with a unique `clientRequestId` and credential epoch is saved before `t3_thread_launch` is sent. A timeout, disconnect, malformed answer or process restart after launch begins leaves the task `unknown` and retains the payload and id.

`get_task_status`, `read_task` and the owner reconcile action never re-launch an unknown task. They make a read-only `t3_thread_list` request in the task's saved Project and adopt only one exact title match (`<title> (<taskId>)`) that no other ledger row owns. A missing, truncated, duplicated or unreachable result remains `unknown`.

Only an owner/admin can request retry. Before it sends anything, it performs the same read-only reconciliation, verifies the task is still bound to the same environment and Project, verifies the same OAuth epoch and access ceiling, then resends only the original `clientRequestId`. A different OAuth session is never retried because T3 idempotency is scoped to that session. Any error from the explicit retry leaves the ledger `unknown`; a refusal of the retry cannot disprove that the first request was accepted.

An owner can instead release OpenMausBot tracking. This clears the held retry payload, preserves status `unknown`, and stops the task from blocking another binding or connection. It does **not** stop, cancel or interrupt a T3 Thread. A T3 stop remains a separate T3 operation. Released tasks cannot be retried from OpenMausBot; the owner must inspect T3 before starting similar work.

Unknown tasks are never automatically retried after restart or status checks. An unresolved unknown task blocks a new task in that Bot's bound Project until it is reconciled or tracking is explicitly released.

## Owner routes

All routes below require the server's `admin` scope; Bot model context cannot call them.

- `GET/PUT /api/research-t3`: connection settings and secret-free snapshot. `PUT` accepts `oauthAccess`, never a token.
- `POST /api/research-t3/connect`, `/disconnect`, `/check`; connect may confirm a changed environment, but cannot acknowledge away an unknown launch.
- `GET /api/research-t3/projects`.
- `GET /api/bots/:botId/research-binding`; `PUT` accepts `projectId`, optional `expectedRevision`, and a supported `runtimeMode`; `DELETE` disables the binding.
- `GET /api/bots/:botId/research-tasks`: task summaries for the Bot, with no instructions or credentials.
- `GET /api/research-t3/tasks`: owner ledger summary.
- `POST /api/research-t3/tasks/:taskId/reconcile`: read-only T3 lookup.
- `POST /api/research-t3/tasks/:taskId/retry`: explicit same-id retry, subject to epoch and binding checks.
- `POST /api/research-t3/tasks/:taskId/release-tracking`: releases only OpenMausBot tracking.
- `POST /api/research-t3/tasks/prune`: removes terminal tasks only; unknown tasks are not pruned.

## Bot tool and status

`research_t3` offers `project_status`, `list_tasks`, `start_task`, `get_task_status`, `read_task`, and `stop_task`. Tool arguments are strict; runtime mode is not accepted from the model. Calls are checked against the server-side Bot binding and OpenMausBot conversation/turn capability. A Thread ID must belong to the saved Project.

`start_task` returns the task id once the T3 launch call is accepted or its outcome is unknown; it never waits for the task to finish. Results come from `t3_thread_read`, with bounded output and an external-content marker. Approval questions remain in T3 Code; OpenMausBot does not approve them.

Statuses: `pending-launch`, `accepted`, `running`, `waiting-input`, `completed`, `failed`, `stopped`, and `unknown`. `unknown` means the state is not confirmed, not that T3 failed. `trackingReleased` is independent of T3 Thread state.

## Isolation and limits

The Research T3 has its own base directory, database, environment id, port, service label and logs. The connector pins one loopback URL and environment id. It has no development-server fallback. The T3 CLI receives a scrubbed environment and the research base directory; implicit T3 environment variables are excluded.

This separation is not an OS sandbox. Research T3 and harness processes still run under the same macOS user and can access that user's provider sign-ins and files. A separate macOS user or VM is the future OS-level isolation option. Current Phase 1 code does not create that boundary.

## Verification contract

Automated tests use a fake T3 whose schemas match captured T3 0.1.16 inputs. Tests verify version migration, OAuth/runtime mode separation, unknown-state reconciliation, owner-only controls, dedupe id reuse, Project isolation, secret redaction and the `research_t3` internal route. A fake result is not evidence of a real model run. Actual T3/MCP/model verification is recorded separately in the completion report with the exact isolation and tool history used.
