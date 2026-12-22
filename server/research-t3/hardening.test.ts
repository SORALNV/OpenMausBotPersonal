// Regression tests for the findings of the adversarial review of the backend (H1, M1-M6, L1-L8), each against the
// fake T3 whose tools validate every call against the input schemas captured from a real T3 Code 0.1.16.
import { mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResearchConnector } from "./connector.ts";
import { isResearchError, scrub, type ResearchError } from "./errors.ts";
import { T3Error, T3McpClient } from "./mcp-client.ts";
import { schemaProblem, startFakeT3, T3_TOOL_SCHEMAS, type FakeT3 } from "./testing/fake-t3.ts";
import { researchFixture, type ResearchFixture } from "./testing/harness.ts";

const open: ResearchFixture[] = [];
const extra: FakeT3[] = [];
afterEach(async () => { for (const fixture of open.splice(0)) await fixture.close(); for (const fake of extra.splice(0)) await fake.close(); });
async function setup(options: Parameters<typeof researchFixture>[0] = {}, bind = true) {
  const fixture = await researchFixture(options); open.push(fixture);
  await fixture.connect();
  if (bind) await fixture.host.service.bind("bot-a", { projectId: "proj-1" });
  return fixture;
}
const refusal = async (work: Promise<unknown> | (() => unknown)): Promise<ResearchError> => {
  try { await (typeof work === "function" ? work() : work); } catch (error) { if (isResearchError(error)) return error; throw error; }
  throw new Error("expected a refusal");
};
const start = (f: ResearchFixture, title = "Compare optimizers", instructions = "Run the benchmark and summarize.", botId = "bot-a") =>
  f.host.service.call(botId, { action: "start_task", title, instructions }) as Promise<{ taskId: string; status: string; error?: string; note?: string }>;
