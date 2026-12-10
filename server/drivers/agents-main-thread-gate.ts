// A Personal build's main thread: the conversation the person talks to, remembers in and orchestrates from. Heavy work
// belongs to its sub-threads, which keep the whole catalog, so this is what the main thread never lists and never runs.
// Security invariant: the catalog hides these names and callTool refuses them, so a use_tool call cannot reach one either.
import { HOSTING_TOOL_NAMES } from "./agents-hosting-tools.ts";
import { IMAGE_TOOL_NAMES } from "./agents-image-tools.ts";
import { PAGE_TOOL_NAMES } from "./agents-pages-tools.ts";
import { RESEARCH_TOOL_NAMES } from "./agents-research-tools.ts";
import { SHARE_TOOL_NAMES } from "./agents-share-tool.ts";
import { VIDEO_TOOL_NAMES } from "./agents-video-tools.ts";
import { WORKFLOW_TOOL_NAMES } from "./agents-workflow-tool.ts";

/** The switch agentsServerEnv sets for a Personal build's main thread; every other conversation leaves it unset. */
export const MAIN_THREAD_ENV = "OMB_MAIN_THREAD";

/** Research, a shell or VM, a computer, authoring tools: everything a main thread hands to a sub-thread. */
export const MAIN_THREAD_GATED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...RESEARCH_TOOL_NAMES,
  "vm_exec", "select_computer", "shared_computer", "list_shared_computers", "ask_for_computer", "reset_cloud_computer",
  "native_connect",
  ...WORKFLOW_TOOL_NAMES, "skill_manage", "show_html",
  ...PAGE_TOOL_NAMES, ...HOSTING_TOOL_NAMES, ...SHARE_TOOL_NAMES, ...IMAGE_TOOL_NAMES, ...VIDEO_TOOL_NAMES,
]);

export function isMainThreadGatedTool(name: string): boolean {
  return MAIN_THREAD_GATED_TOOL_NAMES.has(name);
}

export function mainThreadToolRefusal(name: string): string {
  return `"${name}" is not available on this bot's main thread: this conversation talks, remembers, reads and orchestrates, and has no browser, web, X or research search, shell, VM, computer or page and app authoring tools. Hand the work to a sub-thread instead: call sub_threads with action "create", the complete first message, and report_back true, then say in one line what it is working on. The sub-thread has every tool, and its result comes back here.`;
}

/** Appended to sub_threads' description on a main thread only, so every other catalog keeps its words. */
export const MAIN_THREAD_SUB_THREADS_NOTE =
  " On a Personal build's main thread this is the way to the heavy tools: research, browsing, a computer or VM, a shell, pages and apps, images and video, and skill and workflow writing all live in the sub-threads, not in this conversation.";

export const MAIN_THREAD_GATE_PROMPT =
  " This is the bot's main thread: the person's own conversation, kept light for talking, memory, reading what they share and orchestrating. Research and web or X search, browsing, a computer or VM, running commands, and writing pages, apps, images, videos, skills or workflows are not in your tool list here. When a request needs any of it, hand the whole job to one sub-thread with sub_threads (action \"create\", the complete first message, report_back true) and tell the person in one line what it is doing; the sub-thread has every tool and its result comes back here. Do yourself whatever needs none of it: answering, remembering, reading, showing what you found, and coordinating other bots.";

/** A bot's main thread in a Personal build: never a room's thread, a sub-thread, a routine's run, or a bot-opened one. */
export function isPersonalMainThread(facts: {
  personalBuild: boolean;
  room: boolean;
  threadId: string;
  mainThreadId: string | undefined;
  subThread?: boolean;
  routineRunId?: string;
}): boolean {
  return facts.personalBuild && !facts.room && facts.mainThreadId === facts.threadId
    && facts.subThread !== true && !facts.routineRunId;
}
