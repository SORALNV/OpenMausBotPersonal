# Research T3 Phase 5: research management UI

Status: `feat/research-t3-phase5-ui`, merged into `feat/research-t3-phase5`. It is a view over the owner routes, inside the existing Bot Research T3 settings. The UI adds no server route itself.

## Where it appears

Personal build, owner or admin, and a Bot that has a Research T3 binding record (on or off). A Bot with no binding renders none of it and requests none of its data; its Research T3 settings look as before. T3 threads are not turned into OpenMausBot conversations.

## Components (`src/components/research/`)

| File | Role |
| --- | --- |
| `ResearchManagement.tsx` | Status summary; loads each source separately so one failure leaves the others |
| `TaskPanel.tsx` | Task list, lineage, approval guidance, detail, handoff, follow-ups, model switch, reconcile/retry/release |
| `ExperimentPanel.tsx` | Experiment list, detail, anomaly flags, per-job operations |
| `TaskControls.tsx` | Follow-up composer, research run stop, raw output |
| `ComputeActions.tsx` | The four compute operations, each with its own confirmation |
| `CostPanel.tsx` | Limit, estimated, measured, unknown, reservations; instances that have no job |
| `MetricsPanel.tsx` | Charts of recorded values; not-collected list; artifacts and checkpoints |
| `model.ts`, `parts.tsx` | Wire types, field allow-list projection, derivations, shared rows |

## Data sources

| Panel | Source |
| --- | --- |
| Summary | `GET /api/research-t3`, `GET /api/bots/:botId/research-binding`, `GET /api/research-t3/projects` |
| Tasks | `GET /api/bots/:botId/research-tasks`; `GET .../tasks/:taskId/handoff` and `GET .../tasks/:taskId/read?after=` on request |
| Experiments, metrics | `GET /api/research-compute/experiments?botId=`, `GET /api/research-compute/capabilities` |
| Cost | `GET /api/bots/:botId/research-compute-policy`, `GET /api/research-compute/provisions?botId=`, the experiments above |

The only server change: `listOwnerTasks` now returns `threadId` for tasks that have a T3 thread, so the view can name the thread and show handoff lineage as old thread → new thread.

`GET /api/research-compute/resources` is not used (it describes targets). Responses are reduced to named fields before they are kept (`keepTask`, `keepExperiment`, `keepBudget`, `keepProvision`). Records of another Bot are dropped; records of another project are not shown, and the summary says how many there are and how many may still be active.

## Task and experiment states

Tasks: `pending-launch`/`accepted` → Waiting; `running`; `waiting-input` → Waiting for approval (T3 does not say whether it is an approval or a question); `completed`; `failed`; `stopped`; `unknown`. There is no approve control. Connection state, sync time and evidence are shown as recorded.

## Actions

Tasks, unchanged from Phase 3: reconcile, same-ID retry, release OpenMausBot tracking, follow-up operations, model switch, handoff. Same-thread is disabled whenever the provider differs or is unknown, and the server enforces the same rule.

Compute, never merged:

| Label | Route | Meaning |
| --- | --- | --- |
| Stop compute job | `POST .../experiments/:id/cancel` | Ends the job process; the instance may keep billing |
| Terminate cloud instance | `POST .../experiments/:id/terminate-instance` or `.../resources/:id/terminate` | Asks the provider to delete the instance |
| Check billing stopped | `POST .../experiments/:id/verify-billing-stopped` or `.../resources/:id/verify-billing-stopped` | Provider absence check, not a settled bill |
| Remove from tracking | `POST .../experiments/:id/untrack` | OpenMausBot ledger only |

A button appears only when the provider adapter declares the operation. Instance-level buttons appear for a registered instance with no job in this project.

## Owner task controls

In a task's detail, against `/api/research-t3/tasks/:id/`:

- `POST message` `{message}` (1–4000 characters): offered only for a confirmed, tracked thread that is not waiting for approval. The text is cleared only when the answer is neither unconfirmed nor a repeat of an earlier send.
- `POST stop` `{}`: "Stop research run", for accepted, running and waiting tasks, after a confirmation saying compute jobs are not stopped. It is not "Stop compute job".
- `GET read?after=`: "Raw research server output", loaded on demand, paged by `nextPosition`, rendered as text with truncated items marked, in its own section apart from the saved handoff. Item text is not redacted by the UI.

These routes are built by the server half of this phase; the UI is tested against their contract with fakes.

## Unknown values and why

| Value | Why |
| --- | --- |
| Measured cost | Set only from an adapter's settled cost; no current adapter reports one, so it reads Not recorded |
| GPU, VRAM, temperature, power, CPU, RAM, disk | Null unless an adapter or an `OMB_METRIC` log line supplies a number |
| Artifacts | No field exists; nothing is collected |
| Checkpoints | No adapter can retrieve them |
| AI summary | No owner route returns one |
| Accepted time | The ledger records creation and last update only |
| OOM versus NaN/Inf | The monitor records one sentence for both |

Charts plot `metricHistory` values only, one point per recorded check. No cost chart: there is no recorded cost series.

## Not implemented

- Approval or question answering, artifact and checkpoint download, resource registration, instance purchase, provision reconciliation.
- Polling: the view loads on open, after an action and on Refresh.

## iPhone Companion boundary

Phase 5 adds no Companion route, phone-protocol type or native screen.

- Companion device tokens cannot reach `/api/research-t3*`, `/api/research-compute*` or `/api/bots/:id/research-*`. The Companion's default-deny allowlist (`companion/src/routes.ts`) does that job. The research handlers also refuse any request that arrives through a paired device (`fromPairedDevice` in `server/routes/research-t3.ts`), so a wider allowlist entry cannot expose them by accident.
- A device that separately holds an admin server session (`omb_sess_`) is an owner web client, and the allowlist does not apply to it (`companion/src/session-route.ts`). That is outside this boundary and is a residual risk.
- The phone sees what the Bot conversation already contains: research notices, including bounded T3 result and job-log excerpts, and `research_t3` tool rows. It can ask the Bot in chat. T3 threads are not turned into OpenMausBot conversations.
- A phone can delete a bound Bot through the existing Bot route, which triggers research cleanup. That is existing behaviour, not changed here.
- The native iPhone source is not in this repository: `ios/` and `android/` were removed in `0d6708c56a`. Any native research view needs this repository's allowlist and protocol changes and an update in the native client, which lives elsewhere and is unverified.