const ledgerPath = (f: ResearchFixture) => join(f.directory, "research-t3-tasks.json");
const ledger = (f: ResearchFixture) => JSON.parse(readFileSync(ledgerPath(f), "utf8")).tasks as Array<Record<string, unknown>>;
const connectorOf = (f: ResearchFixture) => (f.host.service as unknown as { deps: { connector: ResearchConnector } }).deps.connector;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("H1: a launch or an interrupt whose outcome cannot be known is unknown, never failed", () => {
  it("keeps an unreadable launch reply as unknown with its instructions and clientRequestId, then adopts the same thread", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { malformedReply: true });
    const first = await start(f);
    expect(first.status).toBe("unknown");
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
    expect(ledger(f)[0]).toMatchObject({ status: "unknown", clientRequestId: `omb-${first.taskId}`, pendingMessage: "Run the benchmark and summarize." });
    expect(await f.host.service.getTaskStatus("bot-a", first.taskId)).toMatchObject({ status: "running" });
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
    expect(new Set(f.fake.launches().map((call) => call.args.clientRequestId)).size).toBe(1);
    expect(ledger(f)[0]!.pendingMessage).toBeUndefined();
  });

  it("treats a reply in the wrong shape, or with an unusable thread id, as unknown", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { replyData: { nothing: "useful" } });
    const first = await start(f);
    expect(first.status).toBe("unknown");
    await f.host.service.releaseTracking(first.taskId);
    f.fake.hook("t3_thread_launch", { replyData: { threadId: "t".repeat(500), projectId: "proj-1", status: "running" } });
    expect((await start(f)).status).toBe("unknown");
    expect(ledger(f).every((task) => task.status === "unknown")).toBe(true);
    expect(f.reopen().service.snapshot().available).toBe(true);
  });

  it("is unknown for an HTTP error, a persistent unknown-session answer and an unrecognised tool error code", async () => {
    const f = await setup();
    const cases: Array<() => void> = [
      () => f.fake.hook("t3_thread_launch", { httpStatus: 500 }),
      () => f.fake.hook("t3_thread_launch", { httpStatus: 400 }),
      () => f.fake.hook("t3_thread_launch", { httpStatus: 404, times: 2 }),
      () => f.fake.hook("t3_thread_launch", { failWith: { code: "orchestration_error", message: "The run could not be started." } }),
      () => f.fake.hook("t3_thread_launch", { failWith: { code: "something_new", message: "A code this integration has never seen." } }),
    ];
    for (const arm of cases) {
      arm();
      const task = await start(f);
      expect(task.status).toBe("unknown");
      await f.host.service.releaseTracking(task.taskId);
    }
    expect(ledger(f)).toHaveLength(cases.length);
    expect(ledger(f).every((task) => task.status === "unknown" && (task.pendingMessage || task.trackingReleasedAt))).toBe(true);
  });

  it("is failed only for T3's own refusals, an authorization refusal or a failure before anything was sent", async () => {
    const f = await setup();
    for (const code of ["invalid_request", "capability_denied", "runtime_mode_escalation_denied", "target_required"]) {
      f.fake.hook("t3_thread_launch", { failWith: { code, message: `refused: ${code}` } });
      const task = await start(f);
      expect(task, code).toMatchObject({ status: "failed" });
    }
    f.fake.hook("t3_thread_launch", { httpStatus: 401 });
    expect(await start(f)).toMatchObject({ status: "failed" });
    expect(ledger(f).every((task) => task.status === "failed" && task.pendingMessage === undefined)).toBe(true);
    // Before anything is sent: an expired credential stops the call before a ledger row exists.
    const rows = ledger(f).length;
    f.clock.now += 400 * 86_400_000;
    expect((await refusal(start(f))).code).toBe("credentials_expired");
    expect(ledger(f)).toHaveLength(rows);
  });

  it("covers every T3 error kind in the outcomeUnknown getter", () => {
    const unknown = (kind: ConstructorParameters<typeof T3Error>[0], detail = {}) => new T3Error(kind, "x", detail).outcomeUnknown;
    for (const kind of ["timeout", "transport", "too_large", "protocol", "session", "http"] as const) expect(unknown(kind), kind).toBe(true);
    for (const kind of ["unauthorized", "unsupported", "rejected"] as const) expect(unknown(kind), kind).toBe(false);
    for (const code of ["invalid_request", "capability_denied", "runtime_mode_escalation_denied", "target_required"]) expect(unknown("tool", { code }), code).toBe(false);
    for (const code of ["orchestration_error", "thread_not_found", "weird"]) expect(unknown("tool", { code }), code).toBe(true);
    expect(unknown("tool")).toBe(true);
  });

  it("reports an interrupt whose reply is lost as outcome-unknown, and one T3 refused as definite", async () => {
    const f = await setup();
    const { taskId } = await start(f);
    f.fake.hook("t3_thread_interrupt", { dropResponse: true });
    const lost = await refusal(f.host.service.stopTask("bot-a", taskId));
    expect(lost.outcomeUnknown).toBe(true);
    const viaHost = await f.host.internal({ botId: "bot-a", threadId: "bot-a-main", body: { action: "stop_task", taskId }, scopeAllows: () => true, personTurn: true, stillActive: () => {} });
    // The first interrupt acted even though its reply was lost. The next request must read T3's stopped state and refuse
    // to send a duplicate interrupt.
    expect(viaHost).toMatchObject({ status: 409, body: { code: "conflict" } });
    expect(f.fake.calls.filter((call) => call.tool === "t3_thread_interrupt")).toHaveLength(1);

    await f.host.service.bind("bot-b", { projectId: "proj-2" });
    const other = await start(f, "Another task", "Run one more benchmark.", "bot-b");
    f.fake.hook("t3_thread_interrupt", { dropResponse: true });
    const hostLost = await f.host.internal({ botId: "bot-b", threadId: "bot-b-main", body: { action: "stop_task", taskId: other.taskId }, scopeAllows: () => true, personTurn: true, stillActive: () => {} });
    expect(hostLost).toMatchObject({ status: 502, body: { code: "unreachable", outcomeUnknown: true } });

    const g = await setup();
    const deniedTask = await start(g);
    g.fake.hook("t3_thread_interrupt", { failWith: { code: "capability_denied", message: "This credential is read-only." } });
    const denied = await refusal(g.host.service.stopTask("bot-a", deniedTask.taskId));
    expect(denied.outcomeUnknown).toBe(false);
  });

  it("never retries unknown launches during status checks and retains unknown if an owner retry is refused", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { dropBefore: true });
    const first = await start(f);
    expect(first.status).toBe("unknown");
    f.fake.hook("t3_thread_launch", { failWith: { code: "capability_denied", message: "This credential is read-only." } });
    const view = await f.host.service.getTaskStatus("bot-a", first.taskId) as { status: string; error: string };
    expect(view.status).toBe("unknown");
    expect(f.fake.launches()).toHaveLength(1);
    expect(ledger(f)[0]!.pendingMessage).toBe("Run the benchmark and summarize.");
    const retried = await f.host.service.retryUnknownTask(first.taskId) as { status: string; error?: string };
    expect(retried.status).toBe("unknown");
    expect(retried.error).toContain("same request id was retained");
    expect(f.fake.launches()).toHaveLength(2);

    f.fake.hook("t3_thread_launch", { dropBefore: true });
    await f.host.service.releaseTracking(first.taskId);
    const second = await start(f);
    f.clock.now += 400 * 86_400_000;
    expect(await f.host.service.getTaskStatus("bot-a", second.taskId)).toMatchObject({ status: "unknown" });
  });
});

