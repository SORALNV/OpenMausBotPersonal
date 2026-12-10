// A Personal build's main thread: its catalog leaves the heavy tools to its sub-threads, its sub_threads says so, and a
// call is refused past the bridge too. Every other conversation's catalog is untouched.
import { describe, expect, it } from "vitest";
import { agentsServerEnv, type AgentsConversation, type AgentsTurn } from "../agents-turn.ts";
import { TOOL_BRIDGE_ENV } from "./agents-bridge.ts";
import { callTool, toolCallContextFromEnv, type ToolCallContext } from "./agents-call.ts";
import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import { agentsMcp, agentsToolList } from "./agents-mcp.ts";
import {
  isMainThreadGatedTool, isPersonalMainThread, MAIN_THREAD_ENV, MAIN_THREAD_GATED_TOOL_NAMES,
  mainThreadToolRefusal, MAIN_THREAD_SUB_THREADS_NOTE,
} from "./agents-main-thread-gate.ts";

/** Every switch that puts a gated tool in a catalog, in the two profiles that cannot hold both (a Cloud home drops vm_exec
 * and is the only place ask_for_computer is mounted). */
const SURFACES: Array<Record<string, string>> = [
  {
    OMB_BOT_ID: "bot-main", OMB_CHIEF_OF_STAFF: "1", OMB_SKILL_AUTHORING_ENABLED: "1", OMB_SHARED_COMPUTERS_ENABLED: "1",
    OMB_COMPUTER_SELECTION: "1", OMB_MEMORY_ENABLED: "1", OMB_X_RESEARCH: "1", OMB_RESEARCH: "1", OMB_IMAGE_GENERATION: "1",
    OMB_VIDEO_GENERATION: "1", OMB_APP_HOSTING: "1", OMB_MEETINGS: "1", OMB_NATIVE_CONNECT: "1",
  },
  {
    OMB_BOT_ID: "bot-main", OMB_SKILL_AUTHORING_ENABLED: "1", OMB_SHARED_COMPUTERS_ENABLED: "1", OMB_CLOUD_HOME: "1",
    OMB_MEMORY_ENABLED: "1", OMB_VOICE_NOTES: "1", OMB_SPEECH: "1",
  },
];

const names = (env: Record<string, string>) => availableTools(catalogProfileFromEnv(env)).map((tool) => tool.name);

function context(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    botId: "bot-main",
    threadId: "thread-main",
    externalRuntime: false,
    sharedComputers: false,
    mainThread: true,
    client: {
      api: async () => ({}),
      apiResponse: async () => ({ ok: true, status: 200, body: {} }),
    },
    ...overrides,
  };
}

const calling = async (name: string, args: Record<string, unknown> = {}) => {
  const asked: string[] = [];
  const result = await callTool(name, args, context({
    client: {
      api: async (path) => { asked.push(path); return {}; },
      apiResponse: async (path) => { asked.push(path); return { ok: true, status: 200, body: {} }; },
    },
  }));
  return { result, asked };
};

