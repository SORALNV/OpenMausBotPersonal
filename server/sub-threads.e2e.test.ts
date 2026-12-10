// A bot's hidden working threads, end to end on a real server with the scripted engine: sub_threads opens up to three,
// each with its own model from list_models, the person's conversation lists never show them, and deleting one frees its
// slot. A sub-thread's own turn is itself a fixture turn of the same bot, so the plan is a script keyed by each turn's
// own text — the main turns run the tool steps, and every "Thread you opened yourself" turn runs a no-op reply.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

type Entry = { step?: { tool: string }; response: any };
type Turn = { botId: string; threadId: string; model?: string; planKey?: string; evidence: Entry[] };

it("gives a bot four hidden sub-threads of its own and never shows them to the person", async () => {
  // The sub-thread policy's own workers: luna is what a create falls to with no Mistral or Mistral Vibe engine in the
  // house, and sol is what a create may name outright. Neither is in codex's catalog until the fixture is told to offer it.
  const fixture = await launchVerificationServer({ FAKE_CODEX_LUNA: "1", FAKE_CODEX_SOL: "1" }, undefined, undefined, undefined, undefined, { scripted: true }, ["codex"]);
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const turns = () => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Turn)
    : [];
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBe(status);
    return value;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  let scout: { id: string; activeTaskId: string };
  let plan: { script: unknown[] };
  /** One turn of the bot in its main conversation; the script entry is spent when its turn ends. */
  const turn = async (match: string, steps: unknown[]): Promise<Entry[]> => {
    // The turn this call scripted, not whichever line came last: the fixture records an unmatched turn (a retry the app
    // sends behind a failed one, say) as a line of its own with no evidence, so counting lines can read that line as the
    // answer. A scripted turn never records one when it fails, so waiting for it here fails the test rather than hiding it.
    const mine = () => turns().filter((line) => line.threadId === scout.activeTaskId && line.planKey === match);
    plan.script.push({ key: match, match: [match], steps, reply: "Done." });
    writeFileSync(planPath, JSON.stringify({ [scout.id]: plan }));
    await cli("send", "--bot", scout.id, "--task", scout.activeTaskId, "--text", match);
    await expect.poll(() => mine().length, { timeout: 20_000 }).toBe(1);
    await cli("wait", "--bot", scout.id, "--task", scout.activeTaskId, "--timeout", "30");
    return mine()[0].evidence;
  };
  const said = (entries: Entry[], tool: string, at = 0) => entries.filter((entry) => entry.step?.tool === tool).at(at)!.response.result.content[0].text as string;
  const personTasks = async (botId: string) => ((await api("GET", "/api/bots")).bots.find((bot: any) => bot.id === botId) as any).tasks;
  try {
    scout = (await cli("new-bot", "--name", "Scout", "--section", "Operations")).bot;
    plan = { script: [{ key: "sub-thread-own", match: ["Thread you opened yourself"], repeat: true, steps: [], reply: "Sub-thread finished." }] };
    const models = await turn("Which engines can I run?", [{ tool: "list_models", arguments: {} }]);
    const listed = JSON.parse(said(models, "list_models")) as { engines: Array<{ instanceId: string; models: Array<string | { id: string }> }> };
    const codex = listed.engines.find((engine) => engine.instanceId === "codex");
    expect(codex).toBeTruthy();

    const opened = await turn("Open four hidden working threads, one on the strong worker.", [
      { tool: "sub_threads", arguments: { action: "create", title: "Draft A", message: "Draft the intro." } },
      { tool: "sub_threads", arguments: { action: "create", title: "Draft B", message: "Draft the outro.", model_selection: { instanceId: "codex", model: "gpt-6.2-sol" } } },
      { tool: "sub_threads", arguments: { action: "create", title: "Draft C", message: "Draft the middle." } },
      { tool: "sub_threads", arguments: { action: "create", title: "Draft D", message: "Draft the end." } },
      { tool: "sub_threads", arguments: { action: "create", title: "Draft E", message: "One too many." }, expectError: true },
      { tool: "sub_threads", arguments: { action: "create", title: "No engine", message: "Bad model.", model_selection: { instanceId: "nope", model: "x" } }, expectError: true },
      { tool: "sub_threads", arguments: { action: "create", title: "Wrong model", message: "Not a worker.", model_selection: { instanceId: "codex", model: "gpt-fake-default" } }, expectError: true },
      { tool: "sub_threads", arguments: { action: "list" } },
    ]);
    expect(said(opened, "sub_threads", 0)).toContain("Opened sub-thread #Draft A on yourself");
    expect(said(opened, "sub_threads", 1)).toContain("Opened sub-thread #Draft B on yourself");
    expect(said(opened, "sub_threads", 2)).toContain("Opened sub-thread #Draft C on yourself");
    expect(said(opened, "sub_threads", 3)).toContain("Opened sub-thread #Draft D on yourself");
    expect(said(opened, "sub_threads", 4)).toContain("the limit");
    expect(said(opened, "sub_threads", 5)).toContain('model instance "nope" is unavailable');
    expect(said(opened, "sub_threads", 6)).toContain("runs only on its own workers");
    const list = JSON.parse(said(opened, "sub_threads", 7)) as { threads: Array<{ threadId: string; title: string; model: string }> };
    expect(list.threads.map((thread) => thread.title).sort()).toEqual(["[sub] Draft A", "[sub] Draft B", "[sub] Draft C", "[sub] Draft D"]);
    expect(list.threads.find((thread) => thread.title === "[sub] Draft B")!.model).toMatch(/GPT-6\.2 Sol/i);
    const draftA = list.threads.find((thread) => thread.title === "[sub] Draft A")!.threadId;

    // The person's conversation list keeps exactly the main chat: sub-threads are background work, marked as the bot's own.
    const tasks = await personTasks(scout.id);
    expect(tasks.filter((task: any) => !task.background && task.archivedAt === undefined)).toHaveLength(1);
    expect(tasks.filter((task: any) => task.subThread === true).map((task: any) => task.title).sort()).toEqual(["[sub] Draft A", "[sub] Draft B", "[sub] Draft C", "[sub] Draft D"]);

    await expect.poll(async () => (await personTasks(scout.id)).filter((task: any) => task.subThread === true).every((task: any) => !task.busy)
      , { timeout: 20_000 }).toBe(true);
    const cleaned = await turn("Draft A is done; delete it.", [
      { tool: "sub_threads", arguments: { action: "delete", thread_id: draftA } },
      { tool: "sub_threads", arguments: { action: "list" } },
    ]);
    expect(said(cleaned, "sub_threads", 0)).toContain("Deleted sub-thread #Draft A");
    expect((JSON.parse(said(cleaned, "sub_threads", 1)) as { threads: unknown[] }).threads).toHaveLength(3);
    expect((await personTasks(scout.id)).filter((task: any) => task.subThread === true)).toHaveLength(3);
  } finally {
    await fixture.close();
  }
}, 60_000);
