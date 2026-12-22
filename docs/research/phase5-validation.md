# Research T3 Phase 5: validation record

Run in an isolated worktree on `feat/research-t3-phase5-ui` with `feat/research-t3-phase5` (`4dce414a8e`, including the owner `message`, `stop` and `read` routes) merged, after the legibility fixes from a visual check. Tests use fake routes, fake T3 and happy-dom. No real model, SSH host, cloud provider, Colab session, T3 server or live app was used.

| Command | Result |
| --- | --- |
| `pnpm -s typecheck` | exit 0 |
| `pnpm -s lint` | exit 0 |
| `pnpm -s i18n:check` | exit 0 |
| `pnpm -s check:layers` | exit 0 |
| `vitest run src/components/research src/components/bot-settings` | 31 files, 250 passed |
| `vitest run` on the file-size ratchet and `src/locales` | 17 files, 58 passed, 3 todo |
| `vitest run` on the Select, BotSettingsDialog, touch-actions and SignOutConfirm tests | 10 files, 180 passed |
| `VITE_OMB_PERSONAL=1 vite build` | exit 0 |

The visual check that led to these fixes was done on the previous revision (`4dce414a8e`). The fixes themselves have not been looked at in a rendered app: their tests assert DOM classes, and the built CSS was searched for the focus-ring, chart-width and button-background rules.

Not run: the full suite, the Personal application packaging script, and a second visual check.
