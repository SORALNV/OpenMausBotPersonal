# Research T3 Phase 6 validation

What was run, what passed, and what was not checked. Nothing here is a production result. The development T3 (port
3773, `~/.t3`) was not contacted, no model, SSH, cloud or Colab call was made. The branch was merged into local `main`
as `f2a35df4ae` (rollback base `ecd2d5e408`). Nothing was installed or registered with launchd.

## Commits

Base: `de90cfb8e0` (Phase 5 validation, branch `feat/research-t3-phase5`, clean before Phase 6 began).

| Commit | Change |
| --- | --- |
| `749d1cd3d1` | Health report, credential-free backup and restore, recovery fixes, raw-output masking |
| `72639bdc69` | `health` and `rotate-logs` in the CLI, `stage-check`, plist `Umask` |
| `1f7b482e49` | Records layout, selective read, manifests, `docs/research/phase6-records.md` |
| `9f6a57d285` | Copyable IDs, wrapping dropdowns, plain sync phrases |
| `31a6a9c33d` | Merge of records, health and masking; conflict in `handoff.ts` resolved |
| `8e17d725c2` | Merge of ops |
| `cd1612d239` | Merge of UI |
| `5d280d30a2` | Quoted-secret regression tests; refuse a half-written private key in the records reader |
| `db12962d20` | Owner records routes, Bot-facing masking, stage-check markers |
| `9bd1a45d88` | Phase 6 spec, validation, runbook, handoff updates |
| `c7d9f88495` | Cleanup before merge: one redaction module, companion guard for bound bots, compute log tail fix (section below) |
| (this commit, after `c7d9f88495`) | Records routes follow the enabled binding only (regression tests in `records-binding.test.ts`) |

Phase 6 sub-branches and their worktrees were removed after their merges were verified (`git branch --merged`).

## Static gates

Run after `db12962d20`, with `typecheck`, `lint`, `check:layers` and `i18n:check` as pnpm scripts:

| Gate | Result |
| --- | --- |
| typecheck | exit 0 |
| lint (`oxlint --deny-warnings .`) | exit 0 |
| check:layers | exit 0 |
| i18n:check (19 languages) | exit 0 |

The new server files were also linted separately (`oxlint --deny-warnings` on the changed files): exit 0.

## Tests

| Run | Result |
| --- | --- |
| Changed test files from the merges (14 files) | 14 files, 225 passed |
| Core set: `server/research-t3`, `server/routes/research-t3*.test.ts`, `src/components/research`, `ResearchT3Section.dom.test.ts`, `src/locales`, ratchet, `scripts/research-t3`, bot-talk gate and room tests | 41 files, 435 passed, 3 todo |
| Research server, routes and scripts (after the records routes) | 21 files, 295 passed |
| Records, repro and redaction after the reader fix | 6 files, 32 passed |
| New records route tests, masking unit tests and redaction regression | 3 files, 29 passed |
| Bot `read_task` masking case (`host.test.ts`) | 10 passed |

The first core run had one failure: `records/index.test.ts`, "refuses a private key block with no end". The merge's
masking rule rewrote the half-written key before the refusal check ran. The check now runs on the original text. It was
fixed and re-run; the failure is not a skipped or loosened test.

Not run in this phase: the full unit suite. The earlier Phase 5 runs (4289 passed, 142 skipped, 3 todo) are not repeated
here. One unrelated test (`scripts/testing/update-runner.test.ts`) timed out at 61 s under load in Phase 5 and passed
alone; it was not re-examined.

## Staged signed Personal build

Command: `OMB_PERSONAL_BASE_APP='/Applications/OpenMausBot Personal.app' node scripts/personal-build-app.mjs`. The build
exited 0. It ran inside the repository's `.privacy-dev/personal-build/` and used the existing local signing identity. It was
not installed: the script installs only with `--install`, and the evidence file records `installed: false`.

- Staged app: `.privacy-dev/personal-build/fd9b2267-b556-4e72-9da4-9b6f3e864686/OpenMausBot Personal.app`
- `codesign --verify --deep --strict`: valid on disk, satisfies its designated requirement.
- Identifier `dev.sora.openmausbot.personal`. `TeamIdentifier` is not set: the build signs with a local certificate, as
  before. A production signing identity was not checked.
- `stage-check.mjs` on that app: code signature ok; server bundle ok (168 JavaScript files); markers `/api/research-t3`,
  `/api/research-compute/`, `/api/research-t3/health`, `research-records` and `reproducibility.json` all found; no `~/.t3`
  path in 1583 files and 14 links. Result: passed.
