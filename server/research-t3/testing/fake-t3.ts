// A fake T3 Code 0.1.16 server for tests: environment identity, the /oauth/mcp authorization-code + PKCE flow, and the
// /mcp streamable-HTTP endpoint with the tools the research integration uses. Shapes follow what an isolated
// probe of T3 Code 0.1.16 returned (structuredContent plus a JSON text part; OrchestratorMcpFailure on isError).
// It is a fixture: nothing here proves behaviour of a real T3.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { RunCli } from "../oauth-setup.ts";

type JsonSchema = { type?: string; properties?: Record<string, JsonSchema>; required?: string[]; enum?: unknown[]; minimum?: number; maximum?: number; maxLength?: number; maxItems?: number; items?: JsonSchema; anyOf?: JsonSchema[] };
/** The input schemas of the tools used by this integration, from an isolated T3 Code 0.1.16 `tools/list` response. */
export const T3_TOOL_SCHEMAS = (JSON.parse(readFileSync(new URL("./t3-0.1.16-tool-schemas.json", import.meta.url), "utf8")) as { tools: Record<string, JsonSchema> }).tools;

/** A small JSON-schema check (the keywords the real schemas use). Returns the first problem, or null. Unknown keys are refused at the top level only, as the real T3 does. */
export function schemaProblem(schema: JsonSchema, value: unknown, path = "", top = true): string | null {
  const here = path || "arguments";
  if (schema.anyOf) return schema.anyOf.some((option) => schemaProblem(option, value, path, false) === null) ? null : `${here} matches none of the allowed shapes`;
  if (schema.enum && !schema.enum.includes(value)) return `${here} must be one of ${schema.enum.map(String).join(", ")}`;
  switch (schema.type) {
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return `${here} must be an object`;
      const record = value as Record<string, unknown>;
      for (const key of schema.required ?? []) if (record[key] === undefined) return `Missing key at ["${key}"]`;
      for (const [key, inner] of Object.entries(record)) {
        const known = schema.properties?.[key];
        if (!known) { if (top) return `Unknown argument "${key}". Accepted arguments: ${Object.keys(schema.properties ?? {}).join(", ")}.`; continue; }
        const problem = schemaProblem(known, inner, `${path}.${key}`.replace(/^\./u, ""), false);
        if (problem) return problem;
      }
      return null;
    }
    case "string":
      if (typeof value !== "string") return `${here} must be a string`;
      return schema.maxLength !== undefined && value.length > schema.maxLength ? `${here} is longer than ${schema.maxLength}` : null;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) return `${here} must be an integer`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${here}: Expected a value greater than or equal to ${schema.minimum}`;
      return schema.maximum !== undefined && value > schema.maximum ? `${here}: Expected a value less than or equal to ${schema.maximum}` : null;
    case "boolean": return typeof value === "boolean" ? null : `${here} must be a boolean`;
    case "array": {
      if (!Array.isArray(value)) return `${here} must be an array`;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${here} has too many items`;
      for (const [index, item] of value.entries()) { const problem = schema.items ? schemaProblem(schema.items, item, `${path}[${index}]`, false) : null; if (problem) return problem; }
      return null;
    }
    default: return null;
  }
}

export interface FakeProject { id: string; title: string; workspaceRoot: string; deletedAt?: string | null }
export interface FakeThread {
  threadId: string; projectId: string; title: string; status: string; waitingForInput: boolean; pendingRequestCount: number;
  runtimeMode?: string;
  modelSelection?: { instanceId: string; model: string; options?: Record<string, string | boolean> };
  /** Status of the thread's newest run; null when it has none. Follows `status` unless the thread is idle. */
  runStatus: string | null;
  latestRunId?: string;
  clientKey: string; items: Array<{ position: number; type: string; createdBy: string; text: string }>; createdAt: string;
}
export interface FakeCall { tool: string; args: Record<string, unknown>; tokenId: string; sessionId: string }

export interface FakeT3Options {
  environmentId?: string; approverToken?: string; port?: number; projects?: FakeProject[];
  /** Status a launched thread starts in. Default "running": a long job. */
  launchStatus?: string; serverVersion?: string; capabilities?: Record<string, unknown>;
}