describe("M1: a launch never goes to a project the Bot is no longer bound to", () => {
  it("refuses start_task when the binding changed during the project read, and writes nothing", async () => {
    const f = await setup();
    f.fake.hook("t3_project_read", { delayMs: 250 });
    const pending = refusal(start(f));
    await sleep(60);
    await f.host.service.bind("bot-a", { projectId: "proj-2" });
    expect((await pending).code).toBe("conflict");
    expect(f.fake.launches()).toHaveLength(0);
    expect(f.fake.threads.size).toBe(0);
  });

  it("re-checks the binding right before the request leaves, also after a fresh handshake", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { httpStatus: 404 });
    f.fake.hook("t3_environment_read", { delayMs: 300 });
    const pending = start(f);
    await sleep(120);
    f.host.service.unbind("bot-a");
    const view = await pending;
    expect(view.status).toBe("failed");
    expect(f.fake.threads.size).toBe(0);
    expect(f.fake.launches()).toHaveLength(1);
  });
});

describe("M2: a session is shared only after the handshake and the environment check", () => {
  it("makes a concurrent caller wait for the same handshake and never send on an unchecked session", async () => {
    const f = await setup();
    const connector = connectorOf(f);
    await connector.listProjects();
    f.fake.environmentId = "not-the-pinned-one";
    f.fake.restart();
    f.fake.hook("t3_environment_read", { delayMs: 250 });
    const before = f.fake.calls.length;
    const first = connector.listProjects().then(() => "ok", (error: ResearchError) => error.code);
    await sleep(80);
    const second = connector.listProjects().then(() => "ok", (error: ResearchError) => error.code);
    expect(await Promise.all([first, second])).toEqual(["environment_mismatch", "environment_mismatch"]);
    expect(f.fake.calls.slice(before).map((call) => call.tool)).toEqual(["t3_environment_read"]);
  });

  it("shows no session before initialize, notifications/initialized and the caller's check have all succeeded", async () => {
    const fake = await startFakeT3({}); extra.push(fake);
    fake.hook("t3_environment_read", { delayMs: 200 });
    const seen: boolean[] = [];
    const token = await mintToken(fake);
    const client = new T3McpClient({ baseUrl: fake.url, token, onInitialized: async (self) => { seen.push(self.hasSession()); await self.callTool("t3_environment_read", {}, { handshake: true }); } });
    const call = client.callTool("t3_project_list", {});
    await sleep(80);
    expect(client.hasSession()).toBe(false);
    await call;
    expect(seen).toEqual([false]);
    expect(client.hasSession()).toBe(true);
  });
});

