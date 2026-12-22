import { z } from "zod";
import { readBounded } from "./bounded.ts";
import { ResearchError, scrub } from "./errors.ts";
import { T3McpClient, T3Error } from "./mcp-client.ts";
import { capabilitiesSchema, clipText, modelSelectionSchema, runtimeModeSchema, T3_ID, validateBaseUrl, type CapabilitiesSnapshot, type OAuthAccessLevel, type ProviderCapabilities, type ResearchTask, type TaskStatus, type ModelSelection, type T3RuntimeMode } from "./schemas.ts";
import type { ResearchT3Store } from "./store.ts";

/** Everything T3 sends that is stored or shown is bounded here: identifiers must be plain, labels are clipped. */
const t3Id = z.string().regex(T3_ID);
const label = (max: number) => z.string().transform((value) => clipText(value, max));
const cursor = z.number().int().min(0).nullish();
const environmentSchema = z.looseObject({ environmentId: t3Id, serverVersion: label(100).optional() });
const projectSchema = z.looseObject({ id: t3Id, title: label(200).default(""), workspaceRoot: z.string().max(4096).default(""), archivedAt: z.string().nullish(), deletedAt: z.string().nullish() });
const projectListSchema = z.looseObject({ projects: z.array(projectSchema), nextCursor: cursor });
const threadSchema = z.looseObject({
  threadId: t3Id, projectId: t3Id, title: label(200).default(""), status: label(60),
  waitingForInput: z.boolean().nullish(), pendingRequestCount: z.number().nullish(), updatedAt: z.string().optional(),
  createdBy: label(40).nullish(), creationSource: label(40).nullish(), runtimeMode: z.string().max(60).optional(),
  providerInstanceId: z.string().max(120).optional(), model: z.string().max(200).optional(), branch: z.string().max(300).nullish(), worktreePath: z.string().max(4096).nullish(),
  latestRunId: t3Id.nullish(), activeRunId: t3Id.nullish(),
});
const threadListSchema = z.looseObject({ threads: z.array(threadSchema), nextCursor: cursor });
const itemSchema = z.looseObject({ position: z.number(), type: label(60), title: z.string().nullish(), status: label(40).optional(), createdBy: label(40).nullish(), text: z.string().nullish(), textTruncated: z.boolean().optional(), updatedAt: z.string().optional(), itemId: t3Id.optional(), messageId: t3Id.nullish(), runId: t3Id.nullish() });
const runSchema = z.looseObject({ runId: t3Id.optional(), ordinal: z.number(), status: label(40) });
const readSchema = z.looseObject({ thread: threadSchema, recentRuns: z.array(runSchema).optional(), items: z.array(itemSchema), nextPosition: z.number().nullish(), hasMore: z.boolean().optional() });
const launchSchema = z.looseObject({ threadId: t3Id, projectId: t3Id, status: label(60).nullish(), runtimeMode: z.string().max(60).optional() });
const sendSchema = z.looseObject({ threadId: t3Id.optional(), messageId: t3Id, runId: t3Id.nullish(), status: label(60), delivery: label(60).optional() });
const interruptSchema = z.looseObject({ threadId: z.string(), status: label(60) });
const configureSchema = z.looseObject({ threadId: t3Id.optional(), modelSelection: modelSelectionSchema.optional(), providerInstanceId: t3Id.optional(), model: t3Id.optional() });

export interface T3Project { id: string; title: string; workspaceRoot: string; archived: boolean }
export interface T3Thread {
  threadId: string; projectId: string; title: string; status: string; waitingForInput: boolean; pendingRequestCount: number;
  /** Status of the thread's newest run: null when T3 lists no run, undefined when the run list was not read (a thread list). */
  lastRunStatus?: string | null;
  latestRunId?: string;
  activeRunId?: string;
  updatedAt?: string;
  createdBy?: string; creationSource?: string;
  runtimeMode?: string;
  providerInstanceId?: string; model?: string; branch?: string; worktreePath?: string;
}
export interface T3Item { position: number; type: string; role: string; text: string; truncated: boolean; title?: string; itemId?: string; messageId?: string; runId?: string }
export interface ConnectorDeps {
  store: ResearchT3Store;
  fetch?: typeof fetch;
  now?: () => number;
  timeouts?: { call?: number; launch?: number };
  maxBytes?: number;
}

