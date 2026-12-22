# Research T3 Phase 5: validation record

Run in an isolated worktree on `feat/research-t3-phase5-ui`, base `c4d867a734`. Tests use fake T3, fake compute responses and happy-dom. No real model, SSH host, cloud provider, Colab session, T3 server or live app was used.

| Command | Result |
| --- | --- |
| `pnpm -s typecheck` | exit 0 |
| `pnpm -s lint` | exit 0 |
| `pnpm -s i18n:check` | exit 0 |
| `pnpm -s check:layers` | exit 0 |
| `vitest run server/research-t3 server/routes/research-t3.test.ts` | 8 files, 132 tests passed |
| `vitest run` on the 30 files of `src/components/bot-settings`, three chunks | 14+14+2 files, 156+56+7 tests passed |
| `vitest run` on `src/components/research`, the file-size ratchet, BotSettingsDialog, page-registry, Select guard and touch-actions tests | 199 passed, 1 failed (ratchet, below) |
| `vitest run src/locales` | 53 passed, 4 failed, 3 todo (below) |
| `VITE_OMB_PERSONAL=1 vite build` | exit 0 |

Failures also present on the base commit `c4d867a734`, with the same offending entries:

- File-size ratchet: `server/research-t3/service.ts` is 1055 lines and unlisted. This change does not alter its line count.
- `src/locales/vocabulary.test.ts` (3 tests): earlier Research T3 and server strings name "T3".
- `src/locales/server-lines.test.ts` (1 test): 13 server lines have no German words.

Not run: the full suite, the Personal application packaging script, and any visual check (narrow width, dark and light skins, keyboard walk-through). The 420px test asserts classes in the DOM only.
