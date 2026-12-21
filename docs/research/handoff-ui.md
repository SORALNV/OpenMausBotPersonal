# Research T3 Phase 1 — settings UI handoff

Current implementation on `feat/research-t3-phase1`. This updates prior UI notes that treated one access field as both an OAuth grant and a Bot runtime mode.

## Location and access gates

`src/components/bot-settings/ResearchT3Section.tsx` is registered in the existing Bot settings surface. It renders only in a Personal build and for the owner/admin (`useOwnerOrAdmin() === true`). The backend's `admin` scope remains authoritative. The UI never receives an OAuth token.

## Owner controls

**Connection panel:** server address; OAuth access ceiling (`read-only`, `approval-required`, `auto-accept-edits`, `auto`, `full-access`); optional fallback model; connection identity/version; granted OAuth level and expiry; connect, re-check and disconnect. Changing OAuth ceiling requires reconnect. Unknown launch blockers cannot be acknowledged away from connect/disconnect; the owner must reconcile or release tracking in task management first.

**Bot binding panel:** choose a T3 Project and set the per-Bot runtime mode (`approval-required`, `auto-accept-edits`, `auto`, `full-access`). The control is owner-only, defaults to `approval-required`, and sends the selected supported enum to `PUT /api/bots/:botId/research-binding`. The server clamps launch mode to the least permissive of the Bot setting, saved OAuth ceiling and issued grant; T3/harness limits remain in force.

**Task panel:** reads `GET /api/bots/:botId/research-tasks`. It shows the latest task summaries. `unknown` and `pending-launch` tasks offer:

- **Check T3:** POST `.../:taskId/reconcile`; read-only lookup, no launch call.
- **Retry with same request ID:** owner confirmation then POST `.../:taskId/retry`; it is shown only when a retry payload and supported original mode remain. Backend still checks binding, OAuth epoch, grants and exact-title reconciliation. Every failure stays `unknown`.
- **Release OpenMausBot tracking:** owner confirmation then POST `.../:taskId/release-tracking`; clears the stored retry payload, leaves status `unknown`, and explicitly says T3 is not stopped.

Task controls do not offer an unqualified stop/release shortcut. T3 interruption is a separate operation and never runs as a side effect of tracking release.

## Error and data behavior

Owner routes are no-store and return bounded, secret-free summaries. The UI renders named fields only. A stale binding reloads; project-taking/removal refreshes the project list; expired credentials require reconnect; environment mismatch uses a separate confirmation. Connection loss and malformed settings appear as errors. A task stays `unknown` if T3 cannot be checked.

Strings are in `src/locales/en.json` with the new safety and permission labels translated in `src/locales/ja.json`; untranslated packs use the existing English fallback. `pnpm i18n:check` validates source hashes and placeholders.

## UI test coverage

`src/components/bot-settings/ResearchT3Section.dom.test.ts` exercises Personal/owner gating, connection facts and failures, OAuth setting saves, project binding/unbinding, per-Bot runtime mode change, owner task loading, reconcile/retry/release route calls, and the rule that unknown tasks cannot be bypassed by reconnecting. An isolated live browser fixture using the Personal `dist` assets and verification server was also checked at desktop and 420 px widths, including connect failure/recovery and unknown-task reconciliation. The signed Personal package was built and inspected without launching or installing it. See the [final validation report](phase1-final-validation.md); the packaged settings window itself was not launched.
