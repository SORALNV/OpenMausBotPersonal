import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";
import { canonicalPath, isInsideOrSame, validResearchBaseDir } from "./base-dir.ts";
import { computeSettingsSchema, experimentsSchema } from "./compute/schemas.ts";
import type { ComputeStore } from "./compute/store.ts";
import { ResearchError } from "./errors.ts";
import { bindingSchema, connectionSchema, settingsFileSchema, tasksFileSchema, TASK_STATUSES, validateBaseUrl } from "./schemas.ts";
import type { ResearchT3Store } from "./store.ts";

const BACKUP_FOLDER = "openmausbot-backups";
const BUNDLE_NAME = /^backup-\d{8}T\d{9}Z-[0-9a-f]{4}\.json$/u;
const MAX_BUNDLE_BYTES = 32_000_000;
const HELD_TASK = new Set<string>(TASK_STATUSES.filter((status) => !["completed", "failed", "stopped"].includes(status)));
const HELD_EXPERIMENT = new Set<string>(["reserved", "submitting", "running", "stalled", "unknown"]);

const keys = z.array(z.string().max(200)).max(100);
export const bundleSchema = z.strictObject({
  version: z.literal(1),
  createdAt: z.iso.datetime(),
  settings: z.strictObject({ connection: connectionSchema.nullable() }),
  bindings: z.array(bindingSchema).max(500),
  tasks: tasksFileSchema,
  compute: computeSettingsSchema,
  experiments: experimentsSchema,
  cursors: z.strictObject({
    tasks: z.array(z.strictObject({ taskId: z.string(), notificationKeys: keys, notificationPending: z.boolean(), connectionNotificationPending: z.boolean(), lastRunId: z.string().max(300).optional() })),
    experiments: z.array(z.strictObject({ experimentId: z.string(), notificationKeys: keys })),
  }),
});
export type Bundle = z.infer<typeof bundleSchema>;

export interface BackupStores { research: ResearchT3Store; compute: ComputeStore }
export interface BackupDeps extends BackupStores {
  /** The folder the live research files are in. */
  directory: string;
  home: string;
  botExists(botId: string): boolean;
  now(): number;
}

/** The saved settings, read on their own so a damaged ledger elsewhere does not move where backups are looked for. */
function savedSettings(directory: string): z.infer<typeof settingsFileSchema> | null {
  try { return settingsFileSchema.parse(JSON.parse(readFileSync(join(directory, "research-t3.json"), "utf8"))); } catch { return null; }
}

/** `<research base folder>/openmausbot-backups`; the default base folder when no readable connection names one. */
export function backupDirectory(directory: string, home: string): string {
  const configured = savedSettings(directory)?.connection?.baseDir;
  return join(validResearchBaseDir(configured ?? join(home, ".t3-research"), home), BACKUP_FOLDER);
}

function privateBackupDirectory(directory: string, home: string): string {
  const target = backupDirectory(directory, home), canonical = canonicalPath(target);
  if ((savedSettings(directory)?.bindings ?? []).some((binding) => isInsideOrSame(canonical, canonicalPath(binding.workspacePath)))) {
    throw new ResearchError("workspace_invalid", "The research base folder is inside a Project workspace, so no backup is kept there.");
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const info = lstatSync(target);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.()) throw new ResearchError("store_unavailable", "The backup folder is not an owner-private folder.");
  if (info.mode & 0o077) chmodSync(target, 0o700);
  return target;
}

