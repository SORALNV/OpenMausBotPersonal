import { chmodSync, lstatSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isResearchError } from "./errors.ts";
import type { ResearchFixture } from "./testing/harness.ts";
import { researchFixture } from "./testing/harness.ts";

const open: ResearchFixture[] = [];
afterEach(async () => { for (const fixture of open.splice(0)) await fixture.close(); });
async function setup(options: Parameters<typeof researchFixture>[0] = {}) {
  const fixture = await researchFixture(options); open.push(fixture);
  await fixture.connect();
  return fixture;
}
const refusal = async (work: Promise<unknown> | (() => unknown)) => {
  try { await (typeof work === "function" ? work() : work); } catch (error) { if (isResearchError(error)) return error; throw error; }
  throw new Error("expected a refusal");
};
const start = (f: ResearchFixture, botId = "bot-a", title = "Compare optimizers", instructions = "Run the benchmark and summarize.") => f.host.service.call(botId, { action: "start_task", title, instructions }) as Promise<{ taskId: string; status: string }>;

describe("connecting through the headless OAuth flow", () => {
  it("runs the t3 CLI with a scrubbed environment and the research base folder, then pins the server and stores the token privately", async () => {
    const f = await setup();
    expect(f.cli.runs).toHaveLength(1);
    const run = f.cli.runs[0]!;
    expect(Object.keys(run.env).sort()).toEqual(["HOME", "PATH", "T3CODE_HOME"]);
    expect(run.env.T3CODE_HOME).toBe(f.baseDir);
    expect(run.args).toEqual(["auth", "session", "issue", "--base-dir", f.baseDir, "--ttl", "5m", "--label", "openmausbot-research-setup", "--token-only"]);
    expect(run.file).toBe(join(f.home, ".local/bin/t3"));
    const snap = f.host.service.snapshot();
    expect(snap.connection).toMatchObject({ connected: true, environmentId: f.fake.environmentId, oauthAccess: "approval-required", grantedOAuthAccess: "approval-required", needsReconnect: false });
    for (const name of ["research-t3.json", "research-t3-credentials.json"]) expect(lstatSync(join(f.directory, name)).mode & 0o777).toBe(0o600);
    const token = JSON.parse(readFileSync(join(f.directory, "research-t3-credentials.json"), "utf8")).credentials.accessToken as string;
    expect(token.startsWith("mcp.")).toBe(true);
    expect(JSON.stringify(snap)).not.toContain(token);
    expect(readFileSync(join(f.directory, "research-t3.json"), "utf8")).not.toContain(token);
  });

  it("asks for the chosen access level, which caps what the token can do", async () => {
    const f = await setup();
    await f.host.service.disconnect();
    f.host.service.configure({ oauthAccess: "read-only" });
    await f.host.service.connect();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    expect((await refusal(start(f))).code).toBe("capability_denied");
    expect(f.fake.launches().length).toBe(0);
    expect(f.host.service.snapshot().tasks.total).toBe(0);
    expect(f.fake.threadsIn("proj-1")).toHaveLength(0);
  });

  it("refuses a base folder that is the development T3's, and a base URL on its port or off loopback", async () => {
    const f = await researchFixture(); open.push(f);
    expect((await refusal(() => f.host.service.configure({ baseDir: join(f.home, ".t3") }))).code).toBe("invalid_request");
    expect((await refusal(() => f.host.service.configure({ baseDir: join(f.home, ".t3", "x") }))).code).toBe("invalid_request");
    for (const baseUrl of ["http://127.0.0.1:3773", "http://localhost:3774", "http://192.168.1.5:3774", "https://127.0.0.1:3774", "http://127.0.0.1", "http://0.0.0.0:3774", "http://127.0.0.1:3774/x"]) {
      expect((await refusal(() => f.host.service.configure({ baseUrl }))).code, baseUrl).toBe("invalid_base_url");
    }
    expect(f.host.service.snapshot().connection).toBeNull();
  });

  it("does not leak the approver session or the token into errors when the flow fails", async () => {
    const f = await researchFixture(); open.push(f);
    const reopened = f.reopen({ runCli: async () => "approver.not-the-fakes-token-0123456789\n" });
    reopened.service.configure({ baseUrl: f.fake.url, baseDir: f.baseDir });
    const error = await refusal(reopened.service.connect());
    expect(error.code).toBe("setup_failed");
    expect(error.message).not.toContain("approver.not-the-fakes-token");
    expect(reopened.service.snapshot().connection?.connected).toBe(false);
  });

  it("refuses to authorize again while a launch is of unknown outcome, unless the owner acknowledges it", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.hook("t3_thread_launch", { dropResponse: true });
    expect((await start(f)).status).toBe("unknown");
    expect((await refusal(f.host.service.connect())).code).toBe("launch_outstanding");
    expect((await refusal(() => f.host.service.disconnect())).code).toBe("launch_outstanding");
    expect(f.cli.runs).toHaveLength(1);
  });

  it("will not re-pin a different server unless the owner confirms, and then disables the old bindings", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.environmentId = "another-environment";
    writeFileSync(join(f.baseDir, "userdata", "environment-id"), "another-environment\n");
    expect((await refusal(f.host.service.connect())).code).toBe("environment_mismatch");
    expect(f.host.service.hasActiveBinding("bot-a")).toBe(true);
    await f.host.service.connect({ confirmEnvironmentChange: true });
    expect(f.host.service.bindingFor("bot-a")).toMatchObject({ enabled: false, disabledReason: "environment-changed", projectId: "proj-1" });
    expect(f.host.service.hasActiveBinding("bot-a")).toBe(false);
  });
});

