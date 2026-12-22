import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";
import { ResearchError } from "./errors.ts";
import {
  clipText, credentialsFileSchema, MAX_LEDGER_BYTES, MAX_TASKS, settingsFileSchema, taskSchema, tasksFileSchema,
  type Binding, type Connection, type Credentials, type CredentialsFile, type DisabledReason, type ModelPolicy, type ModelSelection, type ResearchTask, type SettingsFile, type T3RuntimeMode, type TasksFile,
} from "./schemas.ts";

const MAX_FILE_BYTES = 8_000_000;

/** One owner-private JSON file: strict reads (owner, 0600, single link, not a link, bounded), schema-checked, atomic writes. */
class PrivateJson<T> {
  readonly path: string;
  private readonly schema: z.ZodType<T>;
  private readonly empty: T;
  constructor(path: string, schema: z.ZodType<T>, empty: T) { this.path = path; this.schema = schema; this.empty = empty; }

  load(): T {
    if (!existsSync(this.path)) return this.empty;
    const info = lstatSync(this.path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > MAX_FILE_BYTES) {
      throw new Error("not an owner-private file");
    }
    return this.schema.parse(JSON.parse(readFileSync(this.path, "utf8")));
  }

  save(value: T): void { writeFileAtomic(this.path, JSON.stringify(value), { mode: 0o600 }); }
}

export type StoreStatus = { ok: true } | { ok: false; reason: string };

/**
 * The research T3 integration's three private files. A malformed or foreign file makes the whole store unavailable:
 * nothing is read from it, nothing is written over it, and every operation refuses until the owner repairs the file.
 */
export class ResearchT3Store {
  private readonly settings: PrivateJson<SettingsFile>;
  private readonly creds: PrivateJson<CredentialsFile>;
  private readonly ledger: PrivateJson<TasksFile>;
  private file: SettingsFile = { version: 2, connection: null, bindings: [] };
  private credentials: Credentials | null = null;
  private tasks: ResearchTask[] = [];
  private failure: string | null = null;
  private readonly now: () => number;

  private readonly directory: string;

  constructor(directory: string, now: () => number = Date.now) {
    this.now = now;
    this.directory = directory;
    this.settings = new PrivateJson(join(directory, "research-t3.json"), settingsFileSchema, this.file);
    this.creds = new PrivateJson(join(directory, "research-t3-credentials.json"), credentialsFileSchema, { version: 2, credentials: null });
    this.ledger = new PrivateJson(join(directory, "research-t3-tasks.json"), tasksFileSchema, { version: 1, tasks: [] });
    this.reload();
  }

