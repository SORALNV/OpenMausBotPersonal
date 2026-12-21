# Research T3 Phase 1 — final validation record

Validation date: 2026-12-21 (JST)
Branch: `feat/research-t3-phase1`
Branch HEAD: `e6fcd67d35ddb21f488a82bf503609046e43fd1a`
Comparison baseline (merge-base with `main`): `ecd2d5e4086c15f293d152704a52edd8a19edabd`

This is the final limited verification record. The full repository suite did not finish and was not rerun for this review. No merge, push, app install, production service registration, production data change, or existing development T3 configuration change was made.

## Real Research T3 execution

The user-authorized single real `start_task` run was completed earlier against the isolated Research T3 Code environment (T3 Code 0.1.16). The owner reviewed and confirmed the result before this final validation. No additional model call was made during the checks below.

- The OpenCodeGo ACP option was unavailable in that isolated T3 setup, so the test used GPT-6 Luna through the existing T3 harness login. No new paid API contract was created.
- `runtimeMode` was explicitly set to `approval-required`.
- The Research Bot tool returned an asynchronous task receipt. The OMB task record, selected Research Project ID, returned T3 Thread ID and the T3 history were checked together.
- Subsequent reads observed execution and completion. The actual result message was parsed and returned through the OpenMausBot task-result path; the T3 history contained the corresponding completed Thread/result.
- No file edit, GPU rental, or external-service operation was part of the prompt. The development T3 instance was not used as a fallback.

This confirms the exercised live path only; it is not evidence for every harness, permission mode, service-restart scenario or launchd behavior.

## Baseline comparison

The baseline was checked out in a detached temporary Git worktree. It used the same Node `v26.13.0`, pnpm `10.33.0`, and the current checkout's dependency installation via a `node_modules` link. Commands and test options were kept the same on baseline and branch.

| Check | Baseline | Current branch | Classification |
| --- | --- | --- | --- |
| `pnpm exec vitest run server/drivers/session-tool-budget.test.ts --maxWorkers=1 --testTimeout=30000 --reporter=verbose` | 17 passed, 1 failed | 17 passed, 1 failed, same assertion | Existing failure; unrelated to Research T3 |
| `node scripts/mcp-access-acceptance.mjs` | Fails with `400 !== 201` while creating `custom-mcp` capability | Same failure and response | Existing failure; script/capability mismatch predates this branch |
| Three files that failed in an earlier partial full parallel run, executed together with `--maxWorkers=3`: `server/bot-link-mesh.e2e.test.ts`, `server/room-limit-takeover.e2e.test.ts`, `server/team-phone-data.e2e.test.ts` | 3 files, 6 tests passed | 3 files, 6 tests passed | Earlier failure not reproduced; cause is unproven |

The budget test fails because the Composio result has four tool drops where the existing assertion expects at most three (`server/drivers/session-tool-budget.test.ts:150`). The MCP acceptance script is unchanged and sends a `custom-mcp` capability that the current endpoint rejects with HTTP 400. Both failures also occur at the baseline, so neither is a regression from this branch. Their unrelated behavior was left unchanged and expectations were not relaxed.

The three E2E files were tested together with three workers on both revisions. This controlled comparison passed on each side, but it did not recreate the earlier full-shard conditions. Therefore no fixture race or parallel-only root cause is claimed. The four failures from the earlier partial full parallel run remain unexplained.

## Focused verification on the branch

The focused regression command completed successfully:

```sh
pnpm exec vitest run server/research-t3 server/routes/research-t3.test.ts \
  src/components/bot-settings/ResearchT3Section.dom.test.ts scripts/research-t3/cli.test.ts \
  server/direct-codex-client.test.ts server/direct-codex-formatter.test.ts \
  server/direct-codex-service.test.ts server/native-connect.test.ts server/mcp-access.test.ts \
  server/drivers/agents-catalog-wire.test.ts server/drivers/agents-call.test.ts \
  --maxWorkers=2 --testTimeout=60000 --reporter=dot
```

Result: 15 files and 383 tests passed in 48.96 seconds. This includes Research T3 connector/service/routes, the UI DOM test, CLI isolation tests, Direct Codex, NativeConnect, MCP access/tool wiring, and the related room gates. The included research tests exercise environment pinning, authentication and expiry failures, connection loss, binding/project checks, unknown reconciliation and retry/release safety.

Additional completed checks:

- `pnpm typecheck` — passed.
- `pnpm lint` — passed.
- `pnpm i18n:check` — passed (19 locales; Japanese source coverage reported as 97%).
- `pnpm check:layers` — passed.
- `node --test electron/companion-custom-https.node-test.mjs` — 10/10 passed.
- `git diff --check` — passed.
- Secret-pattern scan of the committed branch diff and working diff found no common provider/API token patterns. The Research T3 route/store tests also check token redaction.

The full repository suite remains incomplete: an earlier sharded run stopped after a long timeout, and the failures it did report are classified above. No unbounded test process remains running.

## UI and Personal package

