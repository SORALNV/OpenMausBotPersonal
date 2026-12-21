import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ResearchError } from "./errors.ts";
import { HandoffStore } from "./handoff.ts";
import { failureKind, modelSelectionKey } from "./model-policy.ts";
import type { ModelPolicy, ModelSelection } from "./schemas.ts";
import { researchFixture, type ResearchFixture } from "./testing/harness.ts";

const open: ResearchFixture[] = [];
afterEach(async () => { for (const fixture of open.splice(0)) await fixture.close(); });
async function setup(options: Parameters<typeof researchFixture>[0] = {}) {
  const fixture = await researchFixture(options); open.push(fixture);
  await fixture.connect();
  return fixture;
}
const reject = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { return error as ResearchError; }
  throw new Error("expected the operation to be refused");
};
const codex: ModelSelection = { instanceId: "codex", model: "gpt-test", options: { reasoningEffort: "high" } };
const codexAlt: ModelSelection = { instanceId: "codex", model: "gpt-alt", options: { reasoningEffort: "low" } };
const claude: ModelSelection = { instanceId: "claudeAgent", model: "claude-test", options: { effort: "low" } };
const policy = (over: Partial<ModelPolicy> = {}): ModelPolicy => ({ defaultSelection: codex, allowedSelections: [codex, claude],
  priority: [modelSelectionKey(codex), modelSelectionKey(claude)], allowBotSwitch: true, autoSwitch: false, switchConditions: [], ...over });