async function mintToken(fake: FakeT3): Promise<string> {
  const { runMcpOAuth } = await import("./oauth-setup.ts");
  return (await runMcpOAuth({ baseUrl: fake.url, approverToken: fake.approverToken, access: "approval-required" })).accessToken;
}

describe("M3: the owner can settle unknown launches, prune the ledger, and a full ledger says so", () => {
  it("releases OpenMausBot tracking without stopping T3, which frees rebinding and reconnect", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { dropBefore: true });
    const lost = await start(f);
    const blocked = await refusal(f.host.service.bind("bot-a", { projectId: "proj-2" }));
    expect(blocked.code).toBe("launch_outstanding");
    expect(blocked.message).toContain("release OpenMausBot tracking");
    expect((await refusal(f.host.service.connect())).message).toContain("release OpenMausBot tracking");
    expect((await refusal(() => f.host.service.disconnect())).code).toBe("launch_outstanding");

    const done = await f.host.service.releaseTracking(lost.taskId);
    expect(done).toMatchObject({ taskId: lost.taskId, status: "unknown", trackingReleased: true, t3Stopped: false });
    expect(done.error).toContain("did not stop T3");
    expect(ledger(f)[0]).toMatchObject({ status: "unknown" });
    expect(ledger(f)[0]!.pendingMessage).toBeUndefined();
    expect(ledger(f)[0]!.trackingReleasedAt).toBeTypeOf("number");
    expect((await f.host.service.bind("bot-a", { projectId: "proj-2" })).projectId).toBe("proj-2");
    await f.host.service.connect();
    f.host.service.disconnect();
  });

  it("refuses to release known tasks and never retries a released launch", async () => {
    const f = await setup();
    const running = await start(f);
    expect((await refusal(f.host.service.releaseTracking(running.taskId))).code).toBe("conflict");
    expect((await refusal(f.host.service.releaseTracking("rt_0000000000000000"))).code).toBe("task_not_found");
    expect((await refusal(f.host.service.releaseTracking("nonsense"))).code).toBe("invalid_request");
    f.fake.hook("t3_thread_launch", { dropBefore: true });
    await f.host.service.stopTask("bot-a", running.taskId).catch(() => undefined);
    const lost = await start(f);
    await f.host.service.releaseTracking(lost.taskId);
    const launches = f.fake.launches().length;
    expect(await f.host.service.getTaskStatus("bot-a", lost.taskId)).toMatchObject({ status: "unknown", trackingReleased: true });
    expect(f.fake.launches()).toHaveLength(launches);
  });

  it("prunes finished tasks only, optionally by age and by Bot, and leaves unknown and running ones", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { dropBefore: true });
    const unknown = await start(f, "lost");
    await f.host.service.releaseTracking(unknown.taskId);
    f.fake.hook("t3_thread_launch", { failWith: { code: "invalid_request", message: "no" } });
    const failed = await start(f, "refused");
    const doneId = (await start(f, "done")).taskId;
    f.fake.setStatus([...f.fake.threads.keys()].at(-1)!, "completed");
    await f.host.service.getTaskStatus("bot-a", doneId);
    const running = await start(f, "running");
    f.clock.now += 3 * 86_400_000;
    expect(f.host.service.pruneTasks({ olderThanDays: 30 })).toMatchObject({ removed: 0 });
    expect(f.host.service.pruneTasks({ botId: "bot-b" })).toMatchObject({ removed: 0 });
    expect(f.host.service.pruneTasks({ olderThanDays: 1 })).toMatchObject({ removed: 2, remaining: 2 });
    expect(ledger(f).map((task) => task.id).sort()).toEqual([running.taskId, unknown.taskId].sort());
    expect(failed.status).toBe("failed");
    expect(f.reopen().service.snapshot().available).toBe(true);
  });

  it("refuses a launch with a clear message when the ledger is full, and works again after pruning", async () => {
    const f = await setup();
    const rows = Array.from({ length: 320 }, (_, index) => ({
      id: `rt_${index.toString(16).padStart(16, "0")}`, botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", clientRequestId: `omb-rt_${index.toString(16).padStart(16, "0")}`,
      sessionEpoch: "0".repeat(16), title: "old", status: "failed", createdAt: 1, updatedAt: 1, pendingMessage: "x".repeat(20_000),
    }));
    writeFileSync(ledgerPath(f), JSON.stringify({ version: 1, tasks: rows }), { mode: 0o600 });
    const reopened = f.reopen();
    const error = await refusal(reopened.service.startTask("bot-a", { title: "t", instructions: "go" }));
    expect(error.code).toBe("ledger_full");
    expect(error.message).toContain("/api/research-t3/tasks/prune");
    expect(f.fake.launches()).toHaveLength(0);
    expect(reopened.service.pruneTasks()).toMatchObject({ removed: 320, remaining: 0 });
    expect((await reopened.service.startTask("bot-a", { title: "t", instructions: "go" })).status).toBe("running");
  });
});

