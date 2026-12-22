# Research T3 Phase 4 validation

Validation date: 2026-12-22
Branch: `feat/research-t3-phase4`

## Scope and safety

All compute-provider validation used injected HTTP/SSH fakes and isolated OMB fixtures. No SSH host, Vast.ai account, RunPod account, Colab runtime, development T3 instance, GPU instance or live model was contacted. The protocol behavior below is an implementation/fixture check, not a live-provider acceptance claim.

## Adapter and safety checks

- SSH, Vast.ai and RunPod declare only the operations implemented by their adapter. Colab declares no automated operations and rejects each attempted operation.
- Owner scope, current Research T3 binding, resource allowlist, executable allowlist, per-job and rolling-period estimate, TTL, concurrent job/instance limits and explicit paid-provisioning confirmation are checked before provider calls.
- Durable `clientRequestId` and pre-call operation records prevent automatic resubmission. Ambiguous job or instance requests remain `unknown` after restart and block a new request until owner reconciliation.
- A new fixture verifies that Vast absence is checked through the instance-specific `GET /api/v0/instances/{id}/` endpoint. A paginated/list response omission is never used as proof that billing stopped. Only a provider 404 for that exact resource maps to `resource-absent`; auth, transport and other errors remain errors/unknown.
- `cancel_job`, `terminate_instance`, provider resource-absence verification and OMB `untrack` remain separate. RunPod fixture verifies Pod absence separately after DELETE. Volume or account-level invoice settlement remains unknown.
- OOM and NaN/Inf markers, progress and bounded metric history are parsed from fixture logs. Missing metrics remain `null`. Notifications are deduplicated and sent only to the bound Bot's individual main conversation in the fixture.
- Provider keys and SSH paths are omitted from owner list responses; private files require owner-only permissions. Fixture assertions cover secret non-exposure.

## Checks run

| Check | Result |
| --- | --- |
| Focused Vitest regression set (Research T3 Phase 1–4, Research T3 routes/UI, Direct Codex, NativeConnect, MCP access, room/ALL access, catalog wire, Companion pairing) | 18 files passed, 335 tests passed |
| TypeScript project/server/phone-protocol typecheck | Passed |
| Oxlint | Passed |
| i18n catalog check | Passed (19 locales) |
| Layer import boundary check | Passed |
| Server bundle (`pnpm build:server`) | Passed |
| Personal UI bundle (`VITE_OMB_PERSONAL=1`, isolated `/tmp` output) | Passed, with existing CSS pseudo-element, circular chunk and large-chunk warnings |

The full repository test suite was not run.

## UI verification

The Research T3 settings were rendered in the isolated Personal fixture at a 420px viewport. The dialog was 372px wide with 24px side margins; the page `scrollWidth` matched its 420px `clientWidth`, so there was no horizontal overflow. The visual fixture had no active Research T3 binding, so it showed the disconnected/non-bound settings state and did not render the compute controls. The bound compute panel, resource selection, policy save, hidden state for an unbound Bot and owner API error state were covered by the Research T3 DOM test at a 420px host width. The UI does not accept credentials or SSH paths; resource/credential registration remains owner API-only.

## Provider protocol references and limits

- Vast's official CLI/API reference documents the instance-specific `GET /api/v0/instances/<id>/` endpoint and its 404 for an absent instance: [Vast.ai CLI/API reference](https://github.com/vast-ai/vast-cli/blob/master/vastai/SKILL.md). No live Vast calls were made.
- RunPod's official Pod API documents REST v2 Pod create/terminate and that stopped Pods may still incur volume storage charges: [RunPod Pod management](https://docs.runpod.io/pods/manage-pods). The adapter's Pod `exec` contract was only exercised with a fake. A production RunPod key needs the least permissions that cover the requested Pod operations, and live account permissions were not checked.
- Colab remains manual-only; no notebook UI, runtime, authentication or remote-control operation was attempted: [Google Colab FAQ](https://research.google.com/colaboratory/faq.html?hl=en).

No provider credential, quote or real settled cost was checked. Estimates are not invoices. Provider API schemas and permissions must be rechecked before a separately approved deployment. GPU/VRAM/temp/power metrics, artifact collection and checkpoint download are unsupported unless a future adapter implements them; the current monitor only stores supplied adapter values and explicitly marked job log metrics. The monitor is an in-process bounded poller, not an independently installed launchd service. Resource registration and credential editing have no Phase 4 UI. SSH resource registration is not OS-level isolation: a remote workload runs with the registered OS account's permissions.
