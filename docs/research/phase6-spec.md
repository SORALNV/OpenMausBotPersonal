# Research T3 Phase 6: records, reproducibility, recovery and operations

Phase 6 finishes the Research T3 integration for a single owner on this machine. It adds durable project records, a
reproducibility manifest per experiment, health and backup, operator scripts and a staged package check. It does not
deploy, register a service, merge to `main`, touch the development T3, or make new model, SSH, cloud or Colab calls.

Branch: `feat/research-t3-phase6`, created from `feat/research-t3-phase5` at `de90cfb8e0`. Results are in
[phase6-validation.md](phase6-validation.md).

## Decisions

- **New code lives outside `service.ts`.** `server/research-t3/service.ts` stays at 1051 lines (ratchet entry 1055).
  Records, manifests, health, backup and masking are separate modules. Owner routes for records are a separate handler
  (`server/routes/research-t3-records.ts`) that `host.ts` composes after the existing owner route; `index.ts` is unchanged.
- **Records root is the bound Project's workspace folder** (`binding.workspacePath`). Nothing is created outside it.
- **Non-destructive by construction.** Init creates only missing standard items and never overwrites. A manifest is
  written once; a second write returns `manifest_exists`. Backup restore copies each replaced file to `.bak-<time>` first.
- **Unknown is a value.** Each manifest fact that may be absent is `{value, unknownReason}`. Nothing defaults to zero or to
  a passing state. Health reports `unknown` as not healthy.
- **Masking is applied at every boundary that shows research output:** the owner's raw output route, every string a Bot
  reads through `research_t3` (`maskDeep` in `host.ts`), handoff packages, manifests, record reads and backup export refusal.
- **Recovery answers.** Research routes answer 503 `store_unavailable` when a ledger is damaged, except the owner health,
  backup and restore routes, which must still work so the owner can repair it. A damaged ledger is never written over.
- **Restores hold, they do not resume.** A restored unfinished task or experiment is marked `restoredHold` and is not
  polled, launched or announced until the owner releases it.
- **Operator scripts are dry-run by default.** `rotate-logs`, `install`, `uninstall` change nothing without `--yes`. The
  launchd plist gets `Umask 63` (0077) so new logs are owner-only.

## What was built

| Area | Where | Status |
| --- | --- | --- |
| Records layout, dry-run init, index, selective redacted read, path containment | `server/research-t3/records/` | Built, tested |
| Reproducibility manifest (JSON and Markdown), non-overwriting writer | `server/research-t3/repro/` | Built, tested |
| Owner routes for records and manifests | `server/routes/research-t3-records.ts` | Built, tested |
| Health checks (owner API) | `server/research-t3/health.ts`, `GET /api/research-t3/health` | Built, tested |
| Credential-free backup, dry-run and overwrite restore, `restoredHold` | `server/research-t3/backup.ts`, backup/restore routes | Built, tested |
| Output masking for the owner raw route and for Bot-facing results | `server/research-t3/output-redaction.ts`, `host.ts` | Built, tested; regex-based, not a guarantee |
| Quoted-secret masking fix and records refusal for half-written keys | `handoff.ts`, `records/index.ts` | Fixed, regression tests added |
| CLI `health`, `rotate-logs` (dry run), `stage-check` | `scripts/research-t3/` | Built, tested with fakes |
| Copyable full IDs, wrapping dropdowns, plain sync phrases | `src/components/research/` | Built; checked in an isolated fixture |

Not built in Phase 6: UI for health, backups, restore, records or manifests; a Bot-facing tool for records; automatic
backups or pruning; git, artifact or checkpoint retrieval; any way for the owner to fill manifest fields the experiment
record does not hold.

## Operations

[operations.md](operations.md) carries the final runbook: health and backups, restore and rollback, the project records
routes, a production introduction checklist (merge, build and stage, launchd registration, packaged smoke test, rollback)
and a native iOS note. Every production step needs its own approval and is not done in this phase.

## Boundaries kept

- No merge to `main`, no push, no production deploy, no app replacement, no launchd registration.
- No connection to the development T3 (port 3773, `~/.t3`) in any step.
- No new model, SSH, cloud or Colab calls; the owner routes were exercised against fakes only.
- The Companion allowlist is unchanged. Research routes refuse paired-device requests.
- No loosened test expectations; the full suite was not re-run unconditionally.