describe("binding a Bot to a project", () => {
  it("defaults each binding to supervised approval-required and persists a selected T3 runtime mode", async () => {
    const f = await setup();
    const initial = await f.host.service.bind("bot-a", { projectId: "proj-1" });
    expect(initial.runtimeMode).toBe("approval-required");
    const selected = await f.host.service.bind("bot-a", { projectId: "proj-1", expectedRevision: initial.revision, runtimeMode: "auto-accept-edits" });
    expect(selected).toMatchObject({ runtimeMode: "auto-accept-edits", revision: initial.revision + 1 });
    expect(f.reopen().service.bindingFor("bot-a")).toMatchObject({ runtimeMode: "auto-accept-edits" });
  });

  it("keeps the project's real folder, never changes the Bot's folder, and refuses a missing or non-folder path", async () => {
    const f = await setup();
    const binding = await f.host.service.bind("bot-a", { projectId: "proj-1" });
    expect(binding.workspacePath).toBe(f.workspace("one"));
    const link = join(f.root, "link-to-two"); symlinkSync(f.workspace("two"), link);
    f.fake.addProject({ id: "proj-link", title: "Linked", workspaceRoot: link });
    expect((await f.host.service.bind("bot-b", { projectId: "proj-link" })).workspacePath).toBe(f.workspace("two"));
    f.fake.addProject({ id: "proj-gone", title: "Missing", workspaceRoot: join(f.root, "nope") });
    expect((await refusal(f.host.service.bind("bot-b", { projectId: "proj-gone" }))).code).toBe("workspace_invalid");
    const file = join(f.root, "a-file"); writeFileSync(file, "x");
    f.fake.addProject({ id: "proj-file", title: "File", workspaceRoot: file });
    expect((await refusal(f.host.service.bind("bot-b", { projectId: "proj-file" }))).code).toBe("workspace_invalid");
    f.fake.addProject({ id: "proj-data", title: "Inside data", workspaceRoot: f.directory });
    expect((await refusal(f.host.service.bind("bot-b", { projectId: "proj-data" }))).code).toBe("workspace_invalid");
  });

  it("is unique per Bot, and a project belongs to one Bot only", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    expect((await refusal(f.host.service.bind("bot-b", { projectId: "proj-1" }))).code).toBe("project_taken");
    const moved = await f.host.service.bind("bot-a", { projectId: "proj-2" });
    expect(moved).toMatchObject({ projectId: "proj-2", revision: 2 });
    expect(f.host.service.snapshot().bindings.filter((binding) => binding.botId === "bot-a")).toHaveLength(1);
    await f.host.service.bind("bot-b", { projectId: "proj-1" });
    expect((await refusal(f.host.service.bind("bot-b", { projectId: "proj-2" }))).code).toBe("project_taken");
  });

  it("refuses a stale revision, a missing project and a Bot that does not exist", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    expect((await refusal(f.host.service.bind("bot-a", { projectId: "proj-1", expectedRevision: 5 }))).code).toBe("conflict");
    expect((await refusal(f.host.service.bind("bot-a", { projectId: "mcp:nothing" }))).code).toBe("project_gone");
    expect((await refusal(f.host.service.bind("ghost", { projectId: "proj-2" }))).status).toBe(404);
  });

  it("disables a binding when the Bot is deleted, when it is unbound and when its project disappears, keeping the record and tasks", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    await f.host.service.bind("bot-b", { projectId: "proj-2" });
    const { taskId } = await start(f, "bot-b");
    f.omb.deleteBot("bot-b");
    expect(f.host.service.bindingFor("bot-b")).toMatchObject({ enabled: false, disabledReason: "bot-deleted", projectId: "proj-2" });
    expect(f.host.service.hasActiveBinding("bot-b")).toBe(false);
    expect(f.host.service.snapshot().tasks.total).toBe(1);
    expect((await refusal(f.host.service.getTaskStatus("bot-b", taskId))).code).toBe("binding_disabled");

    f.host.service.unbind("bot-a");
    expect(f.host.service.bindingFor("bot-a")).toMatchObject({ enabled: false, disabledReason: "unbound" });

    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.removeProject("proj-1");
    expect((await refusal(f.host.service.projectStatus("bot-a"))).code).toBe("project_gone");
    expect(f.host.service.bindingFor("bot-a")).toMatchObject({ enabled: false, disabledReason: "project-gone", projectId: "proj-1" });
  });

  it("lists projects with who holds each, without side effects; only a confirmed read of the project disables a binding", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    expect(await f.host.service.projects()).toEqual({ truncated: false, projects: [
      { id: "proj-1", title: "Project One", archived: false, boundBotId: "bot-a" }, { id: "proj-2", title: "Project Two", archived: false, boundBotId: null }] });
    f.fake.removeProject("proj-1");
    expect((await f.host.service.projects()).projects.map((project) => project.id)).toEqual(["proj-2"]);
    expect(f.host.service.bindingFor("bot-a")).toMatchObject({ enabled: true, revision: 1 });
    expect(await f.host.service.check()).toMatchObject({ disabledBindings: ["bot-a"] });
    expect(f.host.service.bindingFor("bot-a")?.disabledReason).toBe("project-gone");
  });

  it("lets another Bot bind a project once its holder unbinds", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.host.service.unbind("bot-a");
    await f.host.service.bind("bot-b", { projectId: "proj-1" });
    expect(f.host.service.hasActiveBinding("bot-b")).toBe(true);
    const rebound = await f.host.service.bind("bot-a", { projectId: "proj-2" });
    expect(rebound.revision).toBe(3);
  });
});

