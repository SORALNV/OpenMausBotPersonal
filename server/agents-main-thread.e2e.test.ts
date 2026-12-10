// A Personal build's main thread on a real turn, in an isolated fixture: the turn is launched as one, it mounts no browser
// or computer, its prompt says where the heavy tools are, and the agents server the engine was handed neither lists them nor
// runs one asked for by name. A room's turn in the same fixture is untouched, so the gate belongs to the main thread alone.
//
// The fake engine dumps what it was launched with and then holds the turn open, so the turn's capability is still good while
// this test starts the dumped agents server itself and talks to it the way the engine would. Nothing here touches a person's
// OpenMausBot: the server, its data and its home are the fixture's.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { MAIN_THREAD_GATED_TOOL_NAMES, MAIN_THREAD_ENV, MAIN_THREAD_GATE_PROMPT, MAIN_THREAD_SUB_THREADS_NOTE, mainThreadToolRefusal } from "./drivers/agents-main-thread-gate.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { childEnv } from "./testing/omb-env.ts";

type McpServer = { command: string; args: string[]; env: Record<string, string> };
type Launched = { pid: number; systemPrompt: string; mcpConfig: { mcpServers: Record<string, McpServer> } };
type Answer = { id: number; result?: { tools?: Array<{ name: string; description: string }>; content?: Array<{ text: string }>; isError?: boolean }; error?: { code: number; message: string } };
type Ask = (method: string, params?: unknown) => Promise<Answer>;

async function withFixture(run: (helpers: {
  api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
  control(args: string[]): Promise<any>;
  /** What the fake engine was launched with for the turn just sent. */
  launched(): Promise<Launched>;
}) => Promise<void>) {
  const fixture = await launchVerificationServer({ ...process.env, OMB_PERSONAL_BUILD: "1", FAKE_CLAUDE_MODE: "hang" });
  try {
    await run({
      api: async (method, path, body) => {
        const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: response.status, body: await response.json() };
      },
      control: (args) => runControlOmb([...args, "--url", fixture.info.url]),
      launched: async () => {
        await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 30_000 }).toBe(true);
        const value = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as Launched;
        rmSync(fixture.fixtureDumpPath, { force: true });
        return value;
      },
    });
  } finally { await fixture.close(); }
}

/** One MCP server exactly as the engine was told to start it, one request at a time. */
async function withServer(server: McpServer, run: (ask: Ask) => Promise<void>): Promise<void> {
  const child = spawn(server.command, server.args, { env: childEnv(server.env), stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map<number, { resolve(answer: Answer): void; reject(error: Error): void }>();
  let buffer = "";
  let nextId = 1;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const answer = JSON.parse(buffer.slice(0, newline)) as Answer;
      buffer = buffer.slice(newline + 1);
      waiting.get(answer.id)?.resolve(answer);
      waiting.delete(answer.id);
    }
  });
  const stopped = (why: string) => { for (const entry of waiting.values()) entry.reject(new Error(why)); waiting.clear(); };
  child.on("error", (error) => stopped(String(error)));
  child.on("exit", (code) => stopped(`the agents server exited (${code}) before answering`));
  try {
    await run((method, params) => new Promise<Answer>((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`);
    }));
  } finally {
    await waitForExit(child, { signal: "SIGTERM" });
  }
}

const namesOf = (answer: Answer) => answer.result!.tools!.map((tool) => tool.name);
const textOf = (answer: Answer) => answer.result!.content![0]!.text;
const messageOf = (answer: Answer) => answer.error?.message ?? textOf(answer);
const call = (ask: Ask, name: string, args: unknown) => ask("tools/call", { name, arguments: args });

it("keeps the bot's main thread light and refuses a heavy tool by name, in a Personal build", async () => {
  await withFixture(async ({ control, launched }) => {
    const { bot } = await control(["new-bot", "--name", "Main thread fixture"]);
    await control(["send", "--bot", bot.id, "--text", "Stay active."]);
    const turn = await launched();
    const agents = turn.mcpConfig.mcpServers.agents!;
    expect(agents.env[MAIN_THREAD_ENV]).toBe("1");
    expect(agents.env.OMB_COMPUTER_SELECTION).toBe("0");
    // No browser and no computer are mounted on it, whatever the profile would have given any other conversation.
    expect(Object.keys(turn.mcpConfig.mcpServers)).not.toContain("browser");
    expect(Object.keys(turn.mcpConfig.mcpServers)).not.toContain("computer");
    expect(turn.systemPrompt).toContain(MAIN_THREAD_GATE_PROMPT.trim());

    await withServer(agents, async (ask) => {
      const listed = namesOf(await ask("tools/list"));
      expect(listed.filter((name) => MAIN_THREAD_GATED_TOOL_NAMES.has(name))).toEqual([]);
      for (const name of ["sub_threads", "coordinate_bots", "memory_update", "session_search", "skills_list"]) expect(listed).toContain(name);
      const subThreads = (await ask("tools/list")).result!.tools!.find((tool) => tool.name === "sub_threads")!;
      expect(subThreads.description).toContain(MAIN_THREAD_SUB_THREADS_NOTE.trim());
      // A call by name is refused in words the model can act on, and nothing ran.
      for (const name of ["vm_exec", "x_search", "show_html", "skill_manage"]) {
        expect(messageOf(await call(ask, name, name === "vm_exec" ? { command: "ls" } : {})), name).toBe(mainThreadToolRefusal(name));
      }
      // The tools it keeps answer through the harness as before.
      expect(textOf(await call(ask, "list_threads", {}))).toMatch(/^Threads, newest first:/);
    });
    await control(["interrupt", "--bot", bot.id]);
    await control(["wait", "--bot", bot.id, "--timeout", "30"]);
  });
}, hostTimeout(90_000));

it("leaves a room's turn in the same Personal build on the whole catalog", async () => {
  await withFixture(async ({ control, launched }) => {
    const { bot } = await control(["new-bot", "--name", "Room fixture"]);
    const { channel } = await control(["new-channel", "--name", "Main thread room", "--members", bot.id]);
    await control(["send-channel", "--channel", channel.id, "--text", "Stay active."]);
    const agents = (await launched()).mcpConfig.mcpServers.agents!;
    expect(agents.env[MAIN_THREAD_ENV]).toBe("0");
    await withServer(agents, async (ask) => {
      const listed = namesOf(await ask("tools/list"));
      expect(listed.filter((name) => MAIN_THREAD_GATED_TOOL_NAMES.has(name)).length).toBeGreaterThan(0);
      for (const name of ["show_html", "publish_page"]) expect(listed).toContain(name);
      expect(textOf(await call(ask, "show_html", {}))).not.toContain("main thread");
    });
    await control(["interrupt", "--channel", channel.id]);
    await control(["wait", "--channel", channel.id, "--timeout", "30"]);
  });
}, hostTimeout(90_000));