type Hook = {
  delayMs?: number; dropResponse?: boolean; dropBefore?: boolean; httpStatus?: number; remaining: number;
  /** Acts, then answers with a tool result whose text is not JSON. */
  malformedReply?: boolean;
  /** Acts, then answers with this instead of the real result data. */
  replyData?: unknown;
  /** Answers with a tool error carrying this code (the request is NOT acted on). */
  failWith?: { code: string; message: string };
};
const text = (value: unknown) => JSON.stringify(value);

export class FakeT3 {
  environmentId: string;
  readonly approverToken: string;
  readonly projects = new Map<string, FakeProject>();
  readonly threads = new Map<string, FakeThread>();
  readonly calls: FakeCall[] = [];
  /** Calls T3 refused for their arguments, before running anything. A test that expects none asserts this is empty. */
  readonly rejected: Array<{ tool: string; message: string }> = [];
  /** Every HTTP request line (method path), including OAuth and identity. */
  readonly requests: string[] = [];
  launchStatus: string;
  serverVersion: string;
  capabilitiesData: Record<string, unknown>;
  private server: Server;
  private readonly clients = new Map<string, string[]>();
  private readonly codes = new Map<string, { clientId: string; challenge: string; redirect: string; resource: string; access: string }>();
  private readonly tokens = new Map<string, { id: string; access: string }>();
  private sessions = new Set<string>();
  private readonly hooks = new Map<string, Hook>();
  private readonly sentRequests = new Map<string, { threadId: string; messageId: string; runId: string; status: string; delivery: string }>();
  private readonly port: number | undefined;
  url = "";