describe("tasks", () => {
  it("caps the Bot's requested runtime mode at both the configured and issued OAuth access ceilings", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1", runtimeMode: "full-access" });
    const task = await start(f);
    expect(f.fake.launches()[0]!.args.runtimeMode).toBe("approval-required");
    const saved = JSON.parse(readFileSync(join(f.directory, "research-t3-tasks.json"), "utf8")).tasks[0];
    expect(saved).toMatchObject({ runtimeMode: "full-access", effectiveRuntimeMode: "approval-required", t3RuntimeMode: "approval-required" });
    expect(task.status).toBe("running");
  });

  it("sends the selected runtime mode when the OAuth grant permits it", async () => {
    const f = await researchFixture(); open.push(f);
    await f.connect("full-access");
    await f.host.service.bind("bot-a", { projectId: "proj-1", runtimeMode: "auto-accept-edits" });
    await start(f);
    expect(f.fake.launches()[0]!.args.runtimeMode).toBe("auto-accept-edits");
    expect(JSON.parse(readFileSync(join(f.directory, "research-t3-tasks.json"), "utf8")).tasks[0]).toMatchObject({
      runtimeMode: "auto-accept-edits", effectiveRuntimeMode: "auto-accept-edits", t3RuntimeMode: "auto-accept-edits",
    });
  });

  it("refreshes the T3-enforced mode from the official thread read", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1", runtimeMode: "approval-required" });
    const task = await start(f);
    const ledgerPath = join(f.directory, "research-t3-tasks.json");
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as { tasks: Array<Record<string, unknown>> };
    delete ledger.tasks[0]!.t3RuntimeMode;
    writeFileSync(ledgerPath, JSON.stringify(ledger));
    const refreshed = await f.reopen().service.call("bot-a", { action: "get_task_status", taskId: task.taskId }) as Record<string, unknown>;
    expect(refreshed).toMatchObject({ status: "running", runtimeMode: "approval-required", effectiveRuntimeMode: "approval-required", t3RuntimeMode: "approval-required" });
  });

  it("creates a thread in the bound project only and returns at once while the thread keeps running (long-running fixture)", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    await f.host.service.bind("bot-b", { projectId: "proj-2" });
    const started = Date.now();
    const task = await start(f);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(task.status).toBe("running");
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
    expect(f.fake.threadsIn("proj-2")).toHaveLength(0);
    const launch = f.fake.launches()[0]!.args;
    expect(launch.projectId).toBe("proj-1");
    expect(launch.message).toBe("Run the benchmark and summarize.");
    expect(String(launch.title)).toContain(task.taskId);
    expect(Object.keys(launch).sort()).toEqual(["clientRequestId", "generateTitle", "message", "projectId", "runtimeMode", "title"]);
    expect(f.fake.threadsIn("proj-1")[0]!.status).toBe("running");
  });

  it("persists the ledger row before the network call and keeps no instructions once T3 confirmed the thread", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.hook("t3_thread_launch", { delayMs: 150 });
    const pending = start(f);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const midway = JSON.parse(readFileSync(join(f.directory, "research-t3-tasks.json"), "utf8")).tasks;
    expect(midway).toHaveLength(1);
    expect(midway[0]).toMatchObject({ status: "pending-launch", clientRequestId: `omb-${midway[0].id}`, pendingMessage: "Run the benchmark and summarize." });
    await pending;
    const done = JSON.parse(readFileSync(join(f.directory, "research-t3-tasks.json"), "utf8")).tasks[0];
    expect(done.pendingMessage).toBeUndefined();
    expect(done.t3ThreadId).toBeTruthy();
  });

  it("serializes concurrent starts for a shared Project workspace", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.hook("t3_thread_launch", { delayMs: 150 });
    const first = start(f, "bot-a", "First experiment", "Run experiment one.");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = start(f, "bot-a", "Second experiment", "Run experiment two.");
    const results = await Promise.allSettled([first, second]);
    expect(results[0]).toMatchObject({ status: "fulfilled", value: { status: "running" } });
    expect(results[1].status).toBe("rejected");
    if (results[1].status === "rejected") expect(results[1].reason).toMatchObject({ code: "conflict" });
    expect(f.fake.launches()).toHaveLength(1);
    expect(f.host.service.listTasks("bot-a").tasks).toHaveLength(1);
  });

  it("maps T3 statuses, reports a result by task id and reads the thread", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const { taskId } = await start(f);
    const thread = f.fake.threadsIn("proj-1")[0]!;
    const expectations: Array<[string, Record<string, unknown>, string]> = [
      ["queued", {}, "accepted"], ["preparing", {}, "accepted"], ["starting", {}, "accepted"], ["running", {}, "running"],
      ["running", { waitingForInput: true }, "waiting-input"], ["running", { pendingRequestCount: 2 }, "waiting-input"], ["waiting", {}, "waiting-input"],
      ["completed", {}, "completed"], ["failed", {}, "failed"], ["interrupted", {}, "stopped"], ["cancelled", {}, "stopped"], ["rolled_back", {}, "stopped"], ["strange", {}, "unknown"],
      ["completed", { waitingForInput: true, pendingRequestCount: 2 }, "completed"], ["failed", { pendingRequestCount: 1 }, "failed"], ["interrupted", { waitingForInput: true }, "stopped"],
      ["idle", { runStatus: "completed" }, "completed"], ["idle", { runStatus: "failed" }, "failed"], ["idle", { runStatus: null }, "accepted"], ["idle", { runStatus: "running" }, "unknown"],
    ];
    for (const [t3, extra, mapped] of expectations) {
      f.fake.setStatus(thread.threadId, t3, extra);
      expect(await f.host.service.getTaskStatus("bot-a", taskId), `${t3} ${JSON.stringify(extra)}`).toMatchObject({ status: mapped, t3Status: t3 });
    }
    f.fake.setStatus(thread.threadId, "completed");
    f.fake.addMessage(thread.threadId, "agent", "The benchmark finished: AdamW wins.");
    const read = await f.host.service.readTask("bot-a", taskId) as { status: string; items: Array<{ position: number; from: string; text: string }>; source: string };
    expect(read.status).toBe("completed");
    expect(read.items.map((item) => item.text)).toEqual(["Run the benchmark and summarize.", "The benchmark finished: AdamW wins."]);
    expect(read.source).toContain("external");
    const after = await f.host.service.readTask("bot-a", taskId, 0) as { items: Array<{ text: string }> };
    expect(after.items.map((item) => item.text)).toEqual(["The benchmark finished: AdamW wins."]);
    expect(f.host.service.listTasks("bot-a").tasks).toHaveLength(1);
  });

  it("turns a read failure into unknown, then recovers when T3 answers again", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const { taskId } = await start(f);
    f.fake.hook("t3_thread_read", { httpStatus: 503 });
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "unknown" });
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "running" });
  });

  it("refuses another Bot's task, a made-up id and a thread id given in place of a task id", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    await f.host.service.bind("bot-b", { projectId: "proj-2" });
    const { taskId } = await start(f);
    const threadId = f.fake.threadsIn("proj-1")[0]!.threadId;
    for (const call of [() => f.host.service.getTaskStatus("bot-b", taskId), () => f.host.service.readTask("bot-b", taskId), () => f.host.service.stopTask("bot-b", taskId),
      () => f.host.service.getTaskStatus("bot-a", "rt_0000000000000000"), () => f.host.service.getTaskStatus("bot-a", threadId)]) {
      expect((await refusal(call())).code).toBe("task_not_found");
    }
    expect(f.fake.calls.filter((entry) => entry.tool === "t3_thread_read" || entry.tool === "t3_thread_interrupt")).toHaveLength(0);
    expect(f.host.service.listTasks("bot-b").tasks).toEqual([]);
  });

  it("refuses a thread T3 reports under another project", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const { taskId } = await start(f);
    f.fake.threads.get(f.fake.threadsIn("proj-1")[0]!.threadId)!.projectId = "proj-2";
    expect(await f.host.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "unknown" });
    expect((await refusal(f.host.service.stopTask("bot-a", taskId))).code).toBe("conflict");
    expect(f.fake.calls.filter((entry) => entry.tool === "t3_thread_interrupt")).toHaveLength(0);
  });

  it("stops a running task through T3's interrupt with its own request id", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const { taskId } = await start(f);
    const stopped = await f.host.service.stopTask("bot-a", taskId) as { status: string; interrupt: string };
    expect(stopped).toMatchObject({ status: "stopped", interrupt: "interrupt_requested" });
    const interrupt = f.fake.calls.find((entry) => entry.tool === "t3_thread_interrupt")!;
    expect(interrupt.args.clientRequestId).toBe(`omb-${taskId}-stop`);
  });

  it("does not call interrupt after T3 reports the Thread completed", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const { taskId } = await start(f);
    f.fake.setStatus(f.fake.threadsIn("proj-1")[0]!.threadId, "completed");
    expect((await refusal(f.host.service.stopTask("bot-a", taskId))).code).toBe("conflict");
    expect(f.fake.calls.filter((entry) => entry.tool === "t3_thread_interrupt")).toHaveLength(0);
  });

  it("refuses every operation after unbind, while the tasks stay in the ledger and work again after rebinding the same project", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const { taskId } = await start(f);
    f.host.service.unbind("bot-a");
    const callsBefore = f.fake.calls.length;
    for (const action of [() => start(f), () => f.host.service.getTaskStatus("bot-a", taskId), () => f.host.service.readTask("bot-a", taskId), () => f.host.service.stopTask("bot-a", taskId),
      () => f.host.service.listTasks("bot-a"), () => f.host.service.projectStatus("bot-a")]) {
      expect((await refusal(action)).code).toBe("binding_disabled");
    }
    expect(f.fake.calls.length).toBe(callsBefore);
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
    expect(f.host.service.snapshot().tasks.total).toBe(1);
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    expect(f.host.service.listTasks("bot-a").tasks).toHaveLength(1);
    await f.host.service.bind("bot-a", { projectId: "proj-2" });
    expect(f.host.service.listTasks("bot-a").tasks).toEqual([]);
  });

  it("clamps what T3 sends back: control characters in the title and an over-long thread text", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const { taskId } = await start(f, "bot-a", "Line one\nLine two\u0007", "go");
    expect(f.host.service.listTasks("bot-a").tasks[0]!.title).toBe("Line one Line two");
    f.fake.addMessage(f.fake.threadsIn("proj-1")[0]!.threadId, "agent", "x".repeat(60_000));
    const read = await f.host.service.readTask("bot-a", taskId) as { items: Array<{ text: string; truncated?: boolean }> };
    expect(read.items.reduce((sum, item) => sum + item.text.length, 0)).toBeLessThan(26_000);
  });
});