- The build re-signs `electron/resources/OpenMausBot Speech.app` in the working tree. `git status` stayed clean.
- Unchanged, checked by modification time: `/Applications/OpenMausBot Personal.app` (Oct 15) and
  `~/.openmausbot-personal/runtime/active.json` (Dec 20).

The packaged app was not launched. Its real launch is a production-introduction step in
[operations.md](operations.md#production-introduction-checklist).

Note for later: `.privacy-dev/personal-build/` holds older staged builds from before this phase. They are not used.

## launchd scripts (dry run only)

Run against a temporary home (`launchd-fakehome` in the session scratchpad). Nothing was written to `~/Library` and no
job was loaded.

- `node --check` on all eight `scripts/research-t3/*.mjs`: all ok.
- `plist`: printed the plist and `plutil -lint` said OK. It contains `Umask` 63 (octal 077).
- `install` without `--yes`: dry run; the plan lists `launchctl bootout` and `bootstrap` as steps. It created no
  directories and no plist. (It was not checked whether the dry run itself queries launchctl; the production state was
  checked separately below.)
- `health` in the empty fake home: exit non-zero, as intended. Rows: base dir fail (does not exist), environment-id
  file fail, server fail (not reachable), launchd job warn (not loaded), server.log size unknown (absent), private files
  unknown. It did not contact port 3773.
- `rotate-logs` without `--yes`: printed "nothing to rotate" and a newsyslog snippet for the owner to install by hand.
  The tool never writes `/etc`.
- `uninstall` without `--yes`: dry run, nothing changed.
- Production launchd state, read-only: `launchctl print gui/501/com.sora.t3code.research` returned "Could not find
  service". The job is not registered.

Not verified: `bootstrap`, `bootout` and `kickstart` against a real label; that launchd loads the plist and applies
`Umask`; the location of T3's own `server.log`; the behavior across sleep, logout and reboot. These are listed in
[operations.md](operations.md#not-verified-under-real-launchd).

## Isolated UI check

Fixture: a Vite harness in `.privacy-dev/visual-harness/`, served on 127.0.0.1 with `VITE_OMB_PERSONAL=1`. It rendered the
real `ResearchT3Section` with the repository's styles. The store module and the owner check were replaced by shims that
answer from fixture data. The fixture covered a bound Bot; running, waiting, completed-with-handoff, unknown and stopped
tasks; an SSH job with a six-point loss series and an OOM marker; a Vast job with unknown cost; a compute policy and two
resources. A canary string sat in fields the UI must not render (`apiKey`, `instructions`).

| Check | Result |
| --- | --- |
| 1280 px, light | No horizontal overflow; no clipped control; 7 copy buttons; canary absent |
| 1280 px, dark | No horizontal overflow; no clipped control; canary absent; full thread IDs in `title` tooltips |
| 420 px, light | No horizontal overflow; no clipped dropdown (the Phase 5 model dropdown clip is fixed); canary absent; no `undefined`, `null` or `[object Object]` in text |
| 420 px, dark | One screenshot reviewed by eye: layout intact, copy buttons and handoff line legible. No numeric pass taken |

Known remaining issues:

- One single-line task title truncates at 420 px (the `TaskPanel` row). Its full text is in a `title` tooltip.
- Danger-button contrast was not re-measured. An ad hoc calculation returned the same value for all four buttons, which
  does not match Phase 5's measured 4.62:1 (light) and 5.00:1 (dark at 420 px), so it was not used.
- Not checked: the parent settings page (`SettingsPage` in `bot-panel/`). It has 48 imports and reads the real store;
  mounting it needs a much larger shim. Phase 5's gap stays open.
- Not checked: other skins, other languages, touch targets, keyboard and screen-reader behavior.

Cleanup: the fixture server was stopped, the harness folder removed, and the preview tab closed. The preview tool wrote
one screenshot in this check to `/Users/sora/.t3/userdata/browser-artifacts/`; that file was deleted, and only that file.
Other files in that folder predate this check and were left alone.

## Checks not run, and their status

- Packaged app launched for real: not run (see above).
- Real launchd registration, bootstrap or smoke test: not run.
- Real T3, real model, real SSH, real cloud or Colab use: not run, by constraint.
- Records and manifests for a real experiment: exercised with fixture records only.
- Backup and restore against real data: exercised with fixtures and unit tests only.
- Parent settings view: not rendered (see above).
- The Companion guard in the team-setup approval and in undo: the helper and the routes are tested; the `index.ts` glue
  that calls them was checked by typecheck and by reading only. No phone or fixture run approved or undid a setup.

## Cleanup before merge

Done on `feat/research-t3-phase6` after `9bd1a45d88`, before any merge. No merge, push, install, launchd change or
development T3 contact.

- **One redaction module.** `shared/redact.ts` holds two profiles. `redactSecretsInText` is the Bot profile, unchanged.
  `redactRecordText` is the record profile: stricter, with `[redacted…]` markers and a count. It replaces the three
  research copies (`handoff.ts` `SECRET_RULES`, `compute/adapters.ts`, `errors.ts`), and it covers handoff, records,
  manifests, owner output masking, Bot-facing research results, compute logs and research error text. The unterminated
  key check (`holdsUnterminatedPrivateKey`) moved there too. The two profiles keep separate rules on purpose.
- **Compute log bug fixed.** `redactOutput` went through `scrub`, which cut its result to 600 characters, so an owner or
  a Bot read only the first 600 characters of a log. The cut is removed; the last 64 KiB is kept as before. A regression
  test checks that the end of a long log comes back, redacted.
- **Records follow the enabled binding.** After an unbind or a deleted Bot, the owner's records routes (index, init,
  read, manifest) answer 404 and write nothing into the project. The workspace lookup used to accept a disabled binding.
- **Companion guard for bound bots.** A paired phone asking to delete a bot that Research T3 is bound to gets 409 with
  `code: "research_bound"` on three paths: `DELETE /api/bots/:id`, approving a team-setup deletion, and undoing a team
  setup that created the bot. The Mac's owner is not affected. "Bound" means an enabled binding: `unbind` keeps the
  record and disables it, so the check reads `enabled`, not the record.

Results (targeted; the full suite was not run):

| Check | Result |
| --- | --- |
| Research T3 directory, research routes, bot-delete, undo, bot-messages, setup-request, sharing, redaction and ratchet tests | 28 files, 358 passed |
| New tests | redaction profile (hyphenated key, publishable prefix, held secret, unterminated key, Bot marker kept); guard helper; guard in the bot-delete route (phone refused, header-only phone refused, unbound phone allowed, Mac owner allowed, non-admin session refused first); guard reads `enabled` after unbind; undo route passes the companion flag; compute log tail |
| Records-binding commit: Research T3 directory, research routes, bot-lifecycle, undo, redaction, bot-messages, setup-request, sharing, request-auth, move-freeze, phones, team-phone, `scripts/research-t3` and ratchet | 35 files, 557 passed |
| `records-binding.test.ts` | 4 passed. With the old lookup restored, 3 of them fail |
| typecheck, check:layers, i18n:check | exit 0 |
| `pnpm lint` (whole repository) | exit 0 |
| `build:server` | exit 0 |
| Personal UI build (`VITE_OMB_PERSONAL=1 vite build`, output to scratchpad) | exit 0 |
| File-size ratchet | `server/index.ts` 15,202 lines (was 15,197), ceiling 15,486; test passes |

## Remaining risks

1. Redaction is pattern-based and still has two rule tables in one module. The Bot profile does not mask quoted values
   with spaces or half-written keys; the record profile does. Making the Bot profile stricter would change Bot-facing
   output and needs its own review.
2. Masking is pattern-based. A credential in an unfamiliar shape, or one split across lines, can pass through. Treat
   masking as a reduction, not a guarantee.
3. Manifests are mostly `unknown`. The experiment record holds no purpose, hypothesis, arguments or code commit, and the
   owner has no route to fill those fields yet.
4. Restores do not resume work, but a restored `restoredHold` task has no UI marker. Owners must release it through the API.
5. A paired phone is refused for a bound Bot on the three paths above. The Mac's owner can still delete a bound Bot, which
   disables its binding. The check uses the same `fromPairedDevice` helper as the rest of the server, so a local process
   that sets the companion header can pass it. It is a mistake guard, not a security boundary.
6. Fixed in the records-binding commit. Owner records routes resolved the workspace with `bindingFor`, which also returns
   a disabled binding, so after an unbind or a deleted Bot the owner could still init and read that workspace. Both
   the workspace lookup and `boundToResearch` now use the enabled binding only (`enabledBinding` in `host.ts`). Four
   tests cover it, and the regression fails when the old lookup is restored.
6. The launchd path is unproven on this machine (see "Not verified" above). Its `Umask`, log location and load behavior
   are assumptions until the production smoke test.
7. The staged build is signed with a local certificate. A distribution signature and notarization were not considered.

## Recommended next steps

1. Review the cleanup commit: the record profile rules, the compute log change, and the three companion guard paths. Then
   decide the records workspace fix (risk 6) before merging.
2. Build the Personal app from the reviewed commit, run `stage-check`, and keep the bundle for the rollback copy.
3. With approval, run the launchd dry run again on the real home, then `install --yes`, then `health`.
4. With approval, do the packaged-app smoke test, with the dev T3 untouched. Record what was observed.
5. Add a settings-page fixture (or a real isolated profile) to check the parent view and the `restoredHold` marker.