  /** Reads the three files again, replacing everything held in memory. */
  reload(): void {
    const directory = this.directory;
    this.failure = null;
    this.file = { version: 2, connection: null, bindings: [] }; this.credentials = null; this.tasks = [];
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const info = lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.()) throw new Error("directory is not the owner's");
      if (lstatSync(realpathSync(directory)).mode & 0o077) throw new Error("directory is not owner-private");
    } catch { this.failure = "The research T3 storage folder is not owner-private."; return; }
    try {
      this.file = this.settings.load();
      this.credentials = this.creds.load().credentials;
      this.tasks = this.ledger.load().tasks;
    } catch {
      this.failure = "A research T3 file is malformed or not owner-private. Nothing was changed; repair or remove it to continue.";
      this.file = { version: 2, connection: null, bindings: [] }; this.credentials = null; this.tasks = [];
    }
  }

  status(): StoreStatus { return this.failure ? { ok: false, reason: this.failure } : { ok: true } }
  private writable(): void { if (this.failure) throw new ResearchError("store_unavailable", this.failure); }

  connection(): Connection | null { return this.file.connection ? { ...this.file.connection } : null; }
  currentCredentials(): Credentials | null { return this.credentials ? { ...this.credentials } : null; }
  bindings(): Binding[] { return this.file.bindings.map((binding) => ({ ...binding })); }
  binding(botId: string): Binding | undefined { const found = this.file.bindings.find((binding) => binding.botId === botId); return found && { ...found }; }

  private saveSettings(next: SettingsFile): void { this.settings.save(next); this.file = next; }

  setConnection(next: Connection): void {
    this.writable();
    const bindings = this.file.bindings.map((binding): Binding => binding.enabled && next.environmentId && binding.environmentId !== next.environmentId
      ? { ...binding, enabled: false, disabledReason: "environment-changed", updatedAt: this.now(), revision: binding.revision + 1 } : binding);
    this.saveSettings({ ...this.file, connection: next, bindings });
  }

  /** Disconnect forgets the token only; the pinned server and the bindings stay so a reconnect resumes them. */
  setCredentials(next: Credentials | null): void {
    this.writable();
    this.creds.save({ version: 2, credentials: next });
    this.credentials = next;
  }

  /** The one write path for bindings: unique per bot, and one project belongs to at most one enabled binding. */
  putBinding(input: { botId: string; environmentId: string; projectId: string; workspacePath: string; runtimeMode?: Binding["runtimeMode"]; purpose?: string; modelPolicy?: ModelPolicy | null }, expectedRevision?: number): Binding {
    this.writable();
    const existing = this.file.bindings.find((binding) => binding.botId === input.botId) as Binding | undefined;
    if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) throw new ResearchError("conflict", "The binding changed since it was read. Reload and try again.");
    const taken = this.file.bindings.find((binding) => binding.enabled && binding.botId !== input.botId && binding.environmentId === input.environmentId && binding.projectId === input.projectId);
    if (taken) throw new ResearchError("project_taken", "That project is already bound to another Bot.");
    const at = this.now();
    const next: Binding = { botId: input.botId, environmentId: input.environmentId, projectId: input.projectId, workspacePath: input.workspacePath,
      runtimeMode: input.runtimeMode ?? existing?.runtimeMode ?? "approval-required", enabled: true,
      ...(input.purpose !== undefined ? (input.purpose ? { purpose: input.purpose } : {}) : existing?.purpose ? { purpose: existing.purpose } : {}),
      ...(input.modelPolicy !== undefined ? (input.modelPolicy ? { modelPolicy: input.modelPolicy } : {}) : existing?.modelPolicy ? { modelPolicy: existing.modelPolicy } : {}),
      createdAt: existing?.createdAt ?? at, updatedAt: at, revision: (existing?.revision ?? 0) + 1 };
    this.saveSettings({ ...this.file, bindings: [...this.file.bindings.filter((binding) => binding.botId !== input.botId), next] });
    return { ...next };
  }

  /** Disabling keeps the record (and its history); it never rewrites the project or folder it pointed at. */
  disableBinding(botId: string, reason: DisabledReason): boolean {
    const existing = this.file.bindings.find((binding) => binding.botId === botId);
    if (!existing?.enabled) return false;
    this.writable();
    const next: Binding = { ...existing, enabled: false, disabledReason: reason, updatedAt: this.now(), revision: existing.revision + 1 };
    this.saveSettings({ ...this.file, bindings: this.file.bindings.map((binding) => binding.botId === botId ? next : binding) });
    return true;
  }

  task(id: string): ResearchTask | undefined { const found = this.tasks.find((task) => task.id === id); return found && { ...found }; }
  allTasks(): ResearchTask[] { return this.tasks.map((task) => ({ ...task })); }
  tasksFor(botId: string, environmentId: string, projectId: string): ResearchTask[] {
    return this.tasks.filter((task) => task.botId === botId && task.environmentId === environmentId && task.projectId === projectId).map((task) => ({ ...task }));
  }

  /** The row is durable before the caller touches the network, so a crash mid-launch leaves a task to reconcile, never a lost thread. */
  createTask(input: { botId: string; environmentId: string; projectId: string; sessionEpoch: string; title: string; pendingMessage: string; runtimeMode: T3RuntimeMode; effectiveRuntimeMode: T3RuntimeMode;
    sourceInstructions?: string; modelSelection?: ModelSelection; handoffId?: string; handoffFromTaskId?: string }): ResearchTask {
    this.writable();
    const id = `rt_${randomBytes(8).toString("hex")}`, at = this.now();
    const task: ResearchTask = { id, botId: input.botId, environmentId: input.environmentId, projectId: input.projectId, clientRequestId: `omb-${id}`,
      sessionEpoch: input.sessionEpoch, title: input.title, status: "pending-launch", createdAt: at, updatedAt: at, pendingMessage: input.pendingMessage,
      ...(input.sourceInstructions ? { sourceInstructions: input.sourceInstructions } : {}), ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      ...(input.handoffId ? { handoffId: input.handoffId } : {}), ...(input.handoffFromTaskId ? { handoffFromTaskId: input.handoffFromTaskId } : {}),
      ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}), ...(input.effectiveRuntimeMode ? { effectiveRuntimeMode: input.effectiveRuntimeMode } : {}) };
    const next = [...this.tasks, task], bytes = Buffer.byteLength(JSON.stringify({ version: 1, tasks: next }));
    if (next.length > MAX_TASKS || bytes > MAX_LEDGER_BYTES) {
      throw new ResearchError("ledger_full", `The research task ledger is full (${this.tasks.length} tasks). The owner can free space with POST /api/research-t3/tasks/prune (finished tasks) and POST /api/research-t3/tasks/<taskId>/release-tracking (unknown launches).`);
    }
    this.persistTasks(next);
    return { ...task };
  }

  /**
   * Updates a task. Text from T3 is clipped first and the result must still satisfy the ledger schema, so no reply
   * can leave a file the next start refuses. A patch that changes nothing writes nothing; a new lastSeenAt alone is kept in memory.
   */
  patchTask(id: string, patch: Partial<Omit<ResearchTask, "id" | "botId" | "environmentId" | "projectId" | "clientRequestId" | "createdAt">>): ResearchTask {
    this.writable();
    const existing = this.tasks.find((task) => task.id === id);
    if (!existing) throw new ResearchError("task_not_found", "No such research task.");
    const cleaned = { ...patch };
    if (cleaned.t3Status !== undefined) cleaned.t3Status = clipText(cleaned.t3Status, 60) || undefined;
    if (cleaned.error !== undefined) cleaned.error = clipText(cleaned.error, 600) || undefined;
    if (cleaned.note !== undefined) cleaned.note = clipText(cleaned.note, 400) || undefined;
    if (cleaned.resultText !== undefined) cleaned.resultText = clipText(cleaned.resultText, 4000) || undefined;
    const merged = { ...existing, ...cleaned } as Record<string, unknown>;
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
    const keys = new Set([...Object.keys(existing), ...Object.keys(merged)]);
    const changed = [...keys].filter((key) => key !== "updatedAt" && key !== "lastSeenAt" && JSON.stringify((existing as Record<string, unknown>)[key]) !== JSON.stringify(merged[key]));
    if (!changed.length) {
      if (merged.lastSeenAt !== existing.lastSeenAt) this.tasks = this.tasks.map((task) => task.id === id ? { ...task, ...(merged.lastSeenAt === undefined ? {} : { lastSeenAt: merged.lastSeenAt as number }) } : task);
      return { ...(this.tasks.find((task) => task.id === id) ?? existing) };
    }
    merged.updatedAt = this.now();
    const parsed = taskSchema.safeParse(merged);
    if (!parsed.success) throw new ResearchError("t3_error", "T3 sent a value the research task ledger cannot store, so the task was not updated.");
    this.persistTasks(this.tasks.map((task) => task.id === id ? parsed.data : task));
    return { ...parsed.data };
  }

  /** Removes ledger rows. Callers decide which: finished tasks (prune) are the only ones the owner route offers. */
  removeTasks(ids: readonly string[]): number {
    this.writable();
    const drop = new Set(ids), next = this.tasks.filter((task) => !drop.has(task.id)), removed = this.tasks.length - next.length;
    if (removed) this.persistTasks(next);
    return removed;
  }

  private persistTasks(next: ResearchTask[]): void { this.ledger.save({ version: 1, tasks: next }); this.tasks = next; }
}
