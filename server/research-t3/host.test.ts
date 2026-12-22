import { afterEach, describe, expect, it } from "vitest";
import { callTool, type ToolCallContext } from "../drivers/agents-call.ts";
import { availableTools, catalogProfileFromEnv } from "../drivers/agents-catalog.ts";
import { RESEARCH_T3_TOOLS } from "../drivers/agents-research-t3-tool.ts";
import { researchFixture, type ResearchFixture } from "./testing/harness.ts";

const open: ResearchFixture[] = [];
afterEach(async () => { for (const fixture of open.splice(0)) await fixture.close(); });
async function setup() {
  const f = await researchFixture(); open.push(f);
  await f.connect();
  await f.host.service.bind("bot-a", { projectId: "proj-1" });
  return f;
}
const call = (f: ResearchFixture, body: unknown, over: Partial<Parameters<ResearchFixture["host"]["internal"]>[0]> = {}) => f.host.internal({
  botId: "bot-a", threadId: "bot-a-main", body, scopeAllows: () => true, personTurn: true, stillActive: () => {}, ...over });
const toolNames = (env: Record<string, string>) => availableTools(catalogProfileFromEnv(env)).map((tool) => tool.name);

describe("who is shown research_t3", () => {
  it("lists it only for a Bot with an enabled binding, in its own conversation, never in a room or a bot-opened or automated one", async () => {
    const f = await setup();
    const host = f.host;
    expect(host.listed("bot-a", "bot-a-main")).toBe(true);
    expect(host.listed("bot-b", "bot-b-main")).toBe(false);
    f.omb.tasks.set("bot-a:sub-1", {});
    expect(host.listed("bot-a", "sub-1")).toBe(true);
    f.omb.tasks.set("bot-a:handoff", { openedBy: { botId: "bot-b" } });
    f.omb.tasks.set("bot-a:api", { botApi: true });
    f.omb.tasks.set("bot-a:routine", { routineRunId: "run-1" });
    for (const thread of ["handoff", "api", "routine"]) expect(host.listed("bot-a", thread), thread).toBe(false);
    f.omb.rooms.add("room-thread");
    expect(host.listed("bot-a", "room-thread")).toBe(false);
    expect(host.listed("bot-a", "bot-a-main", true)).toBe(false);
    expect(host.listed("bot-a", "somebody-elses-thread")).toBe(false);
    host.service.unbind("bot-a");
    expect(host.listed("bot-a", "bot-a-main")).toBe(false);
  });

  it("is in the catalog only behind the research switch, which an unbound Bot never gets", () => {
    const base = { OMB_BOT_ID: "bot-a", OMB_CHIEF_OF_STAFF: "1" };
    expect(toolNames(base)).not.toContain("research_t3");
    expect(toolNames({ ...base, OMB_RESEARCH_T3: "0" })).not.toContain("research_t3");
    expect(toolNames({ ...base, OMB_RESEARCH_T3: "1" })).toContain("research_t3");
    expect(JSON.stringify(toolNames(base))).toBe(JSON.stringify(toolNames({ ...base, OMB_RESEARCH_T3: "0" })));
    expect(toolNames({ ...base, OMB_RESEARCH_T3: "1", OMB_MAIN_THREAD: "1" })).toContain("research_t3");
  });

  it("offers one tool with a closed action list and no field for a URL, token, environment, project, thread, runtime mode or binary", () => {
    const [tool] = RESEARCH_T3_TOOLS;
    expect(tool!.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(tool!.inputSchema.properties).sort()).toEqual([
      "action", "after", "argv", "clientRequestId", "experimentId", "instructions", "message", "resourceId", "taskId", "title", "ttlSeconds",
    ]);
    expect(tool!.inputSchema.properties.action.enum).toEqual([
      "project_status", "list_tasks", "start_task", "send_message", "get_task_status", "read_task", "stop_task",
      "list_compute_resources", "list_experiments", "submit_experiment", "get_experiment_status", "read_experiment_logs",
      "get_experiment_cost", "cancel_experiment",
    ]);
  });
});