describe("a Personal build's main thread", () => {
  it("is a flag only the harness sets, and only on a Personal build's main thread", () => {
    expect(catalogProfileFromEnv({ [MAIN_THREAD_ENV]: "1" }).mainThread).toBe(true);
    expect(catalogProfileFromEnv({}).mainThread).toBeUndefined();
    expect(catalogProfileFromEnv({ [MAIN_THREAD_ENV]: "0" }).mainThread).toBeUndefined();
    expect(toolCallContextFromEnv({ [MAIN_THREAD_ENV]: "1" }).mainThread).toBe(true);
    expect(toolCallContextFromEnv({}).mainThread).toBe(false);
  });

  it("is the bot's own thread, and never a room's, a sub-thread's or a routine's", () => {
    const main = { personalBuild: true, room: false, threadId: "t1", mainThreadId: "t1" };
    expect(isPersonalMainThread(main)).toBe(true);
    expect(isPersonalMainThread({ ...main, personalBuild: false })).toBe(false);
    expect(isPersonalMainThread({ ...main, room: true })).toBe(false);
    expect(isPersonalMainThread({ ...main, mainThreadId: "t2" })).toBe(false);
    expect(isPersonalMainThread({ ...main, mainThreadId: undefined })).toBe(false);
    expect(isPersonalMainThread({ ...main, subThread: true })).toBe(false);
    expect(isPersonalMainThread({ ...main, subThread: false })).toBe(true);
    expect(isPersonalMainThread({ ...main, routineRunId: "run-1" })).toBe(false);
  });

  it("every gated name is one this catalog really lists somewhere, so a rename cannot leave a gate on nothing", () => {
    const listed = new Set(SURFACES.flatMap(names));
    expect([...MAIN_THREAD_GATED_TOOL_NAMES].filter((name) => !listed.has(name))).toEqual([]);
    expect(MAIN_THREAD_GATED_TOOL_NAMES.size).toBeGreaterThan(15);
  });

  it("lists every other tool, and only sub_threads says where the heavy ones went", () => {
    for (const surface of SURFACES) {
      const all = names(surface), main = names({ ...surface, [MAIN_THREAD_ENV]: "1" });
      expect(main).toEqual(all.filter((name) => !isMainThreadGatedTool(name)));
      expect(main.length).toBeLessThan(all.length);
      expect(main).toEqual(expect.arrayContaining([
        "sub_threads", "coordinate_bots", "memory_update", "session_search", "tool_result_read", "attach_file",
        "show_widget", "show_draft", "skills_list", "list_threads", "wait_until", "request_credential",
      ]));
      for (const name of MAIN_THREAD_GATED_TOOL_NAMES) if (all.includes(name)) expect(main).not.toContain(name);
    }
    const subThreads = availableTools(catalogProfileFromEnv({ ...SURFACES[0]!, [MAIN_THREAD_ENV]: "1" }))
      .find((tool) => tool.name === "sub_threads")!;
    expect(subThreads.description.endsWith(MAIN_THREAD_SUB_THREADS_NOTE)).toBe(true);
  });

  it("leaves a catalog that is not a main thread exactly as it was", () => {
    for (const surface of SURFACES) {
      const profile = catalogProfileFromEnv(surface);
      expect(availableTools({ ...profile, mainThread: false })).toEqual(availableTools(profile));
      expect(availableTools({ ...profile, mainThread: true })).not.toEqual(availableTools(profile));
    }
    const other = availableTools(catalogProfileFromEnv(SURFACES[0]!)).find((tool) => tool.name === "sub_threads")!;
    expect(other.description).not.toContain(MAIN_THREAD_SUB_THREADS_NOTE);
  });

  it("refuses a gated tool at dispatch, before anything runs, an alias of one included", async () => {
    for (const name of ["vm_exec", "select_computer", "x_search", "research_search", "run_workflow", "workflow_edit",
      "skill_manage", "show_html", "publish_page", "share", "generate_image", "generate_video", "publish_app", "native_connect"]) {
      const { result, asked } = await calling(name);
      expect(result, name).toEqual({ text: mainThreadToolRefusal(name), isError: true });
      expect(result.text, name).toContain("sub_threads");
      expect(asked, name).toEqual([]);
    }
    // update_html and x_post are member names of gated tools, so a call by one is a call to the tool.
    for (const [alias, tool] of [["update_html", "show_html"], ["x_post", "x_search"], ["x_profile", "x_search"]]) {
      const call = await callTool(alias, {}, context());
      expect(call, alias).toEqual({ text: mainThreadToolRefusal(tool), isError: true });
    }
  });

  it("still runs the tools it keeps", async () => {
    const listed = await calling("list_threads");
    expect(listed.asked).toEqual([expect.stringContaining("/api/internal/threads")]);
    expect(listed.result.isError).toBeFalsy();
    const voice = await callTool("send_voice_note", {}, context());
    expect(voice.isError).toBe(true);
    expect(voice.text).not.toContain("main thread");
  });

  it("cannot be reached through use_tool either", async () => {
    const env = { ...SURFACES[0]!, [MAIN_THREAD_ENV]: "1", [TOOL_BRIDGE_ENV]: "1", OMB_HARNESS_URL: "http://127.0.0.1:9" };
    const mcp = agentsMcp(env);
    const answer = (msg: Record<string, unknown>) => mcp({ jsonrpc: "2.0", id: 1, ...msg } as never) as Promise<{ result: { content: Array<{ text: string }> } }>;
    const listed = JSON.stringify(await answer({ method: "tools/list" }));
    for (const name of MAIN_THREAD_GATED_TOOL_NAMES) expect(listed, name).not.toContain(`"name":"${name}"`);
    expect(agentsToolList(env).available.map((tool) => tool.name).filter((name) => isMainThreadGatedTool(name))).toEqual([]);
    const found = async (query: string) => JSON.parse((await answer({ method: "tools/call", params: { name: "find_tool", arguments: { query } } })).result.content[0]!.text) as { matches: Array<{ name: string; description: string }> };
    // sub_threads went behind the bridge with the rest, and its note rides the description find_tool returns.
    const subThreads = await found("sub_threads");
    expect(subThreads.matches.map((match) => match.name)).toContain("sub_threads");
    expect(subThreads.matches.map((match) => match.description).join("")).toContain(MAIN_THREAD_SUB_THREADS_NOTE);
    expect((await found("vm_exec run a shell command")).matches.filter((match) => isMainThreadGatedTool(match.name))).toEqual([]);
    const used = await answer({ method: "tools/call", params: { name: "use_tool", arguments: { name: "vm_exec", arguments: { command: "ls" } } } });
    expect(used.result.content[0]!.text).toBe(mainThreadToolRefusal("vm_exec"));
  });

  it("tells the turn's server it is a main thread, and that no computer is to be picked", () => {
    const host: AgentsConversation["host"] = {
      skillAuthoring: true, sharedComputers: true, cloudHome: false, team: false, voiceNotes: true, x: true, research: true,
      imageGeneration: true, localVm: true,
    };
    const turn: AgentsTurn = { generation: "person", depth: 0, skillAuthoring: true };
    const chat: AgentsConversation = { threadId: "thread-main", bot: { id: "bot-main" }, room: false, teamComputer: false, host };
    const bearer = () => "bearer";
    const plain = agentsServerEnv(chat, turn, bearer, "http://127.0.0.1:9");
    expect(plain[MAIN_THREAD_ENV]).toBe("0");
    expect(plain.OMB_COMPUTER_SELECTION).toBe("1");
    const main = agentsServerEnv({ ...chat, mainThread: true }, turn, bearer, "http://127.0.0.1:9");
    expect(main[MAIN_THREAD_ENV]).toBe("1");
    expect(main.OMB_COMPUTER_SELECTION).toBe("0");
    expect(main.OMB_X_RESEARCH).toBe("1");
  });
});
