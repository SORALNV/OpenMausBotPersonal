import { z } from "zod";
import { ResearchError, scrub } from "./errors.ts";
import { T3McpClient, T3Error } from "./mcp-client.ts";
import { validateBaseUrl, type ResearchTask, type TaskStatus, type ModelSelection } from "./schemas.ts";
import type { ResearchT3Store } from "./store.ts";

const environmentSchema = z.looseObject({ environmentId: z.string().min(1), serverVersion: z.string().optional() });
const projectSchema = z.looseObject({ id: z.string().min(1), title: z.string().default(""), workspaceRoot: z.string().default(""), archivedAt: z.string().nullish(), deletedAt: z.string().nullish() });
const projectListSchema = z.looseObject({ projects: z.array(projectSchema), nextCursor: z.union([z.number(), z.string()]).nullish() });
const threadSchema = z.looseObject({
  threadId: z.string().min(1), projectId: z.string().min(1), title: z.string().default(""), status: z.string(),
  waitingForInput: z.boolean().nullish(), pendingRequestCount: z.number().nullish(), updatedAt: z.string().optional(),
});
const threadListSchema = z.looseObject({ threads: z.array(threadSchema), nextCursor: z.union([z.number(), z.string()]).nullish() });
const itemSchema = z.looseObject({ position: z.number(), type: z.string(), status: z.string().optional(), createdBy: z.string().nullish(), text: z.string().nullish(), textTruncated: z.boolean().optional(), updatedAt: z.string().optional() });
const readSchema = z.looseObject({ thread: threadSchema, items: z.array(itemSchema), nextPosition: z.number().nullish(), hasMore: z.boolean().optional() });
const launchSchema = z.looseObject({ threadId: z.string().min(1), projectId: z.string().min(1), status: z.string().nullish() });
const interruptSchema = z.looseObject({ threadId: z.string(), status: z.string() });

export interface T3Project { id: string; title: string; workspaceRoot: string; archived: boolean }
export interface T3Thread { threadId: string; projectId: string; title: string; status: string; waitingForInput: boolean; pendingRequestCount: number }
export interface T3Item { position: number; type: string; role: string; text: string; truncated: boolean }
export interface ConnectorDeps {
  store: ResearchT3Store;
  fetch?: typeof fetch;
  now?: () => number;
  timeouts?: { call?: number; launch?: number };
  maxBytes?: number;
}

