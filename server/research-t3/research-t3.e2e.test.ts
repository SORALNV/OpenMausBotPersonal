// A Personal build's server in an isolated fixture, against a fake T3 on loopback (never a real T3, the development T3,
// or any person's data): a bound Bot's chat turn calls research_t3 through the real agents tool path and creates one
// thread in its project; ordinary chat creates none; an unbound Bot and a room are never shown the tool; the binding and
// the ledger survive a restart; the connect route runs the CLI with a scrubbed environment.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerEnvironment, type VerificationServer } from "../../scripts/control-omb.ts";
import { RESEARCH_T3_PROMPT } from "../drivers/agents-research-t3-tool.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { startFakeT3, type FakeT3 } from "./testing/fake-t3.ts";

let fixture: VerificationServer, fake: FakeT3, restarted: ChildProcess | undefined;
let root = "", url = "", dataDir = "", script = "", evidence = "";
const personal = { PATH: process.env.PATH ?? "", OMB_PERSONAL_BUILD: "1" };

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
  return { status: response.status, body: await response.json() as any };
};
const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
const plan = (calls: unknown[], reply: string) => { writeFileSync(join(script, "tool-calls.json"), JSON.stringify(calls)); writeFileSync(join(script, "reply.txt"), reply); };
const dump = () => JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { systemPrompt: string; mcpConfig: { mcpServers: { agents: { env: Record<string, string> } } } };
async function turn(botId: string, text: string, reply: string) {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await control("send", "--bot", botId, "--text", text)).success).toBe(true);
  expect((await control("wait", "--bot", botId, "--timeout", "40")).status).toBe("settled");
  const rows = (await control("messages", "--bot", botId, "--limit", "30")).messages as Array<{ role: string; kind: string; text?: string }>;
  expect(rows.filter((row) => row.role === "bot" && row.kind === "text").at(-1)?.text).toBe(reply);
  return dump();
}
const ledger = () => (existsSync(join(dataDir, "private", "research-t3-tasks.json")) ? JSON.parse(readFileSync(join(dataDir, "private", "research-t3-tasks.json"), "utf8")).tasks : []) as Array<{ id: string; status: string; botId: string; projectId: string; t3ThreadId?: string }>;
async function restart() {
  await waitForExit(restarted ?? fixture.child, { signal: "SIGTERM" });
  const log = openSync(fixture.info.logPath, "a", 0o600);
  restarted = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)), env: verificationServerEnvironment({ ...personal, FAKE_CLAUDE_TOOL_CALLS_FILE: join(script, "tool-calls.json"), FAKE_CLAUDE_REPLY_FILE: join(script, "reply.txt") }, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log] });
  closeSync(log);
  await until(async () => { try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; } }, 30_000);
}
async function until(done: () => Promise<boolean> | boolean, timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  while (!(await done())) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((resolve) => setTimeout(resolve, 200)); }
}

let bound = "", unbound = "";

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "omb-research-e2e-")));
  script = join(root, "script"); mkdirSync(script);
  const workspace = join(root, "workspace-one"); mkdirSync(workspace);
  plan([], "Plain reply.");
  fake = await startFakeT3({ projects: [{ id: "proj-1", title: "Research One", workspaceRoot: workspace }, { id: "proj-2", title: "Research Two", workspaceRoot: workspace }] });
  fixture = await launchVerificationServer({ ...process.env, ...personal, FAKE_CLAUDE_TOOL_CALLS_FILE: join(script, "tool-calls.json"), FAKE_CLAUDE_REPLY_FILE: join(script, "reply.txt") });
  url = fixture.info.url; dataDir = realpathSync(fixture.info.dataDir); evidence = `${fixture.info.logPath}.research-t3.json`;
  // The t3 CLI stand-in: prints the fake's approver session and records how the server ran it.
  const cli = join(root, "fake-t3"), baseDir = join(root, "research-base");
  mkdirSync(join(baseDir, "userdata"), { recursive: true });
  writeFileSync(join(baseDir, "userdata", "environment-id"), `${fake.environmentId}\n`);
  writeFileSync(cli, `#!/bin/sh\necho "$@" > ${JSON.stringify(join(root, "cli-args.txt"))}\n/usr/bin/env > ${JSON.stringify(join(root, "cli-env.txt"))}\necho ${fake.approverToken}\n`, { mode: 0o755 }); chmodSync(cli, 0o755);
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const privateDir = join(dataDir, "private"); mkdirSync(privateDir, { recursive: true, mode: 0o700 }); chmodSync(privateDir, 0o700);
  writeFileSync(join(privateDir, "research-t3.json"), JSON.stringify({ version: 1, bindings: [], connection: { baseUrl: fake.url, access: "approval-required", baseDir, t3Binary: cli, createdAt: Date.now(), updatedAt: Date.now() } }), { mode: 0o600 });
  await restart();
  for (const starter of (await api("GET", "/api/bots")).body.bots.filter((value: any) => value.chiefOfStaff)) await api("PATCH", `/api/bots/${starter.id}`, { chiefOfStaff: false });
  bound = (await control("new-bot", "--name", "Researcher")).bot.id;
  unbound = (await control("new-bot", "--name", "Chatter")).bot.id;
  for (const id of [bound, unbound]) await control("send", "--bot", id, "--text", "/allow-all");
}, hostTimeout(180_000));

