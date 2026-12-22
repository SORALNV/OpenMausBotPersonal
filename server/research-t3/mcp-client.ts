import { readBounded } from "./bounded.ts";
import { scrub } from "./errors.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const DEFAULT_MAX_RESPONSE_BYTES = 2_000_000;
export const DEFAULT_TIMEOUT_MS = 20_000;

export type T3ErrorKind = "timeout" | "transport" | "unauthorized" | "http" | "protocol" | "too_large" | "tool" | "unsupported" | "session" | "rejected";

/** T3 tool errors that prove the request was evaluated and refused, so nothing ran. Every other tool code is not trusted to mean that. */
export const DEFINITE_TOOL_CODES: ReadonlySet<string> = new Set(["invalid_request", "capability_denied", "runtime_mode_escalation_denied", "target_required"]);

/** A failure talking to T3. `kind` says whether the request may have reached it: timeout and transport may have. */
export class T3Error extends Error {
  readonly kind: T3ErrorKind;
  readonly detail: { status?: number; code?: string };
  constructor(kind: T3ErrorKind, message: string, detail: { status?: number; code?: string } = {}) {
    super(message);
    this.name = "T3Error";
    this.kind = kind;
    this.detail = detail;
  }
  /**
   * Whether a request that was sent may nevertheless have been acted on. This is the safe default for anything that
   * changes state: only an authorization refusal (HTTP 401/403), a missing tool, T3 rejecting the arguments before it
   * ran anything, or a tool error whose code says the request was refused is definite. A reply that cannot be read, an
   * HTTP error, a session that stayed unknown after a fresh handshake and every other tool code are all unknown.
   */
  get outcomeUnknown(): boolean {
    switch (this.kind) {
      case "unauthorized": case "unsupported": case "rejected": return false;
      case "tool": return !DEFINITE_TOOL_CODES.has(this.detail.code ?? "");
      default: return true;
    }
  }
}

export interface McpClientOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  /** Runs after every successful initialize, including the one that follows a T3 restart, before the session is used. */
  onInitialized?: (client: T3McpClient) => Promise<void>;
}

export interface CallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Only for the checks that run while a session is still being established (they use the session not yet shared). */
  handshake?: boolean;
  /** Runs synchronously right before the request is sent, after any handshake; throwing keeps it from being sent. */
  beforeSend?: () => void;
}

export interface ToolOutcome { data: unknown; text: string }
type Json = Record<string, unknown>;
const record = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Streamable-HTTP MCP client for one T3 server. A session id is shared with callers only after the handshake is
 * complete: initialize, notifications/initialized and the caller's own check (the environment pin) have all succeeded.
 * Callers that arrive while a handshake runs wait for that same handshake.
 */
export class T3McpClient {
  private ready: string | undefined;
  private pending: string | undefined;
  private id = 0;
  private starting: Promise<string> | undefined;
  private readonly doFetch: typeof fetch;
  private readonly options: McpClientOptions;

  constructor(options: McpClientOptions) {
    this.options = options;
    this.doFetch = options.fetch ?? globalThis.fetch;
  }

  hasSession(): boolean { return this.ready !== undefined; }
  dropSession(): void { this.ready = undefined; this.pending = undefined; }

  private clean(text: string): string { return scrub(text, [this.options.token]); }

