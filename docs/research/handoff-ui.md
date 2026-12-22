# Research T3 Phase 4 — settings UI handoff

Current implementation on `feat/research-t3-phase4`, based on `feat/research-t3-phase3`. This retains the Phase 1–3 settings surface and adds the minimal compute policy/resource-state panel. See [`phase4-spec.md`](phase4-spec.md) for API and safety contracts.

## Location and access gates

`src/components/bot-settings/ResearchT3Section.tsx` is registered in the existing Bot settings surface. It renders only in a Personal build and for the owner/admin (`useOwnerOrAdmin() === true`). The backend's `admin` scope remains authoritative. The UI never receives an OAuth token.

## Owner controls

**Connection panel:** server address; OAuth access ceiling (`read-only`, `approval-required`, `auto-accept-edits`, `auto`, `full-access`); optional fallback model; connection identity/version; granted OAuth level and expiry; connect, re-check and disconnect. Changing OAuth ceiling requires reconnect. Unknown launch blockers cannot be acknowledged away from connect/disconnect; the owner must reconcile or release tracking in task management first.

**Bot binding panel:** choose a T3 Project and set the per-Bot runtime mode (`approval-required`, `auto-accept-edits`, `auto`, `full-access`). The control is owner-only, defaults to `approval-required`, and sends the selected supported enum to `PUT /api/bots/:botId/research-binding`. The server clamps launch mode to the least permissive of the Bot setting, saved OAuth ceiling and issued grant; T3/harness limits remain in force.

**Task panel:** reads `GET /api/bots/:botId/research-tasks`. It shows the latest task summaries and latest connection sync state/time. `unknown` and `pending-launch` tasks offer:

- **Check T3:** POST `.../:taskId/reconcile`; read-only lookup, no launch call.
- **Retry with same request ID:** owner confirmation then POST `.../:taskId/retry`; it is shown only when a retry payload and supported original mode remain. Backend still checks binding, OAuth epoch, grants and exact-title reconciliation. Every failure stays `unknown`.
- **Release OpenMausBot tracking:** owner confirmation then POST `.../:taskId/release-tracking`; clears the stored retry payload, leaves status `unknown`, and explicitly says T3 is not stopped.

Task controls do not offer an unqualified stop/release shortcut. T3 interruption is a separate operation and never runs as a side effect of tracking release.

**Compute policy panel:** it is shown only when this Bot has an enabled Research T3 binding in the connected Environment. The owner sees sanitized registered resource names/provider/state and whether credentials are configured; no API key or SSH filesystem path is returned. The owner selects allowed resources and sets Bot job-submission permission, explicit paid-provisioning policy, optional budget-based cancellation, budget period, per-job ceiling, TTL, concurrency/instance limits and stall-warning threshold. Profile and credential registration, single-instance charge confirmation, termination, billing verification and untracking are owner API operations rather than Bot controls in this panel. The Bot cannot create an instance or change these settings.

Follow-up operations are listed beneath their task with their status and bounded error, if any. An `unknown` or `pending-send` operation offers:

- **Check message in T3:** read-only inspection of the exact existing Thread.
- **Retry same message ID:** owner confirmation; available only when the same OAuth epoch and complete T3 history check permit it.
- **Release follow-up tracking:** clears the OMB-retained message only; the UI says T3 may still have received it.

No access-level or model-policy control is offered to the model. The saved Bot runtime mode, model default, allowed candidate list, priority, Bot-switch permission and automatic-selection conditions are owner-managed. Automatic selection is off by default. Provider capabilities are read from the pinned Research T3, with unavailable/unknown providers and omitted model counts shown distinctly. Selecting a model includes only the options T3 advertises for that model.

For a terminal task with a T3 Thread and at least one approved candidate, the task card offers `same-thread` configuration or a new-Thread handoff. A provider change defaults to a handoff when the task's recorded provider differs from the selected candidate. The owner confirms a handoff; its source Thread remains untouched. The saved Markdown is shown in an expandable, wrapped panel; JSON remains available from the owner API. Running, waiting, unknown or unreconciled tasks do not show an actionable switch control. A confirmed failure category can preselect an approved fallback for the owner's review; it does not start the fallback on its own.

Task cards retain provider/model, failure category and source/target handoff references. Connection or capability errors appear inline. At narrow widths the provider/model controls stack vertically; actions wrap. T3 0.1.16 has no dedicated resume API; the UI does not add one.