describe("M4: only verified T3 errors mean gone", () => {
  it("does not disable a binding for an error that merely says 'not found'", async () => {
    const f = await setup();
    f.fake.hook("t3_project_read", { failWith: { code: "invalid_request", message: "The cache entry was not found, try again." } });
    expect((await refusal(f.host.service.projectStatus("bot-a"))).code).toBe("t3_error");
    expect(f.host.service.bindingFor("bot-a")).toMatchObject({ enabled: true, revision: 1 });
    f.fake.hook("t3_project_read", { failWith: { code: "orchestration_error", message: "The project was not found." } });
    expect((await refusal(f.host.service.projectStatus("bot-a"))).code).toBe("t3_error");
    expect(f.host.service.hasActiveBinding("bot-a")).toBe(true);
    f.fake.removeProject("proj-1");
    expect((await refusal(f.host.service.projectStatus("bot-a"))).code).toBe("project_gone");
    expect(f.host.service.bindingFor("bot-a")).toMatchObject({ enabled: false, disabledReason: "project-gone" });
  });

  it("takes only the thread_not_found code for a vanished thread, and does not probe the project for anything else", async () => {
    const f = await setup();
    const { taskId } = await start(f);
    const reads = () => f.fake.calls.filter((call) => call.tool === "t3_project_read").length;
    const before = reads();
    f.fake.hook("t3_thread_read", { failWith: { code: "invalid_request", message: "Thread is no longer available in this view." } });
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "unknown" });
    expect(reads()).toBe(before);
    f.fake.threads.clear();
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "unknown", error: "T3 no longer has this thread." });
    expect(reads()).toBe(before + 1);
  });
});

describe("M5: listing projects never disables a binding", () => {
  it("returns truncated when the list is cut at its page limit and leaves a binding that is merely beyond it", async () => {
    const f = await setup();
    for (let index = 0; index < 1100; index += 1) f.fake.addProject({ id: `filler-${index}`, title: `Filler ${index}`, workspaceRoot: f.workspace("one") });
    const original = f.fake.projects.get("proj-1")!;
    f.fake.projects.delete("proj-1"); f.fake.addProject(original);
    const listed = await f.host.service.projects();
    expect(listed.truncated).toBe(true);
    expect(listed.projects.some((project) => project.id === "proj-1")).toBe(false);
    expect(f.host.service.bindingFor("bot-a")).toMatchObject({ enabled: true, revision: 1 });
    expect(await f.host.service.check()).not.toHaveProperty("disabledBindings");
    expect(f.host.service.hasActiveBinding("bot-a")).toBe(true);
  });
});

