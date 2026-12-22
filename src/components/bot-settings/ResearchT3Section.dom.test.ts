// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickOption } from "@/testing/select";

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
const fx = vi.hoisted(() => ({
  owner: true as boolean | null,
  calls: [] as Array<{ method: string; path: string; body: Record<string, unknown> | undefined }>,
  handle: (() => ({})) as (call: { method: string; path: string; body: Record<string, unknown> | undefined }) => unknown,
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  api: async (path: string, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    fx.calls.push(call);
    return fx.handle(call);
  },
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fx.owner }));

const { ApiError } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { ResearchT3Section } = await import("./ResearchT3Section");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = "env-0123456789abcdef";
const connection = (over: Record<string, unknown> = {}) => ({
  baseUrl: "http://127.0.0.1:3774", baseDir: "/Users/test/.t3-research", oauthAccess: "approval-required", environmentId: ENV, serverVersion: "0.1.16",
  modelSelection: null, connected: true, grantedOAuthAccess: "approval-required", credentialExpiresAt: Date.UTC(2027, 0, 15), expiringSoon: false, needsReconnect: false, ...over,
});
const snapshot = (over: Record<string, unknown> = {}) => ({
  available: true, defaults: { baseUrl: "http://127.0.0.1:3774", baseDir: "/Users/test/.t3-research", oauthAccess: "approval-required" },
  connection: connection(), bindings: [], tasks: { total: 0, unknown: 0, pendingLaunch: 0 }, ...over,
});
const projects = [
  { id: "project-alpha-0001", title: "Alpha lab", archived: false, boundBotId: null },
  { id: "project-beta-00002", title: "Beta lab", archived: false, boundBotId: "other-bot" },
  { id: "project-gamma-0003", title: "Gamma lab", archived: false, boundBotId: "scout" },
  { id: "project-old-000004", title: "Old lab", archived: true, boundBotId: null },
];
const binding = (over: Record<string, unknown> = {}) => ({
  botId: "scout", projectId: "project-gamma-0003", workspacePath: "/Users/test/research/gamma", runtimeMode: "approval-required", enabled: true, revision: 3, createdAt: 1, updatedAt: 2, ...over,
});
const refuse = (status: number, code: string, error = "refused") => new ApiError(error, status, { error, code });

