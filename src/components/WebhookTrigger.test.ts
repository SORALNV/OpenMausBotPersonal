// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WebhookIngressStatus, WebhookTrigger } from "@/lib/webhooks";
import type { AppState, Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  api: vi.fn<(path: string, init: { method: string; body: string }) => Promise<unknown>>(),
  dispatch: vi.fn(),
  state: { webhookIngress: null } as Pick<AppState, "webhookIngress"> & { config?: { box: { configured: boolean } }; instances?: unknown[] },
}));
vi.mock("@/state/store", () => ({ api: fixture.api, useStore: () => fixture }));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null }));

const { WebhookEditor } = await import("./WebhookTrigger");
const bot = { id: "bot-a", name: "Scout", modelSelection: { instanceId: "fixture-engine" } } as Bot;
const webhook = {
  id: "hook-a", endpointId: "wh_scout", name: "Sales leads", prompt: "Summarize new leads.",
  botId: bot.id, runOn: "maus", enabled: false, verificationPending: true, sameConversation: true,
  createdAt: 1, updatedAt: 1, deliveryCount: 0,
} satisfies WebhookTrigger;
const ingress: WebhookIngressStatus = { available: true, baseUrl: "http://127.0.0.1:8800", mainReports: true };
const mainChatSwitch = () => document.querySelector<HTMLButtonElement>('button[role="switch"]');
const editorButton = (label: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === label)!;
let root: Root;
let host: HTMLElement;

function openEditor(saved?: WebhookTrigger) {
  flushSync(() => root.render(createElement(WebhookEditor, {
    bots: [bot], webhook: saved, onClose: vi.fn(), onCredential: vi.fn(),
  })));
  host.querySelector("details")!.open = true;
}

async function submit(action: string, path: string, method: string) {
  flushSync(() => editorButton(action).click());
  await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "webhookPatched", webhook }));
  expect(fixture.api).toHaveBeenCalledExactlyOnceWith(path, { method, body: expect.any(String) });
  return JSON.parse(fixture.api.mock.calls[0]![1].body) as Record<string, unknown>;
}

beforeEach(() => {
  vi.stubGlobal("ogb", { platform: "darwin" });
  fixture.state.webhookIngress = ingress;
  delete fixture.state.config;
  delete fixture.state.instances;
  fixture.api.mockReset().mockResolvedValue({ webhook });
  fixture.dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
  vi.unstubAllGlobals();
});

describe("reporting an app automation in the bot's main chat", () => {
  it.each([false, true])("defaults to off on creation and sends the flag only when enabled (%s)", async (enable) => {
    openEditor();
    const toggle = mainChatSwitch()!;
    expect(toggle.labels?.[0]?.textContent).toBe("Report in the bot’s main chat");
    expect(document.getElementById(toggle.getAttribute("aria-describedby")!)?.textContent).toContain("Only the final reply");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    if (enable) {
      flushSync(() => toggle.click());
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    }
    const body = await submit("Set it up", "/api/webhooks", "POST");
    if (enable) expect(body.reportToMain).toBe(true);
    else expect(body).not.toHaveProperty("reportToMain");
    expect(body).not.toHaveProperty("sameConversation");
  });

  it.each([undefined, false, true])("does not rewrite an untouched saved report setting (%s) or the previous conversation mode", async (reportToMain) => {
    openEditor({ ...webhook, ...(reportToMain === undefined ? {} : { reportToMain }) });
    expect(mainChatSwitch()?.getAttribute("aria-checked")).toBe(String(reportToMain === true));
    const body = await submit("Save", `/api/webhooks/${webhook.id}`, "PATCH");
    expect(body).not.toHaveProperty("reportToMain");
    expect(body).not.toHaveProperty("sameConversation");
    expect(body).toMatchObject({ enabled: false, verificationPending: true });
  });

  it.each([false, true])("sends an explicit change from %s without changing the previous conversation mode", async (reportToMain) => {
    openEditor({ ...webhook, delivery: "run", reportToMain });
    flushSync(() => mainChatSwitch()!.click());
    const body = await submit("Save", `/api/webhooks/${webhook.id}`, "PATCH");
    expect(body.reportToMain).toBe(!reportToMain);
    expect(body).not.toHaveProperty("sameConversation");
  });

  it("does not let a report use a cloud desktop, but saves a move there after explicitly turning reports off", async () => {
    fixture.state.config = { box: { configured: true } };
    fixture.state.instances = [{ instanceId: "fixture-engine", capabilities: { computerMcp: true }, snapshot: { state: "available" } }];
    openEditor({ ...webhook, reportToMain: true });
    const cloud = editorButton("Cloud desktop");
    expect(cloud.disabled).toBe(true);
    flushSync(() => mainChatSwitch()!.click());
    expect(cloud.disabled).toBe(false);
    flushSync(() => cloud.click());
    expect(mainChatSwitch()?.getAttribute("aria-checked")).toBe("false");
    expect(mainChatSwitch()?.disabled).toBe(true);
    const body = await submit("Save", `/api/webhooks/${webhook.id}`, "PATCH");
    expect(body).toMatchObject({ runOn: "cloud", reportToMain: false });
    expect(body).not.toHaveProperty("sameConversation");
  });

  it.each(["loading", "missing capability", "disabled capability", "browser", "remote desktop", "post delivery"])("hides the switch and omits the setting for %s", async (surface) => {
    if (surface === "loading") fixture.state.webhookIngress = null;
    if (surface === "missing capability") fixture.state.webhookIngress = { available: true, baseUrl: ingress.baseUrl };
    if (surface === "disabled capability") fixture.state.webhookIngress = { ...ingress, mainReports: false };
    if (surface === "browser") vi.stubGlobal("ogb", undefined);
    if (surface === "remote desktop") vi.stubGlobal("ogb", { platform: "darwin", remoteClient: { active: true } });
    openEditor({ ...webhook, reportToMain: true, delivery: surface === "post delivery" ? "post" : "run" });
    expect(mainChatSwitch()).toBeNull();
    const body = await submit("Save", `/api/webhooks/${webhook.id}`, "PATCH");
    expect(body).not.toHaveProperty("reportToMain");
    expect(body).not.toHaveProperty("sameConversation");
  });
});