describe("M6/L7: status mapping", () => {
  it("lets a finished run win over a stale waiting flag, and explains idle and rolled-back threads", async () => {
    const f = await setup();
    const { taskId } = await start(f);
    const id = f.fake.threadsIn("proj-1")[0]!.threadId;
    f.fake.setStatus(id, "completed", { waitingForInput: true, pendingRequestCount: 3 });
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "completed" });
    f.fake.setStatus(id, "rolled_back");
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "stopped", note: expect.stringContaining("rolled") });
    f.fake.setStatus(id, "idle", { runStatus: null });
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "accepted", note: expect.stringContaining("idle") });
    f.fake.setStatus(id, "idle", { runStatus: "completed" });
    const done = await f.host.service.getTaskStatus("bot-a", taskId) as { status: string; note?: string };
    expect(done.status).toBe("completed");
    expect(done.note).toBeUndefined();
    f.fake.setStatus(id, "idle", { runStatus: "waiting" });
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "unknown", note: expect.stringContaining("idle") });
  });

  it("adds a note to every task that has a thread id and is unknown", async () => {
    const f = await setup();
    const { taskId } = await start(f);
    f.fake.hook("t3_thread_read", { httpStatus: 503 });
    const view = await f.host.service.getTaskStatus("bot-a", taskId) as { status: string; note?: string };
    expect(view.status).toBe("unknown");
    expect(view.note).toContain("could not be confirmed");
    expect((f.host.service.listTasks("bot-a").tasks[0] as { note?: string }).note).toContain("Do not start the work again");
  });
});

describe("L1: the research base folder must belong to the server at the address", () => {
  it("refuses, before issuing any session, when the folder has no environment id or a different one", async () => {
    const f = await researchFixture(); open.push(f);
    f.host.service.configure({ baseUrl: f.fake.url, baseDir: f.baseDir });
    const file = join(f.baseDir, "userdata", "environment-id");
    unlinkSync(file);
    expect((await refusal(f.host.service.connect())).code).toBe("setup_failed");
    writeFileSync(file, "some-other-environment\n");
    expect((await refusal(f.host.service.connect())).code).toBe("environment_mismatch");
    expect(f.cli.runs).toHaveLength(0);
    expect(f.fake.requests.filter((line) => line.startsWith("POST /oauth"))).toHaveLength(0);
    unlinkSync(file); symlinkSync(join(f.root, "elsewhere"), file);
    mkdirSync(join(f.root, "elsewhere"), { recursive: true });
    writeFileSync(join(f.root, "elsewhere", "x"), `${f.fake.environmentId}\n`);
    expect((await refusal(f.host.service.connect())).code).toBe("setup_failed");
    expect(f.cli.runs).toHaveLength(0);
    unlinkSync(file); writeFileSync(file, `${f.fake.environmentId}\n`);
    await f.host.service.connect();
    expect(f.cli.runs).toHaveLength(1);
  });
});

describe("L2: the base folder may not be, hold or lie inside the development T3's", () => {
  it("compares real paths, ignoring case, by whole segments", async () => {
    const f = await researchFixture(); open.push(f);
    const dev = join(f.home, ".t3");
    mkdirSync(join(dev, "sub"), { recursive: true });
    symlinkSync(dev, join(f.home, "shortcut"));
    const refused = [dev, join(dev, "sub"), join(dev, "..x"), join(dev, "..x", "deeper"), dev.toUpperCase().replace(f.home.toUpperCase(), f.home) + "/", join(f.home, ".T3"), join(f.home, "shortcut"), join(f.home, "shortcut", "inner"), f.home, "/", join(f.home, ".t3", "..", ".t3", "x")];
    for (const dir of refused) expect(() => f.host.service.configure({ baseUrl: f.fake.url, baseDir: dir }), dir).toThrow(/development T3/u);
    for (const dir of [join(f.home, ".t3-research"), join(f.home, ".t3..x"), join(f.home, "t3-research")]) expect(() => f.host.service.configure({ baseUrl: f.fake.url, baseDir: dir }), dir).not.toThrow();
  });
});