describe("Phase 3 provider capabilities and owner model policy", () => {
  it("separates provider availability from an abbreviated catalog and searches an omitted model before saving it", async () => {
    const f = await setup({ fake: { capabilities: { providers: [
      { providerInstanceId: "codex", displayName: "Codex", driverKind: "codex", constraints: [], canRunChildTask: true,
        models: [{ id: "gpt-test", options: [{ id: "reasoningEffort", values: ["low", "high"] }] }, { id: "gpt-hidden", options: [] }], omittedModels: 1 },
      { providerInstanceId: "opencode", displayName: "OpenCode", driverKind: "opencode", constraints: ["Provider instance is disabled."], canRunChildTask: false, models: [], omittedModels: 0 },
    ] } } });
    const snapshot = await f.host.service.capabilities();
    expect(snapshot.complete).toBe(false);
    expect(snapshot.providers).toMatchObject([
      { providerInstanceId: "codex", available: true, availability: "available", omittedModels: 1 },
      { providerInstanceId: "opencode", available: false, availability: "unavailable" },
    ]);
    const hidden = { instanceId: "codex", model: "gpt-hidden" };
    const saved = await f.host.service.bind("bot-a", { projectId: "proj-1", modelPolicy: { defaultSelection: hidden, allowedSelections: [hidden], priority: [modelSelectionKey(hidden)], allowBotSwitch: false, autoSwitch: false, switchConditions: [] } });
    expect(saved.modelPolicy?.defaultSelection).toEqual(hidden);
    expect(f.fake.calls.filter((call) => call.tool === "orchestrator_capabilities").at(-1)?.args.search).toBe("codex gpt-hidden");
    expect(f.fake.calls.some((call) => call.tool === "t3_thread_launch")).toBe(false);
  });

  it("stores only models and options confirmed by T3, with a Bot-level default and explicit priority", async () => {
    const f = await setup();
    const saved = await f.host.service.bind("bot-a", { projectId: "proj-1", modelPolicy: policy() });
    expect(saved.modelPolicy).toEqual(policy());
    expect(f.host.service.bindingFor("bot-a")?.modelPolicy?.defaultSelection).toEqual(codex);
    const missing = { instanceId: "codex", model: "missing" };
    const badModel = await reject(f.host.service.bind("bot-b", { projectId: "proj-2", modelPolicy: { defaultSelection: missing, allowedSelections: [missing], priority: [modelSelectionKey(missing)], allowBotSwitch: false, autoSwitch: false, switchConditions: [] } }));
    expect(badModel.code).toBe("capability_denied");
    const badOptionSelection = { ...codex, options: { reasoningEffort: "nonsense" } };
    const badOption = await reject(f.host.service.bind("bot-b", { projectId: "proj-2", modelPolicy: { defaultSelection: badOptionSelection, allowedSelections: [badOptionSelection], priority: [modelSelectionKey(badOptionSelection)], allowBotSwitch: false, autoSwitch: false, switchConditions: [] } }));
    expect(badOption.code).toBe("capability_denied");
    expect(f.host.service.bindingFor("bot-b")).toBeNull();
  });

  it("uses only owner-approved priorities and keeps automatic switching off by default", async () => {
    const f = await setup();
    const binding = await f.host.service.bind("bot-a", { projectId: "proj-1", modelPolicy: policy({ defaultSelection: null, autoSwitch: true, switchConditions: ["model-unavailable"] }) });
    expect(binding.modelPolicy?.autoSwitch).toBe(true);
    f.fake.capabilitiesData.providers = [
      { providerInstanceId: "codex", displayName: "Codex", driverKind: "codex", constraints: ["Provider instance is disabled."], canRunChildTask: false, models: [{ id: "gpt-test", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" }] }], omittedModels: 0 },
      { providerInstanceId: "claudeAgent", displayName: "Claude", driverKind: "claudeAgent", constraints: [], canRunChildTask: true, models: [{ id: "claude-test", options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] }], omittedModels: 0 },
    ];
    await f.host.service.capabilities(undefined, true);
    const started = await f.host.service.startTask("bot-a", { title: "One short task", instructions: "Do the requested task." }) as { taskId: string; modelSelection?: ModelSelection };
    expect(started.modelSelection).toEqual(claude);
    expect(f.fake.launches()[0]?.args.modelSelection).toEqual(claude);
    expect(policy().autoSwitch).toBe(false);
  });

  it("classifies only explicit provider errors and leaves unreported quota or balance unknown", () => {
    expect(failureKind("429 rate limit exceeded")).toBe("rate-limited");
    expect(failureKind("Provider instance is disabled.")).toBe("model-unavailable");
    expect(failureKind("OAuth token expired")).toBe("authentication");
    expect(failureKind("Current balance is low, we think")).toBe("unknown");
  });
});

describe("Phase 3 model switching and portable handoff", () => {
  it("repairs an existing handoff directory to owner-only mode while rejecting a linked final directory", async () => {
    const f = await setup();
    const directory = join(f.directory, "research-t3-handoffs");
    chmodSync(directory, 0o755);
    new HandoffStore(f.directory);
    expect(statSync(directory).mode & 0o077).toBe(0);

    const linkedParent = join(f.root, "linked-parent");
    mkdirSync(linkedParent);
    symlinkSync(directory, join(linkedParent, "research-t3-handoffs"));
    expect(() => new HandoffStore(linkedParent)).toThrow("research handoff storage is not owner-private");
  });

  it("configures the exact existing Thread only after it reaches a terminal state", async () => {
    const f = await setup({ fake: { capabilities: { providers: [
      { providerInstanceId: "codex", displayName: "Codex", driverKind: "codex", constraints: [], canRunChildTask: true, omittedModels: 0,
        models: [{ id: "gpt-test", options: [{ id: "reasoningEffort", values: ["low", "high"] }] }, { id: "gpt-alt", options: [{ id: "reasoningEffort", values: ["low", "high"] }] }] },
      { providerInstanceId: "claudeAgent", displayName: "Claude", driverKind: "claudeAgent", constraints: [], canRunChildTask: true, omittedModels: 0,
        models: [{ id: "claude-test", options: [{ id: "effort", values: ["low", "high"] }] }] },
    ] } } });
    await f.host.service.bind("bot-a", { projectId: "proj-1", modelPolicy: policy({ allowedSelections: [codex, codexAlt, claude] }) });
    const started = await f.host.service.startTask("bot-a", { title: "Model change", instructions: "Finish this short task." }) as { taskId: string };
    const thread = f.fake.threadsIn("proj-1")[0]!;
    f.fake.setStatus(thread.threadId, "completed");
    const switched = await f.host.service.ownerSwitchTask(started.taskId, codexAlt, "same-thread") as Record<string, unknown>;
    expect(switched).toMatchObject({ taskId: started.taskId, strategy: "same-thread", createdThread: false, providerInstanceId: "codex", model: "gpt-alt" });
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
    expect(f.fake.calls.filter((call) => call.tool === "t3_thread_configure")).toEqual([expect.objectContaining({ args: {
      environmentId: f.fake.environmentId, threadId: thread.threadId, modelSelection: codexAlt,
    } })]);
    expect(f.host.service.listOwnerTasks("bot-a").tasks[0]).toMatchObject({ providerInstanceId: "codex", model: "gpt-alt" });
  });

  it("requires a new Thread handoff for a different or unconfirmed provider", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1", modelPolicy: policy() });
    const started = await f.host.service.startTask("bot-a", { title: "Provider change", instructions: "Finish first." }) as { taskId: string };
    const thread = f.fake.threadsIn("proj-1")[0]!;
    f.fake.setStatus(thread.threadId, "completed");
    const error = await reject(f.host.service.ownerSwitchTask(started.taskId, claude, "same-thread"));
    expect(error).toMatchObject({ code: "conflict" });
    expect(error.message).toContain("Use a new-Thread handoff");
    expect(f.fake.calls.filter((call) => call.tool === "t3_thread_configure")).toHaveLength(0);
    expect(f.fake.threadsIn("proj-1")).toHaveLength(1);
  });

  it("refuses a running or unknown task, an unapproved candidate and a Bot switch without owner permission", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1", modelPolicy: policy({ allowBotSwitch: false }) });
    const started = await f.host.service.startTask("bot-a", { title: "Still running", instructions: "Continue." }) as { taskId: string };
    expect((await reject(f.host.service.switchTaskModel("bot-a", started.taskId, claude, "handoff", "bot"))).code).toBe("capability_denied");
    expect((await reject(f.host.service.ownerSwitchTask(started.taskId, { instanceId: "codex", model: "other" }, "same-thread"))).code).toBe("capability_denied");
    expect((await reject(f.host.service.ownerSwitchTask(started.taskId, claude, "same-thread"))).code).toBe("conflict");
    expect(f.fake.calls.filter((call) => call.tool === "t3_thread_configure")).toHaveLength(0);
    expect(f.fake.launches()).toHaveLength(1);
  });

  it("writes a secret-masked JSON and Markdown package, leaves the source Thread intact, and records lineage", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1", purpose: "Test portable handoff", modelPolicy: policy() });
    const started = await f.host.service.startTask("bot-a", { title: "Handoff task", instructions: "Continue safely." }) as { taskId: string };
    const source = f.fake.threadsIn("proj-1")[0]!;
    f.fake.setStatus(source.threadId, "completed");
    f.fake.addMessage(source.threadId, "agent", "Completed. API_KEY=sk-abcdefghijklmnopqrstuv and Bearer eyJabcdefghijk.eyJabcdefghijk");
    f.fake.addActivity(source.threadId, "reasoning", "Never copy this private thought.");
    f.fake.addActivity(source.threadId, "command_execution", "$ tool --token=sk-abcdefghijklmnopqrstuv\nDone.");
    f.fake.addActivity(source.threadId, "file_change", "src/result.json\n+2 -0\nsecret contents must not be copied");
    f.fake.addActivity(source.threadId, "error", "Failed once with API_TOKEN=another-secret");
    const result = await f.host.service.ownerSwitchTask(started.taskId, claude, "handoff") as { taskId: string; handoffId: string; handoffFromTaskId: string };
    expect(f.fake.threadsIn("proj-1")).toHaveLength(2);
    expect(f.fake.threads.get(source.threadId)?.status).toBe("completed");
    expect(f.fake.calls.some((call) => call.tool === "t3_thread_interrupt")).toBe(false);
    expect(f.fake.launches()[1]?.args.modelSelection).toEqual(claude);
    expect(String(f.fake.launches()[1]?.args.message)).toContain("API_KEY=[redacted]");
    expect(String(f.fake.launches()[1]?.args.message)).not.toContain("sk-abcdefghijklmnopqrstuv");

    const saved = f.host.service.readTaskHandoff(result.taskId) as { json: { scope: Record<string, string>; source: Record<string, unknown>; context: { transcript: Array<{ text: string }>; activity: Array<{ type: string; text: string | null }>; executedActions: string[]; errors: string[]; artifacts: string[] } }; markdown: string };
    expect(saved.json).toMatchObject({ handoffId: result.handoffId, scope: { botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1" }, source: { taskId: started.taskId, threadId: source.threadId } });
    expect(saved.json.context.transcript.at(-1)?.text).not.toContain("sk-abcdefghijklmnopqrstuv");
    expect(saved.json.context.activity.map((item) => item.type)).toEqual(["command_execution", "file_change", "error"]);
    expect(saved.json.context.executedActions.join("\n")).toContain("[redacted]");
    expect(saved.json.context.errors).toContain("Failed once with API_TOKEN=[redacted]");
    expect(saved.json.context.artifacts).toEqual(["src/result.json (+2 -0)"]);
    expect(JSON.stringify(saved.json)).not.toContain("Never copy this private thought.");
    expect(JSON.stringify(saved.json)).not.toContain("secret contents must not be copied");
    expect(JSON.stringify(saved.json)).not.toContain("sk-abcdefghijklmnopqrstuv");
    expect(JSON.stringify(saved.json)).not.toContain("another-secret");
    expect(JSON.stringify(saved.json)).not.toContain("Done.");
    expect(f.fake.calls.filter((call) => call.tool === "t3_thread_read").some((call) => call.args.view === "activity" && call.args.threadId === source.threadId)).toBe(true);
    expect(saved.markdown).toContain("Internal reasoning, arbitrary tool I/O and attachments are not included.");
    expect(saved.markdown).not.toContain("eyJabcdefghijk");
    expect(statSync(join(f.directory, "research-t3-handoffs", `${result.handoffId}.json`)).mode & 0o077).toBe(0);
    expect(f.host.service.listOwnerTasks("bot-a").tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: started.taskId, handoffToTaskIds: [result.taskId] }),
      expect.objectContaining({ taskId: result.taskId, handoffFromTaskId: started.taskId, handoffId: result.handoffId }),
    ]));
    const persisted = JSON.parse(readFileSync(join(f.directory, "research-t3-tasks.json"), "utf8")) as { tasks: Array<Record<string, unknown>> };
    expect(persisted.tasks).toHaveLength(2);
  });

  it("does not create a handoff across a disabled binding or a competing active task", async () => {
    const f = await setup();
    await f.host.service.bind("bot-a", { projectId: "proj-1", modelPolicy: policy() });
    const started = await f.host.service.startTask("bot-a", { title: "Source", instructions: "Finish." }) as { taskId: string };
    const thread = f.fake.threadsIn("proj-1")[0]!;
    f.fake.setStatus(thread.threadId, "completed");
    await f.host.service.getTaskStatus("bot-a", started.taskId);
    await f.host.service.startTask("bot-a", { title: "Competing task", instructions: "Continue." });
    expect((await reject(f.host.service.ownerSwitchTask(started.taskId, claude, "handoff"))).code).toBe("conflict");
    expect(f.fake.threadsIn("proj-1")).toHaveLength(2);
    f.fake.setStatus(f.fake.threadsIn("proj-1")[1]!.threadId, "completed");
    f.host.service.unbind("bot-a");
    expect((await reject(f.host.service.ownerSwitchTask(started.taskId, claude, "handoff"))).code).toBe("binding_disabled");
    expect(readdirSync(join(f.directory, "research-t3-handoffs"))).toEqual([]);
  });
});
