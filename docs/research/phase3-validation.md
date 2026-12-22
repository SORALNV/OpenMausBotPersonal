# Research T3 Phase 3 — validation record

Validation date: 2026-12-21 (JST)

Branch: `feat/research-t3-phase3`, based on Phase 2 HEAD `e8b7551399e019b4cfeb62728b4e2bd09345428f`. No commit, push, merge, deployment, launchd registration or production app replacement was performed. No model was called in Phase 3.

## T3 0.1.16 protocol findings

An isolated Research T3 0.1.16 instance on a temporary base directory and port 3774 was queried through its official MCP surface. The check listed tools and inspected provider capabilities; it did not create a Project or Thread and did not call an execution tool.

| Tool | Observed input contract | Phase 3 behavior |
| --- | --- | --- |
| `orchestrator_capabilities` | Optional `environmentId` and `search` strings. The response includes provider instances, availability, constraints, model rows/options and an omitted-model count. | Queried only for the pinned Environment. Cached for 60 seconds per Environment ID and search string. Incomplete model lists remain explicitly incomplete. |
| `t3_thread_configure` | Required `threadId` and `modelSelection`; optional `environmentId`. Selection requires `instanceId` and `model`, with optional `options` object. | Used only after a fresh read confirms the exact bound Project/Thread is terminal and has no unresolved operation. Thread execution is not re-run by this call. |
| `t3_thread_transfer` | Required `action` enum `fork`, `merge_back`, or `status`; optional Thread/target/source-point/title fields. | Schema recorded, but no transfer action was invoked and its behavior is not claimed as verified. OpenMausBot uses its own persisted handoff package plus the established bound-Project launch operation. |

