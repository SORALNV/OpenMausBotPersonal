import { scrub } from "./errors.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const DEFAULT_MAX_RESPONSE_BYTES = 2_000_000;
export const DEFAULT_TIMEOUT_MS = 20_000;

export type T3ErrorKind = "timeout" | "transport" | "unauthorized" | "http" | "protocol" | "too_large" | "tool" | "unsupported" | "session";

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
  /** The server may have acted on the request without the caller seeing the reply. */
  get outcomeUnknown(): boolean { return this.kind === "timeout" || this.kind === "transport" || this.kind === "too_large" || (this.kind === "http" && (this.detail.status ?? 0) >= 500); }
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

export interface ToolOutcome { data: unknown; text: string }
type Json = Record<string, unknown>;
const record = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/** Streamable-HTTP MCP client for one T3 server: reuses the session id, initialises again when T3 forgot the session. */
export class T3McpClient {
  private sessionId: string | undefined;
  private id = 0;
  private starting: Promise<void> | undefined;
  private readonly doFetch: typeof fetch;
  private readonly options: McpClientOptions;

  constructor(options: McpClientOptions) {
    this.options = options;
    this.doFetch = options.fetch ?? globalThis.fetch;
  }

  hasSession(): boolean { return this.sessionId !== undefined; }
  dropSession(): void { this.sessionId = undefined; }

  private clean(text: string): string { return scrub(text, [this.options.token]); }

  private async post(body: Json, opts: { timeoutMs?: number; signal?: AbortSignal }): Promise<{ status: number; headers: Headers; message: unknown }> {
    const signal = AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS), ...(opts.signal ? [opts.signal] : [])]);
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.options.token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    let response: Response;
    try {
      response = await this.doFetch(`${this.options.baseUrl}/mcp`, { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error" });
    } catch (error) {
      throw this.transportFailure(error, signal);
    }
    const sid = response.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    let raw: string;
    try { raw = await this.readCapped(response); } catch (error) {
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

  private async readCapped(response: Response): Promise<string> {
    const max = this.options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > max) { void response.body?.cancel().catch(() => {}); throw new T3Error("too_large", "T3's reply was larger than the allowed size."); }
    if (!response.body) return "";
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) { void reader.cancel().catch(() => {}); throw new T3Error("too_large", "T3's reply was larger than the allowed size."); }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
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

  async initialize(opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> {
    this.sessionId = undefined;
    const init = await this.post({ jsonrpc: "2.0", id: ++this.id, method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "openmausbot-research", version: "1" } } }, opts);
    if (!record(init.message) || !record(init.message.result)) throw new T3Error("protocol", "T3 did not accept the MCP handshake.");
    if (!this.sessionId) throw new T3Error("protocol", "T3 did not open an MCP session.");
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, opts);
    await this.options.onInitialized?.(this);
  }

  private async ensureSession(opts: { timeoutMs?: number; signal?: AbortSignal }): Promise<void> {
    if (this.sessionId) return;
    this.starting ??= this.initialize(opts).finally(() => { this.starting = undefined; });
    await this.starting;
  }

  /** One JSON-RPC request. A request T3 answers as an unknown session did not run, so it is repeated once on a fresh session. */
  async request(method: string, params: Json, opts: { timeoutMs?: number; signal?: AbortSignal; handshake?: boolean } = {}): Promise<unknown> {
    if (opts.handshake !== true) await this.ensureSession(opts);
    for (let attempt = 0; ; attempt += 1) {
      try {
        const { message } = await this.post({ jsonrpc: "2.0", id: ++this.id, method, params }, opts);
        if (!record(message)) throw new T3Error("protocol", "T3 sent an empty reply.");
        if (record(message.error)) {
          const code = typeof message.error.code === "number" ? message.error.code : undefined, text = String(message.error.message ?? "");
          if (code === -32601 || /unknown tool|tool .*not found|method not found/iu.test(text)) throw new T3Error("unsupported", this.clean(`This T3 version does not support that: ${text}`), { code: String(code ?? "") });
          throw new T3Error("protocol", this.clean(`T3 rejected the request: ${text}`), { code: String(code ?? "") });
        }
        return message.result;
      } catch (error) {
        if (error instanceof T3Error && error.kind === "session" && attempt === 0 && opts.handshake !== true) {
          this.sessionId = undefined;
          await this.ensureSession(opts);
          continue;
        }
        throw error;
      }
    }
  }

  async callTool(name: string, args: Json, opts: { timeoutMs?: number; signal?: AbortSignal; handshake?: boolean } = {}): Promise<ToolOutcome> {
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
