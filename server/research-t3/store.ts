import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";
import { ResearchError } from "./errors.ts";
import {
  credentialsFileSchema, MAX_TASKS, settingsFileSchema, tasksFileSchema,
  type Binding, type Connection, type Credentials, type DisabledReason, type ResearchTask, type SettingsFile, type TasksFile,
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
  private readonly creds: PrivateJson<{ version: 1; credentials: Credentials | null }>;
  private readonly ledger: PrivateJson<TasksFile>;
  private file: SettingsFile = { version: 1, connection: null, bindings: [] };
  private credentials: Credentials | null = null;
  private tasks: ResearchTask[] = [];
  private failure: string | null = null;
  private readonly now: () => number;

  constructor(directory: string, now: () => number = Date.now) {
    this.now = now;
    this.settings = new PrivateJson(join(directory, "research-t3.json"), settingsFileSchema, this.file);
    this.creds = new PrivateJson(join(directory, "research-t3-credentials.json"), credentialsFileSchema, { version: 1, credentials: null });
    this.ledger = new PrivateJson(join(directory, "research-t3-tasks.json"), tasksFileSchema, { version: 1, tasks: [] });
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
      this.file = { version: 1, connection: null, bindings: [] }; this.credentials = null; this.tasks = [];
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
    this.creds.save({ version: 1, credentials: next });
    this.credentials = next;
  }

  /** The one write path for bindings: unique per bot, and one project belongs to at most one enabled binding. */
  putBinding(input: { botId: string; environmentId: string; projectId: string; workspacePath: string }, expectedRevision?: number): Binding {
    this.writable();
    const existing = this.file.bindings.find((binding) => binding.botId === input.botId);
    if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) throw new ResearchError("conflict", "The binding changed since it was read. Reload and try again.");
    const taken = this.file.bindings.find((binding) => binding.enabled && binding.botId !== input.botId && binding.environmentId === input.environmentId && binding.projectId === input.projectId);
    if (taken) throw new ResearchError("project_taken", "That project is already bound to another Bot.");
    const at = this.now();
    const next: Binding = { botId: input.botId, environmentId: input.environmentId, projectId: input.projectId, workspacePath: input.workspacePath, enabled: true,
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
  createTask(input: { botId: string; environmentId: string; projectId: string; sessionEpoch: string; title: string; pendingMessage: string }): ResearchTask {
    this.writable();
    if (this.tasks.length >= MAX_TASKS) throw new ResearchError("conflict", "The research task ledger is full. The owner must clear old tasks first.");
    const id = `rt_${randomBytes(8).toString("hex")}`, at = this.now();
    const task: ResearchTask = { id, botId: input.botId, environmentId: input.environmentId, projectId: input.projectId, clientRequestId: `omb-${id}`,
      sessionEpoch: input.sessionEpoch, title: input.title, status: "pending-launch", createdAt: at, updatedAt: at, pendingMessage: input.pendingMessage };
    this.persistTasks([...this.tasks, task]);
    return { ...task };
  }

  patchTask(id: string, patch: Partial<Omit<ResearchTask, "id" | "botId" | "environmentId" | "projectId" | "clientRequestId" | "createdAt">>): ResearchTask {
    this.writable();
    const existing = this.tasks.find((task) => task.id === id);
    if (!existing) throw new ResearchError("task_not_found", "No such research task.");
    const next: ResearchTask = { ...existing, ...patch, updatedAt: this.now() };
    for (const key of Object.keys(next) as (keyof ResearchTask)[]) if (next[key] === undefined) delete next[key];
    this.persistTasks(this.tasks.map((task) => task.id === id ? next : task));
    return { ...next };
  }

  private persistTasks(next: ResearchTask[]): void { this.ledger.save({ version: 1, tasks: next }); this.tasks = next; }
}