/** A stateful fake of the owner routes; `over` replaces the answer to one route. */
const capabilities = { environmentId: ENV, fetchedAt: 1, complete: false, providers: [
  { providerInstanceId: "codex", displayName: "Codex", driverKind: "codex", constraints: [], models: [{ id: "gpt-test", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" }] }], omittedModels: 1, available: true, availability: "available" },
  { providerInstanceId: "claudeAgent", displayName: "Claude", driverKind: "claudeAgent", constraints: [], models: [{ id: "claude-test", options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] }], omittedModels: 0, available: true, availability: "available" },
  { providerInstanceId: "opencode", displayName: "OpenCode", driverKind: "opencode", constraints: ["Provider instance is disabled."], models: [], omittedModels: 0, available: false, availability: "unavailable" },
] };
function server(state: { snap?: unknown; bound?: unknown; list?: unknown; tasks?: unknown; computePolicy?: unknown; computeResources?: unknown } = {}, over: (call: Call) => unknown | undefined = () => undefined) {
  const live = { snap: state.snap ?? snapshot(), bound: state.bound ?? null, list: state.list ?? projects, tasks: state.tasks ?? [], computePolicy: state.computePolicy ?? null, computeResources: state.computeResources ?? [] as unknown[] };
  fx.handle = (call) => {
    const special = over(call);
    if (special !== undefined) { if (special instanceof Error) throw special; return special; }
    const { method, path, body } = call;
    if (path === "/api/research-t3" && method === "GET") return live.snap;
    if (path === "/api/research-t3/projects") return { projects: live.list };
    if (path === "/api/bots/scout/research-binding" && method === "GET") return { binding: live.bound };
    if (path === "/api/bots/scout/research-tasks" && method === "GET") return { tasks: live.tasks };
    if (path === "/api/bots/scout/research-compute-policy" && method === "GET") return { policy: live.computePolicy, resources: live.computeResources };
    if (path === "/api/bots/scout/research-compute-policy" && method === "PUT") { live.computePolicy = body ?? null; return { policy: live.computePolicy }; }
    if (path.startsWith("/api/research-t3/capabilities")) return capabilities;
    if (path.startsWith("/api/research-compute/experiments")) return { experiments: [] };
    if (path.startsWith("/api/research-compute/provisions")) return { provisions: [] };
    if (path === "/api/research-compute/capabilities") return { providers: [] };
    if (/^\/api\/research-t3\/tasks\/rt_[0-9a-f]{16}\/switch$/u.test(path) && method === "POST") return { taskId: path.split("/")[4], ...body };
    if (/^\/api\/research-t3\/tasks\/rt_[0-9a-f]{16}\/handoff$/u.test(path) && method === "GET") return { markdown: "# Handoff fixture" };
    if (path === "/api/bots/scout/research-binding" && method === "PUT") {
      const prior = live.bound as { revision: number; runtimeMode?: string; purpose?: string; modelPolicy?: unknown } | null;
      live.bound = binding({ projectId: body!.projectId, runtimeMode: body!.runtimeMode ?? prior?.runtimeMode ?? "approval-required", purpose: body!.purpose === null ? undefined : body!.purpose as string | undefined,
        modelPolicy: body!.modelPolicy === null ? undefined : body!.modelPolicy as never, workspacePath: "/Users/test/research/picked", revision: (prior?.revision ?? 0) + 1 });
      return { binding: live.bound };
    }
    if (path === "/api/bots/scout/research-binding" && method === "DELETE") {
      live.bound = binding({ ...(live.bound as object), enabled: false, disabledReason: "unbound", revision: ((live.bound as { revision: number }).revision) + 1 });
      return { binding: live.bound };
    }
    if (path === "/api/research-t3/check") return { ok: true, environmentId: ENV, serverVersion: "0.1.16" };
    if (path === "/api/research-t3/connect" || path === "/api/research-t3/disconnect") return live.snap;
    if (path === "/api/research-t3" && method === "PUT") { live.snap = snapshot({ connection: connection({ baseUrl: body!.baseUrl, oauthAccess: body!.oauthAccess, modelSelection: body!.modelSelection, needsReconnect: true }) }); return live.snap; }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return live;
}

let host: HTMLDivElement;
let root: Root;
const render = async (botId = "scout") => { await act(async () => root.render(createElement(ResearchT3Section, { bot: { id: botId } }))); };
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const button = (label: string) => [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label) as HTMLButtonElement | undefined;
const press = async (label: string) => {
  const target = button(label);
  if (!target) throw new Error(`no button "${label}"`);
  await act(async () => { target.click(); });
  await settle();
};
const radio = (id: string) => host.querySelector<HTMLInputElement>(`[data-research-project="${id}"] input`)!;
const typeInto = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const fact = (name: string) => host.querySelector(`[data-research-fact="${name}"]`)?.textContent ?? null;
const sent = (method: string, path: string) => fx.calls.filter((call) => call.method === method && call.path === path);

beforeEach(() => {
  setLocale("en");
  vi.stubEnv("VITE_OMB_PERSONAL", "1");
  fx.owner = true;
  fx.calls = [];
  server();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllEnvs();
});

describe("where the Research T3 section shows", () => {
  it("shows for the owner in the Personal build", async () => {
    await render();
    await settle();
    expect(host.querySelector("[data-research-t3]")).not.toBeNull();
  });

  it("is absent, and asks the server nothing, outside the Personal build", async () => {
    vi.stubEnv("VITE_OMB_PERSONAL", "0");
    await render();
    await settle();
    expect(host.innerHTML).toBe("");
    expect(fx.calls).toEqual([]);
  });

  it("is absent, and asks the server nothing, for someone who is not the owner or while that is unknown", async () => {
    for (const owner of [false, null]) {
      fx.owner = owner;
      await render();
      await settle();
      expect(host.innerHTML).toBe("");
    }
    expect(fx.calls).toEqual([]);
  });
});

describe("connection", () => {
  it("shows the state, the short environment id, version, access level and when access expires", async () => {
    await render();
    await settle();
    expect(fact("state")).toContain("Connected");
    expect(fact("environment")).toContain("env-0123…");
    expect(fact("environment")).not.toContain(ENV);
    expect(fact("version")).toContain("0.1.16");
    expect(fact("granted")).toContain("Approval required");
    expect(fact("expires")).toMatch(/2027/);
    expect(button("Connect again")).toBeDefined();
    expect(button("Re-check")).toBeDefined();
    expect(button("Disconnect")).toBeDefined();
  });

  it("shows not connected with only Connect, and no project list", async () => {
    server({ snap: snapshot({ connection: connection({ connected: false, serverVersion: null, grantedOAuthAccess: null, credentialExpiresAt: null }) }) });
    await render();
    await settle();
    expect(fact("state")).toContain("Not connected");
    expect(button("Connect")!.disabled).toBe(false);
    expect(button("Re-check")!.disabled).toBe(true);
    expect(button("Disconnect")!.disabled).toBe(true);
    expect(host.querySelector("[data-research-connect-first]")).not.toBeNull();
    expect(host.querySelector("[data-research-projects]")).toBeNull();
    expect(sent("GET", "/api/research-t3/projects")).toEqual([]);
  });

  it("warns when access expires soon or the settings need a new connection", async () => {
    server({ snap: snapshot({ connection: connection({ expiringSoon: true, needsReconnect: true }) }) });
    await render();
    await settle();
    expect(host.querySelector("[data-research-expiring]")?.textContent).toContain("expires soon");
    expect(host.querySelector("[data-research-reconnect]")?.textContent).toContain("Connect again to apply");
  });

  it("re-checks, connects and disconnects through the owner routes", async () => {
    await render();
    await settle();
    await press("Re-check");
    expect(sent("POST", "/api/research-t3/check")).toHaveLength(1);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Checked: environment env-0123…, version 0.1.16.");
    await press("Connect again");
    expect(sent("POST", "/api/research-t3/connect")[0]!.body).toEqual({});
    await press("Disconnect");
    expect(sent("POST", "/api/research-t3/disconnect")[0]!.body).toEqual({});
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Bindings and tasks are kept");
  });

  it("saves the address, access level and fallback model, and refuses half a model", async () => {
    await render();
    await settle();
    expect(button("Save settings")!.disabled).toBe(true);
    await typeInto(host.querySelector<HTMLInputElement>("input[inputmode=url]")!, "http://127.0.0.1:3790");
    await pickOption(host.querySelector('select[aria-label="OAuth access ceiling"]')!, "full-access", host);
    await typeInto(host.querySelector<HTMLInputElement>('input[aria-label="Provider instance"]')!, "codex");
    expect(button("Save settings")!.disabled).toBe(true);
    expect(host.textContent).toContain("Fill in both the provider instance and the model");
    await typeInto(host.querySelector<HTMLInputElement>('input[aria-label="Model"]')!, "gpt-test");
    expect(button("Connect again")!.disabled).toBe(true);
    await press("Save settings");
    expect(sent("PUT", "/api/research-t3")[0]!.body).toEqual({
      baseUrl: "http://127.0.0.1:3790", oauthAccess: "full-access", modelSelection: { instanceId: "codex", model: "gpt-test" },
    });
    expect(host.textContent).toContain("Settings saved.");
    expect(host.querySelector("[data-research-reconnect]")).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Provider instance"]')!.value).toBe("codex");
  });

  it("starts from the defaults before anything is saved, and clears the model with both fields empty", async () => {
    server({ snap: snapshot({ connection: null }) });
    await render();
    await settle();
    expect(host.querySelector<HTMLInputElement>("input[inputmode=url]")!.value).toBe("http://127.0.0.1:3774");
    expect(button("Connect")!.disabled).toBe(true);
    await typeInto(host.querySelector<HTMLInputElement>("input[inputmode=url]")!, "http://127.0.0.1:3775");
    await press("Save settings");
    expect(sent("PUT", "/api/research-t3")[0]!.body).toMatchObject({ baseUrl: "http://127.0.0.1:3775", modelSelection: null });
  });
});

describe("capabilities and per-Bot model policy", () => {
  it("shows available and disabled harnesses and the abbreviated catalog marker", async () => {
    await render();
    await settle();
    expect(host.querySelector('[data-research-provider="codex"]')?.getAttribute("data-availability")).toBe("available");
    expect(host.querySelector('[data-research-provider="opencode"]')?.getAttribute("data-availability")).toBe("unavailable");
    expect(host.textContent).toContain("1 model(s) omitted");
  });

  it("saves a Bot-owned approved model order, defaults, auto-switch policy and Bot-switch permission", async () => {
    server({ bound: binding() });
    await render();
    await settle();
    const provider = host.querySelector<HTMLSelectElement>('select[aria-label="Provider instance"]')!;
    await pickOption(provider, "codex", host);
    const codexModel = host.querySelector<HTMLSelectElement>('select[aria-label="Model"]')!;
    await pickOption(codexModel, "gpt-test", host);
    await press("Add allowed model");
    await pickOption(provider, "claudeAgent", host);
    const claudeModel = host.querySelector<HTMLSelectElement>('select[aria-label="Model"]')!;
    await pickOption(claudeModel, "claude-test", host);
    await press("Add allowed model");
    const checkboxes = [...host.querySelectorAll<HTMLInputElement>('[data-research-model-policy] input[type="checkbox"]')];
    expect(checkboxes).toHaveLength(6);
    await act(async () => { checkboxes[0]!.click(); checkboxes[1]!.click(); checkboxes[2]!.click(); });
    const defaultSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Default model"]')!;
    const chosen = [...defaultSelect.options].find((option) => option.textContent?.includes("claude-test"))!;
    await pickOption(defaultSelect, chosen.value, host);
    await press("Save binding");
    const sentBody = sent("PUT", "/api/bots/scout/research-binding")[0]!.body!;
    expect(sentBody.projectId).toBe("project-gamma-0003");
    expect(sentBody.modelPolicy).toMatchObject({
      defaultSelection: { instanceId: "claudeAgent", model: "claude-test", options: { effort: "medium" } },
      allowedSelections: [
        { instanceId: "codex", model: "gpt-test", options: { reasoningEffort: "medium" } },
        { instanceId: "claudeAgent", model: "claude-test", options: { effort: "medium" } },
      ],
      allowBotSwitch: true, autoSwitch: true, switchConditions: ["rate-limited"],
    });
  });
});

describe("the project binding", () => {
  it("shows this bot's current binding with the project, folder and state", async () => {
    server({ bound: binding() });
    await render();
    await settle();
    expect(fact("project")).toContain("Gamma lab");
    expect(fact("project")).toContain("project-…");
    expect(fact("folder")).toBe("Folder/Users/test/research/gamma");
    expect(fact("binding")).toContain("On");
    expect(radio("project-gamma-0003").checked).toBe(true);
    expect(button("Unbind")!.disabled).toBe(false);
    expect(button("Save binding")!.disabled).toBe(true);
  });

  it("shows a disabled binding with the reason, and lets the owner bind again", async () => {
    server({ bound: binding({ enabled: false, disabledReason: "project-gone", revision: 4 }) });
    await render();
    await settle();
    expect(fact("binding")).toContain("Off");
    expect(host.querySelector("[data-research-disabled-reason]")?.textContent).toContain("no longer exists");
    expect(button("Unbind")!.disabled).toBe(true);
    await act(async () => { radio("project-alpha-0001").click(); });
    await press("Save binding");
    expect(sent("PUT", "/api/bots/scout/research-binding")[0]!.body).toEqual({ projectId: "project-alpha-0001", expectedRevision: 4, runtimeMode: "approval-required", purpose: null, modelPolicy: null });
  });

  it("saves a chosen project with the revision it last read, then the next one with the new revision", async () => {
    await render();
    await settle();
    expect(host.querySelector("[data-research-fact=binding]")?.textContent).toContain("Not bound");
    expect(button("Save binding")!.disabled).toBe(true);
    await act(async () => { radio("project-alpha-0001").click(); });
    await press("Save binding");
    expect(sent("PUT", "/api/bots/scout/research-binding")[0]!.body).toEqual({ projectId: "project-alpha-0001", expectedRevision: 0, runtimeMode: "approval-required", purpose: null, modelPolicy: null });
    expect(host.textContent).toContain("Binding saved.");
    expect(fact("folder")).toContain("/Users/test/research/picked");
    expect(button("Save binding")!.disabled).toBe(true);
    await act(async () => { radio("project-gamma-0003").click(); });
    await press("Save binding");
    expect(sent("PUT", "/api/bots/scout/research-binding")[1]!.body).toEqual({ projectId: "project-gamma-0003", expectedRevision: 1, runtimeMode: "approval-required", purpose: null, modelPolicy: null });
  });

  it("lets the owner set a supported per-Bot runtime mode without changing OAuth access", async () => {
    server({ bound: binding() });
    await render();
    await settle();
    await pickOption(host.querySelector('select[aria-label="Thread permission mode for this bot"]')!, "auto-accept-edits", host);
    expect(button("Save binding")!.disabled).toBe(false);
    await press("Save binding");
    expect(sent("PUT", "/api/bots/scout/research-binding")[0]!.body).toEqual({ projectId: "project-gamma-0003", expectedRevision: 3, runtimeMode: "auto-accept-edits", purpose: null, modelPolicy: null });
    expect(sent("PUT", "/api/research-t3")).toEqual([]);
  });

  it("unbinds, and shows the binding as off", async () => {
    server({ bound: binding() });
    await render();
    await settle();
    await press("Unbind");
    expect(sent("DELETE", "/api/bots/scout/research-binding")).toHaveLength(1);
    expect(fact("binding")).toContain("Off");
    expect(host.querySelector("[data-research-disabled-reason]")?.textContent).toContain("Unbound");
    expect(host.textContent).toContain("Earlier tasks are kept.");
    expect(button("Unbind")!.disabled).toBe(true);
  });

  it("lists title and short id, marks a project another bot uses as unavailable, and cannot pick it", async () => {
    await render();
    await settle();
    const taken = host.querySelector('[data-research-project="project-beta-00002"]')!;
    expect(taken.textContent).toContain("Beta lab");
    expect(taken.textContent).toContain("Used by another bot");
    expect(taken.hasAttribute("data-unavailable")).toBe(true);
    expect(radio("project-beta-00002").disabled).toBe(true);
    await act(async () => { radio("project-beta-00002").click(); });
    expect(radio("project-beta-00002").checked).toBe(false);
    expect(button("Save binding")!.disabled).toBe(true);
    expect(host.querySelector('[data-research-project="project-gamma-0003"]')!.hasAttribute("data-unavailable")).toBe(false);
    expect(radio("project-old-000004").disabled).toBe(true);
    expect(host.querySelector('[data-research-project="project-old-000004"]')!.textContent).toContain("Archived");
    expect(sent("PUT", "/api/bots/scout/research-binding")).toEqual([]);
  });

  it("says so when there are no projects", async () => {
    server({ list: [] });
    await render();
    await settle();
    expect(host.textContent).toContain("No projects yet.");
  });
});

describe("manual owner switching", () => {
  it("shows a switch only for terminal tracked tasks and sends the selected strategy", async () => {
    const selected = { instanceId: "claudeAgent", model: "claude-test", options: { effort: "medium" } };
    const policy = { defaultSelection: selected, allowedSelections: [selected], priority: [`${selected.instanceId}/${selected.model}/${JSON.stringify(selected.options)}`], allowBotSwitch: false, autoSwitch: false, switchConditions: [] };
    server({ bound: binding({ modelPolicy: policy }), tasks: [{ taskId: "rt_0123456789abcdef", title: "Finished task", projectId: "project-gamma-0003", status: "completed", modelSelection: selected, hasThread: true, retryable: false, trackingReleased: false }] });
    await render();
    await settle();
    expect(host.querySelector("[data-research-task-switch]")).not.toBeNull();
    await press("Apply model switch");
    expect(sent("POST", "/api/research-t3/tasks/rt_0123456789abcdef/switch")[0]?.body).toEqual({ modelSelection: selected, strategy: "same-thread" });
  });

  it("requires handoff when the selected provider differs from the current provider", async () => {
    const codex = { instanceId: "codex", model: "gpt-test", options: { reasoningEffort: "medium" } };
    const claude = { instanceId: "claudeAgent", model: "claude-test", options: { effort: "medium" } };
    const policy = { defaultSelection: claude, allowedSelections: [claude], priority: ["claudeAgent/claude-test/{\"effort\":\"medium\"}"], allowBotSwitch: false, autoSwitch: false, switchConditions: [] };
    server({ bound: binding({ modelPolicy: policy }), tasks: [{ taskId: "rt_0123456789abcdef", title: "Finished task", projectId: "project-gamma-0003", status: "completed", providerInstanceId: "codex", modelSelection: codex, hasThread: true, retryable: false, trackingReleased: false }] });
    await render();
    await settle();
    const selects = host.querySelectorAll<HTMLSelectElement>("[data-research-task-switch] select");
    expect(selects).toHaveLength(2);
    expect(selects[1]!.value).toBe("handoff");
    expect((selects[1]!.querySelector('option[value="same-thread"]') as HTMLOptionElement | null)?.disabled).toBe(true);
  });
});

describe("compute settings", () => {
  it("shows compute controls only for an enabled binding, saves policy and keeps a narrow one-column layout", async () => {
    const resource = { id: "cr_0123456789abcdef", name: "Research SSH", provider: "ssh", enabled: true, instanceState: "not-applicable", billingStop: "not-applicable", hourlyRateUsd: 0.2, ancillaryReserveUsd: 0.1, maxJobUsd: 5, credentialConfigured: true };
    const policy = { botId: "scout", environmentId: ENV, projectId: "project-gamma-0003", allowedResourceIds: [], allowBotSubmit: false, allowPaidProvisioning: false,
      autoStopOnBudget: false, stallAfterMinutes: 90, periodDays: 14, periodBudgetUsd: 100, maxJobUsd: 10, maxRuntimeSeconds: 3600, maxConcurrentJobs: 2, maxInstances: 1 };
    server({ bound: binding(), computePolicy: policy, computeResources: [resource] });
    host.style.width = "420px";
    await render();
    await settle();
    const panel = host.querySelector<HTMLElement>("[data-research-compute]")!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("Research SSH · ssh");
    expect(panel.textContent).toContain("credential set");
    expect(panel.textContent).not.toContain("fixture-token");
    expect(panel.className).toContain("min-w-0");
    expect(panel.querySelector(".grid")?.className).toContain("grid-cols-1");
    const resourceCheckbox = panel.querySelector<HTMLInputElement>(`[data-research-compute-resource="${resource.id}"] input`)!;
    await act(async () => { resourceCheckbox.click(); });
    await press("Save compute policy");
    expect(sent("PUT", "/api/bots/scout/research-compute-policy")[0]?.body).toMatchObject({ botId: "scout", projectId: "project-gamma-0003", allowedResourceIds: [resource.id] });
    expect(panel.querySelector('[role="status"]')?.textContent).toContain("Compute policy saved.");
    act(() => root.unmount());
    root = createRoot(host);
    server();
    await render();
    await settle();
    expect(host.querySelector("[data-research-compute]")).toBeNull();
  });

  it("shows an owner API error without replacing the Research T3 settings", async () => {
    server({ bound: binding() }, (call) => call.path === "/api/bots/scout/research-compute-policy" ? refuse(502, "compute_unreachable", "Provider settings unavailable.") : undefined);
    await render();
    await settle();
    expect(host.querySelector("[data-research-compute]")).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Provider settings unavailable.");
    expect(host.querySelector("[data-research-t3]")).not.toBeNull();
  });
});

describe("the whole section", () => {
  // Every field the owner routes send, so each panel renders for real.
  const selection = { instanceId: "codex", model: "gpt-test" };
  const policy = { defaultSelection: selection, allowedSelections: [selection], priority: ["codex/gpt-test/{}"], allowBotSwitch: false, autoSwitch: false, switchConditions: [] };
  const task = { taskId: "rt_0123456789abcdef", threadId: "thread-0123456789abcdef", title: "Finished task", projectId: "project-gamma-0003", status: "completed", t3Status: "completed",
    providerInstanceId: "codex", model: "gpt-test", modelSelection: selection, hasThread: true, retryable: false, trackingReleased: false, connectionState: "connected",
    lastSyncAt: "2026-12-21T00:00:00.000Z", syncEvidence: "thread-read", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z", operations: [] };
  const computePolicy = { botId: "scout", environmentId: ENV, projectId: "project-gamma-0003", allowedResourceIds: ["cr_0123456789abcdef"], allowBotSubmit: true, allowPaidProvisioning: false,
    autoStopOnBudget: false, stallAfterMinutes: 90, periodDays: 14, periodBudgetUsd: 100, maxJobUsd: 10, maxRuntimeSeconds: 3600, maxConcurrentJobs: 2, maxInstances: 1 };
  const resource = { id: "cr_0123456789abcdef", name: "Research SSH", provider: "ssh", enabled: true, instanceState: "not-applicable", billingStop: "not-applicable",
    hourlyRateUsd: 0.2, ancillaryReserveUsd: 0.1, maxJobUsd: 5, credentialConfigured: true, capabilities: { operations: ["submit_job"] } };

  it("renders connection, binding, tasks and compute settings without an error", async () => {
    const errors = vi.spyOn(console, "error");
    server({ bound: binding({ modelPolicy: policy }), tasks: [task], computePolicy, computeResources: [resource] });
    await render();
    await settle();
    await settle();
    for (const part of ["connection", "capabilities", "binding", "management", "tasks", "experiments", "cost", "compute"]) {
      expect(host.querySelector(`[data-research-${part}]`), part).not.toBeNull();
    }
    expect(host.querySelector(`[data-research-task="${task.taskId}"]`)).not.toBeNull();
    expect(host.querySelector("[data-research-compute]")?.textContent).toContain("Research SSH · ssh");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("copies a project ID from the picker without picking the project", async () => {
    await render();
    await settle();
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Copy project ID project-alpha-0001"]')!;
    expect(button.closest("label")).toBeNull();
    await act(async () => { button.click(); });
    expect(radio("project-alpha-0001").checked).toBe(false);
  });
});

describe("errors", () => {
  it("says the server doesn't offer Research T3 when its routes are missing", async () => {
    server({}, () => new ApiError("not found", 404, { error: "not found" }));
    await render();
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("doesn't offer");
    expect(button("Try again")).toBeDefined();
  });

  it("says only the owner can change it, on a 403", async () => {
    server({}, () => refuse(403, "owner_required", "Admin access is required."));
    await render();
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Only the owner can change the research server settings.");
  });

  it("explains a store that can't be read", async () => {
    server({ snap: { ...snapshot(), available: false, unavailableReason: "A research T3 file is malformed." } });
    await render();
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The research settings are unavailable: A research T3 file is malformed.");
    expect(sent("GET", "/api/bots/scout/research-binding")).toEqual([]);
  });

  it("shows why a connection failed, with the server's own words", async () => {
    server({}, (call) => call.path === "/api/research-t3/connect" ? refuse(502, "unreachable", "Nothing answered at 127.0.0.1:3774.") : undefined);
    await render();
    await settle();
    await press("Connect again");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't connect to the research server. Check that it is running at the address above, then try again. Nothing answered at 127.0.0.1:3774.");
  });

  it("says a T3 version is unsupported", async () => {
    server({}, (call) => call.path === "/api/research-t3/projects" ? refuse(501, "unsupported", "t3_project_list is not available") : undefined);
    await render();
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("This version of T3 doesn't support that.");
    expect(button("Try again")).toBeDefined();
  });

  it("says the project is gone and refreshes the list", async () => {
    server({}, (call) => call.method === "PUT" && call.path.endsWith("research-binding") ? refuse(404, "project_gone") : undefined);
    await render();
    await settle();
    await act(async () => { radio("project-alpha-0001").click(); });
    await press("Save binding");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("That project no longer exists.");
    expect(sent("GET", "/api/research-t3/projects")).toHaveLength(2);
  });

  it("says another bot took the project meanwhile and refreshes the list", async () => {
    const live = server({}, (call) => call.method === "PUT" && call.path.endsWith("research-binding") ? refuse(409, "project_taken") : undefined);
    await render();
    await settle();
    await act(async () => { radio("project-alpha-0001").click(); });
    live.list = projects.map((project) => project.id === "project-alpha-0001" ? { ...project, boundBotId: "other-bot" } : project);
    await press("Save binding");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Another bot already uses that project.");
    expect(sent("GET", "/api/research-t3/projects")).toHaveLength(2);
    expect(radio("project-alpha-0001").disabled).toBe(true);
  });

  it("says it is not connected when the server answers so, and reloads a stale binding", async () => {
    let refusing: "not_connected" | "conflict" = "not_connected";
    server({ bound: binding() }, (call) => call.method === "PUT" && call.path.endsWith("research-binding") ? refuse(409, refusing) : undefined);
    await render();
    await settle();
    await act(async () => { radio("project-alpha-0001").click(); });
    await press("Save binding");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Not connected to the research server. Connect first.");
    refusing = "conflict";
    await press("Save binding");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("changed elsewhere and was reloaded");
    expect(sent("GET", "/api/bots/scout/research-binding")).toHaveLength(2);
  });

  it("asks before connecting to a different environment, then sends the confirmation", async () => {
    let asked = 0;
    server({}, (call) => {
      if (call.path !== "/api/research-t3/connect") return undefined;
      asked += 1;
      return call.body?.confirmEnvironmentChange ? undefined : refuse(409, "environment_mismatch");
    });
    await render();
    await settle();
    await press("Connect again");
    expect(host.querySelector("[data-research-confirm-environment]")?.textContent).toContain("different environment");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await press("Connect anyway");
    expect(sent("POST", "/api/research-t3/connect").map((call) => call.body)).toEqual([{}, { confirmEnvironmentChange: true }]);
    expect(asked).toBe(2);
    expect(host.querySelector("[data-research-confirm]")).toBeNull();
    expect(host.textContent).toContain("Connected.");
  });

  it("requires explicit task tracking release before connect or disconnect and does not bypass it", async () => {
    const task = { taskId: "rt_0123456789abcdef", title: "Unclear launch", projectId: "project-gamma-0003", status: "unknown", hasThread: false, retryable: true, trackingReleased: false };
    server({ snap: snapshot({ tasks: { total: 1, unknown: 1, pendingLaunch: 0 } }), bound: binding(), tasks: [task] }, (call) => {
      if (!call.path.endsWith("/connect") && !call.path.endsWith("/disconnect")) return undefined;
      return refuse(409, "launch_outstanding");
    });
    vi.stubGlobal("confirm", () => true);
    await render();
    await settle();
    await press("Disconnect");
    expect(host.querySelector("[data-research-confirm]")).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Check its status before changing this");
    await press("Connect again");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Check its status before changing this");
    expect(sent("POST", "/api/research-t3/disconnect").map((call) => call.body)).toEqual([{}]);
    expect(sent("POST", "/api/research-t3/connect").map((call) => call.body)).toEqual([{}]);
    await press("Release OpenMausBot tracking");
    expect(sent("POST", `/api/research-t3/tasks/${task.taskId}/release-tracking`)).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it("keeps environment confirmation separate from unresolved launch state", async () => {
    server({}, (call) => {
      if (call.path !== "/api/research-t3/connect") return undefined;
      if (!call.body?.confirmEnvironmentChange) return refuse(409, "environment_mismatch");
      return refuse(409, "launch_outstanding");
    });
    await render();
    await settle();
    await press("Connect again");
    expect(host.querySelector("[data-research-confirm-environment]")).not.toBeNull();
    await press("Connect anyway");
    expect(sent("POST", "/api/research-t3/connect").at(-1)!.body).toEqual({ confirmEnvironmentChange: true });
    expect(host.querySelector("[data-research-confirm]")).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Check its status before changing this");
  });
});

describe("uncertain task controls", () => {
  it("exposes read-only reconciliation and clearly separate owner retry and tracking release", async () => {
    const task = { taskId: "rt_0123456789abcdef", title: "Short check", projectId: "project-gamma-0003", status: "unknown", hasThread: false, retryable: true, trackingReleased: false, error: "T3 did not confirm." };
    server({ bound: binding(), tasks: [task] });
    vi.stubGlobal("confirm", () => true);
    await render();
    await settle();
    expect(button("Check research server")).toBeDefined();
    await press("Check research server");
    expect(sent("POST", `/api/research-t3/tasks/${task.taskId}/reconcile`)).toHaveLength(1);
    await press("Retry with same request ID");
    expect(sent("POST", `/api/research-t3/tasks/${task.taskId}/retry`)).toHaveLength(1);
    await press("Release OpenMausBot tracking");
    expect(sent("POST", `/api/research-t3/tasks/${task.taskId}/release-tracking`)).toHaveLength(1);
    expect(fx.calls.find((call) => call.path.includes("release-tracking"))).toBeDefined();
    vi.unstubAllGlobals();
  });

  it("shows follow-up operation state and keeps reconcile, same-id retry, and release separate", async () => {
    const taskId = "rt_0123456789abcdef";
    const operationId = "op_0123456789abcdef0123456789abcdef";
    const task = { taskId, title: "Follow-up", projectId: "project-gamma-0003", status: "running", hasThread: true, retryable: false, trackingReleased: false,
      connectionState: "connected", lastSyncAt: "2026-12-21T00:00:00.000Z", operations: [{ operationId, status: "unknown", retryable: true, trackingReleased: false, error: "T3 did not confirm." }] };
    server({ bound: binding(), tasks: [task] }, (call) => call.path.includes(`/operations/${operationId}/`) ? {} : undefined);
    vi.stubGlobal("confirm", () => true);
    await render();
    await settle();
    expect(host.querySelector(`[data-research-operation="${operationId}"]`)?.textContent).toContain("unknown");
    expect(host.textContent).toContain("connected");
    await press("Check message in T3");
    await press("Retry same message ID");
    await press("Release follow-up tracking");
    expect(sent("POST", `/api/research-t3/tasks/${taskId}/operations/${operationId}/reconcile`)).toHaveLength(1);
    expect(sent("POST", `/api/research-t3/tasks/${taskId}/operations/${operationId}/retry`)).toHaveLength(1);
    expect(sent("POST", `/api/research-t3/tasks/${taskId}/operations/${operationId}/release-tracking`)).toHaveLength(1);
    vi.unstubAllGlobals();
  });
});

describe("secrets", () => {
  const CANARY = "mcp-token-CANARY-1234567890";

  it("never renders a field the server should not have sent, and never asks for a token", async () => {
    server({
      snap: snapshot({ accessToken: CANARY, connection: connection({ accessToken: CANARY, credentials: { accessToken: CANARY } }) }),
      bound: binding({ accessToken: CANARY }),
      list: projects.map((project) => ({ ...project, token: CANARY })),
    });
    await render();
    await settle();
    expect(host.innerHTML).not.toContain(CANARY);
    expect(host.querySelector('input[type="password"]')).toBeNull();
    const labels = [...host.querySelectorAll("label, legend, input, button")].map((element) => `${element.textContent} ${element.getAttribute("aria-label") ?? ""} ${element.getAttribute("placeholder") ?? ""} ${element.getAttribute("name") ?? ""}`).join(" ");
    expect(labels).not.toMatch(/token|secret|password|api key/i);
  });
});
