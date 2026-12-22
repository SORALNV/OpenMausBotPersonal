# Research T3 Phase 5: validation record

Run in an isolated worktree on `feat/research-t3-phase5-ui` with `feat/research-t3-phase5` (`b1c2424a84`) merged, after adding the owner task controls. Tests use fake routes, fake T3 and happy-dom. No real model, SSH host, cloud provider, Colab session, T3 server or live app was used.

| Command | Result |
| --- | --- |
| `pnpm -s typecheck` | exit 0 |
| `pnpm -s lint` | exit 0 |
| `pnpm -s i18n:check` | exit 0 |
| `pnpm -s check:layers` | exit 0 |
| `vitest run` on the 31 test files of `src/components/research` and `src/components/bot-settings`, three chunks | 14+14+3 files, 156+56+34 tests passed |
| `vitest run` on the file-size ratchet, `src/locales`, BotSettingsDialog, Select guard and touch-actions tests | 24 files, 221 passed, 3 todo |
| `VITE_OMB_PERSONAL=1 vite build` | exit 0 |

The `message`, `stop` and `read` task routes were not in this branch: the UI was checked against their agreed contract with fakes, not against a server.

Not run: the full suite, the Personal application packaging script, and any visual check (narrow width, dark and light skins, keyboard walk-through). The 420px test asserts classes in the DOM only.