  private async post(body: Json, session: string | undefined, opts: { timeoutMs?: number; signal?: AbortSignal }): Promise<{ status: number; headers: Headers; message: unknown }> {
    const signal = AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS), ...(opts.signal ? [opts.signal] : [])]);
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.options.token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    if (session) headers["mcp-session-id"] = session;
    let response: Response;
    try {
      response = await this.doFetch(`${this.options.baseUrl}/mcp`, { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error" });
    } catch (error) {
      throw this.transportFailure(error, signal);
    }
    let raw: string;
    try {
      const read = await readBounded(response, this.options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
      if ("tooLarge" in read) throw new T3Error("too_large", "T3's reply was larger than the allowed size.");
      raw = read.text;
    } catch (error) {
      if (error instanceof T3Error) throw error;
      throw this.transportFailure(error, signal);
    }
    if (response.status === 401 || response.status === 403) throw new T3Error("unauthorized", `T3 refused the credential (HTTP ${response.status}).`, { status: response.status });
    if (response.status === 404 || (response.status === 400 && /session/iu.test(raw))) throw new T3Error("session", "T3 does not know this session.", { status: response.status });
    if (response.status >= 400) throw new T3Error("http", this.clean(`T3 answered HTTP ${response.status}.`), { status: response.status });
    return { status: response.status, headers: response.headers, message: this.parse(raw, response.headers.get("content-type") ?? "", body.id) };
  }

  private transportFailure(error: unknown, signal: AbortSignal): T3Error {
    if (signal.aborted) {
      const reason = signal.reason as { name?: string } | undefined;
      return new T3Error(reason?.name === "TimeoutError" ? "timeout" : "transport", reason?.name === "TimeoutError" ? "T3 did not answer in time." : "The request to T3 was cancelled.");
    }
    return new T3Error("transport", this.clean(`Could not reach T3: ${error instanceof Error ? error.message : "network error"}`));
  }

  private parse(raw: string, contentType: string, id: unknown): unknown {
    if (!raw.trim()) return undefined;
    try {
      if (contentType.includes("event-stream")) {
        const messages = raw.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean).map((line) => JSON.parse(line) as unknown);
        return messages.find((message) => record(message) && message.id === id) ?? messages.at(-1);
      }
      return JSON.parse(raw);
    } catch { throw new T3Error("protocol", "T3 sent a reply that is not valid JSON."); }
  }

  /** The whole handshake. The session id stays private (`pending`) until every step has succeeded. */
  private async handshake(opts: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
    try {
      const init = await this.post({ jsonrpc: "2.0", id: ++this.id, method: "initialize",
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "openmausbot-research", version: "1" } } }, undefined, opts);
      if (!record(init.message) || !record(init.message.result)) throw new T3Error("protocol", "T3 did not accept the MCP handshake.");
      const session = init.headers.get("mcp-session-id");
      if (!session) throw new T3Error("protocol", "T3 did not open an MCP session.");
      this.pending = session;
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, session, opts);
      await this.options.onInitialized?.(this);
      this.ready = session;
      return session;
    } finally { this.pending = undefined; }
  }

  private ensureSession(opts: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
    if (this.ready) return Promise.resolve(this.ready);
    this.starting ??= this.handshake(opts).finally(() => { this.starting = undefined; });
    return this.starting;
  }

  /** Starts a fresh session, forgetting the current one. */
  async initialize(opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> {
    this.ready = undefined;
    await this.ensureSession(opts);
  }

  /** One JSON-RPC request. A request T3 answers as an unknown session did not run, so it is repeated once on a fresh session. */
  async request(method: string, params: Json, opts: CallOptions = {}): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      const session = opts.handshake === true ? this.pending : await this.ensureSession(opts);
      try {
        opts.beforeSend?.();
        const { message } = await this.post({ jsonrpc: "2.0", id: ++this.id, method, params }, session, opts);
        if (!record(message)) throw new T3Error("protocol", "T3 sent an empty reply.");
        if (record(message.error)) {
          const code = typeof message.error.code === "number" ? message.error.code : undefined, text = String(message.error.message ?? "");
          if (code === -32601 || /unknown tool|tool .*not found|method not found/iu.test(text)) throw new T3Error("unsupported", this.clean(`This T3 version does not support that: ${text}`), { code: String(code ?? "") });
          if (code === -32602 && /^Invalid parameters for tool/iu.test(text)) throw new T3Error("rejected", this.clean(`T3 rejected the arguments: ${text}`), { code: String(code) });
          throw new T3Error("protocol", this.clean(`T3 rejected the request: ${text}`), { code: String(code ?? "") });
        }
        return message.result;
      } catch (error) {
        if (error instanceof T3Error && error.kind === "session" && attempt === 0 && opts.handshake !== true) {
          if (this.ready === session) this.ready = undefined;
          continue;
        }
        throw error;
      }
    }
  }

  async callTool(name: string, args: Json, opts: CallOptions = {}): Promise<ToolOutcome> {
    const result = await this.request("tools/call", { name, arguments: args }, opts);
    if (!record(result)) throw new T3Error("protocol", "T3 sent a tool result in an unknown shape.");
    const content = Array.isArray(result.content) ? result.content : [];
    const first = content.find((part) => record(part) && part.type === "text") as Json | undefined, text = typeof first?.text === "string" ? first.text : "";
    if (result.isError === true) {
      let code: string | undefined, message = text;
      try { const parsed = JSON.parse(text) as unknown; if (record(parsed)) { code = typeof parsed.code === "string" ? parsed.code : undefined; message = typeof parsed.message === "string" ? parsed.message : text; } } catch { /* plain text failure */ }
      throw new T3Error("tool", this.clean(message || "T3 reported an error."), code ? { code } : {});
    }
    if (result.structuredContent !== undefined) return { data: result.structuredContent, text };
    try { return { data: JSON.parse(text) as unknown, text }; } catch { throw new T3Error("protocol", "T3 sent a tool result that is not JSON."); }
  }
}
