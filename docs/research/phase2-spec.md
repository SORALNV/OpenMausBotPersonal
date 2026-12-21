# Research T3 Phase 2 contract

Status: Phase 2 implementation on `feat/research-t3-phase2`. Phase 1 remains the base contract in [phase1-spec.md](phase1-spec.md); this document records the lifecycle, synchronization, notification, and safety additions.

## T3 0.1.16 protocol findings

The installed CLI reports `t3 v0.1.16`. A new throwaway T3 server was started on `127.0.0.1:43987` with its own temporary base directory and environment id. The probe used a temporary read-only OAuth grant, `initialize`, `tools/list`, and read-only JSON-RPC method checks. It did not launch a thread, start a model, or address the Research or development server. The server and its temporary data were removed after the probe.

The 0.1.16 result is:

- MCP `initialize` advertises tools, but no `io.modelcontextprotocol/events` capability. `events/list` and `io.modelcontextprotocol/events/list` return JSON-RPC `-32601 Method not found`. No event lease, cursor, or buffer behavior is therefore available to this integration on 0.1.16.
- `t3_thread_send` accepts `threadId`, `message`, optional `mode` (`auto`, `queue`, `steer`, `restart`), `freshContext`, `outputSchema`, and `clientRequestId`. Phase 2 sends only `mode: "queue"` to the ledger's existing, project-verified Thread. It never sends a second `t3_thread_launch` for a follow-up.
- `t3_thread_interrupt` accepts `threadId` and optional `runId`, `reason`, `stop`, and `clientRequestId`. The connector uses the already supported interrupt path. There is no `t3_thread_resume` tool in the 0.1.16 tool list. A follow-up message is a new queued instruction to the existing Thread; it is not described as resuming a stopped run.
- `t3_thread_wait` exists, but Phase 2 does not hold OpenMausBot's turn waiting on it. The poller reads existing Thread state through `t3_thread_read`.
- `t3_pending_request` exposes `list`, `read`, and `respond`, with `threadId`, `requestId`, and `answers`. It is a question response surface, not a permission approval API. The request schema has no idempotency key, and a read-then-respond sequence cannot prove a T3 UI response did not win the race. OpenMausBot therefore does not call `respond` or approve/deny permissions. It notifies the owner and directs them to the Research T3 UI.

Current official T3 documentation describes MCP events and newer thread messaging behavior, but it can describe a newer server than the installed 0.1.16. Re-probe capabilities and schemas after any Research T3 upgrade before enabling an event subscriber or approval/question relay. The 0.1.16 result above is the contract used by this implementation.

## State synchronization

There is no event stream on 0.1.16. A single server-side monitor calls `syncTrackedTasks(4)` every 15 seconds. The call only selects due rows with a currently enabled, exact `Environment ID + Project ID` binding and a tracked task id. Each poll is serial per task and reads the T3 Thread or, for a launch with no known Thread id, the task's exact title in its pinned Project. It never launches or sends a message as recovery.

The effective intervals are 30 seconds for active work, 60 seconds for waiting or unknown state, and exponential reconnect backoff from 30 seconds up to 10 minutes for network/auth reachability failures. A poll batch checks at most four rows from the host. Connector requests have finite timeouts. There are no per-poll model calls.

T3 is authoritative for Thread status. The ledger stores `lastSyncAt`, `nextSyncAt`, `syncFailures`, `connectionState` (`connected`, `disconnected`, or `unknown`), `syncEvidence`, `lastStateChangeAt`, and the latest observed run id separately from task status. Unknown or newly introduced T3 statuses remain `unknown`. Restart recovery reconciles existing rows; it never auto-starts a replacement task.

Notification keys are hashes of stable task/run/state keys. The same marker is embedded in the OMB message so a process restart between message append and ledger update does not append it twice. Running, waiting-for-input, terminal, stalled, and connection edge notifications are aggregated into the corresponding Bot's main conversation. Terminal completion may include a bounded verbatim excerpt from T3; it is labeled as an excerpt and is not rewritten as an LLM summary. Notifications are not sent to rooms or other Bots.

The standard Store message path is used, so normal Web and Companion conversation synchronization applies. This code does not create OS-level push notifications for a closed iPhone app. The owner sees the message when the app next receives/synchronizes the conversation.

## Task lifecycle and serialization