afterAll(async () => {
  writeFileSync(evidence, JSON.stringify({ fakeRequests: fake?.requests.length, launches: fake?.launches().length, realT3Used: false }, null, 2));
  await waitForExit(restarted, { signal: "SIGTERM" });
  await fixture?.close(); await fake?.close();
  if (root) rmSync(root, { recursive: true, force: true });
  // Every call the real server made to the fake T3 satisfied T3's real input schemas.
  expect(fake?.rejected).toEqual([]);
});

it("connects through the owner route with a scrubbed CLI environment and keeps the token off every response", async () => {
  expect((await api("GET", "/api/research-t3")).body).toMatchObject({ available: true, connection: { connected: false, baseUrl: fake.url } });
  const connected = await api("POST", "/api/research-t3/connect", {});
  expect(connected.status, JSON.stringify(connected.body)).toBe(200);
  expect(connected.body.connection).toMatchObject({ connected: true, environmentId: fake.environmentId });
  const env = readFileSync(join(root, "cli-env.txt"), "utf8").trim().split("\n").map((line) => line.split("=")[0]).filter((name) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(name!)).sort();
  expect(env).toEqual(["HOME", "PATH", "T3CODE_HOME"]);
  expect(readFileSync(join(root, "cli-args.txt"), "utf8")).toContain(`auth session issue --base-dir ${join(root, "research-base")} --ttl 5m`);
  const token = JSON.parse(readFileSync(join(dataDir, "private", "research-t3-credentials.json"), "utf8")).credentials.accessToken as string;
  expect(JSON.stringify(connected.body)).not.toContain(token);
  expect((await api("PUT", `/api/bots/${bound}/research-binding`, { projectId: "proj-1" })).body.binding).toMatchObject({ projectId: "proj-1", enabled: true });
  expect((await api("PUT", `/api/bots/${unbound}/research-binding`, { projectId: "proj-1" })).status).toBe(409);
});

it("keeps ordinary chat in OpenMausBot: the bound Bot's turn lists research_t3 and its guidance, and creates no T3 thread", async () => {
  const before = fake.calls.length;
  const launched = await turn(bound, "Explain the difference between AdamW and Adam in two lines.", "Plain reply.");
  expect(launched.mcpConfig.mcpServers.agents.env.OMB_RESEARCH_T3).toBe("1");
  expect(launched.systemPrompt).toContain(RESEARCH_T3_PROMPT);
  expect(fake.threads.size).toBe(0);
  expect(fake.calls.length).toBe(before);
  expect(ledger()).toEqual([]);
});

it("shows an unbound Bot neither the tool switch nor the guidance", async () => {
  const launched = await turn(unbound, "Hello there.", "Plain reply.");
  expect(launched.mcpConfig.mcpServers.agents.env).not.toHaveProperty("OMB_RESEARCH_T3");
  expect(launched.systemPrompt).not.toContain("research_t3");
  expect(launched.systemPrompt).not.toContain(RESEARCH_T3_PROMPT);
});

it("lets a bound Bot's chat turn call research_t3 start_task: one thread in the bound project, no OMB thread, answer at once", async () => {
  const threadsBefore = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === bound).tasks.length;
  plan([{ name: "research_t3", server: "agents", input: { action: "start_task", title: "Compare optimizers", instructions: "Run the optimizer benchmark and summarize the result." } }], "Started the research task.");
  await turn(bound, "Please run the optimizer benchmark in the research project.", "Started the research task.");
  expect(fake.launches()).toHaveLength(1);
  expect(fake.launches()[0]!.args).toMatchObject({ projectId: "proj-1", message: "Run the optimizer benchmark and summarize the result." });
  expect(fake.threadsIn("proj-1")).toHaveLength(1);
  expect(fake.threadsIn("proj-2")).toHaveLength(0);
  expect(ledger()).toEqual([expect.objectContaining({ botId: bound, projectId: "proj-1", status: "running", t3ThreadId: fake.threadsIn("proj-1")[0]!.threadId })]);
  expect((await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === bound).tasks).toHaveLength(threadsBefore);
  plan([], "Plain reply.");
  await turn(bound, "Thanks, just chatting.", "Plain reply.");
  expect(fake.launches()).toHaveLength(1);
});