describe("L3: connecting does not lose settings saved while it runs", () => {
  it("keeps a model selection saved during the OAuth exchange, and refuses a credential for settings that changed", async () => {
    let release = () => {}, reached = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).endsWith("/oauth/mcp/token")) { reached(); await gate; }
      return fetch(input, init);
    }) as typeof fetch;
    const f = await researchFixture({ host: { fetch: fakeFetch } }); open.push(f);
    f.host.service.configure({ baseUrl: f.fake.url, baseDir: f.baseDir });
    const connecting = f.host.service.connect();
    await waiting;
    f.host.service.configure({ modelSelection: { instanceId: "codex", model: "gpt-x" } });
    release();
    await connecting;
    expect(f.host.service.snapshot().connection).toMatchObject({ connected: true, modelSelection: { instanceId: "codex", model: "gpt-x" } });
    expect((await refusal(Promise.all([f.host.service.connect(), f.host.service.connect()]))).code).toBe("conflict");
  });

  it("refuses to save a credential when the access level changed during the exchange", async () => {
    let release = () => {}, reached = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).endsWith("/oauth/mcp/token")) { reached(); await gate; }
      return fetch(input, init);
    }) as typeof fetch;
    const f = await researchFixture({ host: { fetch: fakeFetch } }); open.push(f);
    f.host.service.configure({ baseUrl: f.fake.url, baseDir: f.baseDir, oauthAccess: "read-only" });
    const connecting = refusal(f.host.service.connect());
    await waiting;
    f.host.service.configure({ oauthAccess: "full-access" });
    release();
    expect((await connecting).code).toBe("conflict");
    expect(f.host.service.snapshot().connection).toMatchObject({ connected: false });
  });
});

describe("L4: T3-supplied text is bounded before it is stored or shown", () => {
  it("clips an over-long status and keeps the ledger loadable", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { replyData: { threadId: "mcp:launch:abc", projectId: "proj-1", modelSelection: { model: "m" }, runId: null, status: `run${"x".repeat(300)}` } });
    const view = await start(f) as { t3Status?: string };
    expect(view.t3Status!.length).toBeLessThanOrEqual(60);
    expect(ledger(f)[0]!.t3Status).toHaveLength(60);
    expect(f.reopen().service.snapshot()).toMatchObject({ available: true, tasks: { total: 1 } });
  });

  it("cannot be bricked by a status or note the ledger schema would refuse", async () => {
    const f = await setup();
    const { taskId } = await start(f);
    const id = f.fake.threadsIn("proj-1")[0]!.threadId;
    f.fake.setStatus(id, `weird\u0007${"y".repeat(400)}`);
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "unknown" });
    const stored = ledger(f)[0]!;
    expect((stored.t3Status as string).length).toBeLessThanOrEqual(60);
    expect(stored.t3Status).not.toMatch(/\p{Cc}/u);
    expect(f.reopen().service.snapshot().available).toBe(true);
  });
});

describe("L6: polling an unchanged task does not rewrite the ledger", () => {
  it("leaves the file alone when an identical status read produces no new ledger facts", async () => {
    const f = await setup();
    const { taskId } = await start(f);
    await f.host.service.getTaskStatus("bot-a", taskId);
    const before = statSync(ledgerPath(f));
    await sleep(15);
    await f.host.service.getTaskStatus("bot-a", taskId);
    await f.host.service.getTaskStatus("bot-a", taskId);
    const after = statSync(ledgerPath(f));
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    f.fake.setStatus(f.fake.threadsIn("proj-1")[0]!.threadId, "completed");
    await f.host.service.getTaskStatus("bot-a", taskId);
    expect(statSync(ledgerPath(f)).ino).not.toBe(before.ino);
  });
});

