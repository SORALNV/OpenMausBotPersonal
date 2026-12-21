# Research T3 Phase 3 contract

Status: implemented on `feat/research-t3-phase3`. Phase 3 extends the Phase 1/2 Research T3 connector with provider capability discovery, owner-managed model policy, safe model switching, and portable handoff packages. It does not add compute-resource adapters, experiment monitoring, or budget accounting.

## T3 0.1.16 protocol boundary

An isolated 0.1.16 MCP probe inspected `tools/list` and called `orchestrator_capabilities`; it did not create a project or thread and did not start a model. Captured input schemas are in [`testing/t3-0.1.16-tool-schemas.json`](../../server/research-t3/testing/t3-0.1.16-tool-schemas.json).

| Tool | Observed contract | Use in OpenMausBot |
| --- | --- | --- |
| `orchestrator_capabilities` | Optional `environmentId` and `search`. Returns providers, model rows/options, constraints, child-task capability and omitted-model counts. | Called against the pinned Environment ID. A 60-second in-memory cache is keyed by Environment ID and search. Search is used before declaring a model absent from an abbreviated catalog. |
| `t3_thread_configure` | Required `threadId`, required `modelSelection` (`instanceId`, `model`; optional `options`), optional `environmentId`. | Used for owner-approved same-thread selection, after a fresh read proves the Thread terminal and its Project matches the binding. OpenMausBot passes the pinned environment explicitly and verifies the returned or read-back selection. |
| `t3_thread_transfer` | Required `action`: `fork`, `merge_back`, or `status`. Optional `threadId`, `targetThreadId`, `sourcePoint` (`latest_stable`, `run`, or `checkpoint`), and `title`. | Schema is recorded, but Phase 3 does not call it. Its fork/merge behavior was not executed or verified. OpenMausBot uses a separately persisted handoff and its existing project-bound `t3_thread_launch` path instead. |