The existing Personal UI was served from the built `dist` assets through an isolated verification server with synthetic Research T3 responses; this did not access the production Bot or T3 service. In the actual browser view, the check covered the Bot settings placement, connection identity/status, Project choice, save and unbind, per-Bot runtime mode change, task summary, unknown-task reconcile action, service error and retry recovery. At a 420 px viewport the document width stayed 420 px with no horizontal overflow. The live UI run ended with the synthetic Project binding restored and the simulated service error cleared. A screenshot of that fixture is retained outside Git in the browser artifact directory.

The Personal build script produced a staged, signed `0.1.200` app at:

```text
.privacy-dev/personal-build/2cabfdcd-2dd9-4d75-8b57-6a06121c080b/OpenMausBot Personal.app
```

`codesign --verify --deep --strict` succeeded. Its bundle identifier is `dev.sora.openmausbot.personal`; the copied `Resources/ui` contains Research T3 UI assets and `Resources/server` contains the Research T3 tool/server bundle. Build evidence is in `.privacy-dev/evidence/personal-app-build.json`, with `installed: false`. The app was not launched or copied into `/Applications`; therefore packaged-window runtime behavior remains unverified. The existing Personal signing identity and packaging/runtime update path were preserved.

The launchd plist was generated with temporary paths and passed `plutil -lint`. No real `launchctl` command or LaunchAgent registration was performed. CLI behavior was exercised by the isolated fake-launchctl tests. Real launchd loading, restart, sleep/logout and pairing-log behavior remain unverified as detailed in [operations.md](operations.md).

## Regression and security assessment

No Research T3-related regression was found in the focused tests or the baseline comparisons. There was no confirmed regression to fix in this final pass; adding one-off changes to unrelated baseline failures or weakening expectations would have been inappropriate.

Research and development T3 use separate base directories, databases, Environment IDs, ports, launch labels and connector URLs. The connector pins the Research Environment ID and has no development-server fallback. CLI setup tests reject the development base directory, port and service label and scrub inherited `T3CODE_*` variables before starting the research server. Project operations are derived from the server-side Bot binding and filtered to that Project; a server with another Environment ID is refused. The test fixture verifies cross-Project rejection. The live run and verification did not contact or modify the development T3.

This remains data/configuration separation, not an OS sandbox. Both T3 installations and harnesses run as the same macOS user and may access the user's shared provider credentials and files. A separate macOS account or VM is the future isolation path. The Research T3 executable also comes from the shared T3 runtime shim, so a development-runtime update can change the binary used by Research T3 after restart.

## Reuse and scope review

The branch HEAD's original baseline diff added 7,041 lines across source, tests, captured T3 schemas, fixtures and operator documentation. After the final hardening and document updates, the tracked baseline-to-worktree diff is 7,005 insertions and 16 deletions across 62 files; this validation report is an additional untracked file. These counts include tests, fixtures and documentation, not just production feature code. The implementation reuses OpenMausBot's existing Bot settings page, owner/admin scope, Bot tool catalog/call path, task conversation gates, persistence directory and Personal build/runtime pipeline. It adds no separate app, research dashboard, Department manager or second conversation system.

The T3 connector and OAuth setup are T3-specific: they use T3's Streamable HTTP MCP session, Environment ID pin, CLI-issued approver session and OAuth flow. Existing MCP code serves configured stdio servers or OpenMausBot's own MCP routes and does not provide those T3 guarantees, so it was not substituted for this connector. Research task records are deliberately a small correspondence ledger; T3 remains the Thread history source. Phase 2 compute adapters, event bus and generalized harness framework were not prebuilt as empty abstractions.

The test and documentation volume is intentional for a stateful external integration with an uncertain launch outcome. Final review found no obvious duplicated user-facing surface or second copy of T3 Thread history. The connector does contain its own bounded MCP transport/error handling because the existing transport implementations have different boundaries; consolidating them would broaden unrelated MCP behavior and was not warranted in this Phase 1 review.

## Known issues and remaining limits

1. The session tool budget assertion and MCP acceptance script fail on the baseline and branch as described above; they are not part of the Research T3 change.
2. The earlier partial full parallel run's four E2E failures were not reproduced in the three-file comparison. Root cause and whether whole-suite fixture contention contributed are unknown.
3. The full repository suite did not complete. Focused and directly related checks passed; no claim of whole-suite success is made.
4. A packaged Personal window and real launchd service were not launched. The package was signed and inspected, and the generated plist was syntax-checked only.
5. Same-user filesystem/provider credential access remains outside the current isolation boundary.

## Deployment, rollback and Phase 2 handoff

Do not merge, push, register launchd, replace the Personal app or alter the existing T3 configuration as part of this report. For any separately approved deployment, back up the Personal app and OpenMausBot data, preserve the Research T3 base directory and Environment ID, inspect all `unknown` tasks, then verify the installed Research T3 endpoint and project binding. App rollback should restore the prior Personal version through the existing Personal update mechanism while preserving OpenMausBot data and the Research T3 database. An app rollback does not stop T3 Threads. See [operations.md](operations.md) for the operator sequence.

Phase 2 can build on the existing connector, binding, task ledger and UI without changing the T3 thread-history source of truth. Its next planned areas are T3 completion/event notification, durable cross-harness handoff, richer task views, and compute/experiment adapters and monitoring. Before enabling long-running or billable jobs, settle the unproven parallel failures and define OS-level isolation/approval policy. No Phase 2 implementation was started in this validation.
