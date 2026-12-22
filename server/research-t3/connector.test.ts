import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchError } from "./errors.ts";
import { T3Error, T3McpClient } from "./mcp-client.ts";
import { mapThreadStatus } from "./connector.ts";
import { startFakeT3, type FakeT3 } from "./testing/fake-t3.ts";
import { researchFixture, type ResearchFixture } from "./testing/harness.ts";
import { validateBaseUrl } from "./schemas.ts";
import { join } from "node:path";

const open: ResearchFixture[] = [];
const extra: FakeT3[] = [];
afterEach(async () => { for (const fixture of open.splice(0)) await fixture.close(); for (const fake of extra.splice(0)) await fake.close(); });
async function setup(options: Parameters<typeof researchFixture>[0] = {}) {
  const f = await researchFixture(options); open.push(f);
  await f.connect();
  await f.host.service.bind("bot-a", { projectId: "proj-1" });
  return f;
}
const storedCredentials = (f: ResearchFixture) => JSON.parse(readFileSync(join(f.directory, "research-t3-credentials.json"), "utf8")).credentials as { accessToken: string };
const code = async (work: Promise<unknown>) => { try { await work; } catch (error) { return (error as ResearchError).code; } return "none"; };

describe("research vs development T3 isolation", () => {
  it("never reaches the development port: a 3773 address is refused before any request is made", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}"));
    const f = await researchFixture({ host: { fetch: fetchSpy as unknown as typeof fetch } }); open.push(f);
    expect(() => f.host.service.configure({ baseUrl: "http://127.0.0.1:3773" })).toThrow(/development T3/u);
    expect(() => validateBaseUrl("http://[::1]:3773")).toThrow(/development T3/u);
    expect(await code(f.host.service.connect())).toBe("invalid_request");
    expect(fetchSpy).not.toHaveBeenCalled();
    // A stored connection that points at 3773 (hand-edited file) is refused at use too, still without a request.
    f.host.service.configure({ baseUrl: f.fake.url });
    const file = join(f.directory, "research-t3.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.connection.baseUrl = "http://127.0.0.1:3773"; stored.connection.environmentId = "e";
    writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
    const reopened = f.reopen({ fetch: fetchSpy as unknown as typeof fetch });
    expect(await code(reopened.service.check())).toBe("not_connected");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses everything when the server answering is a different environment, and sends nothing to it", async () => {
    const f = await setup();
    const before = f.fake.calls.length;
    f.fake.environmentId = "someone-elses-environment";
    f.fake.restart();
    expect(await code(f.host.service.startTask("bot-a", { title: "t", instructions: "go" }))).toBe("environment_mismatch");
    expect(await code(f.host.service.projectStatus("bot-a"))).toBe("environment_mismatch");
    expect(await code(f.host.service.check())).toBe("environment_mismatch");
    expect(f.fake.launches()).toHaveLength(0);
    expect(f.fake.calls.slice(before).map((call) => call.tool)).toEqual(["t3_environment_read", "t3_environment_read"]);
    expect(f.fake.threads.size).toBe(0);
  });

  it("re-checks the pinned environment when a new MCP session starts after a T3 restart", async () => {
    const f = await setup();
    await f.host.service.projectStatus("bot-a");
    f.fake.restart();
    await f.host.service.projectStatus("bot-a");
    f.fake.environmentId = "changed-under-us";
    f.fake.restart();
    expect(await code(f.host.service.projectStatus("bot-a"))).toBe("environment_mismatch");
    expect(await code(f.host.service.projectStatus("bot-a"))).toBe("environment_mismatch");
  });

  it("has no fallback address: when the research server is down, another T3 listening elsewhere sees no request", async () => {
    const f = await setup();
    const dev = await startFakeT3({ environmentId: "dev-environment" }); extra.push(dev);
    await f.fake.close();
    expect(await code(f.host.service.projectStatus("bot-a"))).toBe("unreachable");
    expect(await code(f.host.service.startTask("bot-a", { title: "t", instructions: "go" }))).toBe("unreachable");
    expect(await code(f.host.service.check())).toBe("unreachable");
    expect(dev.requests).toEqual([]);
    expect(f.host.service.snapshot().connection?.baseUrl).toBe(f.fake.url);
  });

  it("does not follow a redirect to another address", async () => {
    const f = await setup();
    const dev = await startFakeT3({ environmentId: "dev-environment" }); extra.push(dev);
    const redirecting = f.reopen({ fetch: (async (_input: unknown, init?: RequestInit) => init?.redirect === "error" ? Promise.reject(new TypeError("redirect")) : new Response("")) as unknown as typeof fetch });
    expect(await code(redirecting.service.check())).toBe("unreachable");
    expect(dev.requests).toEqual([]);
  });
});

