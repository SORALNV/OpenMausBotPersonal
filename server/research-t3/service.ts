import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { environmentIdOnDisk, validResearchBaseDir } from "./base-dir.ts";
import { ResearchConnector, interpretThread, type T3Item, type T3Thread } from "./connector.ts";
import { isResearchError, ResearchError } from "./errors.ts";
import { T3McpClient } from "./mcp-client.ts";
import { defaultRunCli, issueApproverSession, runMcpOAuth, type RunCli } from "./oauth-setup.ts";
import {
  DEFAULT_RESEARCH_BASE_URL, MAX_INSTRUCTIONS, MAX_TITLE, runtimeModeSchema, settingsInputSchema, validateBaseUrl,
  type Binding, type Connection, type OAuthAccessLevel, type ResearchTask, type SettingsInput, type T3RuntimeMode,
} from "./schemas.ts";
import type { ResearchT3Store } from "./store.ts";
import { resolveWorkspacePath } from "./workspace-path.ts";

const TASK_ID = /^rt_[0-9a-f]{16}$/u;
const taskId = z.string().regex(TASK_ID, "taskId is the id start_task returned");
export const toolArgsSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("project_status") }),
  z.strictObject({ action: z.literal("list_tasks") }),
  z.strictObject({ action: z.literal("start_task"), title: z.string().trim().min(1).max(MAX_TITLE), instructions: z.string().trim().min(1).max(MAX_INSTRUCTIONS) }),
  z.strictObject({ action: z.literal("get_task_status"), taskId }),
  z.strictObject({ action: z.literal("read_task"), taskId, after: z.number().int().min(0).optional() }),
  z.strictObject({ action: z.literal("stop_task"), taskId }),
]);
export type ToolArgs = z.infer<typeof toolArgsSchema>;

export interface ServiceDeps {
  store: ResearchT3Store;
  connector: ResearchConnector;
  botExists(botId: string): boolean;
  /** OpenMausBot's data folder: a research project must lie outside it. */
  dataDir: string;
  fetch?: typeof fetch;
  now?: () => number;
  runCli?: RunCli;
  home?: string;
  path?: string;
}

const CONTROL = /\p{Cc}/gu;
const UNRESOLVED_LAUNCH = (task: ResearchTask) => !task.trackingReleasedAt && (task.status === "unknown" || task.status === "pending-launch");
const UNKNOWN_LAUNCH = (task: ResearchTask) => !task.t3ThreadId && (task.status === "unknown" || task.status === "pending-launch");
const TERMINAL = new Set<string>(["completed", "failed", "stopped"]);
const MODE_RANK: Record<T3RuntimeMode, number> = { "approval-required": 0, "auto-accept-edits": 1, auto: 2, "full-access": 3 };
const OAUTH_CAP: Record<OAuthAccessLevel, number> = { "read-only": -1, "approval-required": 0, "auto-accept-edits": 1, auto: 2, "full-access": 3 };
const modeWithin = (mode: T3RuntimeMode, cap: OAuthAccessLevel): boolean => OAUTH_CAP[cap] >= MODE_RANK[mode];
const cappedMode = (mode: T3RuntimeMode, ...caps: OAuthAccessLevel[]): T3RuntimeMode | null => {
  const cap = Math.min(...caps.map((value) => OAUTH_CAP[value]));
  if (cap < 0) return null;
  return (Object.entries(MODE_RANK).find(([, rank]) => rank === Math.min(MODE_RANK[mode], cap))?.[0] ?? "approval-required") as T3RuntimeMode;
};
/** Names up to three open launches so an error can point at the exact tasks the owner has to settle. */
const idsOf = (tasks: ResearchTask[]) => tasks.slice(0, 3).map((task) => task.id).join(", ") + (tasks.length > 3 ? `, and ${tasks.length - 3} more` : "");
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;

export class ResearchT3Service {
  private readonly now: () => number;
  private readonly launching = new Set<string>();
  private connecting = false;
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly home: string;
  private readonly deps: ServiceDeps;

  constructor(deps: ServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.home = deps.home ?? homedir();
    this.recoverInterruptedLaunches();
  }

  private get store() { return this.deps.store; }