/** Everything the research integration persists, without any credential. */
export function exportBundle(stores: BackupStores, opts: { now: number }): Bundle {
  for (const status of [stores.research.status(), stores.compute.status()]) if (!status.ok) throw new ResearchError("store_unavailable", status.reason);
  const tasks = stores.research.allTasks(), { settings, experiments } = stores.compute.ledger();
  return bundleSchema.parse({
    version: 1,
    createdAt: new Date(opts.now).toISOString(),
    settings: { connection: stores.research.connection() },
    bindings: stores.research.bindings(),
    tasks: { version: 1, tasks },
    compute: settings,
    experiments: { version: 1, experiments },
    cursors: {
      tasks: tasks.map((task) => ({ taskId: task.id, notificationKeys: task.notificationKeys ?? [], notificationPending: task.notificationPending === true,
        connectionNotificationPending: task.connectionNotificationPending === true, ...(task.lastRunId ? { lastRunId: task.lastRunId } : {}) })),
      experiments: experiments.map((experiment) => ({ experimentId: experiment.id, notificationKeys: experiment.notificationKeys })),
    },
  });
}

/** A bundle file read the same strict way the live files are. */
function readBundle(path: string): Bundle {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > MAX_BUNDLE_BYTES) throw new Error("not private");
    return bundleSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new ResearchError("invalid_request", "That backup is damaged or not an owner-private file. Nothing was changed.");
  }
}

const createdAtOf = (name: string) => `${name.slice(7, 11)}-${name.slice(11, 13)}-${name.slice(13, 15)}T${name.slice(16, 18)}:${name.slice(18, 20)}:${name.slice(20, 22)}.${name.slice(22, 25)}Z`;

export function listBackups(deps: Pick<BackupDeps, "directory" | "home">): Array<{ name: string; size: number; createdAt: string }> {
  const folder = backupDirectory(deps.directory, deps.home);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => BUNDLE_NAME.test(name)).sort().reverse()
    .map((name) => ({ name, size: lstatSync(join(folder, name)).size, createdAt: createdAtOf(name) }));
}

export function writeBackup(deps: BackupDeps): { name: string; size: number; createdAt: string } {
  const now = deps.now(), bundle = exportBundle(deps, { now }), text = JSON.stringify(bundle);
  const secrets = [deps.research.currentCredentials()?.accessToken, ...deps.compute.secretValues()];
  // T3 output and held instructions are free text: a credential that ended up there must not be copied out.
  if (secrets.some((secret) => secret && text.includes(JSON.stringify(secret).slice(1, -1)))) {
    throw new ResearchError("secret_rejected", "A saved credential appears inside a research record, so no backup was written.");
  }
  if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES) throw new ResearchError("too_large", "The research records are too large for one backup.");
  const folder = privateBackupDirectory(deps.directory, deps.home);
  const name = `backup-${bundle.createdAt.replace(/[-:.]/gu, "")}-${randomBytes(2).toString("hex")}.json`;
  const path = join(folder, name);
  writeFileAtomic(path, text, { mode: 0o600 });
  try { readBundle(path); } catch (error) { unlinkSync(path); throw error; }
  return { name, size: Buffer.byteLength(text), createdAt: bundle.createdAt };
}

/** The live files a bundle replaces. Credential files are not among them. */
function restoredFiles(bundle: Bundle, { botExists, home }: BackupDeps, now: number): Array<{ file: string; content: string }> {
  const connection = bundle.settings.connection;
  // The same limits the settings form applies: a bundle cannot point the connector at the development server.
  if (connection) { validateBaseUrl(connection.baseUrl); validResearchBaseDir(connection.baseDir, home); }
  const bindings = bundle.bindings.map((binding) => binding.enabled && !botExists(binding.botId)
    ? { ...binding, enabled: false, disabledReason: "bot-deleted" as const, updatedAt: now, revision: binding.revision + 1 } : binding);
  const tasks = bundle.tasks.tasks.map((task) => HELD_TASK.has(task.status) || task.notificationPending || task.connectionNotificationPending ? { ...task, restoredHold: true } : task);
  const experiments = bundle.experiments.experiments.map((experiment) => HELD_EXPERIMENT.has(experiment.status) ? { ...experiment, restoredHold: true } : experiment);
  return [
    { file: "research-t3.json", content: JSON.stringify(settingsFileSchema.parse({ version: 2, connection, bindings })) },
    { file: "research-t3-tasks.json", content: JSON.stringify(tasksFileSchema.parse({ version: 1, tasks })) },
    { file: "research-compute.json", content: JSON.stringify(computeSettingsSchema.parse(bundle.compute)) },
    { file: "research-experiments.json", content: JSON.stringify(experimentsSchema.parse({ version: 1, experiments })) },
  ];
}

