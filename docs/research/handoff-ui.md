# Research T3 Phase 2 — settings UI handoff

Current implementation on `feat/research-t3-phase2`. This retains the Phase 1 settings surface and adds sync state and safe follow-up operation controls.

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

Follow-up operations are listed beneath their task with their status and bounded error, if any. An `unknown` or `pending-send` operation offers:

- **Check message in T3:** read-only inspection of the exact existing Thread.
- **Retry same message ID:** owner confirmation; available only when the same OAuth epoch and complete T3 history check permit it.
- **Release follow-up tracking:** clears the OMB-retained message only; the UI says T3 may still have received it.

No access-level control is offered to the model. The saved Bot runtime mode remains a person-managed setting. T3 0.1.16 has no dedicated resume API; the UI does not add one.

## Main-conversation notifications

The backend adds running, waiting-input, completed, failed/stopped, stalled and connection-edge notices to that Bot's existing main conversation. The notice contains the OMB task id and T3 Thread reference; completion may include a labeled verbatim excerpt. The delivery uses the normal Store/Companion conversation path and does not promise an OS push to a closed phone app. These messages are never added to a room or another Bot's conversation.

## Error and data behavior

Owner routes are no-store and return bounded, secret-free summaries. The UI renders named fields only. A stale binding reloads; project-taking/removal refreshes the project list; expired credentials require reconnect; environment mismatch uses a separate confirmation. Connection loss and malformed settings appear as errors. A task stays `unknown` if T3 cannot be checked.

Strings are in `src/locales/en.json` with the safety, sync and operation labels translated in `src/locales/ja.json`; untranslated packs use the existing English fallback. `pnpm i18n:check` validates source hashes and placeholders.

## UI test coverage

`src/components/bot-settings/ResearchT3Section.dom.test.ts` exercises Personal/owner gating, connection facts and failures, OAuth setting saves, project binding/unbinding, per-Bot runtime mode change, owner task loading, task/operation reconcile-retry-release actions, and the rule that unknown work cannot be bypassed by reconnecting. The earlier Personal browser fixture is recorded in [phase1-final-validation.md](phase1-final-validation.md); the Phase 2 display check is recorded in [phase2-validation.md](phase2-validation.md).