const ROLLED_BACK = "T3 rolled the last run of this thread back, so its work was undone. Ask the owner before relying on it or starting the work again.";

/**
 * Maps a T3 thread to the task states the Bot sees. A finished run wins over a stale waiting flag. Anything not named is
 * unknown on purpose, and an idle thread counts as completed only when its newest run says so.
 */
export function interpretThread(thread: { status: string; waitingForInput?: boolean | null; pendingRequestCount?: number | null; lastRunStatus?: string | null }): { status: TaskStatus; note?: string } {
  switch (thread.status) {
    case "completed": return { status: "completed" };
    case "failed": return { status: "failed" };
    case "interrupted": case "cancelled": return { status: "stopped" };
    case "rolled_back": return { status: "stopped", note: ROLLED_BACK };
  }
  if (thread.status === "waiting" || thread.waitingForInput === true || (thread.pendingRequestCount ?? 0) > 0) return { status: "waiting-input" };
  switch (thread.status) {
    case "preparing": case "queued": case "starting": return { status: "accepted" };
    case "running": return { status: "running" };
    case "idle": {
      const last = thread.lastRunStatus;
      if (last === "completed") return { status: "completed" };
      if (last === "failed") return { status: "failed" };
      if (last === "interrupted" || last === "cancelled") return { status: "stopped" };
      if (last === "rolled_back") return { status: "stopped", note: ROLLED_BACK };
      if (last === undefined) return { status: "accepted", note: "T3 shows the thread idle. Its run has not been seen finishing yet; check again." };
      if (last === null) return { status: "accepted", note: "T3 shows the thread idle and lists no run for it yet; check again." };
      return { status: "unknown", note: `T3 shows the thread idle while its newest run is "${last}". The state could not be confirmed.` };
    }
    default: return { status: "unknown", note: `T3 reported a thread status this integration does not know ("${thread.status}").` };
  }
}

export function mapThreadStatus(thread: Parameters<typeof interpretThread>[0]): TaskStatus { return interpretThread(thread).status; }

interface CallExtras { timeoutMs?: number; mutating?: boolean; beforeSend?: () => void }

/**
 * Everything the integration does on the research T3, over its MCP endpoint. It resolves the target from the store on
 * every call (one pinned loopback server, never the development T3, no fallback address) and confirms the pinned
 * environment id whenever an MCP session starts.
 */
export class ResearchConnector {
  private cached: { key: string; client: T3McpClient } | undefined;
  private readonly now: () => number;
  private readonly deps: ConnectorDeps;

  constructor(deps: ConnectorDeps) { this.deps = deps; this.now = deps.now ?? Date.now; }

  private target() {
    const status = this.deps.store.status();
    if (!status.ok) throw new ResearchError("store_unavailable", status.reason);
    const connection = this.deps.store.connection(), credentials = this.deps.store.currentCredentials();
    if (!connection?.environmentId || !credentials) throw new ResearchError("not_connected", "The research T3 is not connected.");
    const baseUrl = validateBaseUrl(connection.baseUrl);
    if (credentials.baseUrl !== baseUrl || credentials.environmentId !== connection.environmentId) throw new ResearchError("environment_mismatch", "The saved credential belongs to a different research T3. Connect again.");
    if (credentials.expiresAt <= this.now()) throw new ResearchError("credentials_expired", "The research T3 credential has expired. Connect again.");
    return { baseUrl, environmentId: connection.environmentId, credentials, modelSelection: connection.modelSelection };
  }