describe("a research_t3 call", () => {
  it("is refused when the Bot is unbound, in a room, outside the Bot's own conversation, or not on a person's turn, and calls T3 for none of them", async () => {
    const f = await setup();
    const callsBefore = f.fake.calls.length;
    const start = { action: "start_task", title: "t", instructions: "go" };
    expect((await call(f, start, { botId: "bot-b", threadId: "bot-b-main" })).status).toBe(409);
    f.omb.rooms.add("room-thread");
    expect((await call(f, start, { threadId: "room-thread" })).status).toBe(409);
    expect((await call(f, start, { threadId: "not-this-bots" })).status).toBe(409);
    expect(await call(f, start, { personTurn: false })).toMatchObject({ status: 403, body: { code: "not_a_person_turn" } });
    expect(await call(f, start, { scopeAllows: () => false })).toMatchObject({ status: 403, body: { code: "scope_denied" } });
    expect(f.fake.calls.length).toBe(callsBefore);
    expect(f.fake.threads.size).toBe(0);
  });

  it("is refused once the run capability has ended, before any thread is created", async () => {
    const f = await setup();
    const ended = Object.assign(new Error("turn ended"), { status: 401 });
    await expect(call(f, { action: "start_task", title: "t", instructions: "go" }, { stillActive: () => { throw ended; } })).rejects.toBe(ended);
    expect(f.fake.threads.size).toBe(0);
    expect(f.host.service.snapshot().tasks.total).toBe(0);
  });

  it("is refused after the binding is removed, even in the same conversation", async () => {
    const f = await setup();
    const started = await call(f, { action: "start_task", title: "t", instructions: "go" });
    expect(started).toMatchObject({ status: 200, body: { ok: true, status: "running" } });
    f.host.service.unbind("bot-a");
    expect((await call(f, { action: "list_tasks" })).status).toBe(409);
    f.omb.deleteBot("bot-a");
    expect((await call(f, { action: "list_tasks" })).status).toBe(409);
  });

  it("takes no address, id or secret from the model, and cannot name another Bot", async () => {
    const f = await setup();
    const before = f.fake.calls.length;
    for (const body of [
      { action: "start_task", title: "t", instructions: "go", projectId: "proj-2" }, { action: "start_task", title: "t", instructions: "go", url: "http://127.0.0.1:3773" },
      { action: "start_task", title: "t", instructions: "go", environmentId: "x" }, { action: "start_task", title: "t", instructions: "go", runtimeMode: "full-access" },
      { action: "start_task", title: "t", instructions: "go", botId: "bot-b" }, { action: "get_task_status", threadId: "mcp:launch:abc" }, { action: "get_task_status", taskId: "mcp:launch:abc" },
      { action: "start_task", title: "", instructions: "go" }, { action: "start_task", title: "t", instructions: "x".repeat(20001) }, { action: "bind", projectId: "proj-1" }, { action: "coordinate_bots" }, {},
    ]) {
      const result = await call(f, body);
      expect(result.status, JSON.stringify(body)).toBe(400);
    }
    expect(f.fake.calls.length).toBe(before);
    expect(f.fake.threads.size).toBe(0);
  });

  it("runs every action and answers with the task id and status, never a thread id, token or address", async () => {
    const f = await setup();
    const started = await call(f, { action: "start_task", title: "Study", instructions: "Do it" });
    const taskId = (started.body as { taskId: string }).taskId;
    const results = [started, await call(f, { action: "project_status" }), await call(f, { action: "list_tasks" }), await call(f, { action: "send_message", taskId, message: "Add a follow-up note." }), await call(f, { action: "get_task_status", taskId }),
      await call(f, { action: "read_task", taskId }), await call(f, { action: "stop_task", taskId })];
    for (const result of results) expect(result.status).toBe(200);
    const text = JSON.stringify(results);
    expect(text).not.toContain(f.fake.threadsIn("proj-1")[0]!.threadId);
    expect(text).not.toContain(f.fake.url);
    expect(text).not.toContain(f.fake.environmentId);
    expect(text).not.toMatch(/mcp\.[\w-]{20,}/u);
    expect(text).not.toContain(f.workspace("one"));
  });

  it("masks credentials in what the Bot reads back from a task, while the rest of the text still arrives", async () => {
    const f = await setup();
    const started = await call(f, { action: "start_task", title: "Study", instructions: "Do it" });
    const taskId = (started.body as { taskId: string }).taskId;
    const threadId = f.fake.threadsIn("proj-1")[0]!.threadId;
    f.fake.addMessage(threadId, "assistant", "Deploy step: Authorization: Bearer canaryBEARER0123456789 and API_KEY=canaryAPIKEY123");
    const read = await call(f, { action: "read_task", taskId });
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).toContain("Deploy step");
    expect(JSON.stringify(read.body)).not.toContain("canaryBEARER");
    expect(JSON.stringify(read.body)).not.toContain("canaryAPIKEY");
  });

  it("goes through the real tool entry point: callTool posts to the internal route and marks a refusal as an error", async () => {
    const f = await setup();
    const asked: Array<{ path: string; body: unknown }> = [];
    const context: ToolCallContext = { botId: "bot-a", threadId: "bot-a-main", externalRuntime: false, sharedComputers: false, client: {
      api: async () => ({}),
      apiResponse: async (path, init) => { asked.push({ path, body: JSON.parse(String(init?.body)) }); const result = await call(f, JSON.parse(String(init?.body))); return { ok: result.status < 400, status: result.status, body: result.body }; },
    } };
    const ok = await callTool("research_t3", { action: "project_status" }, context);
    expect(asked).toEqual([{ path: "/api/internal/research-t3", body: { action: "project_status" } }]);
    expect(ok.isError).toBeUndefined();
    const refused = await callTool("research_t3", { action: "start_task", title: "t", instructions: "go", projectId: "proj-2" }, context);
    expect(refused.isError).toBe(true);
  });
});
