## Health, backup and restore

All four routes are owner-only, like the other `/api/research-t3` routes.

### Health check

`GET /api/research-t3/health` returns `{ok, checkedAt, checks:[{id, status, detail}]}`. `status` is `ok`, `warn`,
`fail` or `unknown`. `ok` is true only when every check is `ok`; `unknown` never counts as healthy.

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

When the token expires, each bound Bot's main conversation gets one notice (per sign-in). Nothing is sent to T3 with an
expired token and no other address is tried.

### Backups

`POST /api/research-t3/backups` writes `<research base folder>/openmausbot-backups/backup-<time>-<id>.json` (0600, folder
0700). It holds the connection settings, bindings, task ledger, compute ledger, experiment records and notification
cursors. It never holds the T3 token or a compute provider credential. It does hold task instructions and T3 result
excerpts, so treat it as private. Export is refused while storage is damaged, or if a saved credential's value appears
inside a record. Handoff packages (`research-t3-handoffs`) are not included. If no readable connection is saved, the
default base folder `~/.t3-research` is used, so a custom base folder's backups are not listed until the settings file
is readable again. There is no automatic backup and no pruning.

`GET /api/research-t3/backups` lists `{name, size, createdAt}`.

### Restore

1. `POST /api/research-t3/restore` `{"bundle": "<name from the list>", "dryRun": true}` shows which files would be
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

### Rollback

The backup is data only and does not roll back the app. To undo a restore, stop OpenMausBot and copy the `.bak-<time>`
files over the live ones. An older app version does not accept ledgers containing `restoredHold`: reconcile every held
task (and cancel or untrack held experiments, or restore the `.bak` files) before installing an older build. Stopping or
rolling back the app never stops T3 Threads or compute jobs.