The T3 CLI 0.1.16 help describes configure as applying to a later turn, with an already active run retaining its selected model and refusing a provider change while active. OpenMausBot applies a stricter gate and refuses running, waiting-input, accepted, unknown, or unresolved-operation tasks. The official [outside-agents guide](https://t3.codes/docs/outside-agents), [portable handoff guide](https://t3.codes/docs/portable-handoffs), and [CLI reference](https://t3.codes/docs/cli) may include newer behavior; the captured 0.1.16 input schemas at [`t3-0.1.16-tool-schemas.json`](../../server/research-t3/testing/t3-0.1.16-tool-schemas.json) and the isolated 0.1.16 probe are the contract used here.

The exact v0.1.16 service source was also checked for `t3_thread_read` activity mapping. A live activity read was not performed: the isolated protocol check intentionally created no Project/Thread and made no model call. The source confirms `activity` is a timeline view that exposes flattened `type`/`title`/`text`; the fixture tests cover our allowlist and redaction. Runtime-specific activity item coverage still needs a no-model live Thread fixture in a later approved verification.

### Provider/model inventory

The authenticated, read-only inventory from the preceding Phase 2 isolated Research T3 session is the latest verified inventory with usable provider credentials:

| Instance | Result | Model IDs returned | Omitted |
| --- | --- | --- | ---: |
| `codex` | Enabled; no constraints; child-task capable | `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna` | 1 |
| `claudeAgent` | Enabled; no constraints; child-task capable | `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`, `claude-haiku-5-5` | 10 |
| `cursor`, `opencode`, `antigravity`, `fx`, `kiro`, `muse`, `pi` | Disabled/unavailable | None returned as usable | — |

A separate fresh-home protocol fixture used for Phase 3 had no OAuth credentials. Its Codex capability row therefore had no usable model entries; Claude returned model metadata while authentication was unavailable; the other disabled instances remained unavailable. That unauthenticated listing does not override the earlier authenticated inventory and no current entitlement or balance is inferred. T3 does not expose a reliable account-balance figure through this capability response; balance/remaining quota is `unknown` unless an explicit error positively identifies a quota condition.

The `modelSelection` contract is `{ instanceId: string, model: string, options?: object }`. OpenMausBot accepts only string/boolean option values that T3 advertises for the selected model, and validates the exact full selection on save and again before use. A missing model in a non-complete response is not treated as a complete negative catalog result; search is required before rejecting an omitted model as absent.

## Implemented scope

- Capability snapshots, explicit available/unavailable/unknown provider state, omitted-model counts, search and bounded cache.
- Per-Bot owner-controlled default selection, exact allowed candidate/options, priority, Bot-switch permission, and opt-in automatic pre-launch selection conditions. Automatic switching is off by default. The Bot cannot edit policy, change permission mode or request a candidate outside the saved allow-list.
- Manual same-provider configuration on the existing Thread after terminal-state, confirmed-provider and binding checks; provider changes require a separate new Thread handoff with JSON/Markdown context and source/target task lineage. Server and UI refuse a same-Thread provider change. Original T3 history is retained.
- Handoff reads the T3 0.1.16 `activity` view as well as user-visible messages. The pinned [0.1.16 MCP service source](https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/server/src/mcp/OrchestratorMcpService.ts) flattens command executions to command/output text, file changes to path/count/diff text, and errors to message text; the activity view also includes reasoning. OpenMausBot uses a fixed allowlist (`command_execution`, `file_change`, `file_search`, `web_search`, `checkpoint`, `error`), never copies reasoning or arbitrary dynamic-tool I/O, keeps only command lines (not output), strips file diff contents, masks common token/password/key forms, and caps included activity. Handoff JSON/Markdown includes available commands/actions, error text and artifact path/checkpoint references. Git commit, hypotheses and decisions remain unavailable unless separately exposed as structured source data.
- Completion result excerpt is stored atomically with terminal state so the notification path cannot observe completion before its source text is available.
- Handoff storage is owner-only (0700 directory / 0600 files). The directory check resolves a canonical parent path so macOS `/var` aliases do not falsely fail; it repairs an existing owner-owned handoff directory to 0700 and rejects a symlink at the private final directory.

## Focused checks

The first dependent-regression run found two issues and they were fixed without relaxing safety assertions: macOS's `/var` alias caused a false rejection of the private handoff path, and the hardening test's exact T3 schema inventory did not include the three new protocol tools. The first issue is covered by mode-repair and linked-directory rejection tests; the hardening test still checks the exact tool set and invalid-call rejection.

| Check | Result |
| --- | --- |
| Research T3 Phase 1–3, API route/settings DOM, Direct Codex, NativeConnect, MCP access, room access/ALL gate, and Companion phone-protocol/relay tests (`--maxWorkers=2 --testTimeout=20000`) | 17 files, 266 tests passed |
| Final model/handoff and Research T3 settings UI suites after the provider-boundary change | 2 files, 44 tests passed |
| `pnpm typecheck` | Passed |
| `pnpm lint` | Passed |
| `pnpm i18n:check` | Passed (19 languages, 13,925 English strings) |
| `pnpm check:layers` | Passed |
| `pnpm build:server` | Passed; server bundle includes Research T3 routes/host |
| `VITE_OMB_PERSONAL=1 pnpm build` | Passed; existing CSS pseudo-element, dependency annotation, circular chunk and large chunk warnings |

No unconditional repository-wide test run was made. No real T3 model call, real provider switch, `t3_thread_transfer` action, OAuth expiry, live T3 outage or active-run switch was exercised in this phase; the relevant service/connector/UI paths were tested with fake T3 and local fixtures.

## Isolated browser UI fixture

The updated `ResearchT3Section` component was served locally with `VITE_OMB_PERSONAL=1` and local mocked Research T3 API responses. No OpenMausBot server, T3 server, OAuth token or model was contacted. At a 420 × 1000 CSS-pixel viewport, document width remained 420 px and the section width was 388 px, with no horizontal overflow. The UI displayed connection state/environment/version/access level, available and unavailable providers, model omission notices, project ownership, model policy, task switching, handoff lineage and an `unknown` task with reconcile and separate tracking-release actions.

In the browser fixture, selecting another free Project and saving changed the displayed binding; unbinding changed it to off and showed that earlier tasks are kept. A simulated capabilities 503 rendered an inline connection error with retry. These interactions used the fixture's local mock fetch implementation only. This was a component preview rather than a signed or authenticated Personal application session. The production package, Personal signing identity, runtime updater and launchd were not touched.

## Limits and Phase 4 handoff

- Provider models omitted by T3 require a search query; returned capability lists are not complete inventories. Current authenticated availability can change after credentials or T3 configuration changes and must be refreshed.
- `t3_thread_transfer` is only schema-recorded; do not call it until its 0.1.16 behavior, semantics and cross-provider context content have been verified. The current OMB portable handoff avoids relying on it.
- The portable package only contains data exposed by the current T3 message/activity views and task ledger. It does not migrate proprietary harness session files, hidden reasoning, arbitrary tool state or attachments. Handoff is a new Thread in the same Project; Git/worktree conflict management remains limited by T3's reported data.
- Automatic fallback is limited to pre-launch positive capability errors. A failure after T3 accepts a task can reflect partial work and stays a person-reviewed switch. No accepted or unknown task is automatically replayed.
- Separate Research T3 data directories and pinned Environment IDs are not OS-level isolation. The shared macOS account may share provider credentials and filesystem permissions; separate user/VM isolation remains future operational work.
- Phase 4 should add compute-resource adapters, experiment job persistence/monitoring, cost/usage adapters and budget approvals behind new server-side boundaries. Keep provider/model handoff and T3 Thread state independent from external job identity; never infer a completed or stopped GPU job from a T3 conversation status. Require idempotent job submission, explicit billing ownership and restart reconciliation before any paid provider integration.

## Follow-up isolated Codex → Claude verification attempt

Date: 2026-12-22 (JST)

The Phase 3 implementation was locally committed first at `f6975fff7764d430bd7a3f6ba66f370353f26158`. A fresh T3 0.1.16 server was then started on `127.0.0.1:3774` with a new temporary base directory and an empty temporary workspace. The server reported Environment ID `d0190047-1052-4265-aa55-f5179a75cc71`. An isolated OpenMausBot fixture completed the `approval-required` OAuth setup against that server and read its Project and provider capabilities. A temporary Project (`926060cf-91ea-47b7-877e-95efe915a19d`) was created in that isolated base directory.

The model-call gate stopped the scenario before any task or Thread was created:

| Preflight | Observed result |
| --- | --- |
| Codex | `codex` was available and child-task capable. `gpt-6-luna` was listed; T3 reported five omitted models. Advertised options were `reasoningEffort` (`low`, `medium`, `high`, `xhigh`, `max`), `serviceTier` (`default`, `priority`) and `cyberAccessProgram` (`standard`). |
| Claude | `claudeAgent` returned `claude-haiku-5-5` metadata and its options (`effort`, `ultracode`), but was unavailable: T3 reported Claude Code was not signed in and the provider was unauthenticated. |
| Scenario | Stopped before `start_task`, as required when Claude is unavailable. Actual model turns: **0**; T3 launch calls: **0**. No T3 Thread was launched by this scenario, and no Bot binding, task row, handoff package or completion notice was created. No Claude login, alternative model, or retry was attempted. |

This fresh instance's Claude authentication state differs from the earlier isolated inventory above. That older listing is not evidence that Claude is currently runnable. A provider appearing in model metadata does not establish authentication or execution availability.

The temporary T3 process was terminated, port 3774 had no remaining listener, and the entire temporary T3/OMB fixture directory (including its OAuth credential and Project) was removed. The implementation regression results recorded above remain the last code-test run; no source code changed during this follow-up, and tests were not rerun for this documentation-only record.

No client or MCP request was sent to the development T3 at port 3773. The temporary T3 was started with an explicit base directory, and its CLI and the OMB fixture used that same explicit directory and port 3774. However, a before/after metadata snapshot digest of `/Users/sora/.t3/userdata` differed (`09db78fae84f3eed700cb08782b5005ff8ae5232` before versus `22f3f638736a6b5f1a25fcda9ca3a383fa009b28` after). The development T3 remained running, and the initial snapshot stored only the aggregate digest, not per-file metadata, so this difference cannot be attributed. The test did not contact the development T3, but a strict claim that its filesystem metadata remained unchanged is unverified.

### Remaining verification

- The authorized two-turn Codex → Claude scenario remains unrun. It requires Claude Code to be authenticated for the T3 `claudeAgent` provider before a new isolated attempt. This attempt did not change that authentication state.
- Completion-notice body inclusion, same-Thread provider-switch rejection against a live Thread, real activity/history handoff sanitization, Claude continuation, Thread lineage, and notification routing remain unverified against live model-generated Threads. Their current evidence is the focused fixture coverage recorded above.
- Before repeating the live scenario, capture a per-file baseline for development T3 data if a strong filesystem non-interference claim is required; do not connect to or mutate that service. Keep the same one-Codex/one-Claude turn cap and stop before any model call unless both providers are positively available.