describe("a launch of unknown outcome", () => {
  it("records unknown, creates one thread, and a later status reconciles it without retrying", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.hook("t3_thread_launch", { dropResponse: true });
    const first = await start(f);
    expect(first.status).toBe("unknown");
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
    const stored = JSON.parse(readFileSync(join(f.directory, "research-t3-tasks.json"), "utf8")).tasks[0];
    expect(stored).toMatchObject({ status: "unknown", clientRequestId: `omb-${first.taskId}` });
    expect(stored.t3ThreadId).toBeUndefined();
    const again = await f.host.service.getTaskStatus("bot-a", first.taskId);
    expect(again).toMatchObject({ status: "running" });
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
    const ids = f.fake.launches().map((call) => call.args.clientRequestId);
    expect(new Set(ids).size).toBe(1);
    expect(f.fake.launches()).toHaveLength(1);
    expect(f.fake.launches().map((call) => call.tokenId).every((id) => id === f.fake.launches()[0]!.tokenId)).toBe(true);
    expect(f.host.service.listTasks("bot-a").tasks).toHaveLength(1);
  });

  it("is unknown (never failed) when T3 times out, and stays unknown while T3 stays silent", async () => {
    const f = await setup({ host: { timeouts: { call: 100, launch: 100 } } });
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.hook("t3_thread_launch", { delayMs: 600, times: 2 });
    const first = await start(f);
    expect(first.status).toBe("unknown");
    expect(await f.host.service.getTaskStatus("bot-a", first.taskId)).toMatchObject({ status: "unknown" });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
    expect(await f.host.service.getTaskStatus("bot-a", first.taskId)).toMatchObject({ status: "running" });
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
  });

  it("marks a row left pending by a crash unknown after restart and only retries after owner action", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.hook("t3_thread_launch", { dropBefore: true });
    const first = await start(f);
    expect(first.status).toBe("unknown");
    const file = join(f.directory, "research-t3-tasks.json"), ledger = JSON.parse(readFileSync(file, "utf8"));
    ledger.tasks[0].status = "pending-launch"; writeFileSync(file, JSON.stringify(ledger), { mode: 0o600 });
    const restarted = f.reopen();
    expect(restarted.service.listTasks("bot-a").tasks[0]).toMatchObject({ status: "unknown" });
    expect(await restarted.service.getTaskStatus("bot-a", first.taskId)).toMatchObject({ status: "unknown" });
    expect(await restarted.service.retryUnknownTask(first.taskId)).toMatchObject({ status: "running" });
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
  });

  it("does not repeat a launch under a different credential; it reconciles by listing the project's threads instead", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.hook("t3_thread_launch", { dropResponse: true });
    const first = await start(f);
    await f.host.service.releaseTracking(first.taskId);
    await f.host.service.connect();
    expect(await f.host.service.getTaskStatus("bot-a", first.taskId)).toMatchObject({ status: "running" });
    expect(f.fake.launches()).toHaveLength(1);
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
    f.fake.threads.clear();
    f.fake.hook("t3_thread_launch", { dropResponse: true });
    const second = await start(f);
    f.fake.threads.clear();
    await f.host.service.releaseTracking(second.taskId);
    await f.host.service.connect();
    expect(await f.host.service.getTaskStatus("bot-a", second.taskId)).toMatchObject({ status: "unknown" });
    expect(f.fake.launches()).toHaveLength(2);
  });

  it("is failed (not unknown) when T3 definitively refuses the launch", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    f.fake.removeProject("proj-1");
    expect((await refusal(start(f))).code).toBe("project_gone");
    expect(f.host.service.snapshot().tasks.total).toBe(0);
  });

  it("queues follow-ups on the bound Thread, serializes them, and deduplicates identical messages", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const started = await start(f);
    const one = await f.host.service.call("bot-a", { action: "send_message", taskId: started.taskId, message: "Add one more measurement." }) as Record<string, unknown>;
    const duplicate = await f.host.service.call("bot-a", { action: "send_message", taskId: started.taskId, message: "Add one more measurement." }) as Record<string, unknown>;
    const two = await f.host.service.call("bot-a", { action: "send_message", taskId: started.taskId, message: "Stop after the next sample." }) as Record<string, unknown>;
    const sends = f.fake.calls.filter((call) => call.tool === "t3_thread_send");
    expect(sends).toHaveLength(2);
    expect(sends.map((call) => call.args.threadId)).toEqual([f.fake.threadsIn("proj-1")[0]!.threadId, f.fake.threadsIn("proj-1")[0]!.threadId]);
    expect(sends.map((call) => call.args.mode)).toEqual(["queue", "queue"]);
    expect(sends.map((call) => call.args.clientRequestId)).toEqual([one.operationId, two.operationId].map((id) => `omb-${started.taskId}-${id}`));
    expect(duplicate).toMatchObject({ operationId: one.operationId, deduplicated: true, status: "accepted" });
    expect(f.fake.launches()).toHaveLength(1);
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
  });

  it("reads the current T3 state before a follow-up and refuses while an approval or question is pending", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const started = await start(f);
    const thread = f.fake.threadsIn("proj-1")[0]!;
    f.fake.setStatus(thread.threadId, "waiting", { waitingForInput: true, pendingRequestCount: 1 });
    expect((await refusal(f.host.service.sendMessage("bot-a", started.taskId, "Continue anyway."))).code).toBe("conflict");
    expect(f.fake.calls.filter((call) => call.tool === "t3_thread_send")).toHaveLength(0);
  });

  it("emits a persisted one-time running notification after launch is accepted", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const started = await start(f);
    f.clock.now += 30_000;
    await f.host.service.syncTrackedTasks();
    expect(f.omb.messages.get("bot-a-main")?.map((message) => message.text)).toHaveLength(1);
    expect(f.omb.messages.get("bot-a-main")?.[0]?.text).toContain("research task started");
    expect(f.omb.messages.get("bot-a-main")?.[0]?.text).toContain(started.taskId);
    expect(await f.reopen().service.syncTrackedTasks()).toEqual({ checked: 0 });
    expect(f.omb.messages.get("bot-a-main")).toHaveLength(1);
  });

  it("does not resend an unknown follow-up after restart; read-only reconciliation finds T3's original message", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const started = await start(f);
    f.fake.hook("t3_thread_send", { dropResponse: true });
    const sent = await f.host.service.call("bot-a", { action: "send_message", taskId: started.taskId, message: "Collect one final metric." }) as Record<string, unknown>;
    expect(sent).toMatchObject({ status: "unknown", outcomeUnknown: true });
    const restarted = f.reopen();
    const status = await restarted.service.getTaskStatus("bot-a", started.taskId) as { operations: Array<{ operationId: string; status: string }> };
    expect(status.operations).toContainEqual(expect.objectContaining({ operationId: sent.operationId, status: "accepted" }));
    expect(f.fake.calls.filter((call) => call.tool === "t3_thread_send")).toHaveLength(1);
  });

  it("requires an owner retry decision and reuses the same follow-up clientRequestId", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const started = await start(f);
    f.fake.hook("t3_thread_send", { dropBefore: true });
    const sent = await f.host.service.call("bot-a", { action: "send_message", taskId: started.taskId, message: "Check the last result." }) as Record<string, unknown>;
    expect(sent).toMatchObject({ status: "unknown", outcomeUnknown: true });
    expect(f.fake.calls.filter((call) => call.tool === "t3_thread_send")).toHaveLength(1);
    const retried = await f.host.service.retryOperation(started.taskId, String(sent.operationId));
    expect(retried).toMatchObject({ operationId: sent.operationId, status: "accepted", resent: true });
    const sends = f.fake.calls.filter((call) => call.tool === "t3_thread_send");
    expect(sends).toHaveLength(2);
    expect(sends[0]!.args.clientRequestId).toBe(sends[1]!.args.clientRequestId);
  });

  it("polls only tracked tasks, notifies the Bot's main conversation once, and includes the untouched T3 result excerpt", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const started = await start(f);
    const thread = f.fake.threadsIn("proj-1")[0]!;
    f.fake.setStatus(thread.threadId, "completed");
    f.fake.addMessage(thread.threadId, "assistant", "Finished with value=0.125");
    f.clock.now += 30_000;
    expect(await f.host.service.syncTrackedTasks()).toEqual({ checked: 1 });
    const notices = f.omb.messages.get("bot-a-main") ?? [];
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain(started.taskId);
    expect(notices[0]!.text).toContain(thread.threadId);
    expect(notices[0]!.text).toContain("Verbatim excerpt from T3 output:\nFinished with value=0.125");
    expect(f.omb.messages.get("bot-b-main") ?? []).toHaveLength(0);
    expect(f.omb.unread.has("bot-a:bot-a-main")).toBe(true);
    expect(await f.reopen().service.syncTrackedTasks()).toEqual({ checked: 0 });
    expect(f.omb.messages.get("bot-a-main")).toHaveLength(1);
  });

  it("reports approval or question waiting without attempting an OMB-side approval", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const started = await start(f);
    const thread = f.fake.threadsIn("proj-1")[0]!;
    f.fake.setStatus(thread.threadId, "waiting", { waitingForInput: true, pendingRequestCount: 1 });
    f.clock.now += 30_000;
    await f.host.service.syncTrackedTasks();
    const notices = f.omb.messages.get("bot-a-main") ?? [];
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain("pending approval or question");
    expect(notices[0]!.text).toContain(started.taskId);
    expect(f.fake.calls.some((call) => call.tool === "t3_pending_request")).toBe(false);
  });

  it("preserves unknown for unrecognized T3 statuses and prevents shared-workspace parallel starts", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const started = await start(f);
    expect((await refusal(start(f))).code).toBe("conflict");
    const thread = f.fake.threadsIn("proj-1")[0]!;
    f.fake.setStatus(thread.threadId, "future_status_v2");
    f.clock.now += 30_000;
    await f.host.service.syncTrackedTasks();
    expect(await f.host.service.getTaskStatus("bot-a", started.taskId)).toMatchObject({ status: "unknown", t3Status: "future_status_v2" });
    expect(f.fake.launches()).toHaveLength(1);
  });
});

