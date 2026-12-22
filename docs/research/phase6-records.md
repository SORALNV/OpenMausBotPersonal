# Research T3 Phase 6: project records and reproducibility

Two server modules over a bound research workspace. Owner-only routes call them (see [operations.md](operations.md#project-records-and-manifests)); there is no research tool for Bots and no UI.

| Module | Role |
| --- | --- |
| `server/research-t3/records/` | Standard project layout, non-destructive init, index and selective read |
| `server/research-t3/repro/` | Reproducibility manifest for one experiment, as JSON and Markdown |

## Layout

Files: `AGENTS.md`, `RESEARCH.md`. Directories: `memory/`, `papers/`, `src/`, `experiments/`, `configs/`, `results/`, `logs/`, `checkpoints/`, `handoffs/`, `reports/`.

`handoffs/` is a folder in the user's project. It is not the owner-private handoff storage, and nothing copies handoff packages into it.

## Paths

Every path goes through `resolveInside(workspaceRoot, relative)`. It refuses absolute paths, `..`, `.`, empty segments, backslashes, NUL bytes, any existing part that is a symlink leading outside the root (dangling links included), and a root that is itself a symlink. A symlinked ancestor of the root is allowed. The caller passes the binding's stored real path.

The check is not atomic: a process that changes the tree between the check and the use can get past it.

## Non-destructive rules

- `planInit(root)` reads only. It returns `create` or `keep` per item, plus conflicts: a file where a folder is required, the reverse, or a path that cannot be used safely.
- `applyInit(root, plan)` inspects the workspace again. Any conflict blocks all of it. It creates only missing items the plan listed, opens files exclusively, and never overwrites, edits or deletes. Kept items keep their contents and mode.
- New Markdown files hold one header comment. New folders are mode 0755.
- `writeManifest` never replaces or deletes. If either manifest file exists it returns `manifest_exists`. If the second write fails (`write_failed`) the first file stays, and the owner removes it before retrying.

## Selective read

- `buildIndex(root)` lists the standard files and folders that exist: path, kind, size, modified time. No contents, and no listing of what is inside a folder.
- `readSelection(root, { paths, maxBytes })` returns only the named files. A path must be one of the two files or a file under a standard folder. The path as asked and as resolved must both qualify.
- Refused, with a reason: hidden names, hard links, non-files, NUL bytes (binary), files over 2 MB, a private key block with no end, paths past the first 100, and anything after the byte cap is used up.
- `maxBytes` caps the total returned, at most 1,000,000. A file cut by the cap says `truncated`.
- Each file is redacted whole, then cut, with the record redaction (`redactRecordText` in `shared/redact.ts`). Redaction matches known shapes only; it is not a guarantee that a file holds no secret. A quoted value with spaces (`PASSWORD="a b"`) is masked whole; a probe found it was partly visible before commit `5d280d30a2`. Other unquoted shapes are still matched by their own rules, so a credential in an unfamiliar format is not caught.

## Manifest

`buildManifest(experimentRecord, extras)` returns `version: 1`. Each field that may be absent is `{ value, unknownReason }`: a value, or null with the reason. No number defaults to zero. The Markdown page is rendered from the same object.

| Field | Source | When unknown |
| --- | --- | --- |
| Experiment id, title, status, provider, resource, remote job, executable, created, updated | Record | Always present |
| Started, finished | Record | Not recorded on this experiment |
| Research purpose, hypothesis | None | Always: the experiment record has no such field |
| Code commit, dirty flag | Caller | Not supplied; the server never runs git |
| Dataset and model names and versions, hyperparameters, seed | Caller | Not supplied |
| GPU, hardware, CUDA, software versions | Caller | Not supplied |
| Run command | Caller | Not supplied; the record keeps the executable and a request hash, not the arguments |
| Log references, decision notes, artifact references | Caller | Not supplied |
| Results | `metricHistory` only: sample count, first and last time, latest value of each metric | No sample recorded; per metric, no sample had a value |
| Estimated cost | Record | No estimate recorded (for example Colab) |
| Measured cost | Record | No current adapter reports a settled cost |
| Failure reason | Record `error`, only when status is `failed` | Not failed, or no reason recorded |
| Checkpoint references | Record | Adapter cannot retrieve checkpoints, or none recorded |

`writeManifest(root, manifest)` writes `experiments/<experimentId>/reproducibility.json` and `.md`; the id must match `exp_[0-9a-f]{16}`. Every string and key is redacted first. A value is also masked when it is only recognisable beside its object key (`api_key`) or the argument before it (`--token`); this can mask harmless values such as an `eos_token` string. `redactedCount` is the number masked. Files named by a key path are never opened.

## Not implemented

- No automatic git, artifact download or checkpoint retrieval.
- No research tool for Bots and no UI for records or manifests.
- Nothing fills the caller-supplied manifest fields.
- No update or regeneration of an existing manifest.