## Main-conversation notifications

The backend adds running, waiting-input, completed, failed/stopped, stalled and connection-edge notices to that Bot's existing main conversation. The notice contains the OMB task id and T3 Thread reference; completion may include a labeled verbatim excerpt. The delivery uses the normal Store/Companion conversation path and does not promise an OS push to a closed phone app. These messages are never added to a room or another Bot's conversation.

## Error and data behavior

Owner routes are no-store and return bounded, secret-free summaries. The UI renders named fields only. A stale binding reloads; project-taking/removal refreshes the project list; expired credentials require reconnect; environment mismatch uses a separate confirmation. Connection loss and malformed settings appear as errors. A task stays `unknown` if T3 cannot be checked.

Strings are in `src/locales/en.json` with the safety, sync and operation labels translated in `src/locales/ja.json`; untranslated packs use the existing English fallback. `pnpm i18n:check` validates source hashes and placeholders.

## UI test coverage

`src/components/bot-settings/ResearchT3Section.dom.test.ts` exercises Personal/owner gating, connection facts and failures, capability/model policy, project binding/unbinding, task switching/recovery, compute panel gating, policy save and API error display. Compute controls use a single-column grid and wrapped resource labels at 420px. The Phase 4 fixture result is in [phase4-validation.md](phase4-validation.md); earlier checks are in [phase1-final-validation.md](phase1-final-validation.md), [phase2-validation.md](phase2-validation.md) and [phase3-validation.md](phase3-validation.md).

## Phase 5 management view

For a Bot with a binding record, `ResearchT3Section` renders `src/components/research/ResearchManagement.tsx` above the connection settings. The Phase 4 task panel moved to `research/TaskPanel.tsx`; its labels, confirmations and `data-research-*` hooks are unchanged. A Bot with no binding keeps the empty task card and loads nothing from `research/`'s sources. See [`phase5-spec.md`](phase5-spec.md) for components, data sources, unknown fields and the four compute operations.

States handled: loading, per-source error beside the summary, empty tasks and experiments, binding off, waiting for approval, disabled or absent operations, not-collected metrics.

Task details also hold the owner follow-up composer, "Stop research run" and on-demand raw output (`research/TaskControls.tsx`).

New strings are `researchT3.manage.*` in `en.json`; other language packs use the English fallback. Tests: `src/components/research/ResearchManagement.dom.test.ts`.

## Phase 6 polish

- **IDs.** Thread, task, project and experiment IDs carry the full value in a tooltip and have a copy button (`CopyId` in `research/parts.tsx`, through `copyText`). It copies the ID only. A failed copy stays on screen with the full ID. Task IDs inside the lineage sentence and IDs in connection status messages have no button.
- **Wrapping.** `Select` takes `wrap`, used by the model and strategy dropdowns in `TaskPanel`. A touch screen gets the native `<select>`, which stays on one line and keeps its tooltip. Experiment titles wrap.
- **Last sync.** The evidence code is shown as a phrase (`researchT3.manage.basis.*`, shared with experiments), with the code in the tooltip. The connection state is still the recorded word.
- **Compute settings panel.** It reads `resources` and `policy.allowedResourceIds` without guards; a response missing either unmounts the whole section. The owner route sends both (`ownerPolicy` returns a schema-parsed policy or `null`), so test fixtures must send them too. The full-section test in `ResearchT3Section.dom.test.ts` has a complete fixture.

These were checked in an isolated fixture of `ResearchT3Section` only (desktop 1280 px and 420 px, light and dark; no
horizontal overflow, no clipped dropdown, full IDs in tooltips, copy buttons present, no canary text). The parent settings
page was not rendered, and the packaged app was not run. Details: [phase6-validation.md](phase6-validation.md).

### Phase 6 gaps (not built)

- No UI for the owner health view, backups, restore, the records index or init, file reads, or the experiment manifest.
  Their routes are in [handoff-backend.md](handoff-backend.md) and [operations.md](operations.md).
- The settings view does not read `restoredHold`, so a restored held task looks like any other task there. Release it
  through `POST /api/research-t3/tasks/:id/reconcile` until the view shows the hold.
- One single-line task title still truncates at 420 px (the list row in `TaskPanel`); its full text is in a `title`
  tooltip. The dropdowns no longer clip.
