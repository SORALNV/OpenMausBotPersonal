# Research T3 Phase 5: validation record

Branch `feat/research-t3-phase5` (Phase 4 committed as `c4d867a734`). Merged from `feat/research-t3-phase5-ui` and `feat/research-t3-phase5-be`. Final commit of this record: see git log.

Scope verified here: fake routes, a fake T3 MCP fixture, happy-dom component tests, and an isolated visual fixture in the preview browser. Not used: a real model, a real SSH host, a cloud provider, Colab, a real T3 server for this phase, the live app, the dev T3 (3773, `~/.t3`), launchd.

## Commits

| Commit | Content |
| --- | --- |
| `c4d867a734` | Phase 4 compute adapters, experiment monitor, budget guards |
| `c1c932efa2` | Phase 5 research management view (UI) |
| `b1c2424a84` | Guard fixes: locale and Japanese wording, German server lines, file-size listing, MausBot wording |
| `8d07d2ff4d` | Owner routes `message`, `stop`, `read`; refusal of paired-device requests on research routes |
| `b6967f02be` | Owner follow-up, research run stop and raw output in the task view |
| `4dce414a8e` | Raw output reads the `from` field the route returns |
| `6ce626edce` | Legibility fixes from the first visual check |
| `a6896f95d2` | Cost copy plural fix and matching test expectations |

## Static gates (final state, after the last source change)

| Command | Result |
| --- | --- |
| `pnpm -s typecheck` | exit 0 |
| `pnpm -s lint` | exit 0 |
| `pnpm -s i18n:check` | exit 0 |
| `pnpm -s check:layers` | exit 0 |

## Tests

| Run | Result |
| --- | --- |
| Research UI and server (`src/components/research`, `ResearchT3Section.dom`, `src/locales`, file-size ratchet, `server/research-t3`, `server/routes/research-t3.test.ts`) | 27 files, 263 passed, 3 todo |
| Final regression set: `scripts/testing`, `server/host`, `server/bot-talk*`, NativeConnect and its drivers, agents catalog, Direct Codex driver, coordinator, sub-threads, room-roots e2e, `server/research-t3`, the research route test, `src/components/research`, `src/components/bot-settings`, `src/locales`, `electron/cua` | 385 files: 328 passed, 57 skipped; 4289 passed, 142 skipped, 3 todo |
| `npx vitest run companion` | 59 files: 58 passed, 1 skipped; 870 tests: 869 passed, 1 skipped |

One run of the update-runner test timed out under load during an earlier run; it passed alone (23/23) and in the final regression run. It is unrelated to this phase.

Not run: the full suite, the Personal packaging script, and a real `start_task` against a real T3 in this phase.

## Visual checks (isolated fixture, preview browser)

Fixture: bound bot, a running, waiting-input, completed-with-lineage, unknown and stopped task; an SSH job with a six-point recorded loss series; a Vast.ai job with unknown cost and GPU metrics not collected; an anomaly flag; cost with a budget and an unrecorded measured value. A canary string was placed in a field the UI must not render.

First check, at `4dce414a8e`: no page-level horizontal overflow at 1280 or 420 px. Problems found: values truncated in the 370 px side panel; thread IDs breaking mid-word at 420 px; danger-button contrast at 4.14 to 4.46 in the light and dark skins; raw output hidden behind an inner scroll box; weak focus on fields; an oversized loss chart; unclear cost wording.

Re-check, at `a6896f95d2`: all four main problems pass with measurements. Dark danger text 5.32:1 at 1280 px and 5.00:1 at 420 px; light 4.62:1 at 1280 px and 420 px. Fact values fit at 370 px (138 spans). Thread IDs break at a hyphen. Raw output shows all 18 items with no clipped box. Focus rings show on a dropdown and a textarea (dark, 370 px). The canary is absent from text, HTML and form values. No `undefined`, `null` or `[object Object]`. The four compute operations are separate controls (Vast.ai shows four; SSH shows Stop and Remove).

Remaining, cosmetic, not fixed:
- Single-line ellipsis still cuts the TaskPanel model dropdown (needs 248 px, has 223 px at 420 px), the switch-method dropdown label, and the ExperimentPanel title (needs 314 px, has 289–304 px; it has a tooltip).
- `short()` in `model.ts` keeps the first eight characters, so IDs with a shared prefix look identical. Real ID formats were not confirmed.
- TaskPanel "Last sync" shows a raw status code, while ExperimentPanel shows a plain phrase for the same evidence.
- The component was checked mounted alone in a harness; mounting `ResearchT3Section` itself errored in `ComputeSettingsPanel`, most likely because the fixture did not cover it. The parent settings view was not visually checked.
- Light-theme focus rings, other skins, other languages, touch and screen readers were not checked.

## Owner actions

The view offers follow-up, stop and raw output through the three owner routes. They were tested against fakes; the UI was tested against the same contract. None of them has been exercised against a real T3 in this phase.

## Companion boundary

Checked by reading source (no live device, no running app): the Companion allowlist has no research path; the research handlers refuse paired-device requests; no native iPhone source is in this repository. Details are in `phase5-spec.md`, section "iPhone Companion boundary".
