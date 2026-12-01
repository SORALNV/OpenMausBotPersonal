// @vitest-environment happy-dom
// A Personal build keeps one visible conversation per bot: the row offers no thread tree, chevron,
// Simple-mode peek or new-thread control however many folders it holds, and still opens the bot's
// main conversation. With the flag off the row is exactly the upstream one.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, Task } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true }));

// What the one-time cleanup left: the record that this browser was on Advanced, no mode key, no threads choice.
const stored = new Map<string, string>([["omb-new-look", "seen"], ["omb-skin", "midnight"]]);
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)),
  removeItem: (key: string) => void stored.delete(key) });
const { settleInterfaceMode } = await import("@/lib/new-look");
settleInterfaceMode();
const { setAdvancedMode } = await import("@/lib/interface-mode");
const { Sidebar } = await import("./Sidebar");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale, t } = await import("@/lib/i18n");

const thread = (threadId: string, title: string, projectId?: string): Task =>
  ({ threadId, title, createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask", projectId });
const atlas: Bot = {
  id: "atlas", threadId: "shelf", mainThreadId: "manager", name: "Atlas", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "m" },
  projects: [{ id: "taxes", name: "Taxes" }],
  tasks: [thread("manager", "Manager chat"), thread("shelf", "Shelf chat"), thread("filed", "Filed chat", "taxes")],
};
const state: AppState = {
  ...initialState, connected: true, selectedId: "atlas", activeView: "chat", bots: [atlas],
  instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
};
const actions: unknown[] = [];
let root: Root;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw() {
  const value = { state, dispatch: vi.fn((action: unknown) => actions.push(action)), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(Sidebar, { open: true, onClose: () => {} }) })));
  await settle();
}
// Simple mode's hover list carries the same name as the tree's disclosure, so the tree's is the one that is not the list's.
const expand = () => document.querySelector<HTMLButtonElement>(`button[aria-label="${t("task.expandNamed", { name: "Atlas" })}"]:not([data-bot-threads-peek])`);
const row = () => document.querySelector<HTMLElement>(`[data-sidebar-bot-row="atlas"]`);
const newThread = () => document.querySelector(`button[aria-label="${t("task.newShort")}"]`);
const newFolder = () => document.querySelector(`button[aria-label="${t("folder.newNamed", { name: "Atlas" })}"]`);
const threadList = () => document.querySelector(`[aria-label="${t("task.namedList", { name: "Atlas" })}"]`);
const folderRow = () => document.querySelector(`[data-sidebar-folder-row="taxes"]`);
const peek = () => document.querySelector(`[data-bot-threads-peek="atlas"], [data-bot-new-thread="atlas"]`);
const perBotThreadSurfaces = () => {
  for (const probe of [expand, newThread, newFolder, threadList, folderRow, peek]) expect(probe(), probe.name).toBeNull();
  expect(document.querySelectorAll("[data-sidebar-thread-row]").length).toBe(0);
};

beforeAll(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  setLocale("en");
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});
afterEach(() => {
  actions.length = 0;
  vi.unstubAllEnvs();
  flushSync(() => setAdvancedMode(true));
});

describe("a Personal build's bot row", () => {
  it("offers no per-bot thread surface in Advanced mode, folders included", async () => {
    vi.stubEnv("VITE_OMB_PERSONAL", "1");
    await draw();
    expect(row()).not.toBeNull();
    perBotThreadSurfaces();
  });

  it("offers none in Simple mode either, where the peek list would stand in for the tree", async () => {
    vi.stubEnv("VITE_OMB_PERSONAL", "1");
    flushSync(() => setAdvancedMode(false));
    await draw();
    expect(row()).not.toBeNull();
    perBotThreadSurfaces();
  });

  it("opens the bot's main conversation from its row", async () => {
    vi.stubEnv("VITE_OMB_PERSONAL", "1");
    flushSync(() => setAdvancedMode(false));
    await draw();
    const before = actions.length;
    flushSync(() => row()!.click());
    expect(actions.slice(before)).toEqual([{ type: "switchTask", botId: "atlas", threadId: "manager" }]);
  });

  it("keeps the upstream row and thread tree when the flag is off", async () => {
    vi.stubEnv("VITE_OMB_PERSONAL", "0");
    await draw();
    expect(expand()).not.toBeNull();
    expect(newThread()).not.toBeNull();
    expect(newFolder()).not.toBeNull();
    expect(peek()).toBeNull();
    flushSync(() => expand()!.click());
    await settle();
    expect(threadList()).not.toBeNull();
    expect(folderRow()).not.toBeNull();
    expect(document.querySelector('[data-sidebar-thread-row="manager"]')).not.toBeNull();
    expect(document.querySelector('[data-sidebar-thread-row="filed"]')).not.toBeNull();
  });
});