The Bot-facing `research_t3` tool now includes `send_message`. It takes only an OMB task id and text. The server derives the environment, project, thread, runtime permissions, and client request id from the current binding and saved ledger.

Before a new follow-up, the service re-reads the exact T3 Thread and refuses while the current state is unknown or waiting for owner input. Follow-ups are queued to that existing Thread. Calls for one task serialize through a task-scoped queue; an unresolved send blocks further messages. The operation id is deterministic from the text hash, and its stable `clientRequestId` is saved before the MCP request. Exact duplicate text returns the existing operation. After restart, a pending send becomes unknown and is read-reconciled; it is never automatically re-sent.

If a complete T3 history read does not contain a possibly sent message, the owner can explicitly retry it under the same OAuth epoch with the same `clientRequestId`. Incomplete history, a changed OAuth epoch, or a binding mismatch prevents the retry. Releasing follow-up tracking clears OMB's retained message only; it does not stop or remove anything in T3. These owner controls are separate from `stop_task` and T3 interrupt.

Stop first re-reads the Thread and is allowed only for accepted, running, or waiting-input state. It then calls `t3_thread_interrupt` and reads the state again. Completed, failed, stopped, or unknown Threads are not interrupted by this route. There is no dedicated resume action in this T3 version; a later queued instruction is distinct from resuming the prior run.

The research Project currently uses a shared workspace by default. Since this integration has not verified per-Thread worktree isolation in 0.1.16, another task is refused while a tracked task in that Bot's Project is accepted, running, waiting, or unknown. New `start_task` checks and launches are serialized on the exact Environment/Project key so concurrent requests cannot both pass the idle-workspace check. This avoids silently overlapping writers. Finished or stopped work can be followed up in its existing Thread.

## Owner management API

All management routes require the existing OpenMausBot `admin` scope and return no OAuth credential:

- `GET /api/bots/:botId/research-tasks` includes sync state and bounded follow-up operation summaries.
- `POST /api/research-t3/tasks/:taskId/operations/:operationId/reconcile` checks the existing Thread history and never sends.
- `POST /api/research-t3/tasks/:taskId/operations/:operationId/retry` requires an explicit owner request and may resend only with the original request id after complete-history reconciliation.
- `POST /api/research-t3/tasks/:taskId/operations/:operationId/release-tracking` clears OMB's retry payload without interrupting T3.

These controls require the existing active Bot binding and exact task ownership where they can operate T3. Binding changes are rechecked before a mutation leaves the process. A released tracking record remains visible as unknown rather than being rendered as stopped.

The monitor is an internal read/sync subject only. It selects ledger rows through an active exact binding, reads the pinned localhost endpoint, and sends a notification only after checking the Bot still owns that Project and has a main conversation. It has no task creation path, approval path, permission escalation path, or user-selectable URL. Existing Bot turn checks, room rejection, and Bot-specific MCP tool selection still apply to `research_t3`.

## Permission and approval boundaries

OpenMausBot admin authorization, the connector OAuth grant, each Bot's T3 `runtimeMode`, and the provider/harness policy remain separate ceilings. The monitor does not change any of them. The Bot cannot select or raise a runtime mode. `approval-required` remains the default.

Waiting input is a status and owner notification only. Because the observed 0.1.16 MCP does not expose a permission approve/deny operation, and its question `respond` surface has no verified idempotency/race-safe owner workflow, all approval and answer actions remain in the research T3 UI.

## Security and limitations

- The MCP endpoint remains pinned to the configured loopback URL and Environment ID. A Thread is accepted only if T3 returns its saved Project ID. No port 3773 or `~/.t3` fallback exists.
- The operation ledger stores only bounded follow-up payloads until accepted, or until the owner releases tracking. OAuth tokens are not included in tool arguments, messages, or API responses.
- No event payload arrives from arbitrary URLs. When a future event adapter is considered, it must be feature-detected against the pinned server and independently validate Environment, Project, Thread, ordering, duplicate, and reconnect information.
- Dedicated T3 data directories do not provide OS-level sandboxing. T3 and its harnesses still run as the same macOS account and can access the account's provider credentials and files. A separate macOS user or VM is a future isolation boundary.
- The model-free 0.1.16 probe verifies tool availability and schemas only. It does not prove real provider execution, live Thread stop/send behavior, OAuth expiry behavior under real launchd, or newer T3 event semantics.

Focused checks and UI fixture results are recorded in [phase2-validation.md](phase2-validation.md).