describe("L8: reconcile, bodies and redaction", () => {
  it("adopts a lost launch's thread only by the exact title it set, never by a substring or a thread another task owns", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { dropBefore: true });
    const lost = await start(f);
    await f.host.service.releaseTracking(lost.taskId);
    await f.host.service.connect();
    const decoy = { threadId: "decoy", projectId: "proj-1", title: `Compare optimizers (${lost.taskId}) and more`, status: "running", waitingForInput: false, pendingRequestCount: 0, runStatus: "running", clientKey: "x", items: [], createdAt: new Date().toISOString() };
    f.fake.threads.set("decoy", decoy);
    expect(await f.host.service.getTaskStatus("bot-a", lost.taskId)).toMatchObject({ status: "unknown" });
    f.fake.threads.set("exact", { ...decoy, threadId: "exact", title: `Compare optimizers (${lost.taskId})` });
    expect(await f.host.service.getTaskStatus("bot-a", lost.taskId)).toMatchObject({ status: "running" });
    expect(ledger(f)[0]!.t3ThreadId).toBe("exact");
  });

  it("stops reading an oversized identity reply while it streams", async () => {
    let pulls = 0;
    const hugeFetch = (async () => new Response(new ReadableStream({ pull(controller) { pulls += 1; controller.enqueue(new Uint8Array(100_000)); if (pulls >= 40) controller.close(); } }), { status: 200 })) as unknown as typeof fetch;
    const f = await researchFixture({ host: { fetch: hugeFetch, timeouts: { call: 400 } } }); open.push(f);
    const error = await refusal(connectorOf(f).probeEnvironment(f.fake.url));
    expect(error.code).toBe("too_large");
    expect(pulls).toBeLessThan(10); // streamed 100 kB chunks of a 4 MB body: it stopped at the 200 kB cap
  });

  it("masks a bare bearer token of any length", () => {
    expect(scrub("failed with Bearer abc and Bearer abcdefghijkl")).toBe("failed with Bearer [redacted] and Bearer [redacted]");
  });
});

describe("the fake T3 holds every call to T3's real input schemas", () => {
  it("rejects unknown arguments, missing required ones and out-of-range values the way T3 does", async () => {
    const f = await setup();
    const token = JSON.parse(readFileSync(join(f.directory, "research-t3-credentials.json"), "utf8")).credentials.accessToken as string;
    const client = new T3McpClient({ baseUrl: f.fake.url, token });
    const bad: Array<[string, Record<string, unknown>]> = [
      ["t3_project_read", { projectId: "proj-1", bogus: 1 }], ["t3_thread_launch", { projectId: "proj-1" }], ["t3_thread_list", { projectId: "proj-1", limit: 0 }],
      ["t3_thread_read", { threadId: "x", afterPosition: -2 }], ["t3_thread_interrupt", { clientRequestId: "x" }], ["t3_thread_list", { projectId: "proj-1", cursor: "abc" }],
      ["t3_thread_send", { threadId: "x", message: "m", mode: "queue", clientRequestId: "c", bogus: 1 }],
    ];
    for (const [tool, args] of bad) {
      const error = await client.callTool(tool, args).then(() => null, (caught: T3Error) => caught);
      expect(error, tool).toMatchObject({ kind: "rejected" });
      expect(error!.outcomeUnknown).toBe(false);
    }
    expect(f.fake.rejected.splice(0)).toHaveLength(bad.length);
    expect(Object.keys(T3_TOOL_SCHEMAS).sort()).toEqual(["orchestrator_capabilities", "t3_environment_read", "t3_project_list", "t3_project_read", "t3_thread_configure", "t3_thread_interrupt", "t3_thread_launch", "t3_thread_list", "t3_thread_read", "t3_thread_send", "t3_thread_transfer"]);
    expect(schemaProblem(T3_TOOL_SCHEMAS.t3_thread_launch!, { title: "t", message: "m", projectId: "p", clientRequestId: "c", generateTitle: false, modelSelection: { instanceId: "i", model: "m" } })).toBeNull();
    expect(schemaProblem(T3_TOOL_SCHEMAS.t3_thread_launch!, { title: "t", runtimeMode: "root" })).toContain("runtimeMode");
  });
});