describe("the MCP client", () => {
  it("sends the verified protocol, reuses the session id and sends no Origin header", async () => {
    const f = await researchFixture(); open.push(f);
    await f.connect();
    const seen: Array<Record<string, string>> = [];
    const spy = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { seen.push({ ...(init?.headers as Record<string, string>) }); return fetch(input, init); }) as typeof fetch;
    const credentials = storedCredentials(f);
    const before = f.fake.calls.length;
    const client = new T3McpClient({ baseUrl: f.fake.url, token: credentials.accessToken, fetch: spy });
    await client.callTool("t3_environment_read", {});
    await client.callTool("t3_environment_read", {});
    const withSession = seen.filter((headers) => headers["mcp-session-id"]);
    expect(withSession.length).toBeGreaterThanOrEqual(3);
    expect(new Set(withSession.map((headers) => headers["mcp-session-id"])).size).toBe(1);
    for (const headers of seen) {
      expect(headers["mcp-protocol-version"]).toBe("2025-06-18");
      expect(headers.authorization).toBe(`Bearer ${credentials.accessToken}`);
      expect(Object.keys(headers).map((key) => key.toLowerCase())).not.toContain("origin");
    }
    expect(f.fake.calls.slice(before).filter((call) => call.tool === "t3_environment_read")).toHaveLength(2);
    expect(new Set(f.fake.calls.slice(before).map((call) => call.sessionId)).size).toBe(1);
  });

  it("initializes again after T3 restarted and forgot the session, without repeating a side effect", async () => {
    const f = await setup();
    await f.host.service.projectStatus("bot-a");
    f.fake.restart();
    const { taskId } = await f.host.service.startTask("bot-a", { title: "t", instructions: "go" }) as unknown as { taskId: string };
    expect(taskId).toMatch(/^rt_/u);
    expect(f.fake.launches()).toHaveLength(1);
    expect(f.fake.requests.filter((line) => line === "POST /mcp").length).toBeGreaterThan(3);
  });

  it("caps the size of a reply", async () => {
    const f = await setup({ host: {} });
    const credentials = storedCredentials(f);
    f.fake.addProject({ id: "big", title: "x".repeat(5000), workspaceRoot: f.workspace("big") });
    const client = new T3McpClient({ baseUrl: f.fake.url, token: credentials.accessToken, maxBytes: 1500 });
    await expect(client.callTool("t3_project_list", {})).rejects.toMatchObject({ kind: "too_large" });
  });

  it("times out a silent server, and classifies a refused credential and an error status", async () => {
    const f = await setup();
    const credentials = storedCredentials(f);
    const client = new T3McpClient({ baseUrl: f.fake.url, token: credentials.accessToken, timeoutMs: 80 });
    f.fake.hook("t3_environment_read", { delayMs: 400 });
    const error = await client.callTool("t3_environment_read", {}).catch((caught: unknown) => caught as T3Error);
    expect(error).toMatchObject({ kind: "timeout" });
    expect((error as T3Error).outcomeUnknown).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const bad = new T3McpClient({ baseUrl: f.fake.url, token: "mcp.not-a-real-token-value-0000" });
    await expect(bad.callTool("t3_environment_read", {})).rejects.toMatchObject({ kind: "unauthorized" });
    f.fake.hook("t3_project_list", { httpStatus: 502 });
    await expect(client.callTool("t3_project_list", {}, { timeoutMs: 2000 })).rejects.toMatchObject({ kind: "http", detail: { status: 502 } });
  });

  it("says plainly when this T3 version lacks a tool", async () => {
    const f = await setup();
    const credentials = storedCredentials(f);
    const client = new T3McpClient({ baseUrl: f.fake.url, token: credentials.accessToken });
    await expect(client.callTool("t3_url", {})).rejects.toMatchObject({ kind: "unsupported" });
  });

  it("never lets the token into an error message", async () => {
    const f = await setup();
    const credentials = storedCredentials(f);
    const client = new T3McpClient({ baseUrl: f.fake.url, token: credentials.accessToken, fetch: (async () => { throw new Error(`boom ${credentials.accessToken}`); }) as unknown as typeof fetch });
    const error = await client.callTool("t3_environment_read", {}).then(() => new Error(""), (caught: unknown) => caught as Error);
    expect(error.message).not.toContain(credentials.accessToken);
  });
});

describe("the connector", () => {
  it("lists threads of the bound project only, dropping anything T3 reports under another project", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_list", {});
    await f.host.service.startTask("bot-a", { title: "t", instructions: "go" });
    const stray = [...f.fake.threads.values()][0]!;
    f.fake.threads.set("stray", { ...stray, threadId: "stray", projectId: "proj-2", clientKey: "other" });
    const connector = (f.host as unknown as { service: { deps: { connector: { listThreads(id: string): Promise<{ threads: Array<{ threadId: string }> }> } } } }).service.deps.connector;
    expect((await connector.listThreads("proj-1")).threads.map((thread) => thread.threadId)).toEqual([stray.threadId]);
    expect(f.fake.calls.filter((call) => call.tool === "t3_thread_list").every((call) => call.args.projectId === "proj-1" && call.args.allProjects === undefined)).toBe(true);
  });

  it("sends the launch only with the fields the integration owns, the configured model and the granted access as its runtime mode", async () => {
    const f = await setup();
    f.host.service.configure({ modelSelection: { instanceId: "codex", model: "gpt-test" } });
    await f.host.service.startTask("bot-a", { title: "t", instructions: "go" });
    expect(f.fake.launches()[0]!.args.modelSelection).toEqual({ instanceId: "codex", model: "gpt-test" });
    expect(f.fake.launches()[0]!.args.runtimeMode).toBe("approval-required");
    for (const forbidden of ["environmentId", "workspaceStrategy", "scratch", "interactionMode", "attachments"]) expect(f.fake.launches()[0]!.args).not.toHaveProperty(forbidden);
  });

  it("maps every documented T3 thread status", () => {
    expect(mapThreadStatus({ status: "running", pendingRequestCount: 1 })).toBe("waiting-input");
    expect(mapThreadStatus({ status: "completed", waitingForInput: true })).toBe("completed");
    expect(mapThreadStatus({ status: "running" })).toBe("running");
    expect(mapThreadStatus({ status: "something-new" })).toBe("unknown");
  });
});