  constructor(options: FakeT3Options = {}) {
    this.environmentId = options.environmentId ?? `env-${randomBytes(6).toString("hex")}`;
    this.approverToken = options.approverToken ?? `approver.${randomBytes(24).toString("base64url")}`;
    this.launchStatus = options.launchStatus ?? "running";
    this.serverVersion = options.serverVersion ?? "0.1.16";
    this.capabilitiesData = options.capabilities ?? { providers: [
      { providerInstanceId: "codex", displayName: "Codex", driverKind: "codex", constraints: [], canRunChildTask: true, models: [
        { id: "gpt-test", label: "GPT test", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" }] },
      ], omittedModels: 0 },
      { providerInstanceId: "claudeAgent", displayName: "Claude", driverKind: "claudeAgent", constraints: [], canRunChildTask: true, models: [
        { id: "claude-test", label: "Claude test", options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] },
      ], omittedModels: 0 },
      { providerInstanceId: "opencode", displayName: "OpenCode", driverKind: "opencode", constraints: ["Provider instance is disabled."], canRunChildTask: false, models: [], omittedModels: 0 },
    ], features: { threadManagement: true } };
    this.port = options.port;
    for (const project of options.projects ?? []) this.projects.set(project.id, { ...project });
    this.server = createServer((req, res) => { void this.handle(req, res); });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(this.port ?? 0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async close(): Promise<void> { this.server.closeAllConnections(); await new Promise<void>((resolve) => this.server.close(() => resolve())); }

  /** A T3 restart: MCP sessions are in memory and vanish; tokens, projects and threads survive. */
  restart(): void { this.sessions = new Set(); }
  addProject(project: FakeProject): void { this.projects.set(project.id, { ...project }); }
  removeProject(id: string): void { const project = this.projects.get(id); if (project) project.deletedAt = new Date().toISOString(); }
  threadsIn(projectId: string): FakeThread[] { return [...this.threads.values()].filter((thread) => thread.projectId === projectId); }
  setStatus(threadId: string, status: string, extra: { waitingForInput?: boolean; pendingRequestCount?: number; runStatus?: string | null } = {}): void {
    const thread = this.threads.get(threadId)!;
    thread.status = status; thread.waitingForInput = extra.waitingForInput ?? false; thread.pendingRequestCount = extra.pendingRequestCount ?? 0;
    thread.runStatus = extra.runStatus !== undefined ? extra.runStatus : status === "idle" ? thread.runStatus : status;
  }
  addMessage(threadId: string, createdBy: string, body: string): void {
    const thread = this.threads.get(threadId)!;
    thread.items.push({ position: thread.items.length, type: "message", createdBy, text: body });
  }
  addActivity(threadId: string, type: string, body: string, title?: string): void {
    const thread = this.threads.get(threadId)!;
    thread.items.push({ position: thread.items.length, type, createdBy: "agent", text: body, ...(title ? { title } : {}) });
  }
  launches(): FakeCall[] { return this.calls.filter((call) => call.tool === "t3_thread_launch"); }
  /** Applies to the next `times` calls of `tool`: wait, answer an HTTP status, or drop the connection before or after acting. */
  hook(tool: string, hook: Omit<Hook, "remaining"> & { times?: number }): void { this.hooks.set(tool, { ...hook, remaining: hook.times ?? 1 }); }

  private respond(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(typeof body === "string" ? body : text(body));
  }

  private async readJson(req: IncomingMessage): Promise<{ raw: string; json?: Record<string, unknown> }> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const type = req.headers["content-type"] ?? "";
    try {
      if (type.includes("x-www-form-urlencoded")) return { raw, json: Object.fromEntries(new URLSearchParams(raw)) };
      return { raw, json: raw ? JSON.parse(raw) as Record<string, unknown> : {} };
    } catch { return { raw }; }
  }

  private bearer(req: IncomingMessage): string { return String(req.headers.authorization ?? "").replace(/^Bearer\s+/iu, ""); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake");
    this.requests.push(`${req.method} ${url.pathname}`);
    if (req.method === "GET" && url.pathname === "/.well-known/t3/environment") {
      return this.respond(res, 200, { environmentId: this.environmentId, label: "Fake T3", serverVersion: this.serverVersion, orchestrationProtocolVersion: 2 });
    }
    if (url.pathname.startsWith("/oauth/mcp/")) return this.oauth(req, res, url.pathname);
    if (url.pathname === "/mcp" && req.method === "POST") return this.mcp(req, res);
    return this.respond(res, 404, { error: "not_found" });
  }

  private async oauth(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const { json: body } = await this.readJson(req);
    if (!body) return this.respond(res, 400, { error: "invalid_request" });
    if (path === "/oauth/mcp/register") {
      const redirects = body.redirect_uris as string[] | undefined;
      if (!Array.isArray(redirects) || body.token_endpoint_auth_method !== "none") return this.respond(res, 400, { error: "invalid_client_metadata" });
      const clientId = `client.${randomBytes(12).toString("base64url")}`;
      this.clients.set(clientId, redirects);
      return this.respond(res, 201, { client_id: clientId, client_name: body.client_name, redirect_uris: redirects });
    }
    if (path === "/oauth/mcp/approval" || path === "/oauth/mcp/decision") {
      if (this.bearer(req) !== this.approverToken) return this.respond(res, 401, { error: "invalid_session" });
      const authorization = (path === "/oauth/mcp/approval" ? body : body.authorization) as Record<string, string> | undefined;
      if (!authorization || !this.clients.get(authorization.client_id ?? "")?.includes(authorization.redirect_uri ?? "") || authorization.code_challenge_method !== "S256" || authorization.resource !== `${this.url}/mcp`) {
        return this.respond(res, 400, { error: "invalid_request" });
      }
      if (path === "/oauth/mcp/approval") return this.respond(res, 200, { csrfToken: `csrf-${authorization.state}`, oneClickAccess: ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"] });
      const decision = body.decision as { _tag?: string; access?: string; csrfToken?: string } | undefined;
      if (decision?._tag !== "browser-session" || decision.csrfToken !== `csrf-${authorization.state}` || !decision.access) return this.respond(res, 400, { error: "invalid_decision" });
      const code = randomBytes(16).toString("base64url");
      this.codes.set(code, { clientId: authorization.client_id!, challenge: authorization.code_challenge!, redirect: authorization.redirect_uri!, resource: authorization.resource!, access: decision.access });
      return this.respond(res, 200, { redirectTo: `${authorization.redirect_uri}?code=${code}&state=${authorization.state}&iss=${encodeURIComponent(this.url)}` });
    }
    if (path === "/oauth/mcp/token") {
      const grant = this.codes.get(String(body.code ?? ""));
      this.codes.delete(String(body.code));
      const verifierHash = createHash("sha256").update(String(body.code_verifier ?? "")).digest("base64url");
      if (body.grant_type !== "authorization_code" || !grant || grant.clientId !== body.client_id || grant.redirect !== body.redirect_uri || grant.challenge !== verifierHash || grant.resource !== body.resource) {
        return this.respond(res, 400, { error: "invalid_grant" });
      }
      const token = `mcp.${randomBytes(32).toString("base64url")}`;
      this.tokens.set(token, { id: randomBytes(4).toString("hex"), access: grant.access });
      return this.respond(res, 200, { access_token: token, token_type: "Bearer", expires_in: 2_592_000, scope: "orchestration:read orchestration:operate" });
    }
    return this.respond(res, 404, { error: "not_found" });
  }

  private async mcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin) return this.respond(res, 403, { error: "origin_not_allowed" });
    const token = this.tokens.get(this.bearer(req));
    if (!token) return this.respond(res, 401, { error: "invalid_mcp_credential", message: "A valid T3 Code MCP credential is required." });
    const { json: message } = await this.readJson(req);
    if (!message) return this.respond(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    const reply = (result: unknown, headers: Record<string, string> = {}) => this.respond(res, 200, { jsonrpc: "2.0", id: message.id, result }, headers);
    if (message.method === "initialize") {
      const sessionId = randomBytes(16).toString("hex");
      this.sessions.add(sessionId);
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "T3 Code", version: this.serverVersion } }, { "mcp-session-id": sessionId });
    }
    const sessionId = String(req.headers["mcp-session-id"] ?? "");
    if (!this.sessions.has(sessionId)) return this.respond(res, 404, { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32600, message: "Unknown or expired MCP-Session-Id; send initialize without an MCP-Session-Id header to start a new session" } });
    if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (message.method !== "tools/call") return this.respond(res, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${String(message.method)}` } });
    const params = message.params as { name?: string; arguments?: Record<string, unknown> };
    const tool = String(params.name), args = params.arguments ?? {};
    const schema = T3_TOOL_SCHEMAS[tool];
    if (!schema) return this.respond(res, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `Tool '${tool}' not found` } });
    const problem = schemaProblem(schema, args);
    if (problem) {
      this.rejected.push({ tool, message: problem });
      return this.respond(res, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `Invalid parameters for tool '${tool}': ${problem}` } });
    }
    this.calls.push({ tool, args, tokenId: token.id, sessionId });
    const found = this.hooks.get(tool), hook = found && found.remaining > 0 ? found : undefined;
    if (hook) {
      hook.remaining -= 1;
      if (hook.delayMs) await new Promise((resolve) => setTimeout(resolve, hook.delayMs));
      if (hook.dropBefore) { req.socket.destroy(); return; }
      if (hook.httpStatus) return this.respond(res, hook.httpStatus, { error: "injected" });
    }
    if (hook?.failWith) return reply({ isError: true, content: [{ type: "text", text: text({ _tag: "OrchestratorMcpFailure", code: hook.failWith.code, message: hook.failWith.message }) }] });
    const outcome = this.runTool(tool, args, token);
    if (hook?.dropResponse) { req.socket.destroy(); return; }
    if (outcome.failure) return reply({ isError: true, content: [{ type: "text", text: text({ _tag: "OrchestratorMcpFailure", code: outcome.failure.code, message: outcome.failure.message }) }] });
    if (hook?.malformedReply) return reply({ content: [{ type: "text", text: "this is not json" }] });
    const data = hook && "replyData" in hook ? hook.replyData : outcome.data;
    return reply({ content: [{ type: "text", text: text(data) }], structuredContent: data });
  }

  private runTool(tool: string, args: Record<string, unknown>, token: { id: string; access: string }): { data?: unknown; failure?: { code: string; message: string } } {
    const fail = (code: string, message: string) => ({ failure: { code, message } });
    const project = (id: unknown) => { const found = this.projects.get(String(id)); return found && !found.deletedAt ? found : undefined; };
    const publicProject = (value: FakeProject) => ({ id: value.id, title: value.title, workspaceRoot: value.workspaceRoot, repositoryIdentity: null, archivedAt: null, deletedAt: null });
    switch (tool) {
      case "t3_environment_read": return { data: { environmentId: this.environmentId, label: "Fake T3", serverVersion: this.serverVersion, platform: { os: "darwin", arch: "arm64" } } };
      case "t3_project_list": {
        const all = [...this.projects.values()].filter((value) => !value.deletedAt).map(publicProject), start = typeof args.cursor === "number" ? args.cursor : 0, limit = typeof args.limit === "number" ? args.limit : 50;
        return { data: { projects: all.slice(start, start + limit), nextCursor: start + limit < all.length ? start + limit : null } };
      }
      case "t3_project_read": {
        const found = project(args.projectId);
        return found ? { data: publicProject(found) } : fail("invalid_request", "The project was not found.");
      }
      case "t3_thread_list": {
        if (!project(args.projectId)) return fail("invalid_request", `Project ${String(args.projectId)} was not found.`);
        const contains = typeof args.titleContains === "string" ? args.titleContains : "";
        const all = this.threadsIn(String(args.projectId)).filter((thread) => thread.title.includes(contains)).map((thread) => this.threadSummary(thread));
        const start = typeof args.cursor === "number" ? args.cursor : 0, limit = typeof args.limit === "number" ? args.limit : 50;
        return { data: { projectId: args.projectId, currentThreadId: null, threads: all.slice(start, start + limit), nextCursor: start + limit < all.length ? start + limit : null, total: all.length } };
      }
      case "t3_thread_launch": {
        if (token.access === "read-only") return fail("capability_denied", "This credential is read-only.");
        const runtimeRank: Record<string, number> = { "approval-required": 0, "auto-accept-edits": 1, auto: 2, "full-access": 3 };
        if (runtimeRank[String(args.runtimeMode)] === undefined || runtimeRank[String(args.runtimeMode)]! > runtimeRank[token.access]!) return fail("runtime_mode_escalation_denied", "The requested thread mode exceeds this OAuth grant.");
        if (!project(args.projectId)) return fail("invalid_request", "The project was not found.");
        if (typeof args.title !== "string") return fail("invalid_request", "title is required.");
        const key = `${token.id}:${String(args.clientRequestId ?? "")}`;
        const existing = args.clientRequestId ? [...this.threads.values()].find((thread) => thread.clientKey === key) : undefined;
        const thread = existing ?? this.createThread(args, key);
        return { data: { threadId: thread.threadId, link: null, projectId: thread.projectId, modelSelection: args.modelSelection ?? { instanceId: "fake", model: "fake-model" }, runId: "run-1", status: thread.status, runtimeMode: thread.runtimeMode } };
      }
      case "t3_thread_read": {
        const thread = this.threads.get(String(args.threadId));
        if (!thread) return fail("thread_not_found", `Thread ${String(args.threadId)} is no longer available.`);
        const after = typeof args.afterPosition === "number" ? args.afterPosition : undefined, limit = typeof args.limit === "number" ? args.limit : 20;
        const ordered = after === undefined ? [...thread.items].reverse() : thread.items.filter((item) => item.position > after);
        const page = ordered.slice(0, limit);
        const more = ordered.length > page.length;
        const runs = thread.runStatus === null ? [] : [{ runId: thread.latestRunId ?? "run-1", ordinal: thread.items.length, status: thread.runStatus, providerInstanceId: "fake", model: "fake-model", executedModel: null, requestedAt: thread.createdAt, startedAt: null, completedAt: null }];
        return { data: { thread: { ...this.threadSummary(thread), activeRunId: null, runCount: runs.length, itemCount: thread.items.length }, recentRuns: runs, items: page.map((item) => ({ ...item, visibility: "local", sourceThreadId: thread.threadId, itemId: `item-${item.position}`, runId: null, messageId: null, creationSource: "mcp", status: "completed", title: null, textTruncated: false, updatedAt: thread.createdAt })), nextPosition: more || after !== undefined ? (page.at(-1)?.position ?? null) : null, hasMore: more } };
      }
      case "t3_thread_send": {
        if (token.access === "read-only") return fail("capability_denied", "This credential is read-only.");
        const thread = this.threads.get(String(args.threadId));
        if (!thread) return fail("thread_not_found", `Thread ${String(args.threadId)} is no longer available.`);
        const requestId = typeof args.clientRequestId === "string" ? args.clientRequestId : "";
        const key = `${token.id}:${requestId}`;
        const prior = this.sentRequests.get(key);
        if (prior) return { data: prior };
        if (args.mode !== "queue") return fail("invalid_request", "The fake accepts queued messages only.");
        const messageId = `message-${thread.items.length}`;
        thread.items.push({ position: thread.items.length, type: "message", createdBy: "user", text: String(args.message) });
        thread.latestRunId = `run-${thread.items.length}`;
        thread.runStatus = "queued";
        thread.status = "queued";
        const result = { threadId: thread.threadId, messageId, runId: thread.latestRunId, status: thread.status, delivery: "queued" };
        this.sentRequests.set(key, result);
        return { data: result };
      }
      case "t3_thread_interrupt": {
        if (token.access === "read-only") return fail("capability_denied", "This credential is read-only.");
        const thread = this.threads.get(String(args.threadId));
        if (!thread) return fail("thread_not_found", `Thread ${String(args.threadId)} is no longer available.`);
        const active = ["running", "starting", "queued", "preparing", "waiting"].includes(thread.status);
        if (active) thread.status = "interrupted";
        return { data: { threadId: thread.threadId, runId: active ? "run-1" : null, status: active ? "interrupt_requested" : "no_active_run" } };
      }
      case "orchestrator_capabilities": {
        const query = typeof args.search === "string" ? args.search.toLowerCase() : "";
        const raw = this.capabilitiesData.providers as Array<Record<string, unknown>>;
        const providers = raw.map((provider) => {
          const allModels = (provider.models as Array<Record<string, unknown>> | undefined) ?? [];
          const omitted = typeof provider.omittedModels === "number" ? provider.omittedModels : 0;
          const catalog = query ? allModels.filter((model) => `${String(provider.providerInstanceId)} ${String(model.id)} ${String(model.label ?? "")}`.toLowerCase().includes(query)) : allModels.slice(0, Math.max(0, allModels.length - omitted));
          return { ...provider, models: catalog };
        });
        return { data: { ...this.capabilitiesData, providers } };
      }
      case "t3_thread_configure": {
        if (token.access === "read-only") return fail("capability_denied", "This credential is read-only.");
        const thread = this.threads.get(String(args.threadId));
        if (!thread) return fail("thread_not_found", `Thread ${String(args.threadId)} is no longer available.`);
        const selection = args.modelSelection as FakeThread["modelSelection"] | undefined;
        if (!selection?.instanceId || !selection.model) return fail("invalid_request", "A provider and model are required.");
        const active = ["preparing", "queued", "starting", "running"].includes(thread.status);
        if (active && thread.modelSelection?.instanceId !== selection.instanceId) return fail("conflict", "A running turn blocks a provider change.");
        thread.modelSelection = selection;
        return { data: { threadId: thread.threadId, modelSelection: selection } };
      }
      default: return fail("invalid_request", `Tool ${tool} is not implemented by the fake.`);
    }
  }

  private createThread(args: Record<string, unknown>, key: string): FakeThread {
    const threadId = `mcp:launch:${createHash("sha256").update(`${key}:${this.threads.size}`).digest("hex").slice(0, 32)}`;
    const thread: FakeThread = { threadId, projectId: String(args.projectId), title: String(args.title), status: this.launchStatus, waitingForInput: false, pendingRequestCount: 0,
      ...(typeof args.runtimeMode === "string" ? { runtimeMode: args.runtimeMode } : {}), runStatus: this.launchStatus === "idle" ? null : this.launchStatus, latestRunId: "run-1", clientKey: key,
      modelSelection: (args.modelSelection as FakeThread["modelSelection"]) ?? { instanceId: "codex", model: "gpt-test" },
      items: typeof args.message === "string" ? [{ position: 0, type: "message", createdBy: "user", text: args.message }] : [], createdAt: new Date().toISOString() };
    this.threads.set(threadId, thread);
    return thread;
  }

  private threadSummary(thread: FakeThread) {
    return { threadId: thread.threadId, projectId: thread.projectId, title: thread.title, link: null, createdBy: "agent", creationSource: "mcp", status: thread.status, latestRunId: thread.latestRunId ?? null,
      waitingForInput: thread.waitingForInput, pendingRequestCount: thread.pendingRequestCount, updatedAt: thread.createdAt,
      providerInstanceId: thread.modelSelection?.instanceId, model: thread.modelSelection?.model,
      ...(thread.runtimeMode ? { runtimeMode: thread.runtimeMode } : {}) };
  }
}

export async function startFakeT3(options: FakeT3Options = {}): Promise<FakeT3> { return new FakeT3(options).start(); }

/** A stand-in for `t3 auth session issue`: records how it was run and prints the fake's approver token. */
export function fakeRunCli(fake: FakeT3): RunCli & { runs: Array<{ file: string; args: string[]; env: Record<string, string> }> } {
  const runs: Array<{ file: string; args: string[]; env: Record<string, string> }> = [];
  const run: RunCli = async (file, args, env) => { runs.push({ file, args, env }); return `${fake.approverToken}\n`; };
  return Object.assign(run, { runs });
}