The project-side schemas accept a `modelSelection` object with required string `instanceId` and `model`, plus optional object `options`. OpenMausBot narrows option values to T3-advertised string or boolean choices. It passes only options returned for that exact model. Current T3 documentation says `t3_thread_configure` saves a selection for the next turn, that an active run continues with its current model, and that an active run blocks a provider change; this integration is stricter and refuses any model change while a task is nonterminal or unknown. See [T3 outside agents](https://t3.codes/docs/outside-agents) and [T3 portable handoffs](https://t3.codes/docs/portable-handoffs). These docs can describe newer servers, so the 0.1.16 captured schemas and prior Phase 2 probe remain the runtime contract.

T3's own provider switch carries a budgeted, selected user/assistant history for a new provider session. T3 documents that reasoning traces, raw tool-call state and attachments are not transferred. OpenMausBot's handoff adds a private, redacted JSON and Markdown record of the available message transcript, task metadata, research purpose, model, run, branch/worktree and next work. It also reads T3 0.1.16 `view: "activity"`, whose response contains `type`, `status`, `title` and flattened `text`. Because this view includes internal reasoning, OpenMausBot copies only a fixed allowlist of command execution, file change, file search, web search, checkpoint and error items. It masks common secret patterns, keeps only the command line (not command output), omits file diff contents, excludes arbitrary dynamic tool I/O and caps the activity excerpt. Commit, hypotheses and decisions remain unavailable unless separately exposed as structured source data.

## Provider and model policy

`ResearchConnector.capabilities()` validates the response shape and marks provider availability separately from model-list completeness. `canRunChildTask: true` with no returned models can still be an available provider if T3 reports omitted models; it is not treated as a complete catalog. Constraints or an explicit `canRunChildTask: false` make it unavailable. Missing/ambiguous fields remain unknown. The UI displays all three states.

The owner-only Bot binding stores:

- optional research purpose;
- optional default `modelSelection`;
- exact allowed selections, including model options;
- a priority order;
- whether the Bot may request an allowed switch;
- whether pre-launch capability failures may select an approved fallback (off by default);
- explicit supported switch conditions: rate-limited, quota-exhausted, model-unavailable, authentication.

The existing settings schema remains readable because Phase 3 fields are optional. The Bot tool cannot edit the binding, allowed list, priority, switching policy, runtime mode, OAuth grant or T3 URL. Its `switch_task_model` action can only request a selection byte-for-byte equivalent to an owner-approved candidate, and only when the owner enabled Bot-requested switching.

For a new launch, an explicit per-Bot default wins, then the first priority candidate. If no per-Bot model policy exists, the Phase 1 connection fallback still applies; otherwise T3's project default is used when the Bot has no candidate. Automatic selection is limited to a selection-time capability error that matches an owner-enabled condition and a separately confirmed, allowed candidate. T3 capability data is not a usage-balance API: an unreported balance remains unknown. Accepted or uncertain launches are never automatically restarted. Runtime failures can be classified when T3 returns explicit text/code and surfaced to the owner for a manual choice; there is no speculative retry or provider/TOS-limit bypass.

## Switching and task lineage

Both owner and Bot switch requests serialize on the bound Environment/Project and task. The service refreshes T3 before acting. `running`, `accepted`, `waiting-input`, `unknown`, an unresolved queued message, or a changed binding blocks a switch.

- **Same Thread:** after a terminal state, owner or permitted Bot requests call `t3_thread_configure` only when T3's confirmed current provider matches the target provider. This permits a model change within that provider, creates no new Thread and changes the selection for a later turn. An unknown or different current provider is refused.
- **Portable handoff:** required for a different or unconfirmed provider. After a terminal source task and with no competing active/unknown task in the shared Project workspace, OpenMausBot reads the source Thread's user-visible message and activity views. It creates JSON and Markdown packages in owner-private storage, including only allowlisted and redacted activity, then launches one new task in the same pinned Environment and Project using the selected model. The source Thread stays intact. The task ledger stores `handoffFromTaskId`, `handoffToTaskIds` and `handoffId` for lineage.
- **Uncertain result:** configure/launch transport uncertainty is not followed by a second request under a new id. The existing unknown-state reconciliation and owner controls remain authoritative.

The handoff store lives in a `research-t3-handoffs` folder beside OpenMausBot's private Research T3 settings and ledger, with mode 0700 for the directory and 0600 for JSON/Markdown files. Reads require an active matching Bot, Environment and Project binding. Handoff input is size-bounded and masks PEM private keys, bearer/JWT tokens, common API-key prefixes and named secret/password/token assignments. Handoff is a convenience snapshot; the original T3 Thread remains the source record.

## Failure categories

Rate limit, quota/usage limit, provider/model unavailable and authentication errors are classified only when the T3 capability or error text provides a positive signal. Unknown text stays `unknown`; OpenMausBot does not estimate balances. A failed task is surfaced with its category and the settings UI offers the owner's approved candidates for a manual switch. Any post-acceptance failure requires human review before handoff because work may have partially completed.

## Owner API and Bot tool additions

- `GET /api/research-t3/capabilities?search=&refresh=1` returns the cached or refreshed capability snapshot for the pinned Environment ID.
- `PUT /api/bots/:botId/research-binding` may save `purpose` and a strict `modelPolicy`; explicit `null` clears either setting.
- `POST /api/research-t3/tasks/:taskId/switch` accepts an owner-selected allowed `modelSelection` and `strategy` (`same-thread` or `handoff`).
- `GET /api/research-t3/tasks/:taskId/handoff` returns the redacted JSON and Markdown package only while the task remains within the current active binding.
- The Bot-facing `research_t3` tool adds `switch_task_model`, still subject to the existing person-started, individual-conversation, Bot-specific gates.

All management routes retain admin/owner authorization, `no-store`, fixed URL/Environment/Project derivation, and no OAuth-token response. No Phase 3 route provides a model-selected endpoint or unbound Project/Thread target.

## Notification ordering

When a T3 read observes a terminal status, the task status and latest visible result excerpt are committed in the same atomic ledger update. The normal notification path then reads that stored excerpt. A reader that observes `completed` therefore cannot race ahead of the result used for the completion message. Notification keys and marker-based at-most-once delivery are unchanged.

## Excluded scope

Phase 3 does not implement event subscription, SSH/Colab/cloud compute adapters, experiment jobs, GPU telemetry, budget tracking, automated credential renewal, approval/permission relay, or an automatic rerun of accepted/unknown work. T3 0.1.16 has no verified approval API; owner action remains in the T3 UI.