  /** The credential epoch a launch made right now would be sent under. */
  currentEpoch(): string { return this.target().credentials.epoch; }
  currentOAuthAccess(): OAuthAccessLevel { return this.target().credentials.oauthAccess; }

  /** `mutating` calls (launch, interrupt) report every failure after the request was sent as outcome-unknown unless T3's own answer proves it did not run. */
  private fail(error: unknown, secrets: string[] = [], mutating = false): never {
    if (error instanceof ResearchError) throw error;
    if (error instanceof T3Error) {
      const text = scrub(error.message, secrets), unknown = mutating && error.outcomeUnknown;
      switch (error.kind) {
        case "timeout": throw new ResearchError("timeout", "The research T3 did not answer in time.", { outcomeUnknown: unknown });
        case "transport": throw new ResearchError("unreachable", "The research T3 is not reachable.", { outcomeUnknown: unknown });
        case "unauthorized": throw new ResearchError("unauthorized", "The research T3 refused the saved credential. Connect again.");
        case "unsupported": throw new ResearchError("unsupported", text);
        case "too_large": throw new ResearchError("too_large", text, { outcomeUnknown: unknown });
        case "session": throw new ResearchError("unreachable", "The research T3 session could not be re-established.", { outcomeUnknown: unknown });
        default: throw new ResearchError("t3_error", text, { outcomeUnknown: unknown, ...(error.detail.code ? { t3Code: error.detail.code } : {}) });
      }
    }
    throw new ResearchError("t3_error", "The research T3 sent an unexpected reply.", { outcomeUnknown: mutating });
  }

