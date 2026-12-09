// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { restoreComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return { ...actual, useStore: () => ({ state: { ...actual.initialState, bots: [bot], instances: [{ instanceId: "fake", driverKind: "fake", enabled: true, snapshot: { state: "available" }, modelSelection: { instanceId: "fake", model: "fake" }, models: { default: "fake", options: [{ id: "fake", label: "Fixture" }] }, capabilities: { queueing: true } }] }, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
// Advanced draws the plain steer label the person reads on the send button.
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: () => {} }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
import { Composer } from "./Composer";
const bot: Bot = { id: "delivery-bot", threadId: "delivery-thread", name: "Fixture", title: "", description: "", color: "blue", notifications: false, unread: false, busy: true, messages: [], modelSelection: { instanceId: "fake", model: "fake" } };
afterEach(() => { vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
it("sends separate intents with Enter and Cmd+Enter, keeps Shift+Enter and IME, and exposes both buttons", () => {
  vi.stubEnv("VITE_OMB_PERSONAL", "1");
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  const draftId = `bot:${bot.id}:${bot.threadId}`;
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    flushSync(() => root.render(createElement(Composer, { bot })));
    const fill = () => flushSync(() => restoreComposerDraft(draftId, { text: "架空の本文", attachments: [] }));
    const press = (init: KeyboardEventInit) => { const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }); flushSync(() => host.querySelector("textarea")!.dispatchEvent(event)); return event; };
    fill(); console.log('LABELS>>>', [...host.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')));
    expect(host.querySelector(`[aria-label="${t("composer.send.steer")}"]`)).not.toBeNull();
    expect(press({ shiftKey: true }).defaultPrevented).toBe(true);
    expect(host.querySelector("textarea")!.value).toContain("\n");
    fill();
    expect(press({ isComposing: true }).defaultPrevented).toBe(false);
    expect(fixture.dispatch).not.toHaveBeenCalled();
    press({}); expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "send", followUp: "queue", text: "架空の本文" }));
    fill(); press({ metaKey: true }); expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "send", followUp: "steer" }));
    fill(); flushSync(() => host.querySelector<HTMLButtonElement>(`[aria-label="${t("composer.send.steer")}"]`)!.click());
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ followUp: "steer" }));
  } finally { flushSync(() => root.unmount()); host.remove(); restoreComposerDraft(draftId, { text: "", attachments: [] }); }
});

it("uses native session steer capability rather than the bot model's queue capability", () => {
  vi.stubEnv("VITE_OMB_PERSONAL", "1");
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
  const originalSelection=bot.modelSelection,originalTasks=bot.tasks;
  try {
    bot.modelSelection={instanceId:"non-queue-native-mediator",model:"fixture"};
    bot.tasks=[{threadId:bot.threadId,title:"Pi",createdAt:1,nativeOmpStatus:{state:"human-working",canSteer:true}}];
    flushSync(()=>root.render(createElement(Composer,{bot})));
    flushSync(()=>restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`,{text:"追加入力",attachments:[]}));
    expect(host.querySelector(`[aria-label="${t("composer.send.steer")}"]`)).not.toBeNull();
    bot.modelSelection=originalSelection;
    bot.tasks=[{...bot.tasks![0]!,nativeOmpStatus:{state:"reconnecting",canSteer:false}}];
    flushSync(()=>root.render(createElement(Composer,{bot:{...bot}})));
    expect(host.querySelector(`[aria-label="${t("composer.send.steer")}"]`)).toBeNull();
    const event=new KeyboardEvent("keydown",{key:"Enter",metaKey:true,bubbles:true,cancelable:true});
    flushSync(()=>host.querySelector("textarea")!.dispatchEvent(event));
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({type:"send",followUp:"steer"}));
  } finally {bot.modelSelection=originalSelection;bot.tasks=originalTasks;flushSync(()=>root.unmount());host.remove();restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`,{text:"",attachments:[]});}
});

it("allows additional input during an approval without turning that text into permission", () => {
  vi.stubEnv("VITE_OMB_PERSONAL", "1");
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const original = bot.messages;
  try {
    bot.messages = [{ id: "approval", at: 1, role: "bot", kind: "options", card: { requestId: "req", requestType: "permission", title: "Synthetic permission", subtitle: "Fixture command", options: ["Allow", "Deny"], tool: "bash" } }];
    flushSync(() => root.render(createElement(Composer, { bot })));
    expect(host.querySelector("textarea")!.disabled).toBe(false);
    flushSync(() => restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "追加の相談", attachments: [] }));
    flushSync(() => host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true })));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "send", text: "追加の相談", followUp: "queue" }));
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "answer" }));
  } finally { bot.messages = original; flushSync(() => root.unmount()); host.remove(); restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "", attachments: [] }); }
});
