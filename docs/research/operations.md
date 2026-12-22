# Research T3 server: operator runbook

The Research T3 integration ([Phase 1 spec](phase1-spec.md), [Phase 2 contract](phase2-spec.md), [Phase 3 model/handoff contract](phase3-spec.md), [Phase 4 compute contract](phase4-spec.md)) delegates real work to a **dedicated T3 Code server**, separate
from the development T3 you use every day. This runbook covers running that server under launchd with
`scripts/research-t3/cli.mjs`. It covers the server only; connecting OpenMausBot to it and binding a Bot to a Project
is done in Bot settings.

The CLI never runs `t3` itself. launchd does, from a plist the CLI writes. The CLI talks to `launchctl` (research label
only) and to the research server's loopback port, and nothing else. It never calls `t3 service install`, `t3 up` or
`t3 connect`, and it never falls back to the development server.

| | Development T3 | Research T3 |
| --- | --- | --- |
| launchd label | `com.t3tools.t3code.service` | `com.sora.t3code.research` |
| Base dir | `~/.t3` | `~/.t3-research` |
| Listens on | `*:3773` | `127.0.0.1:3774` |
| Working dir | your projects | `~/research-t3-workspace` (dedicated) |
| Environment id | its own | its own, generated on first start |

Every default is a flag or `RESEARCH_T3_*` variable (below). The CLI refuses port 3773, the label
`com.t3tools.*`, any base dir that equals, lies inside, or contains `~/.t3` (symlinks resolved, for both `$HOME` and the
account's real home), and a workspace inside `~/.t3` or equal to a home directory.

## Before you start

- `t3` on `PATH` (the shim, `/Users/sora/.local/bin/t3` here) or `--t3-bin /absolute/path`.
- `claude` and `codex` installed and signed in as this macOS user. Their directories are put on the service `PATH` when the
  plist is generated; if one is missing the CLI warns and Threads for that harness will not start.
- Node 24 or newer (the repository's engine) for the CLI itself.

Run the CLI from the repository root: `node scripts/research-t3/cli.mjs <command>`. Shorthand below: `research-t3`.

## Setup order

1. **Create the directories** (private; `install --yes` also creates them, so this step is only to choose locations):

   ```sh
   mkdir -p -m 700 ~/.t3-research ~/research-t3-workspace
   ```

   Put anything the research Bot should work on inside the workspace. It is the server's working directory and the
   place to create the T3 Project the Bot will be bound to.

2. **Dry run.** `install` without `--yes` changes nothing and calls nothing:

   ```sh
   research-t3 install
   research-t3 plist | plutil -lint -
   ```

   Read the plan and the plist. Check the `server command` line, the `scrubbed from the service environment` note, and
   any `no claude found` / `no codex found` warning. The plan reports whether port 3774 is free now.

3. **Install.**

   ```sh
   research-t3 install --yes
   ```

   This creates the directories (0700), creates both log files with mode 0600, writes
   `~/Library/LaunchAgents/com.sora.t3code.research.plist`, and runs `launchctl bootstrap gui/<uid> <plist>`.
   `RunAtLoad` starts the server immediately and again at every login. Installing over a loaded service boots it out
   first. If the port is taken the CLI stops before writing anything and names the owner.

4. **Verify.**

   ```sh
   research-t3 status
   ```

   Expect `research T3 is up`, an `environmentId`, a `serverVersion`, `base dir yes, port yes, label yes` under
   "differs from the dev T3", and `the dev T3 was not contacted`. The exit status is 0 only when the research server
   answers `GET /.well-known/t3/environment` with an environment id and `server-runtime.json` agrees with the
   configured port. Use `--json` for scripts. Note the environment id: OpenMausBot pins it, so a wiped `~/.t3-research`
   (new id) disables the binding on purpose.

5. **Open the research T3 UI once** to create the Project the Bot will use. The server is started with `--no-browser`
   and prints a one-time pairing URL, which lands in the service log:

   ```sh
   research-t3 logs --raw --stream out
   ```

   Run that in your own terminal, not in a chat or an agent transcript: `logs` masks pairing URLs unless `--raw`.
   Open the URL in a browser. If the log has none, mint a pairing token for the research server with a scrubbed
   environment (the thread/shell environment exports the dev T3's `T3CODE_HOME`, which must not reach `t3`):

   ```sh
   env -i HOME="$HOME" PATH="$PATH" T3CODE_HOME="$HOME/.t3-research" t3 pair --base-dir "$HOME/.t3-research"
   ```

   Create a Project whose root is `~/research-t3-workspace` (or a folder inside it).

6. **Connect from OpenMausBot.** In Bot settings, Research T3: connection URL `http://127.0.0.1:3774`, choose the
   OAuth access ceiling, connect, pick the Project, choose that Bot's T3 runtime mode and save. OpenMausBot pins the
   environment id from step 4 and refuses any other server, including the development T3 on 3773.

## Day to day

| Command | What it does |
| --- | --- |
| `status` | launchd state, `server-runtime.json` (allow-listed fields only), environment id and version, comparison with the dev T3. |
| `logs` | Last `--lines` (default 50) of `--stream out\|err\|both`; pairing URLs and token-like values masked unless `--raw`. Repairs loose log permissions. |
| `stop` | `launchctl bootout`. The plist stays, so the server comes back at next login. In-flight T3 sessions get `ExitTimeOut` (30 s) to end. |
| `start` | If loaded, `kickstart` (a running server is untouched). Otherwise port check, then `bootstrap`. Exit 3 if the port is taken. |
| `uninstall` | Dry run; with `--yes`, `bootout` and delete the plist. Data, workspace and logs stay: delete them yourself to remove research data. |
| `health` | Read-only check table (below). Exit 1 if any row is `fail`. |
| `rotate-logs` | Dry run; with `--yes`, rotate `userdata/logs/server.log` while the job is not running (below). |

Exit codes: 0 success, 1 failure or refusal, 2 usage error, 3 port conflict.

### Health

`research-t3 health [--json] [--log-warn-mb <n>]` changes nothing and reads no token. It runs one `launchctl print` and one
`GET /.well-known/t3/environment` on the research port, and otherwise looks at files under the research base dir.

| Row | `ok` | Otherwise |
| --- | --- | --- |
| base dir | exists, mode 0700, yours | `fail`. A base dir overlapping `~/.t3` is refused before any check. |
| port | not 3773 | 3773 is refused before any check. |
| environment-id file | `userdata/environment-id` is a plain file inside the base dir | `fail` |
| server | the endpoint answers with an environment id | `fail` |
| environment match | the file and the server report the same id | `fail` if they differ, `unknown` if either is missing |
| launchd job | state `running` | `warn` if not loaded or not running, `unknown` if `launchctl` cannot say |
| server.log size | below the threshold (default 50 MB, `RESEARCH_T3_LOG_WARN_MB`) | `warn`; `unknown` if there is no log |
| private files | logs and `userdata/secrets` files are owner-only | `fail`; `unknown` if none exist. Nothing is repaired. |

`warn` and `unknown` do not change the exit status. Neither one means healthy.

`KeepAlive` is `SuccessfulExit=false` with `ThrottleInterval` 10 s: a crash restarts the server, a clean exit does not,
and a port conflict does not spin forever.

### Overrides

Flags win over variables, variables over defaults: `--home`/`RESEARCH_T3_HOME`, `--base-dir`/`RESEARCH_T3_BASE_DIR`,
`--port`/`RESEARCH_T3_PORT`, `--label`/`RESEARCH_T3_LABEL`, `--workspace`/`RESEARCH_T3_WORKSPACE`,
`--t3-bin`/`RESEARCH_T3_BIN`, `--plist-dir`/`RESEARCH_T3_PLIST_DIR`, `--launchctl`/`RESEARCH_T3_LAUNCHCTL`, plus
repeatable `--extra-path`. The CLI never reads `T3CODE_*` from its environment; it only reports which names it scrubbed.
The service receives exactly `HOME`, `PATH` and `T3CODE_HOME=<research dir>`; `T3CODE_LAN` is not set, so the server
binds only the loopback host given on its command line.

### Logs

`~/.t3-research/launchd-logs/stdout.log` and `stderr.log` are created 0600 before launchd opens them, and contain the
one-time pairing URL. Treat them as secrets and do not paste them. The plist sets `Umask` 077, so files the server creates
are owner-only; run `install --yes` again to apply it to an earlier plist. These two launchd logs are not rotated by the
CLI: stop the service and truncate (`: > file`) when they grow.

T3's `userdata/logs/server.log` is rotated by hand:

```sh
research-t3 stop
research-t3 rotate-logs          # dry run: lists the renames
research-t3 rotate-logs --yes    # server.log -> server.log.1 ... keeps --keep files (default 5), all 0600
research-t3 start
```

It refuses when the job is running or about to be restarted, when `launchctl` cannot say, when something listens on the
research port, and when the log is not a plain file inside the base dir. Every run also prints a `newsyslog.conf` snippet
for `server.log` and the launchd logs. Installing it under `/etc/newsyslog.d/` is your choice and needs `sudo`; the CLI
never writes `/etc`. newsyslog does not know whether the server is running, so a running server keeps writing into the
renamed file until it restarts.

## Health, backups and restore

These owner routes answer even while the task or compute ledger is damaged; the other research routes answer 503
`store_unavailable` in that state. None of them returns the T3 token or a compute credential.

### Owner health API

`GET /api/research-t3/health` returns `{ok, checkedAt, checks:[{id, status, detail}]}`. `status` is `ok`, `warn`,
`fail` or `unknown`. `ok` is true only when every check is `ok`; `unknown` never counts as healthy. This is separate from
the CLI `health` above, which looks at the service from outside the app.

| id | What it reads | What to do when it is not `ok` |
| --- | --- | --- |
| `connection` | Saved credential and pinned environment | Connect (or reconnect) in Bot settings |
| `environment` | `/.well-known/t3/environment` on the pinned loopback address only | `research-t3 status`; a different environment id means a different or wiped server |
| `token_expiry` | `warn` under 3 days, `fail` after expiry | Reconnect |
| `task_ledger`, `compute_ledger` | Whether the private files loaded | Restore a backup (below) |
| `unknown_tasks` | Tasks of unknown outcome | Reconcile them |
| `poller` | Age of the last monitor pass; `warn` over 90 s; `unknown` in the first 15 s after start | Restart OpenMausBot if it stays stale |
| `base_dir` | Research base folder is owner-only and outside `~/.t3` | `chmod 700` the folder, or change it in settings |
| `file_modes` | Private research files and backups are mode 0600 | `chmod 600` the named file |

When the token expires, each bound Bot's main conversation gets one notice per sign-in. Nothing is sent to T3 with an
expired token and no other address is tried.

### Backups

`POST /api/research-t3/backups` writes `<research base folder>/openmausbot-backups/backup-<time>-<id>.json` (0600, folder
0700). It holds the connection settings, bindings, task ledger, compute ledger, experiment records and notification
cursors. It never holds the T3 token or a compute provider credential. It does hold task instructions and T3 result
excerpts, so treat it as private. Export is refused while storage is damaged, or if a saved credential's value appears
inside a record. Handoff packages are not included. If no readable connection is saved, the default base folder
`~/.t3-research` is used, so a custom base folder's backups are not listed until the settings file is readable again.
There is no automatic backup and no pruning.

`GET /api/research-t3/backups` lists `{name, size, createdAt}`.

### Restore

1. `POST /api/research-t3/restore` with `{"bundle": "<name from the list>", "dryRun": true}` shows which files would be
   created or replaced.
2. Repeat with `"dryRun": false, "overwrite": true`. Each live file is first copied to `<file>.bak-<time>` (0600) in the
   private data folder. Without `overwrite` the restore refuses when any live file exists.
3. Credential files are not touched. On a new machine, or if the bundle names another server, reconnect. Compute provider
   credentials must be entered again.
4. Restored unfinished tasks are marked `restoredHold`: they are not polled, launched or announced until the owner calls
   `POST /api/research-t3/tasks/:id/reconcile` for each. Restored unfinished experiments are not monitored or announced,
   except that an elapsed TTL still requests cancellation; owner cancel releases the hold. Budget auto-stop does not run
   for a held experiment. Cloud instance TTL termination is not held: check restored compute resources before relying on
   their instance state.
5. A restored binding for a Bot that no longer exists is disabled.

A restore is refused while a launch or submission is in flight.

### Rolling back a restore

The backup is data only and does not roll back the app. To undo a restore, stop OpenMausBot and copy the `.bak-<time>`
files over the live ones. An older app version does not accept ledgers containing `restoredHold`: reconcile every held
task (and cancel or untrack held experiments, or restore the `.bak` files) before installing an older build. Stopping or
rolling back the app never stops T3 Threads or compute jobs.

## Checking a packaged app before staging

```sh
node scripts/research-t3/stage-check.mjs "/path/to/OpenMausBot Personal.app" [--json]
```

Read-only; it builds and installs nothing. It runs `codesign --verify --deep --strict`, looks for every string in
`SERVER_MARKERS` (in `stage-check.mjs`) in `Contents/Resources/server`, and fails if a file in the package names a
`/Users/<name>/.t3` path or a link in it leads into `~/.t3`. Unlike `health`, it exits 0 only when every row is `ok`.
The markers show that a route is in the bundle, not that it works. Phase 6 added `research-records` and
`reproducibility.json`, so a package built before Phase 6 fails this check.

## Approving threads that are waiting

A research thread whose runtime mode needs approval is synchronized as `waiting-input` in OpenMausBot, and a notice is added to the research Bot's main conversation. OpenMausBot
and the Bot never approve it. The owner opens the research T3 UI (pairing URL from step 5, then
`http://127.0.0.1:3774`), opens the thread inside the Project, and answers the pending approval or question there. The next
automatic poll or `get_task_status` reflects the new state. T3 0.1.16's `t3_pending_request` has a question `respond` action, but no permission approval operation or request-level idempotency field. OpenMausBot therefore does not answer questions through MCP either; this avoids a race with a response already made in the T3 UI.

The OAuth grant is a connector-wide ceiling. Each Bot also has a runtime mode: `approval-required`, `auto-accept-edits`,
`auto` or `full-access`. The launch uses the stricter of the Bot mode, the saved OAuth ceiling and the issued OAuth
grant; `read-only` refuses task creation. T3 Code and the selected harness/provider can impose stricter limits and remain
authoritative. Use `approval-required` until the owner deliberately changes a Bot's mode.

## Automatic sync and follow-up messages

T3 0.1.16 did not advertise MCP Events: `events/list` returned `-32601 Method not found`. The OpenMausBot server runs a lightweight monitor with a 15-second scheduler. It checks up to four due ledger tasks per cycle, one at a time. Active tasks are read about every 30 seconds; waiting or unknown tasks about every 60 seconds; reachability failures back off from 30 seconds up to 10 minutes. T3 reads remain authoritative. No model is called by this monitor, and it never relaunches an unknown task.

Completion, failure, waiting-input, the first running state, a 30-minute stall, and connection/reconnection edges can add a deduplicated message to the matching Bot's main conversation. The same message is synchronized through the existing Web/Companion chat path. This does not send an OS-level push to a closed iPhone app; the conversation appears on the next normal sync.

The Bot may use `send_message` to add a queued instruction to an existing, confirmed Thread. Calls to the same task are serialized and an ambiguous operation blocks later writes until owner reconciliation, same-id retry or tracking release. Check the Bot's task panel before manually repeating an uncertain follow-up. Owner retry is only allowed when T3 returned complete history and the original OAuth epoch is still active. Releasing OMB tracking does not stop or remove a T3 message.

Stop is sent only after a fresh status read confirms an accepted, running or waiting Thread; it uses T3's interrupt tool and checks status again. T3 0.1.16 exposes no dedicated resume tool. A later queued message is not presented as resuming the interrupted run. New task starts are serialized per Environment/Project and blocked while a same-Project task is active or unknown because per-Thread worktree isolation was not verified.

## Harness/model selection and handoff

In Bot settings, refresh the Research T3 capability catalog before changing a Bot's model policy. Disabled and unknown providers remain visible; a model is selectable only when T3 returns it (search if `omittedModels` is nonzero). Save exact model options, the per-Bot default, allowed candidates and priority. The default is used for new tasks; without a per-Bot policy, the connection fallback or T3 Project default remains available.

Automatic switching is off by default. The owner may enable it only for listed candidates and selected conditions. Capability-confirmed unavailable defaults can select an already approved backup before a new launch. OpenMausBot never automatically replays accepted or `unknown` work. A runtime error after T3 accepted the Thread may reflect partial work; inspect the T3 Thread, then choose a candidate manually. A provider quota/balance not reported by T3 is shown as unknown, not estimated.

Manual model switching is available on a task only after a fresh read confirms `completed`, `failed` or `stopped`, with no uncertain queued follow-up. `Configure this Thread` calls T3's `t3_thread_configure` for a model change within the confirmed current provider. A different or unconfirmed provider uses `handoff`, which creates a new Thread in the same pinned Project. It saves a structured JSON file and a Markdown view under OpenMausBot's private data folder `research-t3-handoffs`, sends the Markdown to the target Thread, and records source/target task lineage. The source Thread and T3 history are retained. The package reads T3's message and activity views, but activity is allowlisted because it also contains reasoning; command lines and error text are redacted, command outputs, file diff bodies and arbitrary tool I/O are omitted. Review the package for omissions: T3 does not provide a Git commit or attachments here, so unavailable fields remain explicit.

If a task reports an explicit failure category and an approved alternative is configured, the UI may preselect that alternative; applying it is still a person action. Changing runtime mode does not raise OAuth or harness permissions. Approval-required remains the runtime default, and T3/provider checks remain authoritative.

The current official outside-agents docs describe MCP event poll/stream/subscribe support for newer T3 servers. These settings do not enable it on 0.1.16; after upgrading, re-check `tools/list`, MCP capabilities and event schemas before considering an event adapter. Do not change the poll intervals by editing a project setting; they are bounded server policy.

## The 30-day token

The MCP access token OpenMausBot obtains lasts 2,592,000 seconds (30 days) and cannot be refreshed. Reconnect from Bot
settings before it expires (day 25 is a good habit). A reconnect starts a new OAuth session, which resets the
`clientRequestId` namespace. Reconcile an unknown task first or release OpenMausBot tracking before reconnecting. A
released task stays `unknown`, loses its stored retry payload and may still be running in T3; release does not interrupt
it. OpenMausBot never auto-retries an unknown launch. An owner retry is available only under the original OAuth epoch
and reuses the same request id after a read-only T3 thread-list check. Stopping, restarting or reinstalling the server does not invalidate the token; wiping
`~/.t3-research` does (new environment id).

## Updating

- The shim `~/.local/bin/t3` execs a versioned binary under the development T3's runtime directory
  (`~/.t3/runtime/versions/<version>/t3`). Updating the development T3 therefore changes the research server's binary too,
  at its next restart. The research data stays separate, but the binary is shared.
- To update on purpose: `research-t3 stop`, update T3, `research-t3 start`, `research-t3 status` and compare
  `serverVersion`. A newer server may migrate `~/.t3-research`; plan on no downgrade (keep a copy of the base dir
  first if that matters).
- T3's MCP sessions are in memory; after a restart OpenMausBot initializes again. A new version may change tool schemas
  or the OAuth flow: the connector reports "unsupported by this T3 version" rather than guessing.
- If the old versioned directory is deleted while the shim still points at it, the service fails to start (`logs --stream
  err`); fix the shim, then `start`. To pin a version instead, pass `--t3-bin` with the versioned binary and
  `install --yes`.
- Moved `claude` or `codex`, or a new `PATH` layout: run `install --yes` again to regenerate the plist.

## What this separates, and what it does not

Separated: base dir, database, secrets, environment id, logs, port, launchd label, and the workspace the server runs in.
The development T3 never sees research Projects or Threads, and the research server never sees yours.

Not separated: this is not credential or OS separation. The research server, and the `claude` and `codex` processes it
starts, run as your macOS user with `HOME` set to your real home, so they read the same provider sign-ins and config
(`~/.claude`, `~/.codex`), and can read or write anything your user can, whatever the workspace is. The workspace is a
working directory, not a sandbox. The runtime mode cap bounds what the Bot can ask for; it does not contain what an
approved thread can do. The `t3` binary is shared with the development install, as above. If you need real isolation, run
the server as a separate macOS user or in a VM; this runbook does not do that.

## Not verified under real launchd

Everything here was written and tested without ever loading the plist into launchd or touching the real
`~/Library/LaunchAgents`, `~/.t3` or `~/.t3-research`. Tests use a temp `HOME`, a fake `t3` shim, an injected `launchctl`,
and a fake HTTP server. Specifically unverified:

- `launchctl bootstrap`, `bootout`, `kickstart` and `print` against the real research label, including the
  `gui/<uid>` domain choice and how `print` output is parsed for `state` and `pid`.
- That the plist loads (`plutil -lint`, which the tests run on a generated copy, checks syntax only), that `Umask` takes
  effect, the path and rotation behavior of T3's own `server.log`, and that `RunAtLoad`,
  `KeepAlive`, `ThrottleInterval` and `ExitTimeOut` behave as intended for `t3 serve`, including the stop sequence.
- That the launchd-started `t3 serve` prints its pairing URL into `stdout.log`. T3's help says only the background service
  mode does not print it; `t3 pair --base-dir` is the fallback shown in step 5.
- The real shapes of `server-runtime.json` and `/.well-known/t3/environment`: `status` reads the environment id
  (`environmentId`, also nested under `environment`) and version (`serverVersion` or `version`) tolerantly, and prints only an
  allow-list of `server-runtime.json` fields. Check the first real `status` output.
- That the plist environment overrides everything launchd's user domain may hold: variables set with `launchctl setenv`
  are inherited by jobs, and only `HOME`, `PATH` and `T3CODE_HOME` are overridden. Run `launchctl getenv T3CODE_LAN` before
  the first install; it must print nothing.
- Port conflict detection: it connects, then binds, on `127.0.0.1`. A listener bound to a specific other interface is not
  detected.
- Behavior across macOS sleep, logout/login and reboot.

## Tests

`pnpm exec vitest run scripts/research-t3` runs the CLI against a temp `HOME`, a fake `t3` shim that fails the test if it is
ever executed, an injected launchctl whose calls are asserted, and a fake HTTP server. It covers plist content, the dry-run
default, refusal of port 3773 and the development base dir and label, environment scrubbing, status output, health rows,
log rotation, `stage-check` against a fake app folder with an injected `codesign`, and that the dev T3 (its directory,
label and port) is never touched.

## Deployment and rollback

Pointers: back up the OpenMausBot data directory and the current app bundle, and keep `~/.t3-research` whole (stop the
research server before copying it). Restoring the previous app is described below; removing the service is
`uninstall --yes`, which keeps the data.

Phase 4 has not been deployed. No production launchd job, OpenMausBot installation, development T3 configuration, SSH host or cloud resource was changed during validation. Do not treat a build or test fixture as an installed release.

Before a separately approved deployment:

1. Save a copy of the current Personal app bundle and back up the OpenMausBot data directory using its normal shutdown/backup procedure. Keep the Research T3 base directory and its `environmentId` intact; it is a separate state store.
2. Record the current app version, Research T3 version/environment id, bound Bot/Project IDs, and any `unknown` tasks. Reconcile unknown launches before changing OAuth sessions; releasing OpenMausBot tracking never stops a T3 Thread.
3. Install only the reviewed Personal build with the existing Personal packaging/runtime update mechanism. Do not point the connector at the development T3 and do not register the launchd plist until the owner approves the service change.
4. Recheck the Research T3 environment id, project binding, task list, app signature and companion connection after installation.

For app-only rollback, restore the saved Personal app version using the existing Personal runtime/update mechanism. Preserve OpenMausBot data and the Research T3 base directory so task history, OAuth epoch and environment identity remain available. If a later app version changes the Research T3 settings schema, first confirm its migration supports downgrade; do not overwrite or delete the data files to force a rollback. An app rollback does not stop active T3 Threads. Stopping Research T3 is a separate, owner-approved service operation. Since no production service was installed for this Phase 2 review, there is currently no production launchd state to roll back.

Phase 1 validation is in [phase1-final-validation.md](phase1-final-validation.md). Phase 2 protocol and lifecycle behavior are in [phase2-spec.md](phase2-spec.md), Phase 3 handoff behavior is in [phase3-spec.md](phase3-spec.md), and Phase 4 compute behavior is in [phase4-spec.md](phase4-spec.md). Validation records are linked from [handoff-backend.md](handoff-backend.md).

## Compute resources and experiments

Phase 4 has not been installed or enabled against a real host/provider. The owner must register a resource profile through the owner-only compute API and verify its provider identity and capability list before adding it to a Bot's allowlist. SSH profiles require an absolute identity path with mode 0600 or stricter, an owner-owned known-hosts file with strict host-key verification, a fixed registered host and an owner-selected remote job root. The account/container receives the command's normal OS permissions; profile allowlisting is not a sandbox.

Cloud profiles retain a provider credential in the owner-private `research-compute-secrets.json` file (0600). Do not paste API keys or SSH key contents into a Bot conversation, handoff, issue or log. The UI reports credential presence only. Remove a profile only after all associated experiments are terminal and provisioning records are reconciled. A provider's 404/resource absence is not a complete billing statement; persistent storage, bandwidth or delayed charges may remain.

Before letting a research Bot submit a job, configure the policy allowlist, per-job cap, rolling-period budget, TTL, concurrency and instance limits. Set `allowBotSubmit` only for a Bot that should submit code. `allowPaidProvisioning` alone does not buy anything: the owner must also call the per-instance create action with `confirmCharges: true` and a maximum estimate. The server queries provider pricing and rejects creation if the quote is unavailable or above the configured ceiling. A quote is not a bill, and the budget includes the owner-configured ancillary reserve.

For a request that times out, inspect the experiment/provision ledger by its existing ID and reconcile with the provider. `unknown` means the request may have been accepted. Never create another client request ID until the existing operation is explicitly resolved. The owner may resolve a provisioning operation as absent or adopt a provider-confirmed ID. Reconciliation does not repeat a create.

Keep the four lifecycle actions separate:

1. Cancel a job to request process termination; read status later to confirm it stopped.
2. Terminate an instance to request cloud deletion; this can affect a running job.
3. Verify billing stop to query the provider for resource absence; this is not a settled account charge.
4. Untrack to hide it from OpenMausBot lists/notifications only. It does not stop the job, instance or billing.

The server monitor runs alongside the Research T3 poller. It does not call an LLM, create a replacement job, renew credentials or auto-start an instance. It collects only provider/supervisor fields and explicit `OMB_METRIC` / `OMB_PROGRESS` lines. Unsupported metrics, checkpoint/artifact retrieval, and SSH/cloud actual cost remain `unknown`/unavailable. At present `autoStopOnBudget` requests job cancellation only when the owner enables it; it does not itself terminate an instance.

No real SSH, RunPod, Vast.ai or Colab operation was included in Phase 4 fixture validation. Treat provider schemas and billing semantics as requiring review against the current provider documentation before connecting credentials. See [phase4-validation.md](phase4-validation.md) for the exact check results.

## Project records and manifests

Owner-only routes under a bound Bot. The records root is the bound Project's workspace folder.

| Route | What it does |
| --- | --- |
| `GET /api/bots/:botId/research-records` | Index of the standard files and folders that exist (no contents), and a dry-run plan of what init would create |
| `POST /api/bots/:botId/research-records/init` `{"dryRun": true\|false}` | Creates only the missing standard items. It never overwrites, edits or deletes; a conflict blocks all of it (409) |
| `POST /api/bots/:botId/research-records/read` `{"paths": [...], "maxBytes": n}` | Redacted contents of the named files only, with refusals listed by path and reason |
| `POST /api/bots/:botId/research-records/manifest` `{"experimentId": "exp_..."}` | Writes `experiments/<id>/reproducibility.json` and `.md` for one of the Bot's own experiments. Refuses to overwrite (409 `manifest_exists`) |

None of these runs a model, a task or a compute action. Fields the experiment record does not hold (purpose, hypothesis,
code commit, dataset, seed, run command) are written as `unknown` with a reason; the owner cannot fill them through the
routes yet. Details and limits are in [phase6-records.md](phase6-records.md).

There is no UI for records, the manifest, backups or restore in Phase 6. Use the routes or the CLI.

## Production introduction checklist

Phase 6 is not deployed. The steps below are separate, owner-approved actions. Nothing in the Phase 6 work performed the
production steps; each one must be done and checked in order.

1. **Review and merge.** Review `feat/research-t3-phase6` and [phase6-validation.md](phase6-validation.md). Merge into `main`
   only with approval. Nothing has been merged or pushed.
2. **Build and stage the Personal app** from the merged commit with
   `OMB_PERSONAL_BASE_APP='/Applications/OpenMausBot Personal.app' node scripts/personal-build-app.mjs`. It builds into
   `.privacy-dev/personal-build/<id>/` and installs nothing. Run `node scripts/research-t3/stage-check.mjs "<that .app>"`
   and require every row `ok`. Install only through the existing Personal install mechanism, after approval, and keep a copy
   of the current bundle first.
3. **Register the launchd job** only after approval. Run `node scripts/research-t3/cli.mjs install` (dry run) and read the
   plan. Check the plist with `plutil -lint`. Then `install --yes` with the production base directory, port 3774 and label
   `com.sora.t3code.research`. Afterwards run `health` and require exit 0. Never use port 3773, `~/.t3` or the dev label.
4. **Smoke-test the packaged app** by a real launch of the installed bundle. Confirm `GET /api/research-t3/health` answers
   for the owner, the bound Bot's research task list loads, the companion does not reach research routes, and nothing
   connects to port 3773. Record what was seen; a build or a fixture is not evidence of this step.
5. **Rollback.**
   - App: restore the saved bundle through the existing Personal runtime mechanism. Data stays.
   - Service: `node scripts/research-t3/cli.mjs stop` keeps the plist, so it returns at login. `uninstall --yes` removes the
     plist and keeps the data and logs.
   - Data: restore a backup with a dry run first, then `overwrite: true`; each replaced file keeps a `.bak-<time>` copy.
     Never delete a data directory to force a rollback.
   - Downgrade: an older build does not accept `restoredHold`. Reconcile held tasks before going back.
   - Stopping never stops a T3 Thread or a compute job; check them separately.

## Native iOS update note

The repository has no native iPhone or Android source (removed in `0d6708c56a`). Phase 6 did not change the Companion
allowlist: research routes, including health, backups, restore and records, refuse paired-device requests with
403 `owner_required`. A native client built later must not add research routes to its allowlist, and must keep its
research surface at zero. This was checked by reading the code, not on a device.

A paired phone is refused (409, `code: "research_bound"`) when it asks to delete a bot that Research T3 is bound to. The
three routes are `DELETE /api/bots/:id`, approving a team-setup deletion, and undoing a team setup that created the bot.
The Mac's owner can still delete such a bot. Unbind it on the Mac first if a phone should not decide this. The check is
a mistake guard, not a boundary against a local process that can forge the companion header.