describe("the files", () => {
  it("fails closed on a malformed file: unavailable, nothing read from it and nothing written over it", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const file = join(f.directory, "research-t3.json");
    writeFileSync(file, `{"version":1,"connection":{"baseUrl":"x"},"bindings":[`, { mode: 0o600 });
    const broken = f.reopen();
    expect(broken.service.snapshot()).toMatchObject({ available: false });
    expect(broken.service.hasActiveBinding("bot-a")).toBe(false);
    expect((await refusal(broken.service.bind("bot-b", { projectId: "proj-2" }))).code).toBe("store_unavailable");
    expect(() => broken.service.configure({ baseUrl: f.fake.url })).toThrow();
    expect(readFileSync(file, "utf8")).toBe(`{"version":1,"connection":{"baseUrl":"x"},"bindings":[`);
    const tasks = join(f.directory, "research-t3-tasks.json");
    writeFileSync(file, readFileSync(file, "utf8").slice(0, 0) + JSON.stringify({ version: 1, connection: null, bindings: [] }), { mode: 0o600 });
    writeFileSync(tasks, JSON.stringify({ version: 1, tasks: [{ id: "bad" }] }), { mode: 0o600 });
    expect(f.reopen().service.snapshot().available).toBe(false);
    expect(readFileSync(tasks, "utf8")).toBe(JSON.stringify({ version: 1, tasks: [{ id: "bad" }] }));
  });

  it("refuses a file other users could read or that is a link", async () => {
    const f = await setup();
    chmodSync(join(f.directory, "research-t3-credentials.json"), 0o644);
    expect(f.reopen().service.snapshot().available).toBe(false);
    chmodSync(join(f.directory, "research-t3-credentials.json"), 0o600);
    expect(f.reopen().service.snapshot().available).toBe(true);
    chmodSync(f.directory, 0o755);
    expect(f.reopen().service.snapshot().available).toBe(false);
    chmodSync(f.directory, 0o700);
    expect(statSync(f.directory).mode & 0o077).toBe(0);
  });

  it("restores the connection, bindings, tasks and credential after a restart", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1" });
    const { taskId } = await start(f);
    const restarted = f.reopen();
    expect(restarted.service.snapshot().connection).toMatchObject({ connected: true, environmentId: f.fake.environmentId });
    expect(restarted.service.bindingFor("bot-a")).toMatchObject({ projectId: "proj-1", enabled: true, revision: 1 });
    expect(await restarted.service.getTaskStatus("bot-a", taskId)).toMatchObject({ status: "running" });
    expect(restarted.listed("bot-a", "bot-a-main")).toBe(true);
    expect(restarted.listed("bot-b", "bot-b-main")).toBe(false);
  });
});