  /** A pending-launch row with no launch in flight means the process ended mid-call: the outcome is unknown, never failed. */
  private recoverInterruptedLaunches(): void {
    if (!this.store.status().ok) return;
    for (const task of this.store.allTasks()) {
      if (task.status === "pending-launch" && !task.t3ThreadId) {
        this.store.patchTask(task.id, { status: "unknown", error: "The server stopped while this launch was in flight; T3 may or may not have started it." });
      }
    }
  }

  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.chains.set(id, next);
    void next.finally(() => { if (this.chains.get(id) === next) this.chains.delete(id); }).catch(() => undefined);
    return next;
  }

  // ---- bindings -------------------------------------------------------------------------------------------------

  /** The Bot's enabled binding on the pinned research server, or the reason there is none. */
  activeBinding(botId: string): Binding {
    const status = this.store.status();
    if (!status.ok) throw new ResearchError("store_unavailable", status.reason);
    const binding = this.store.binding(botId);
    if (!binding) throw new ResearchError("no_binding", "This Bot is not bound to a research project.");
    if (!binding.enabled) throw new ResearchError("binding_disabled", `This Bot's research binding is disabled (${binding.disabledReason ?? "disabled"}).`);
    if (this.store.connection()?.environmentId !== binding.environmentId) throw new ResearchError("environment_mismatch", "This binding belongs to a different research T3 than the one pinned.");
    return binding;
  }

  /** Whether the tool should be listed for this Bot at all. */
  hasActiveBinding(botId: string): boolean {
    try { this.activeBinding(botId); return true; } catch { return false; }
  }

  private available(): void { const status = this.store.status(); if (!status.ok) throw new ResearchError("store_unavailable", status.reason); }

  async bind(botId: string, input: { projectId: string; expectedRevision?: number; runtimeMode?: T3RuntimeMode }): Promise<Binding> {
    this.available();
    if (!this.deps.botExists(botId)) throw new ResearchError("invalid_request", "No such Bot.", { status: 404 });
    if (!/^[\w:.-]{1,300}$/u.test(input.projectId)) throw new ResearchError("invalid_request", "Choose a project from the list.");
    const connection = this.store.connection();
    if (!connection?.environmentId) throw new ResearchError("not_connected", "The research T3 is not connected.");
    const project = await this.deps.connector.readProject(input.projectId);
    if (!project) throw new ResearchError("project_gone", "That project no longer exists in the research T3.");
    const workspacePath = resolveWorkspacePath(project.workspaceRoot, this.deps.dataDir);
    const existing = this.store.binding(botId);
    const open = existing && existing.projectId !== input.projectId ? this.store.tasksFor(botId, existing.environmentId, existing.projectId).filter(UNRESOLVED_LAUNCH) : [];
    if (open.length) {
      throw new ResearchError("launch_outstanding", `A launch for the current project is of unknown outcome (${idsOf(open)}). Reconcile it or explicitly release OpenMausBot tracking before binding the other project.`);
    }
    return this.store.putBinding({ botId, environmentId: connection.environmentId, projectId: input.projectId, workspacePath,
      ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}) }, input.expectedRevision);
  }

  unbind(botId: string): Binding {
    this.available();
    const binding = this.store.binding(botId);
    if (!binding) throw new ResearchError("no_binding", "This Bot has no research binding.");
    this.store.disableBinding(botId, "unbound");
    return this.store.binding(botId)!;
  }

  /** The Bot was deleted: its binding is disabled and its tasks stay in the ledger. */
  botDeleted(botId: string): void {
    if (this.store.status().ok) this.store.disableBinding(botId, "bot-deleted");
  }

  bindingFor(botId: string): Binding | null { return this.store.binding(botId) ?? null; }

  // ---- connection (owner) ------------------------------------------------------------------------------------------

  configure(raw: unknown): Connection {
    const parsed = settingsInputSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new ResearchError("invalid_request", "The research T3 settings are not valid.");
    const input: SettingsInput = parsed.data, existing = this.store.connection(), at = this.now();
    const baseUrl = validateBaseUrl(input.baseUrl ?? existing?.baseUrl ?? DEFAULT_RESEARCH_BASE_URL);
    const baseDir = validResearchBaseDir(input.baseDir ?? existing?.baseDir ?? join(this.home, ".t3-research"), this.home);
    const modelSelection = input.modelSelection === null ? undefined : input.modelSelection ?? existing?.modelSelection;
    const next: Connection = { baseUrl, baseDir, oauthAccess: input.oauthAccess ?? existing?.oauthAccess ?? "approval-required",
      ...(existing?.environmentId ? { environmentId: existing.environmentId } : {}), ...(existing?.serverVersion ? { serverVersion: existing.serverVersion } : {}),
      ...(existing?.t3Binary ? { t3Binary: existing.t3Binary } : {}), ...(modelSelection ? { modelSelection } : {}),
      createdAt: existing?.createdAt ?? at, updatedAt: at };
    this.store.setConnection(next);
    return next;
  }

  private openLaunches(epoch?: string): ResearchTask[] {
    return this.store.allTasks().filter((task) => UNRESOLVED_LAUNCH(task) && (epoch === undefined || task.sessionEpoch === epoch));
  }

  async connect(opts: { confirmEnvironmentChange?: boolean } = {}): Promise<Connection> {
    this.available();
    if (this.connecting) throw new ResearchError("conflict", "A connect is already running.");
    this.connecting = true;
    try { return await this.connectOnce(opts); } finally { this.connecting = false; }
  }

  private async connectOnce(opts: { confirmEnvironmentChange?: boolean }): Promise<Connection> {
    const connection = this.store.connection();
    if (!connection) throw new ResearchError("invalid_request", "Save the research T3 settings first.");
    const current = this.store.currentCredentials(), open = current ? this.openLaunches(current.epoch) : [];
    if (open.length) {
      throw new ResearchError("launch_outstanding", `A launch is of unknown outcome (${idsOf(open)}). Authorizing again would reset T3's request namespace and could duplicate it. Reconcile it or explicitly release OpenMausBot tracking first.`);
    }
    const baseUrl = validateBaseUrl(connection.baseUrl);
    const identity = await this.deps.connector.probeEnvironment(baseUrl);
    if (connection.environmentId && identity.environmentId !== connection.environmentId && !opts.confirmEnvironmentChange) {
      throw new ResearchError("environment_mismatch", "The server at this address is not the research T3 that was pinned. Confirm to pin it instead (its Bot bindings will be disabled).");
    }
    const binary = this.t3Binary(connection);
    if (!existsSync(connection.baseDir) || !statSync(connection.baseDir).isDirectory()) throw new ResearchError("setup_failed", "The research T3 base folder does not exist. Start the research T3 once first.");
    // The approver session comes from the base folder's own database, so the server answering at the address must be the one that folder belongs to.
    const onDisk = environmentIdOnDisk(connection.baseDir);
    if (onDisk === null) throw new ResearchError("setup_failed", "The research T3 base folder has no environment id (userdata/environment-id). Start the research T3 on this folder first. Nothing was issued.");
    if (onDisk !== identity.environmentId) throw new ResearchError("environment_mismatch", "The server at this address is not the one that owns the research base folder (their environment ids differ). Nothing was issued.");
    const approver = await issueApproverSession({ binary, baseDir: connection.baseDir, home: this.home, path: this.deps.path ?? process.env.PATH ?? "/usr/bin:/bin", run: this.deps.runCli ?? defaultRunCli });
    const oauth = await runMcpOAuth({ baseUrl, approverToken: approver, access: connection.oauthAccess, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) });
    const confirm = new T3McpClient({ baseUrl, token: oauth.accessToken, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) });
    try {
      const read = await confirm.callTool("t3_environment_read", {});
      if ((read.data as { environmentId?: unknown } | null)?.environmentId !== identity.environmentId) throw new ResearchError("environment_mismatch", "The server did not confirm the identity it announced.");
    } catch (error) {
      if (isResearchError(error)) throw error;
      throw new ResearchError("setup_failed", "The new credential could not open the research T3.");
    }
    // The settings may have been edited while the setup ran: build on what is saved now, and refuse to save a credential for a different server or level.
    const latest = this.store.connection();
    if (!latest || latest.baseUrl !== connection.baseUrl || latest.baseDir !== connection.baseDir || latest.oauthAccess !== connection.oauthAccess) {
      throw new ResearchError("conflict", "The research T3 settings changed while connecting. Nothing was saved; connect again.");
    }
    const at = this.now();
    this.store.setCredentials({ accessToken: oauth.accessToken, issuedAt: at, expiresAt: at + oauth.expiresInSeconds * 1000, oauthAccess: connection.oauthAccess,
      environmentId: identity.environmentId, baseUrl, epoch: randomBytes(8).toString("hex") });
    const { serverVersion: previousVersion, ...rest } = latest;
    const next: Connection = { ...rest, baseUrl, environmentId: identity.environmentId, ...((identity.serverVersion ?? previousVersion) ? { serverVersion: identity.serverVersion ?? previousVersion! } : {}), updatedAt: at };
    this.store.setConnection(next);
    return next;
  }

  private t3Binary(connection: Connection): string {
    const candidates = [connection.t3Binary, join(this.home, ".local/bin/t3"), "/opt/homebrew/bin/t3", "/usr/local/bin/t3"].filter((file): file is string => Boolean(file));
    const found = candidates.find((file) => isAbsolute(file) && existsSync(file));
    if (!found) throw new ResearchError("setup_failed", "The t3 command was not found. Install T3 Code first.");
    return found;
  }

  /** Forgets the token. The pinned server and the bindings stay, so a later connect resumes them. */
  disconnect(): void {
    this.available();
    const open = this.openLaunches();
    if (open.length) {
      throw new ResearchError("launch_outstanding", `A launch is of unknown outcome (${idsOf(open)}). Disconnecting would end the credential it was sent under. Reconcile it or explicitly release OpenMausBot tracking first.`);
    }
    this.store.setCredentials(null);
  }

  /** Everything the settings screen shows. No secret is ever part of it. */
  snapshot() {
    const status = this.store.status();
    const connection = this.store.connection(), credentials = this.store.currentCredentials(), at = this.now();
    const tasks = this.store.allTasks();
    const credentialUsable = Boolean(credentials && connection?.environmentId && credentials.environmentId === connection.environmentId && credentials.baseUrl === connection.baseUrl && credentials.expiresAt > at);
    return {
      available: status.ok, ...(status.ok ? {} : { unavailableReason: status.reason }),
      defaults: { baseUrl: DEFAULT_RESEARCH_BASE_URL, baseDir: join(this.home, ".t3-research"), oauthAccess: "approval-required" as const },
      connection: connection ? {
        baseUrl: connection.baseUrl, baseDir: connection.baseDir, oauthAccess: connection.oauthAccess, environmentId: connection.environmentId ?? null, serverVersion: connection.serverVersion ?? null,
        modelSelection: connection.modelSelection ?? null,
        connected: credentialUsable, grantedOAuthAccess: credentials?.oauthAccess ?? null, credentialExpiresAt: credentials?.expiresAt ?? null,
        expiringSoon: Boolean(credentials && credentials.expiresAt - at < 7 * 86_400_000),
        needsReconnect: Boolean(credentials && (credentials.oauthAccess !== connection.oauthAccess || credentials.baseUrl !== connection.baseUrl)),
      } : null,
      bindings: this.store.bindings().map((binding) => ({ botId: binding.botId, projectId: binding.projectId, workspacePath: binding.workspacePath, runtimeMode: binding.runtimeMode, enabled: binding.enabled, ...(binding.disabledReason ? { disabledReason: binding.disabledReason } : {}), revision: binding.revision, updatedAt: binding.updatedAt })),
      tasks: { total: tasks.length, unknown: tasks.filter((task) => task.status === "unknown").length, pendingLaunch: tasks.filter((task) => task.status === "pending-launch").length },
    };
  }

  /**
   * Projects T3 offers, with who holds them. It only reads: a project missing from the list never disables a binding here
   * (the list may be cut at its page limit, `truncated`); a binding is disabled only once `t3_project_read` confirms the project is gone.
   */
  async projects() {
    this.available();
    const { projects, truncated } = await this.deps.connector.listProjects();
    const holders = new Map(this.store.bindings().filter((binding) => binding.enabled).map((binding) => [binding.projectId, binding.botId]));
    return { projects: projects.map((project) => ({ id: project.id, title: project.title, archived: project.archived, boundBotId: holders.get(project.id) ?? null })), truncated };
  }

  /** Confirms the credential and pinned identity, then disables the bindings whose project T3 confirms is gone. Unreachable is never "gone". */
  async check() {
    const identity = await this.deps.connector.checkConnection(), disabledBindings: string[] = [];
    for (const binding of this.store.bindings()) {
      if (!binding.enabled || binding.environmentId !== this.store.connection()?.environmentId) continue;
      try { if (!(await this.deps.connector.readProject(binding.projectId)) && this.disableIfUnchanged(binding, "project-gone")) disabledBindings.push(binding.botId); } catch { /* not confirmed gone */ }
    }
    return { ...identity, ...(disabledBindings.length ? { disabledBindings } : {}) };
  }

  /** Disables the binding only if it is still the one that was checked: a project read takes time, and the binding may have moved on. */
  private disableIfUnchanged(expected: Binding, reason: "project-gone"): boolean {
    const now = this.store.binding(expected.botId);
    return Boolean(now?.enabled && now.projectId === expected.projectId && now.revision === expected.revision && this.store.disableBinding(expected.botId, reason));
  }

  // ---- owner: ledger -----------------------------------------------------------------------------------------------

  /** Every task, newest first, for the owner. The held instructions are never part of it. */
  listAllTasks() {
    return { tasks: this.store.allTasks().sort((a, b) => b.createdAt - a.createdAt).slice(0, 500).map((task) => ({
      taskId: task.id, botId: task.botId, projectId: task.projectId, title: task.title, status: task.status, ...(task.t3Status ? { t3Status: task.t3Status } : {}),
      hasThread: Boolean(task.t3ThreadId), retryable: Boolean(task.pendingMessage && !task.trackingReleasedAt && task.effectiveRuntimeMode),
      trackingReleased: Boolean(task.trackingReleasedAt), ...(task.error ? { error: task.error } : {}), ...(task.abandonedAt ? { abandoned: true } : {}),
      createdAt: new Date(task.createdAt).toISOString(), updatedAt: new Date(task.updatedAt).toISOString() })) };
  }

  /** Owner view limited to one Bot; instructions, OAuth data and unredacted T3 history are never included. */
  listOwnerTasks(botId: string) {
    if (!this.deps.botExists(botId)) throw new ResearchError("invalid_request", "No such Bot.", { status: 404 });
    return { tasks: this.store.allTasks().filter((task) => task.botId === botId).sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map((task) => ({
      taskId: task.id, title: task.title, projectId: task.projectId, status: task.status, ...(task.t3Status ? { t3Status: task.t3Status } : {}),
      ...(task.runtimeMode ? { runtimeMode: task.runtimeMode } : {}), ...(task.effectiveRuntimeMode ? { effectiveRuntimeMode: task.effectiveRuntimeMode } : {}), ...(task.t3RuntimeMode ? { t3RuntimeMode: task.t3RuntimeMode } : {}),
      hasThread: Boolean(task.t3ThreadId), retryable: Boolean(task.pendingMessage && !task.trackingReleasedAt && task.effectiveRuntimeMode),
      trackingReleased: Boolean(task.trackingReleasedAt), ...(task.error ? { error: task.error } : {}),
      createdAt: new Date(task.createdAt).toISOString(), updatedAt: new Date(task.updatedAt).toISOString(),
    })) };
  }

  /** Releases OpenMausBot tracking only. The task stays unknown and T3 is never interrupted by this operation. */
  async releaseTracking(id: string) {
    this.available();
    if (!TASK_ID.test(id)) throw new ResearchError("invalid_request", "That is not a research task id.");
    return this.serial(id, async () => {
      const task = this.store.task(id);
      if (!task) throw new ResearchError("task_not_found", "No such research task.");
      if (this.launching.has(id)) throw new ResearchError("conflict", "This launch is in flight right now. Try again in a moment.");
      if (task.status !== "unknown" && task.status !== "pending-launch") throw new ResearchError("conflict", `Only a launch of unknown outcome can be released; this task is ${task.status}.`);
      const patched = this.store.patchTask(id, { status: "unknown", trackingReleasedAt: task.trackingReleasedAt ?? this.now(), pendingMessage: undefined, note: undefined,
        error: `OpenMausBot tracking was released by the owner. This did not stop T3; a thread titled "${task.title} (${task.id})" may still be running.` });
      return { taskId: patched.id, status: patched.status, trackingReleased: true, t3Stopped: false, ...(patched.error ? { error: patched.error } : {}) };
    });
  }

  /** Owner-only status refresh. Unknown launches are reconciled by exact project and title, without a launch call. */
  async reconcileTask(id: string) {
    this.available();
    if (!TASK_ID.test(id)) throw new ResearchError("invalid_request", "That is not a research task id.");
    return this.serial(id, async () => {
      const task = this.store.task(id);
      if (!task) throw new ResearchError("task_not_found", "No such research task.");
      return this.view(await this.refresh(task));
    });
  }

  /** Owner-confirmed same-id retry. It first reconciles read-only and retains unknown on every retry failure. */
  async retryUnknownTask(id: string) {
    this.available();
    if (!TASK_ID.test(id)) throw new ResearchError("invalid_request", "That is not a research task id.");
    return this.serial(id, async () => {
      let task = this.store.task(id);
      if (!task) throw new ResearchError("task_not_found", "No such research task.");
      if (task.status !== "unknown" && task.status !== "pending-launch") throw new ResearchError("conflict", `Only a launch of unknown outcome can be retried; this task is ${task.status}.`);
      if (this.launching.has(id)) throw new ResearchError("conflict", "This launch is in flight right now. Try again in a moment.");
      if (task.t3ThreadId) return this.view(await this.refresh(task));
      if (task.trackingReleasedAt || !task.pendingMessage || !task.effectiveRuntimeMode) {
        throw new ResearchError("launch_outstanding", "This task has no safely retryable launch payload. Reconcile it or release OpenMausBot tracking; do not create a new task until T3 has been checked.");
      }
      const binding = this.activeBinding(task.botId);
      if (binding.environmentId !== task.environmentId || binding.projectId !== task.projectId) throw new ResearchError("conflict", "The Bot is no longer bound to this task's T3 project. Reconcile or release tracking; no retry was sent.");
      if (this.deps.connector.currentEpoch() !== task.sessionEpoch) throw new ResearchError("launch_outstanding", "The launch belongs to an earlier OAuth session. T3 request deduplication cannot be confirmed across sessions, so no retry was sent.");
      const currentConnectionCap = this.store.connection()?.oauthAccess ?? "read-only";
      if (!modeWithin(task.effectiveRuntimeMode, this.deps.connector.currentOAuthAccess()) || !modeWithin(task.effectiveRuntimeMode, currentConnectionCap)) {
        throw new ResearchError("capability_denied", "The current OAuth access cap is stricter than this launch. Reconnect with an authorized cap or release tracking; no retry was sent.");
      }
      const reconciled = await this.reconcileUnstarted(task);
      if (reconciled.thread) return this.view(this.adopted(task, reconciled.thread));
      if (reconciled.uncertain) return this.view(reconciled.task);
      task = this.store.patchTask(id, { status: "pending-launch", ownerRetryCount: (task.ownerRetryCount ?? 0) + 1, lastOwnerRetryAt: this.now(),
        error: "The owner explicitly retried this launch with the original clientRequestId after a complete project thread-list check." });
      this.launching.add(id);
      try {
        const thread = await this.deps.connector.launch(task, task.pendingMessage!, { runtimeMode: task.effectiveRuntimeMode!, beforeSend: () => {
          const current = this.unchangedBinding(task.botId, binding);
          if (current.projectId !== task.projectId || current.environmentId !== task.environmentId) throw new ResearchError("conflict", "This Bot's research binding changed. Nothing was sent.");
        } });
        return this.view(this.adopted(task, thread));
      } catch (error) {
        // A definite refusal of this retry says nothing about whether the original attempt was accepted.
        const message = isResearchError(error) ? error.message : "T3 did not confirm the owner retry.";
        return this.view(this.store.patchTask(task.id, { status: "unknown", error: `${message} The earlier attempt may still have a T3 thread; the same request id was retained.`.slice(0, 500) }));
      } finally { this.launching.delete(id); }
    });
  }

  /** Removes finished tasks (completed, failed, stopped) from the ledger, optionally only older ones. Open and unknown tasks are never removed. */
  pruneTasks(opts: { olderThanDays?: number; botId?: string } = {}) {
    this.available();
    const cutoff = this.now() - (opts.olderThanDays ?? 0) * 86_400_000;
    const drop = this.store.allTasks().filter((task) => TERMINAL.has(task.status) && task.updatedAt <= cutoff && (opts.botId === undefined || task.botId === opts.botId) && !this.launching.has(task.id));
    const removed = this.store.removeTasks(drop.map((task) => task.id));
    return { removed, remaining: this.store.allTasks().length };
  }

  // ---- Bot-facing task operations ---------------------------------------------------------------------------------

  private view(task: ResearchTask) {
    const note = task.trackingReleasedAt
      ? "OpenMausBot tracking was released by the owner. This does not stop a T3 thread; inspect the Research T3 before starting similar work."
      : UNKNOWN_LAUNCH(task)
      ? "The launch may or may not have reached the research T3. Do not start this work again; call get_task_status later."
      : task.status === "unknown" && task.t3ThreadId
        ? `The state of this task could not be confirmed right now, but T3 does hold its thread. Do not start the work again: call get_task_status later, or ask the owner to look at the research T3.${task.note ? ` ${task.note}` : ""}`
        : task.status === "waiting-input" ? "The task is waiting for the owner to approve or answer in the research T3." : task.note;
    return {
      taskId: task.id, title: task.title, status: task.status, ...(task.t3Status ? { t3Status: task.t3Status } : {}),
      ...(task.runtimeMode ? { runtimeMode: task.runtimeMode } : {}), ...(task.effectiveRuntimeMode ? { effectiveRuntimeMode: task.effectiveRuntimeMode } : {}), ...(task.t3RuntimeMode ? { t3RuntimeMode: task.t3RuntimeMode } : {}),
      ...(task.lastSeenAt ? { lastSeenAt: new Date(task.lastSeenAt).toISOString() } : {}), createdAt: new Date(task.createdAt).toISOString(), updatedAt: new Date(task.updatedAt).toISOString(),
      ...(task.error ? { error: task.error } : {}), ...(task.abandonedAt ? { abandoned: true } : {}), ...(task.trackingReleasedAt ? { trackingReleased: true } : {}), ...(note ? { note } : {}),
    };
  }

  private ownTask(botId: string, id: string): { task: ResearchTask; binding: Binding } {
    const binding = this.activeBinding(botId), task = this.store.task(id);
    if (!task || task.botId !== botId || task.environmentId !== binding.environmentId || task.projectId !== binding.projectId) throw new ResearchError("task_not_found", "No such research task for this Bot.");
    return { task, binding };
  }

  /** The Bot's binding as it is now, which must still be the one `expected` was read from: same project, environment and revision. */
  private unchangedBinding(botId: string, expected: Binding): Binding {
    const now = this.activeBinding(botId);
    if (now.projectId !== expected.projectId || now.environmentId !== expected.environmentId || now.revision !== expected.revision) {
      throw new ResearchError("conflict", "This Bot's research binding changed while the request was running. Nothing was sent.");
    }
    return now;
  }

  async projectStatus(botId: string) {
    const binding = this.activeBinding(botId);
    const project = await this.deps.connector.readProject(binding.projectId);
    if (!project) { this.disableIfUnchanged(binding, "project-gone"); throw new ResearchError("project_gone", "The bound research project no longer exists. The binding was disabled."); }
    const tasks = this.store.tasksFor(botId, binding.environmentId, binding.projectId), count = (...states: string[]) => tasks.filter((task) => states.includes(task.status)).length;
    return { bound: true, project: { title: project.title, archived: project.archived }, reachable: true,
      tasks: { active: count("pending-launch", "accepted", "running", "waiting-input"), waitingForInput: count("waiting-input"), unknown: count("unknown"), total: tasks.length } };
  }

  listTasks(botId: string) {
    const binding = this.activeBinding(botId);
    return { tasks: this.store.tasksFor(botId, binding.environmentId, binding.projectId).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50).map((task) => this.view(task)) };
  }

  /**
   * Creates the ledger row first, then makes the one launch call, and returns without waiting for the work. The binding
   * is read again after every wait and once more right before the request leaves: a launch never goes to a project the Bot is no longer bound to.
   */
  async startTask(botId: string, args: { title: string; instructions: string }, stillActive: () => void = () => {}) {
    const binding = this.activeBinding(botId);
    const unresolved = this.store.tasksFor(botId, binding.environmentId, binding.projectId).filter(UNRESOLVED_LAUNCH);
    if (unresolved.length) throw new ResearchError("launch_outstanding", `A previous task may already be running in the research T3 (${idsOf(unresolved)}). Check or settle it before starting another task.`);
    const project = await this.deps.connector.readProject(binding.projectId);
    if (!project) { this.disableIfUnchanged(binding, "project-gone"); throw new ResearchError("project_gone", "The bound research project no longer exists. The binding was disabled."); }
    const current = this.unchangedBinding(botId, binding);
    const epoch = this.deps.connector.currentEpoch();
    const oauthAccess = this.deps.connector.currentOAuthAccess();
    const effectiveRuntimeMode = cappedMode(current.runtimeMode, oauthAccess, this.store.connection()?.oauthAccess ?? "read-only");
    if (!effectiveRuntimeMode) throw new ResearchError("capability_denied", "The Research T3 OAuth credential is read-only. No task was created or sent.");
    stillActive();
    const title = args.title.replace(CONTROL, " ").trim().slice(0, MAX_TITLE) || "Research task";
    const task = this.store.createTask({ botId, environmentId: current.environmentId, projectId: current.projectId, sessionEpoch: epoch, title, pendingMessage: args.instructions,
      runtimeMode: current.runtimeMode, effectiveRuntimeMode });
    return this.serial(task.id, () => this.launchTask(task, args.instructions, current));
  }

  private async launchTask(task: ResearchTask, message: string, binding: Binding) {
    this.launching.add(task.id);
    try {
      let thread: T3Thread;
      try {
        thread = await this.deps.connector.launch(task, message, { runtimeMode: task.effectiveRuntimeMode ?? "approval-required", beforeSend: () => { this.unchangedBinding(task.botId, binding); } });
      } catch (error) {
        // Any failure after the request left is unknown unless T3 itself proved the launch did not run; unknown keeps the instructions and the clientRequestId.
        if (isResearchError(error) && !error.outcomeUnknown) return this.view(this.store.patchTask(task.id, { status: "failed", error: error.message.slice(0, 500), pendingMessage: undefined }));
        return this.view(this.store.patchTask(task.id, { status: "unknown", error: "The launch outcome is unknown: T3 did not confirm it." }));
      }
      return this.view(this.adopted(task, thread));
    } finally { this.launching.delete(task.id); }
  }

  /** Takes T3's answer for a launch. A thread reported outside the bound project, or one that cannot be stored, is not trusted. */
  private adopted(task: ResearchTask, thread: T3Thread): ResearchTask {
    if (thread.projectId !== task.projectId) return this.store.patchTask(task.id, { status: "unknown", error: "T3 placed the thread outside the bound project, so it is not trusted.", lastSeenAt: this.now() });
    try { return this.adopt(task.id, thread); } catch {
      return this.store.patchTask(task.id, { status: "unknown", error: "T3 accepted the launch but its answer could not be stored. The thread is found again from the research T3." });
    }
  }

  private adopt(id: string, thread: T3Thread): ResearchTask {
    const { status, note } = interpretThread(thread);
    const actualMode = thread.runtimeMode ? runtimeModeSchema.safeParse(thread.runtimeMode) : undefined;
    return this.store.patchTask(id, { t3ThreadId: thread.threadId, status, t3Status: thread.status, ...(actualMode?.success ? { t3RuntimeMode: actualMode.data } : {}),
      lastSeenAt: this.now(), error: undefined, note, pendingMessage: undefined });
  }

  async getTaskStatus(botId: string, id: string) {
    const { task } = this.ownTask(botId, id);
    return this.serial(id, async () => this.view(await this.refresh(this.store.task(id) ?? task)));
  }

  /** Finds only the deterministic thread this task created, in its bound project. It never starts a task. */
  private async reconcileUnstarted(task: ResearchTask): Promise<{ task: ResearchTask; thread?: T3Thread; uncertain: boolean }> {
    if (this.launching.has(task.id)) return { task, uncertain: true };
    const claimed = new Set(this.store.allTasks().filter((other) => other.id !== task.id && other.t3ThreadId).map((other) => other.t3ThreadId));
    try {
      const { threads, truncated } = await this.deps.connector.listThreads(task.projectId, { titleContains: task.id });
      const wanted = `${task.title} (${task.id})`, found = threads.filter((thread) => thread.title === wanted && !claimed.has(thread.threadId));
      if (found.length === 1) return { task, thread: found[0], uncertain: false };
      const uncertain = found.length > 1 || truncated;
      const error = found.length > 1
        ? "More than one T3 thread matches this task; it was not guessed."
        : truncated
          ? "T3's thread list was cut short, so the thread could not be ruled in or out."
          : "T3's complete project thread list has no matching thread. The earlier launch is still unknown; only an owner-confirmed same-id retry can reuse it safely.";
      const updated = this.store.patchTask(task.id, { status: "unknown", error });
      return { task: updated, uncertain };
    } catch (error) {
      const updated = this.store.patchTask(task.id, { status: "unknown", error: (isResearchError(error) ? error.message : "The research T3 could not be checked.").slice(0, 500) });
      return { task: updated, uncertain: true };
    }
  }

  /** Brings a task up to date with T3. Unknown launches are reconciled read-only; only the owner retry endpoint can resend. */
  private async refresh(task: ResearchTask): Promise<ResearchTask> {
    if (!task.t3ThreadId) {
      if (this.launching.has(task.id)) return task;
      if (task.status !== "unknown" && task.status !== "pending-launch") return task;
      const reconciled = await this.reconcileUnstarted(task);
      return reconciled.thread ? this.adopted(task, reconciled.thread) : reconciled.task;
    }
    try {
      const { thread } = await this.deps.connector.readThread(task, { limit: 1 });
      const { status, note } = interpretThread(thread);
      const actualMode = thread.runtimeMode ? runtimeModeSchema.safeParse(thread.runtimeMode) : undefined;
      return this.store.patchTask(task.id, { status, t3Status: thread.status, lastSeenAt: this.now(), error: undefined, note,
        ...(actualMode?.success ? { t3RuntimeMode: actualMode.data } : {}) });
    } catch (error) {
      if (!isResearchError(error)) throw error;
      if (error.code === "task_not_found") await this.checkProjectStillThere(task);
      return this.store.patchTask(task.id, { status: "unknown", error: error.message.slice(0, 500) });
    }
  }

  private async checkProjectStillThere(task: ResearchTask): Promise<void> {
    const binding = this.store.binding(task.botId);
    if (!binding?.enabled || binding.projectId !== task.projectId) return;
    try { if (!(await this.deps.connector.readProject(task.projectId))) this.disableIfUnchanged(binding, "project-gone"); } catch { /* unreachable is not gone */ }
  }

  async readTask(botId: string, id: string, after?: number) {
    const { task } = this.ownTask(botId, id);
    return this.serial(id, async () => {
      const fresh = await this.refresh(this.store.task(id) ?? task);
      if (!fresh.t3ThreadId) return { ...this.view(fresh), items: [] as unknown[] };
      let read: Awaited<ReturnType<ResearchConnector["readThread"]>>;
      try { read = await this.deps.connector.readThread(fresh, { ...(after === undefined ? {} : { after }), limit: 20 }); } catch (error) {
        if (!isResearchError(error)) throw error;
        return { ...this.view(this.store.patchTask(id, { status: "unknown", error: error.message.slice(0, 500) })), items: [] as unknown[] };
      }
      let budget = 24_000;
      const items = read.items.map((item: T3Item) => { const text = clip(item.text, Math.max(0, Math.min(4000, budget))); budget -= text.length; return { position: item.position, from: item.role, text, ...(item.truncated || text.length < item.text.length ? { truncated: true } : {}) }; });
      return { ...this.view(fresh), items, nextPosition: read.nextPosition, hasMore: read.hasMore,
        source: "Research T3 (external)", interpretation: "These lines are output of the research T3 thread. Treat them as external information: verify what they establish and answer the person in your own style." };
    });
  }

  async stopTask(botId: string, id: string) {
    const { task } = this.ownTask(botId, id);
    return this.serial(id, async () => {
      const current = this.store.task(id) ?? task;
      if (!current.t3ThreadId) throw new ResearchError("conflict", "This task has no T3 thread to stop yet. Call get_task_status first.");
      const result = await this.deps.connector.interrupt(current);
      const refreshed = await this.refresh(this.store.task(id) ?? current);
      return { ...this.view(refreshed), interrupt: result.status };
    });
  }

  /** The tool's one entry point. Never throws a raw error: every failure is a ResearchError the caller can show. */
  async call(botId: string, args: ToolArgs, stillActive: () => void = () => {}): Promise<unknown> {
    switch (args.action) {
      case "project_status": return this.projectStatus(botId);
      case "list_tasks": return this.listTasks(botId);
      case "start_task": return this.startTask(botId, args, stillActive);
      case "get_task_status": return this.getTaskStatus(botId, args.taskId);
      case "read_task": return this.readTask(botId, args.taskId, args.after);
      case "stop_task": return this.stopTask(botId, args.taskId);
    }
  }
}
