# Research T3 Phase 4: compute resources and experiment monitor

Status: implemented on `feat/research-t3-phase4`. Phase 4 adds owner-registered compute profiles, bounded job submission, durable experiment records and a lightweight server monitor. It does not provision or contact a real SSH host, cloud provider or Colab session during tests.

## Boundaries

OpenMausBot derives the Bot, Environment and Project from the saved Research T3 binding. A compute profile must match those three values. The Bot tool cannot supply a provider URL, instance ID, credential, Environment ID, Project ID, runtime permission or arbitrary provider operation. `research_t3` remains limited to the Bot's person-started individual conversation. The separate owner API requires the existing `admin` scope. Department membership is not an access boundary.

The compute layer is a provider adapter contract with per-provider declared capabilities. An operation missing from `capabilities.operations` is rejected before a provider call.

| Provider | Implemented operations | Limits |
| --- | --- | --- |
| SSH | describe, submit, status, logs, cancel, cost | Only owner-registered host profiles are used. SSH verifies the configured `known_hosts` file, ignores user SSH config, uses batch mode and strict host checking, and starts a detached supervisor with an OMB experiment ID. Linux, Jetson-compatible Linux and Windows supervisors retain status/logs remotely after a request disconnect. There is no instance termination or billing API; cost and billing stop remain `unknown`. |
| Vast.ai | describe, create instance, submit, status, logs, cancel, cost, terminate, verify resource absence | Uses the official REST API. Create requires an owner template, policy permission, one-action charge confirmation, current offer quote at or below the configured hourly ceiling, a TTL and an estimate reservation. The returned create ID and OMB operation are persisted. Billing-stop verification uses the instance-specific `GET /api/v0/instances/{id}/` response; an incomplete/paginated list is never treated as proof of absence. Per-experiment settled cost and ancillary charges remain `unknown`. |
| RunPod | describe, create Pod, submit, status, logs, cancel, cost, terminate, verify resource absence | Uses REST v2, including the GPU catalog quote and an idempotency header on Pod create. The configured maximum hourly rate is checked against the catalog's most expensive listed secure/community option and GPU count; failure to get a quote prevents creation. Provider-side idempotency behavior is not assumed; OMB persists the operation and does not auto-retry an ambiguous create. Per-experiment settled cost and attached-volume charges remain `unknown`. Pod command execution requires the account's Terminal permission; the REST API and Pod `exec` permission must be rechecked against the current account/API version before enabling credentials. |
| Google Colab | none | Informational/manual-only. There is no implemented public control-plane adapter for starting, inspecting, cancelling or collecting a managed notebook runtime. No UI automation or authentication workaround is attempted. Colab documents variable runtime lifetime and limits on remote-control use, especially on free runtimes. |