/** A request still on its way would write its answer into whatever replaced the ledger. */
function requestInFlight(stores: BackupStores): boolean {
  const { settings, experiments } = stores.compute.ledger();
  return stores.research.allTasks().some((task) => task.status === "pending-launch" && !task.restoredHold)
    || experiments.some((experiment) => experiment.status === "submitting" && !experiment.restoredHold)
    || settings.provisions.some((provision) => provision.status === "submitting");
}

export interface RestoreResult {
  bundle: string;
  dryRun: boolean;
  requiresOverwrite: boolean;
  files: Array<{ file: string; action: "create" | "replace"; backup?: string }>;
  /** False when a file outside the bundle (a credential file) still keeps research storage unavailable. */
  available?: boolean;
}

export function restoreBundle(deps: BackupDeps, name: string, opts: { dryRun: boolean; overwrite?: boolean }): RestoreResult {
  const folder = backupDirectory(deps.directory, deps.home);
  if (!BUNDLE_NAME.test(name)) throw new ResearchError("invalid_request", "Choose a backup by its name from the list.");
  if (!existsSync(folder) || !readdirSync(folder).includes(name)) throw new ResearchError("invalid_request", "There is no backup with that name.", { status: 404 });
  const bundle = readBundle(join(folder, name)), now = deps.now();
  const restored = restoredFiles(bundle, deps, now);
  const plan = restored.map(({ file, content }) => ({ file, content, path: join(deps.directory, file), live: existsSync(join(deps.directory, file)) }));
  const requiresOverwrite = plan.some((one) => one.live);
  const describe = (one: (typeof plan)[number]) => ({ file: one.file, action: one.live ? "replace" as const : "create" as const });
  if (opts.dryRun) return { bundle: name, dryRun: true, requiresOverwrite, files: plan.map(describe) };
  if (requiresOverwrite && !opts.overwrite) throw new ResearchError("conflict", "Research files already exist. Pass overwrite to replace them; each is copied to a .bak file first.");
  if (requestInFlight(deps)) throw new ResearchError("conflict", "A launch or submission is in flight. Try the restore again in a moment.");
  const stamp = new Date(now).toISOString().replace(/[-:.]/gu, "");
  // Every live file is copied aside before the first one is replaced.
  const saved = plan.map((one) => {
    if (!one.live) return { ...one, previous: undefined, backup: undefined };
    if (!lstatSync(one.path).isFile()) throw new ResearchError("store_unavailable", `${one.file} is not a plain file, so it was not replaced. Nothing was changed.`);
    const previous = readFileSync(one.path);
    let backup = `${one.file}.bak-${stamp}`;
    while (existsSync(join(deps.directory, backup))) backup += `-${randomBytes(2).toString("hex")}`;
    writeFileAtomic(join(deps.directory, backup), previous, { mode: 0o600 });
    return { ...one, previous, backup };
  });
  try {
    for (const one of saved) writeFileAtomic(one.path, one.content, { mode: 0o600 });
  } catch {
    for (const one of saved) {
      try { if (one.previous) writeFileAtomic(one.path, one.previous, { mode: 0o600 }); else unlinkSync(one.path); } catch { /* the .bak copy stays */ }
    }
    throw new ResearchError("store_unavailable", "The backup could not be written. The previous files were put back.");
  } finally { deps.research.reload(); deps.compute.reload(); }
  return { bundle: name, dryRun: false, requiresOverwrite, available: deps.research.status().ok && deps.compute.status().ok,
    files: saved.map((one) => ({ ...describe(one), ...(one.backup ? { backup: one.backup } : {}) })) };
}