  private async tool<S extends z.ZodType>(name: string, args: Record<string, unknown>, schema: S, opts: CallExtras = {}): Promise<z.infer<S>> {
    const target = this.target(), key = `${target.baseUrl}\n${target.credentials.accessToken}`;
    if (this.cached?.key !== key) {
      const options = {
        baseUrl: target.baseUrl, token: target.credentials.accessToken, maxBytes: this.deps.maxBytes,
        ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}), ...(this.deps.timeouts?.call ? { timeoutMs: this.deps.timeouts.call } : {}),
        onInitialized: async (client: T3McpClient) => {
          const read = await client.callTool("t3_environment_read", {}, { handshake: true });
          const parsed = environmentSchema.safeParse(read.data);
          if (!parsed.success || parsed.data.environmentId !== target.environmentId) { client.dropSession(); throw new ResearchError("environment_mismatch", "The server at the research address is not the pinned research T3. Nothing was sent."); }
        },
      };
      this.cached = { key, client: new T3McpClient(options) };
    }
    const mutating = opts.mutating === true;
    try {
      const outcome = await this.cached.client.callTool(name, args, { ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.beforeSend ? { beforeSend: opts.beforeSend } : {}) });
      const parsed = schema.safeParse(outcome.data);
      if (!parsed.success) throw new ResearchError("t3_error", "The research T3 sent a reply this version cannot read.", { outcomeUnknown: mutating });
      return parsed.data;
    } catch (error) { return this.fail(error, [target.credentials.accessToken], mutating); }
  }

  /** Unauthenticated identity of whatever listens at `baseUrl`, used while setting up and for the connection check. */
  async probeEnvironment(baseUrl: string): Promise<{ environmentId: string; serverVersion?: string }> {
    const origin = validateBaseUrl(baseUrl);
    try {
      const response = await (this.deps.fetch ?? globalThis.fetch)(`${origin}/.well-known/t3/environment`, { signal: AbortSignal.timeout(this.deps.timeouts?.call ?? 10_000), redirect: "error" });
      if (!response.ok) throw new ResearchError("unreachable", "The research T3 did not identify itself.");
      const read = await readBounded(response, 200_000);
      if ("tooLarge" in read) throw new ResearchError("too_large", "The research T3 identity reply is too large.");
      const parsed = environmentSchema.safeParse(JSON.parse(read.text));
      if (!parsed.success) throw new ResearchError("t3_error", "The research T3 identity reply is not in a known shape.");
      return { environmentId: parsed.data.environmentId, ...(parsed.data.serverVersion ? { serverVersion: parsed.data.serverVersion } : {}) };
    } catch (error) {
      if (error instanceof ResearchError) throw error;
      throw new ResearchError("unreachable", "The research T3 is not reachable.");
    }
  }

  /** Confirms the saved credential still opens the pinned research server. */
  async checkConnection(): Promise<{ environmentId: string; serverVersion?: string }> {
    const target = this.target(), identity = await this.probeEnvironment(target.baseUrl);
    if (identity.environmentId !== target.environmentId) throw new ResearchError("environment_mismatch", "The server at the research address is not the pinned research T3.");
    await this.tool("t3_environment_read", {}, environmentSchema);
    return identity;
  }

  /** The catalog may be abbreviated; callers honor omittedModels and search before declaring a model absent. */
  async capabilities(search?: string): Promise<Omit<CapabilitiesSnapshot, "fetchedAt" | "complete">> {
    const target = this.target();
    const result = await this.tool("orchestrator_capabilities", { environmentId: target.environmentId, ...(search?.trim() ? { search: search.trim().slice(0, 120) } : {}) }, capabilitiesSchema);
    const providers: ProviderCapabilities[] = result.providers.map((provider) => {
      const constraints = provider.constraints.map((reason) => clipText(reason, 500)).filter(Boolean);
      // A provider can be enabled even when T3 abbreviated every model out of
      // this response. Availability and catalog completeness are separate.
      const available = provider.canRunChildTask === true && constraints.length === 0;
      const availability = available ? "available" : constraints.length || provider.canRunChildTask === false ? "unavailable" : "unknown";
      return { ...provider, constraints, available, availability };
    });
    return { environmentId: target.environmentId, providers, ...(result.features ? { features: result.features } : {}), ...(search?.trim() ? { search: search.trim().slice(0, 120) } : {}) };
  }

  /** `truncated` says the list ended at the page limit: a project missing from it is then not known to be gone. */
  async listProjects(): Promise<{ projects: T3Project[]; truncated: boolean }> {
    const out: T3Project[] = [];
    let next: number | null | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.tool("t3_project_list", { limit: 100, ...(next === undefined || next === null ? {} : { cursor: next }) }, projectListSchema);
      for (const project of result.projects) if (!project.deletedAt) out.push({ id: project.id, title: project.title, workspaceRoot: project.workspaceRoot, archived: Boolean(project.archivedAt) });
      next = result.nextCursor;
      if (next === undefined || next === null) return { projects: out, truncated: false };
    }
    return { projects: out, truncated: true };
  }

  /**
   * The project when T3 still has it; null only when T3 says so in the one way verified against 0.1.16 (a tool error
   * `invalid_request` reading "The project was not found."). Any other failure, known or not, is thrown and is not "gone".
   */
  async readProject(projectId: string): Promise<T3Project | null> {
    try {
      const project = await this.tool("t3_project_read", { projectId }, projectSchema);
      return project.deletedAt || project.id !== projectId ? null : { id: project.id, title: project.title, workspaceRoot: project.workspaceRoot, archived: Boolean(project.archivedAt) };
    } catch (error) {
      if (error instanceof ResearchError && error.t3Code === "invalid_request" && error.message === "The project was not found.") return null;
      throw error;
    }
  }

  private asThread(raw: z.infer<typeof threadSchema>, runs?: z.infer<typeof runSchema>[]): T3Thread {
    const newest = runs?.length ? runs.reduce((best, run) => (run.ordinal > best.ordinal ? run : best)) : undefined;
    return { threadId: raw.threadId, projectId: raw.projectId, title: raw.title, status: raw.status, waitingForInput: raw.waitingForInput === true, pendingRequestCount: raw.pendingRequestCount ?? 0,
      ...(runs === undefined ? {} : { lastRunStatus: newest?.status ?? null }),
      ...(raw.createdBy ? { createdBy: raw.createdBy } : {}), ...(raw.creationSource ? { creationSource: raw.creationSource } : {}),
      ...(raw.runtimeMode ? { runtimeMode: raw.runtimeMode } : {}), ...(raw.providerInstanceId ? { providerInstanceId: raw.providerInstanceId } : {}),
      ...(raw.model ? { model: raw.model } : {}), ...(raw.branch ? { branch: raw.branch } : {}), ...(raw.worktreePath ? { worktreePath: raw.worktreePath } : {}),
      ...(raw.latestRunId ? { latestRunId: raw.latestRunId } : {}),
      ...(raw.activeRunId ? { activeRunId: raw.activeRunId } : {}), ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
      ...(newest?.runId ? { latestRunId: newest.runId } : {}) };
  }

  /** Threads of one project only. A thread T3 reports under another project is dropped, never trusted. */
  async listThreads(projectId: string, filter: { titleContains?: string } = {}): Promise<{ threads: T3Thread[]; truncated: boolean }> {
    const out: T3Thread[] = [];
    let next: number | null | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.tool("t3_thread_list", { projectId, limit: 100, ...(filter.titleContains ? { titleContains: filter.titleContains } : {}), ...(next === undefined || next === null ? {} : { cursor: next }) }, threadListSchema);
      out.push(...result.threads.filter((thread) => thread.projectId === projectId).map((thread) => this.asThread(thread)));
      next = result.nextCursor;
      if (next === undefined || next === null) return { threads: out, truncated: false };
    }
    return { threads: out, truncated: true };
  }

  /**
   * Sends the launch the ledger already holds. The same clientRequestId in the same credential epoch returns the same
   * thread. `beforeSend` runs right before the request leaves (after any handshake) and may refuse it.
   */
  async launch(task: ResearchTask, message: string, hooks: { runtimeMode: T3RuntimeMode; beforeSend?: () => void }): Promise<T3Thread> {
    const target = this.target();
    if (task.sessionEpoch !== target.credentials.epoch) throw new ResearchError("launch_outstanding", "The credential changed since this launch was sent, so it cannot be repeated safely.");
    const modelSelection: ModelSelection | undefined = task.modelSelection ?? target.modelSelection;
    const result = await this.tool("t3_thread_launch", {
      title: `${task.title} (${task.id})`, message, projectId: task.projectId, clientRequestId: task.clientRequestId,
      ...(modelSelection ? { modelSelection } : {}), generateTitle: false,
      runtimeMode: runtimeModeSchema.parse(hooks.runtimeMode),
    }, launchSchema, { timeoutMs: this.deps.timeouts?.launch ?? 30_000, mutating: true, ...(hooks.beforeSend ? { beforeSend: hooks.beforeSend } : {}) });
    return { threadId: result.threadId, projectId: result.projectId, title: task.title, status: result.status || "queued", waitingForInput: false, pendingRequestCount: 0,
      ...(result.runtimeMode ? { runtimeMode: result.runtimeMode } : {}) };
  }

  /** The thread behind a ledger task, only if T3 reports it in the task's own project. */
  async readThread(task: ResearchTask, opts: { after?: number; limit?: number; view?: "messages" | "activity" } = {}): Promise<{ thread: T3Thread; items: T3Item[]; nextPosition: number | null; hasMore: boolean }> {
    if (!task.t3ThreadId) throw new ResearchError("task_not_found", "This task has no T3 thread yet.");
    let read: z.infer<typeof readSchema>;
    try {
      read = await this.tool("t3_thread_read", { threadId: task.t3ThreadId, view: opts.view ?? "messages", limit: opts.limit ?? 20, runLimit: 5, maxCharsPerItem: 4000, ...(opts.after === undefined ? {} : { afterPosition: opts.after }) }, readSchema);
    } catch (error) {
      if (error instanceof ResearchError && error.t3Code === "thread_not_found") throw new ResearchError("task_not_found", "T3 no longer has this thread.");
      throw error;
    }
    if (read.thread.threadId !== task.t3ThreadId || read.thread.projectId !== task.projectId) throw new ResearchError("task_not_found", "T3 reports this thread outside the bound project, so it is refused.");
    const items = read.items.filter((item) => item.text).map((item): T3Item => ({
      position: item.position, type: item.type, role: item.createdBy ?? "system", text: item.text ?? "", truncated: item.textTruncated === true,
      ...(item.title ? { title: item.title } : {}),
      ...(item.itemId ? { itemId: item.itemId } : {}), ...(item.messageId ? { messageId: item.messageId } : {}), ...(item.runId ? { runId: item.runId } : {}),
    })).sort((a, b) => a.position - b.position);
    return { thread: this.asThread(read.thread, read.recentRuns), items, nextPosition: read.nextPosition ?? null, hasMore: read.hasMore === true };
  }

  /** Adds a queued user message to the existing, project-verified Thread. It never creates a new Thread or interrupts a run. */
  async sendMessage(task: ResearchTask, message: string, clientRequestId: string, beforeSend?: () => void): Promise<{ messageId: string; runId?: string; status: string; delivery?: string }> {
    if (!task.t3ThreadId) throw new ResearchError("task_not_found", "This task has no T3 thread yet.");
    await this.readThread(task, { limit: 1 });
    const result = await this.tool("t3_thread_send", { threadId: task.t3ThreadId, message, mode: "queue", clientRequestId }, sendSchema, {
      mutating: true, ...(beforeSend ? { beforeSend } : {}),
    });
    if (result.threadId && result.threadId !== task.t3ThreadId) throw new ResearchError("task_not_found", "T3 reported a different Thread for the queued message.", { outcomeUnknown: true });
    return { messageId: result.messageId, ...(result.runId ? { runId: result.runId } : {}), status: result.status, ...(result.delivery ? { delivery: result.delivery } : {}) };
  }

  async interrupt(task: ResearchTask): Promise<{ status: string }> {
    if (!task.t3ThreadId) throw new ResearchError("task_not_found", "This task has no T3 thread yet.");
    await this.readThread(task, { limit: 1 });
    const result = await this.tool("t3_thread_interrupt", { threadId: task.t3ThreadId, clientRequestId: `${task.clientRequestId}-stop` }, interruptSchema, { mutating: true });
    return { status: result.status };
  }

  /** T3 applies this to the next turn. Active runs are checked by the service before this method is called. */
  async configureThread(task: ResearchTask, selection: ModelSelection, beforeSend?: () => void): Promise<T3Thread> {
    if (!task.t3ThreadId) throw new ResearchError("task_not_found", "This task has no T3 Thread to configure.");
    const target = this.target();
    const current = await this.readThread(task, { limit: 1 });
    if (current.thread.threadId !== task.t3ThreadId || current.thread.projectId !== task.projectId) throw new ResearchError("task_not_found", "T3 reports this Thread outside the bound project.");
    const configured = await this.tool("t3_thread_configure", { environmentId: target.environmentId, threadId: task.t3ThreadId, modelSelection: selection }, configureSchema,
      { mutating: true, ...(beforeSend ? { beforeSend } : {}) });
    if (configured.threadId && configured.threadId !== task.t3ThreadId) throw new ResearchError("task_not_found", "T3 configured a different Thread.", { outcomeUnknown: true });
    const verified = await this.readThread(task, { limit: 1 });
    const actual = verified.thread;
    const returned = configured.modelSelection;
    const selectionMatches = returned
      ? returned.instanceId === selection.instanceId && returned.model === selection.model
      : actual.providerInstanceId === selection.instanceId && actual.model === selection.model;
    if (!selectionMatches) throw new ResearchError("t3_error", "T3 did not confirm the requested provider and model.", { outcomeUnknown: true });
    return actual;
  }
}