Current API references: [Vast REST API](https://vast.ai/developers/api), [Vast.ai CLI/API reference](https://github.com/vast-ai/vast-cli/blob/master/vastai/SKILL.md), [RunPod Pods](https://docs.runpod.io/pods/manage-pods), [RunPod ExecPod API](https://pkg.go.dev/github.com/runpod/go-sdk/v2/lib/pods#Client.ExecPod), and [Google Colab FAQ](https://research.google.com/colaboratory/faq.html?hl=en). Provider behavior can change; re-check endpoint schemas before enabling real credentials.

Artifact collection and checkpoint download are deliberately not advertised. GPU utilization, VRAM, temperature, power, CPU, RAM and disk values are `null` unless a supported adapter or a job's `OMB_METRIC` log line supplies a finite value. `OMB_PROGRESS <text>` is the progress heartbeat. The monitor does not infer missing numbers.

## Durable data and state

`ComputeStore` stores owner-private `research-compute.json`, `research-compute-secrets.json` and `research-experiments.json` alongside Research T3 state. Directories are 0700; files are atomic 0600 writes and loads reject symlinks, hard links, wrong ownership and permissive mode. SSH identity/known-host files must be owner-owned regular non-symlinks; private keys must be 0600 or stricter. Provider keys are set only through owner API and never included in resource responses, tool output or logs. Provider responses and command log excerpts are redacted before they can reach a Bot conversation.

Each experiment stores the Bot/Environment/Project/resource IDs, the binding revision captured at submission, provider, stable `clientRequestId`, OMB experiment ID, remote job ID, status, timestamps, TTL, connection state, evidence, current metrics, a capped 1,000-sample metric history, checkpoint state/references, progress timestamp, estimate/actual/unknown cost fields, notification keys and termination/billing state. A checkpoint is marked `unknown` unless an adapter can actually retrieve it; all adapters currently report checkpoint retrieval as unsupported. Provider and OpenMausBot status are distinct from `connectionState` and `syncEvidence`.

Submission writes the experiment record before the external request. Identical scoped request IDs return the original record; the same ID with a different request digest is rejected. A timeout leaves the experiment `unknown`, and no new ID is automatically used to retry it. Active or unknown jobs occupy the resource and count toward the project limits even after OpenMausBot tracking is released. A paid instance request also gets a durable pre-call operation record; unresolved `submitting` records load as `unknown` after restart and block new provisioning until owner reconciliation.

Budget enforcement happens before external submit/create. The server checks binding scope, resource allowlist, per-job ceiling, rolling-period budget, TTL, concurrency and instance count. New paid instance provisioning requires both an owner policy that enables it and explicit `confirmCharges: true` on that single owner request. A Bot can submit a job to an already provisioned/registered resource only when the owner enables `allowBotSubmit` and allowlists it. Bot tools cannot provision cloud instances.

Cost fields keep estimates, provider-reported actuals and unknown separate. SSH has no cost source here. Vast/RunPod return `unknown` actual cost because this adapter does not confirm settled per-experiment charges. The estimate reserves a provider rate plus an owner-configured ancillary reserve; it is not a bill. Cost-settlement delay, storage, bandwidth and other add-ons may remain outside it.

The following actions are distinct and require their own state:

1. `cancel_job` requests that the supervisor stop a process. The job remains `unknown` until a later status read confirms the result.
2. `terminate_instance` asks a cloud provider to delete the instance/Pod. It does not confirm that deletion succeeded and is not job cancellation.
3. Billing-stop verification queries the provider for resource absence. It records `resource-absent` only when the adapter observes absence; this is not an account settlement or detached-volume guarantee.
4. `untrack` removes the experiment from Bot lists and suppresses future notifications. It makes no provider call and does not stop compute or billing.

Provider-resource absence is not the same as invoice settlement. Vast stopped instances may still incur storage charges; RunPod Pods may leave separately billed volumes. Even after a provider's instance-specific lookup reports absence, this adapter does not claim that the account has no outstanding or ancillary charges. The owner API returns the verification evidence and the UI/ledger keeps billing unknown where the provider response cannot prove absence.

## Monitor

The existing host scheduler wakes every 15 seconds. `ComputeService.reconcileTracked()` considers up to eight experiments in a pass and only performs due reads; ordinary state checks are at least 60 seconds apart. It never launches jobs. Existing experiment IDs are queried after OpenMausBot restart or provider reachability loss. A missing resource, stale/changed binding, provider error or expired credentials does not fall back to development T3 or another compute profile.

The monitor stores status evidence and bounded metrics, recognizes OOM and NaN/Inf log text, emits a one-time stalled event after the configured no-progress interval and can request cancellation at the budget limit only if the owner enabled that policy. Other notices cover completed/failed jobs and provider reachability/authentication errors. Event delivery reuses the Phase 2 main-conversation path, keyed marker dedupe, and current Bot/Binding/Project checks. No LLM is started. No automatic restart, instance creation, credential renewal or permission elevation is permitted.

## Owner API

All routes below require owner/admin authorization and `Cache-Control: no-store`:

| Route | Purpose |
| --- | --- |
| `GET /api/research-compute/capabilities` | Adapter operation declarations. |
| `GET /api/research-compute/resources?botId=` / `PUT /api/research-compute/resources` | List sanitized profiles or register/update an owner profile and optional provider credential. Credentials are accepted only by PUT and omitted from responses. |
| `DELETE /api/research-compute/resources/:resourceId` | Remove an inactive profile; active/unknown jobs and uncertain provisioning block removal. |
| `GET /api/bots/:botId/research-compute-policy` / `PUT ...` | Read or set the bound Bot policy, allowlist, limits and explicit owner automation switches. |
| `POST /api/research-compute/resources/:id/create-instance` | Provision a configured Vast/RunPod profile after owner policy, quote and one-request confirmation checks. |
| `GET /api/research-compute/provisions?botId=` / `POST /api/research-compute/provisions/:id/reconcile` | Inspect and explicitly resolve unknown provisioning as provider-absent or adopt a provider-confirmed resource ID. This endpoint does not retry create. |
| `GET /api/research-compute/experiments?botId=` | Read sanitized experiment status. |
| `POST /api/research-compute/experiments/:id/cancel` | Request job cancellation. |
| `POST /api/research-compute/experiments/:id/terminate-instance` | Confirm and request provider instance deletion. |
| `POST /api/research-compute/experiments/:id/verify-billing-stopped` | Query provider resource absence. |
| `POST /api/research-compute/experiments/:id/untrack` | Release OpenMausBot tracking only. |

The Bot-facing `research_t3` tool adds `list_compute_resources`, `list_experiments`, `submit_experiment`, `get_experiment_status`, `read_experiment_logs`, `get_experiment_cost` and `cancel_experiment`. It does not expose instance creation, termination, billing verification or policy changes.

## UI and runtime limits

The minimal panel is inside the existing Bot Research T3 settings and appears only for an enabled binding and connected research Environment. It displays the registered profiles and credential-presence status, and lets the owner select allowed resources and edit submit/provision/cancellation policy, budget, TTL, concurrency, instance cap and stall threshold. Profile/credential registration and explicit instance purchase remain owner API actions; no key or SSH path is shown in the panel. This is not a Phase 5 experiment dashboard.

Resource profiles restrict which registered targets may be used, and the executable list restricts the command entry point. They do **not** provide OS isolation. An allowed interpreter can still execute code with the permissions of the remote account/container. Do not register a sensitive SSH host until its OS account, SSH key, host firewall and workload sandbox are appropriately constrained. GPU/VRAM hardware monitoring and automatic artifact/checkpoint collection remain unsupported in this phase.

## Phase 5 and Phase 6 handoff

Phase 5 may build task/experiment lists, cost/status surfaces and charts from the sanitized owner APIs and the existing companion conversation sync. It must keep unknown values explicit and preserve the cancellation/termination/billing/untrack separation. Phase 6 can add persistent research folders, export/checkpoint storage, durable monitor service installation and OS-level remote execution isolation. Neither may move credentials into model context or turn profile selection into a security boundary.