it("reads the result later by task id through the same tool path", async () => {
  const [task] = ledger();
  fake.setStatus(fake.threadsIn("proj-1")[0]!.threadId, "completed");
  fake.addMessage(fake.threadsIn("proj-1")[0]!.threadId, "agent", "Result: AdamW converged faster.");
  plan([{ name: "research_t3", server: "agents", input: { action: "get_task_status", taskId: task!.id } }, { name: "research_t3", server: "agents", input: { action: "read_task", taskId: task!.id } }], "Read it.");
  await turn(bound, "How did the research task go?", "Read it.");
  expect(ledger()[0]).toMatchObject({ id: task!.id, status: "completed" });
  expect(fake.calls.filter((call) => call.tool === "t3_thread_read").length).toBeGreaterThanOrEqual(2);
  plan([], "Plain reply.");
});

it("never offers the tool in a room, and a room turn cannot start research", async () => {
  const { channel } = await control("new-channel", "--name", "Research room", "--members", bound);
  rmSync(fixture.fixtureDumpPath, { force: true });
  plan([{ name: "research_t3", server: "agents", input: { action: "start_task", title: "From a room", instructions: "Should be refused." } }], "Room reply.");
  await control("send-channel", "--channel", channel.id, "--text", "Start research from here.");
  await until(() => existsSync(fixture.fixtureDumpPath), 40_000);
  expect(dump().mcpConfig.mcpServers.agents.env).not.toHaveProperty("OMB_RESEARCH_T3");
  expect(dump().systemPrompt).not.toContain(RESEARCH_T3_PROMPT);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(fake.launches()).toHaveLength(1);
  plan([], "Plain reply.");
});

it("keeps the binding, the ledger and the connection across a server restart, then refuses everything after unbind", async () => {
  await restart();
  expect((await api("GET", `/api/bots/${bound}/research-binding`)).body.binding).toMatchObject({ projectId: "proj-1", enabled: true, revision: 1 });
  expect((await api("GET", "/api/research-t3")).body).toMatchObject({ connection: { connected: true, environmentId: fake.environmentId }, tasks: { total: 1 } });
  const launched = await turn(bound, "Still bound?", "Plain reply.");
  expect(launched.mcpConfig.mcpServers.agents.env.OMB_RESEARCH_T3).toBe("1");
  expect((await api("DELETE", `/api/bots/${bound}/research-binding`)).body.binding).toMatchObject({ enabled: false, disabledReason: "unbound" });
  plan([{ name: "research_t3", server: "agents", input: { action: "start_task", title: "After unbind", instructions: "Should be refused." } }], "Tried.");
  const after = await turn(bound, "Start another research task.", "Tried.");
  expect(after.mcpConfig.mcpServers.agents.env).not.toHaveProperty("OMB_RESEARCH_T3");
  expect(fake.launches()).toHaveLength(1);
  expect(ledger()).toHaveLength(1);
  plan([], "Plain reply.");
});

it("disables the binding of a deleted Bot, keeps its record, and frees the project for another Bot", async () => {
  const doomed = (await control("new-bot", "--name", "Short-lived")).bot.id;
  expect((await api("PUT", `/api/bots/${doomed}/research-binding`, { projectId: "proj-2" })).status).toBe(200);
  expect((await api("PUT", `/api/bots/${bound}/research-binding`, { projectId: "proj-2" })).status).toBe(409);
  const deleted = await api("DELETE", `/api/bots/${doomed}`);
  expect(deleted.status, JSON.stringify(deleted.body)).toBeLessThan(300);
  expect((await api("GET", `/api/bots/${doomed}/research-binding`)).body.binding).toMatchObject({ enabled: false, disabledReason: "bot-deleted", projectId: "proj-2" });
  expect((await api("PUT", `/api/bots/${bound}/research-binding`, { projectId: "proj-2" })).status).toBe(200);
});

it("starts with a damaged task ledger: research routes refuse, ordinary routes and turns still answer", async () => {
  const file = join(dataDir, "private", "research-t3-tasks.json");
  writeFileSync(file, "{damaged", { mode: 0o600 });
  await restart();
  expect((await api("GET", "/api/research-t3")).body).toMatchObject({ available: false, unavailableReason: expect.any(String) });
  expect(await api("GET", "/api/research-t3/tasks")).toMatchObject({ status: 503, body: { code: "store_unavailable" } });
  expect((await api("GET", "/api/bots")).status).toBe(200);
  const launched = await turn(unbound, "Are you still there?", "Plain reply.");
  expect(launched.mcpConfig.mcpServers.agents.env).not.toHaveProperty("OMB_RESEARCH_T3");
  expect(readFileSync(file, "utf8")).toBe("{damaged");
});
