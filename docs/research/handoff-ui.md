# Research T3 integration, Phase 1: settings UI handoff

Branch `feat/research-t3-ui` (from `feat/research-t3-phase1`). It consumes the routes described in `docs/research/handoff-backend.md`.
It was component-tested only (see "Verification"); it was not run in a browser, and never against a real research T3.

## Where it lives

| Path | What |
| --- | --- |
| `src/components/bot-settings/ResearchT3Section.tsx` | The only new component file: `ResearchT3Section({ bot })`, `useShowsResearchT3()` |
| `src/components/bot-settings/ResearchT3Section.dom.test.ts` | 27 component tests against a stateful fake of the owner routes |

Registration edits, each a line or a few:

* `src/state/store.tsx`: `"researchT3"` joins `BotSettingsSection`.
* `src/components/bot-settings/sections.ts`: the Advanced entry (label key `researchT3.title`, flask icon, search keywords).
* `src/components/BotSettingsDialog.tsx`: Advanced list filter (`useShowsResearchT3`) and the `researchT3` case.
* `src/components/bot-panel/page-registry.ts` and `SettingsPage.tsx`: Simple mode gets a "Research T3" row in the "uses" group beside Vault, opening a pop-up (`research-t3`); `sectionTarget("researchT3")` lands on it.
* `src/lib/last-bot-section.ts`: the remembered-section list.
* `src/locales/en.json`: the `researchT3.*` keys. `src/locales/vocabulary.test.ts`: allow-list entries (see below).

Existing tests extended: `page-registry.test.ts` (section target), `sections.test.ts` (search), `BotSettingsDialog.simple.test.ts` (the Simple row and its gate).

## Gating

The section shows only when `import.meta.env.VITE_OMB_PERSONAL === "1"` (the same flag the other Personal-only UI uses) and
`useOwnerOrAdmin() === true` (the renderer's view of the server's `admin` scope). In any other build, for a member, or while the answer
is still unknown, nothing renders and nothing is requested. The server remains the authority: every route answers 403 `owner_required`
to a non-admin, and the UI shows that as "Only the owner can change the research server settings." if it is ever reached.

## What it calls

| When | Call |
| --- | --- |
| Open | `GET /api/research-t3`, then (if `available`) `GET /api/bots/:id/research-binding` |
| Connected | `GET /api/research-t3/projects` (again after save, unbind, a refused save, a reload) |
| Save settings | `PUT /api/research-t3 {baseUrl, access, modelSelection \| null}` |
| Connect / Disconnect | `POST /api/research-t3/connect`, `/disconnect` (flags below) |
| Re-check | `POST /api/research-t3/check` |
| Save binding | `PUT /api/bots/:id/research-binding {projectId, expectedRevision}` (revision last read, 0 when none) |
| Unbind | `DELETE /api/bots/:id/research-binding` |

No call sends or reads a token. The UI renders only named fields of the snapshot, so a field the server should not send is never shown.
There is no token field, label or copy; access is described by level and expiry date only.

## States

* Loading; load failed (message plus "Try again"); store unavailable (`available:false`, shows the server's reason).
* Connection: not connected / connected, short environment id (first 8 characters, full id in the tooltip), server version, granted access
  level, access expiry date, "expires soon" and "connect again to apply" notes. Connect (Connect again when connected), Re-check, Disconnect.
  Connect is disabled while settings are unsaved or no connection is saved yet.
* Settings: address, access level (five levels), optional fallback model (provider instance plus model, both or neither; the Save button
  refuses half a model). The model is needed when a project has no default model; without it `start_task` fails.
* Confirmations (inline, not a modal), each sent back as the server names it:
  `environment_mismatch` -> "Connect anyway" sends `confirmEnvironmentChange:true`; `launch_outstanding` on connect or disconnect ->
  "Connect/Disconnect anyway" sends `acknowledgeUnknownLaunches:true`, with the count from `tasks.unknown + tasks.pendingLaunch`.
  If the server asks for both in turn, both are shown and sent together. Cancel clears.
* Binding: none / enabled / disabled with the reason (`unbound`, `bot-deleted`, `project-gone`, `environment-changed`), project title (from
  the list, else the short id), folder (`workspacePath`), state. Picker is a radio group: a project held by another bot or an archived
  one is shown and disabled (this bot's own project stays selectable). Save binding / Unbind.
* Errors by code (`ERROR_KEYS`): not connected, access expired or refused, project gone, project taken, T3 version unsupported, owner
  required, connection failed (`unreachable`, `timeout`, `setup_failed`, `t3_error`, `too_large`, with the server's own sentence appended),
  stale binding (`conflict`, which reloads), bad folder, bad address, store unreadable, launch outstanding on a project change. A 404 without
  a code means the server has no research routes. Anything else shows the server's message. After `project_taken` or `project_gone` the
  project list is refreshed.

## i18n

All copy is `researchT3.*` in `src/locales/en.json` (about 90 keys): `title`, `intro`, `loading`, `retry`, `unavailable*`,
`connection.*`, `settings.*`, `access.*`, `confirm.*`, `binding.*` (with `binding.reason.*`), `error.*`. Other locales are not edited:
missing keys fall back to English (CONTRIBUTING, "Adding a language"); `pnpm i18n:check` passes and `source-hashes.json` is left to the
release. English copy says "Research T3" only in `title`, `intro` and `error.unsupported`; elsewhere "the research server". The vocabulary
test retires the word T3 from English copy, so those three keys, the `sections.ts` label and the backend's `server/research-t3/*`,
`server/routes/research-t3.ts`, `server/drivers/agents-research-t3-tool.ts` and one `server/index.ts` string are allow-listed in
`src/locales/vocabulary.test.ts`. That test was failing on the backend branch for the same reason; this branch makes it pass.

## Verification

* `ResearchT3Section.dom.test.ts`, 27 tests: gating (Personal, owner, unknown owner), connection facts, connect/re-check/disconnect, settings
  save and half-model refusal, defaults before first save, current and disabled binding, save with `expectedRevision`, unbind, a project bound
  elsewhere not selectable, the error table above, both confirmations, and no secret in the output (a canary in extra fields is never rendered,
  no password input, no token wording).
* Mutation-checked once: removing the disabled state of a taken project makes two tests fail.

## Known gaps

* `GET /api/research-t3/projects` returns `{id, title, archived, boundBotId}` only, so the picker shows title and short id; the workspace
  root appears for the current binding (`workspacePath`) after binding, not per candidate project. Showing it per project needs a backend change.
* A project another bot uses says "Used by another bot"; it does not name the bot (the projects route gives only an id).
* Archived projects are disabled in the picker. That is a guess; the backend does not refuse them.
* `baseDir` and `t3Binary` are not editable in the UI (the backend accepts `baseDir` on PUT; defaults are used). `t3Binary` is file-only by design.
* Disconnect is immediate (it forgets only the access token), with no confirmation unless unknown launches exist.
* Not run in a browser or in Electron; no screenshots; Midnight and Daylight skins, narrow widths and RTL were not looked at.
* Other locales fall back to English until translated.