/** Maps a T3 thread to the task states the Bot sees. Anything not named here is unknown on purpose. */
export function mapThreadStatus(thread: { status: string; waitingForInput?: boolean | null; pendingRequestCount?: number | null }): TaskStatus {
  if (thread.status === "waiting" || thread.waitingForInput === true || (thread.pendingRequestCount ?? 0) > 0) return "waiting-input";
  switch (thread.status) {
    case "preparing": case "queued": case "starting": return "accepted";
    case "running": return "running";
    case "completed": return "completed";
    case "failed": return "failed";
    case "interrupted": case "cancelled": return "stopped";
    default: return "unknown";
  }
}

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

  private fail(error: unknown, secrets: string[] = []): never {
    if (error instanceof ResearchError) throw error;
    if (error instanceof T3Error) {
      const text = scrub(error.message, secrets), unknown = error.outcomeUnknown || (error.kind === "tool" && error.detail.code === "orchestration_error");
      switch (error.kind) {
        case "timeout": throw new ResearchError("timeout", "The research T3 did not answer in time.", { outcomeUnknown: true });
        case "transport": throw new ResearchError("unreachable", "The research T3 is not reachable.", { outcomeUnknown: true });
        case "unauthorized": throw new ResearchError("unauthorized", "The research T3 refused the saved credential. Connect again.");
        case "unsupported": throw new ResearchError("unsupported", text);
        case "too_large": throw new ResearchError("too_large", text, { outcomeUnknown: true });
        case "session": throw new ResearchError("unreachable", "The research T3 session could not be re-established.");
        default: throw new ResearchError("t3_error", text, { outcomeUnknown: unknown, ...(error.detail.code ? { t3Code: error.detail.code } : {}) });
      }
    }
    throw new ResearchError("t3_error", "The research T3 sent an unexpected reply.");
  }

  private async tool<S extends z.ZodType>(name: string, args: Record<string, unknown>, schema: S, opts: { timeoutMs?: number } = {}): Promise<z.infer<S>> {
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
    try {
      const outcome = await this.cached.client.callTool(name, args, opts);
      const parsed = schema.safeParse(outcome.data);
      if (!parsed.success) throw new ResearchError("t3_error", "The research T3 sent a reply this version cannot read.");
      return parsed.data;
    } catch (error) { return this.fail(error, [target.credentials.accessToken]); }
  }

  /** Unauthenticated identity of whatever listens at `baseUrl`, used while setting up and for the connection check. */
  async probeEnvironment(baseUrl: string): Promise<{ environmentId: string; serverVersion?: string }> {
    const origin = validateBaseUrl(baseUrl);
    try {
      const response = await (this.deps.fetch ?? globalThis.fetch)(`${origin}/.well-known/t3/environment`, { signal: AbortSignal.timeout(this.deps.timeouts?.call ?? 10_000), redirect: "error" });
      if (!response.ok) throw new ResearchError("unreachable", "The research T3 did not identify itself.");
      const text = await response.text();
      if (text.length > 200_000) throw new ResearchError("too_large", "The research T3 identity reply is too large.");
      const parsed = environmentSchema.safeParse(JSON.parse(text));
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

  async listProjects(): Promise<T3Project[]> {
    const out: T3Project[] = [];
    let cursor: number | string | null | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.tool("t3_project_list", { limit: 100, ...(cursor === undefined || cursor === null ? {} : { cursor }) }, projectListSchema);
      for (const project of result.projects) if (!project.deletedAt) out.push({ id: project.id, title: project.title, workspaceRoot: project.workspaceRoot, archived: Boolean(project.archivedAt) });
      cursor = result.nextCursor;
      if (cursor === undefined || cursor === null) return out;
    }
    return out;
  }

  /** The project when T3 still has it; null when it is gone. Other failures (unreachable, unsupported) are not "gone". */
  async readProject(projectId: string): Promise<T3Project | null> {
    try {
      const project = await this.tool("t3_project_read", { projectId }, projectSchema);
      return project.deletedAt || project.id !== projectId ? null : { id: project.id, title: project.title, workspaceRoot: project.workspaceRoot, archived: Boolean(project.archivedAt) };
    } catch (error) {
      if (error instanceof ResearchError && error.code === "t3_error" && /not found/iu.test(error.message)) return null;
      throw error;
    }
  }

  private asThread(raw: z.infer<typeof threadSchema>): T3Thread {
    return { threadId: raw.threadId, projectId: raw.projectId, title: raw.title, status: raw.status, waitingForInput: raw.waitingForInput === true, pendingRequestCount: raw.pendingRequestCount ?? 0 };
  }

  /** Threads of one project only. A thread T3 reports under another project is dropped, never trusted. */
  async listThreads(projectId: string, filter: { titleContains?: string } = {}): Promise<T3Thread[]> {
    const out: T3Thread[] = [];
    let cursor: number | string | null | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.tool("t3_thread_list", { projectId, limit: 100, ...(filter.titleContains ? { titleContains: filter.titleContains } : {}), ...(cursor === undefined || cursor === null ? {} : { cursor }) }, threadListSchema);
      out.push(...result.threads.filter((thread) => thread.projectId === projectId).map((thread) => this.asThread(thread)));
      cursor = result.nextCursor;
      if (cursor === undefined || cursor === null) return out;
    }
    return out;
  }

  /** Sends the launch the ledger already holds. The same clientRequestId in the same credential epoch returns the same thread. */
  async launch(task: ResearchTask, message: string): Promise<T3Thread> {
    const target = this.target();
    if (task.sessionEpoch !== target.credentials.epoch) throw new ResearchError("launch_outstanding", "The credential changed since this launch was sent, so it cannot be repeated safely.");
    const modelSelection: ModelSelection | undefined = target.modelSelection;
    const result = await this.tool("t3_thread_launch", {
      title: `${task.title} (${task.id})`, message, projectId: task.projectId, clientRequestId: task.clientRequestId,
      ...(modelSelection ? { modelSelection } : {}), generateTitle: false,
    }, launchSchema, { timeoutMs: this.deps.timeouts?.launch ?? 30_000 });
    return { threadId: result.threadId, projectId: result.projectId, title: task.title, status: result.status ?? "queued", waitingForInput: false, pendingRequestCount: 0 };
  }

  /** The thread behind a ledger task, only if T3 reports it in the task's own project. */
  async readThread(task: ResearchTask, opts: { after?: number; limit?: number } = {}): Promise<{ thread: T3Thread; items: T3Item[]; nextPosition: number | null; hasMore: boolean }> {
    if (!task.t3ThreadId) throw new ResearchError("task_not_found", "This task has no T3 thread yet.");
    let read: z.infer<typeof readSchema>;
    try {
      read = await this.tool("t3_thread_read", { threadId: task.t3ThreadId, view: "messages", limit: opts.limit ?? 20, maxCharsPerItem: 4000, ...(opts.after === undefined ? {} : { afterPosition: opts.after }) }, readSchema);
    } catch (error) {
      if (error instanceof ResearchError && /no longer available|not found/iu.test(error.message)) throw new ResearchError("task_not_found", "T3 no longer has this thread.");
      throw error;
    }
    if (read.thread.threadId !== task.t3ThreadId || read.thread.projectId !== task.projectId) throw new ResearchError("task_not_found", "T3 reports this thread outside the bound project, so it is refused.");
    const items = read.items.filter((item) => item.text).map((item): T3Item => ({
      position: item.position, type: item.type, role: item.createdBy ?? "system", text: item.text ?? "", truncated: item.textTruncated === true,
    })).sort((a, b) => a.position - b.position);
    return { thread: this.asThread(read.thread), items, nextPosition: read.nextPosition ?? null, hasMore: read.hasMore === true };
  }

  async interrupt(task: ResearchTask): Promise<{ status: string }> {
    if (!task.t3ThreadId) throw new ResearchError("task_not_found", "This task has no T3 thread yet.");
    await this.readThread(task, { limit: 1 });
    const result = await this.tool("t3_thread_interrupt", { threadId: task.t3ThreadId, clientRequestId: `${task.clientRequestId}-stop` }, interruptSchema);
    return { status: result.status };
  }
}
