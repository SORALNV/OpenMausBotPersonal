// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
const fx = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: Record<string, unknown> | undefined }>,
  handle: (() => ({})) as (call: { method: string; path: string; body: Record<string, unknown> | undefined }) => unknown,
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  api: async (path: string, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    fx.calls.push(call);
    const answer = fx.handle(call);
    if (answer instanceof Error) throw answer;
    return answer;
  },
}));
const copy = vi.hoisted(() => ({ copied: [] as string[], result: "copied" as "copied" | "failed" }));
vi.mock("@/lib/copy-text", () => ({ copyText: async (text: string) => { copy.copied.push(text); return copy.result; } }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));

const { ApiError } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { ResearchT3Section } = await import("../bot-settings/ResearchT3Section");
const { costSummary, keepBudget, keepExperiment, keepTask } = await import("./model");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CANARIES = ["CANARY-oauth-token-0001", "CANARY-sk-apikey-0002", "CANARY-ssh-private-key-0003", "CANARY-other-bot-0004", "CANARY-other-project-0005"] as const;
const [TOKEN, APIKEY, SSHKEY, OTHER_BOT, OTHER_PROJECT] = CANARIES;
const ENV = "env-0123456789abcdef";
const PROJECT = "project-gamma-0003";
const NOW = Date.now();

const snapshot = () => ({ available: true, defaults: { baseUrl: "http://127.0.0.1:3774", oauthAccess: "approval-required" }, tasks: { unknown: 0, pendingLaunch: 0 }, accessToken: TOKEN,
  connection: { baseUrl: "http://127.0.0.1:3774", oauthAccess: "approval-required", environmentId: ENV, serverVersion: "0.1.16", modelSelection: null, connected: true,
    grantedOAuthAccess: "approval-required", credentialExpiresAt: null, expiringSoon: false, needsReconnect: false, accessToken: TOKEN } });
const bound = (over: Record<string, unknown> = {}) => ({ botId: "scout", projectId: PROJECT, workspacePath: "/Users/test/research/gamma", runtimeMode: "approval-required", enabled: true, revision: 1, ...over });
const task = (over: Record<string, unknown> = {}) => ({ taskId: "rt_0000000000000001", threadId: "thread-first-0001", title: "Baseline run", projectId: PROJECT, status: "completed", hasThread: true,
  retryable: false, trackingReleased: false, providerInstanceId: "codex", model: "gpt-test", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z", operations: [],
  sourceInstructions: TOKEN, sshKey: SSHKEY, ...over });
const experiment = (over: Record<string, unknown> = {}) => ({ id: "exp_0000000000000001", botId: "scout", environmentId: ENV, projectId: PROJECT, resourceId: "cr_0000000000000001", provider: "runpod",
  title: "Train small model", status: "running", remoteJobId: "omb-request-1", createdAt: NOW - 1000, updatedAt: NOW, startedAt: NOW - 500, lastSyncAt: NOW, syncEvidence: "provider-status",
  connectionState: "connected", estimatedCostUsd: 2.5, actualCostUsd: null, metricHistory: [], checkpoint: { state: "not-supported", references: [] }, instanceTermination: "not-requested",
  billingStop: "not-checked", requestHash: APIKEY, executable: SSHKEY, credential: APIKEY, ...over });
const OPERATIONS = { providers: [
  { provider: "ssh", operations: ["submit_job", "cancel_job", "get_cost"] },
  { provider: "runpod", operations: ["submit_job", "cancel_job", "get_cost", "terminate_instance", "verify_billing_stopped"] },
] };

interface State { binding?: unknown; tasks?: unknown[]; experiments?: unknown[]; policy?: unknown; resources?: unknown[]; provisions?: unknown[] }
function server(state: State = {}, over: (call: Call) => unknown = () => undefined) {
  fx.handle = (call) => {
    const special = over(call);
    if (special !== undefined) return special;
    const { method, path } = call;
    if (path === "/api/research-t3") return snapshot();
    if (path === "/api/research-t3/projects") return { projects: [{ id: PROJECT, title: "Gamma lab", archived: false, boundBotId: "scout", token: TOKEN }] };
    if (path.startsWith("/api/research-t3/capabilities")) return { environmentId: ENV, fetchedAt: 1, complete: true, providers: [] };
    if (path === "/api/bots/scout/research-binding") return { binding: state.binding === undefined ? bound() : state.binding };
    if (path === "/api/bots/scout/research-tasks") return { tasks: state.tasks ?? [] };
    if (path === "/api/bots/scout/research-compute-policy") return { policy: state.policy ?? null, resources: state.resources ?? [] };
    if (path === "/api/research-compute/experiments?botId=scout") return { experiments: state.experiments ?? [] };
    if (path === "/api/research-compute/provisions?botId=scout") return { provisions: state.provisions ?? [] };
    if (path === "/api/research-compute/capabilities") return OPERATIONS;
    if (path.endsWith("/handoff")) return { markdown: "# Raw handoff\n  keep   spacing", json: { handoffId: "rh_0000000000000001", transcript: [] } };
    if (method === "POST") return {};
    throw new Error(`unexpected ${method} ${path}`);
  };
}

let host: HTMLDivElement;
let root: Root;
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const render = async () => { await act(async () => root.render(createElement(ResearchT3Section, { bot: { id: "scout" } }))); await settle(); await settle(); };
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error("nothing to click");
  await act(async () => { (element as HTMLElement).click(); });
  await settle();
};
const buttons = (scope: ParentNode, label: string) => [...scope.querySelectorAll("button")].filter((button) => button.textContent?.trim() === label);
const openDetails = async (scope: ParentNode) => { for (const button of buttons(scope, "Details")) await click(button); };
const posts = () => fx.calls.filter((call) => call.method === "POST").map((call) => [call.path, call.body]);
const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"][aria-modal="true"]');
const fact = (scope: ParentNode, name: string) => scope.querySelector(`[data-research-fact="${name}"]`)?.textContent ?? null;
const q = (selector: string) => host.querySelector<HTMLElement>(selector)!;

beforeEach(() => {
  setLocale("en");
  vi.stubEnv("VITE_OMB_PERSONAL", "1");
  fx.calls = [];
  copy.copied = [];
  copy.result = "copied";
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

describe("who sees the management view", () => {
  it("renders nothing of it for a normal Bot, and asks for none of its data", async () => {
    server({ binding: null, tasks: [task()], experiments: [experiment()] });
    await render();
    expect(host.querySelector("[data-research-management]")).toBeNull();
    expect(host.textContent).not.toContain("Research overview");
    expect(fx.calls.filter((call) => call.path.includes("research-compute") || call.path.includes("research-tasks"))).toEqual([]);
  });

  it("summarises a bound research Bot", async () => {
    await render();
    const summary = q("[data-research-summary]");
    expect(fact(summary, "summary-project")).toContain("Gamma lab · project-…");
    expect(fact(summary, "summary-connection")).toContain("Connected");
    expect(fact(summary, "summary-access")).toContain("Approval required");
    expect(fact(summary, "summary-model")).toContain("Chosen by the research server");
  });
});

describe("tasks", () => {
  const first = task({ handoffToTaskIds: ["rt_0000000000000002"] });
  const second = task({ taskId: "rt_0000000000000002", threadId: "thread-second-0002", title: "Continued run", status: "waiting-input", handoffFromTaskId: "rt_0000000000000001", handoffId: "rh_0000000000000001" });

  it("shows state, lineage between threads, approval guidance and the detail, with no approve button", async () => {
    server({ tasks: [second, first] });
    await render();
    const card = q('[data-research-task="rt_0000000000000002"]');
    expect(fact(card, "task-state")).toContain("Waiting for approval");
    expect(card.querySelector("[data-research-approval]")?.textContent).toContain("can't be approved here");
    expect(card.querySelector("[data-research-lineage]")?.textContent).toContain("thread-f… → thread-s…");
    expect(q('[data-research-task="rt_0000000000000001"] [data-research-lineage]').textContent).toContain("thread-f… → thread-s…");
    expect([...host.querySelectorAll("button")].filter((button) => /approve/i.test(button.textContent ?? ""))).toEqual([]);
    await openDetails(card);
    expect(fact(card, "thread")).toContain("thread-second-0002");
  });

  it("shows the saved handoff unchanged, as Markdown and JSON", async () => {
    server({ tasks: [second, first] });
    await render();
    const card = q('[data-research-task="rt_0000000000000002"]');
    await openDetails(card);
    await click(buttons(card, "View saved handoff")[0]);
    const [markdown, json] = [...card.querySelectorAll("pre")];
    expect(markdown!.textContent).toBe("# Raw handoff\n  keep   spacing");
    expect(JSON.parse(json!.textContent!)).toMatchObject({ handoffId: "rh_0000000000000001" });
    expect(fx.calls.filter((call) => call.path === "/api/research-t3/tasks/rt_0000000000000002/handoff")).toHaveLength(1);
  });

  it("never offers same-thread for another provider", async () => {
    const claude = { instanceId: "claudeAgent", model: "claude-test" };
    server({ binding: bound({ modelPolicy: { defaultSelection: claude, allowedSelections: [claude] } }), tasks: [first] });
    await render();
    const [, strategy] = [...host.querySelectorAll<HTMLSelectElement>("[data-research-task-switch] select")];
    expect(strategy!.value).toBe("handoff");
    expect(strategy!.querySelector<HTMLOptionElement>('option[value="same-thread"]')!.disabled).toBe(true);
    vi.stubGlobal("confirm", () => true);
    await click(buttons(host, "Apply model switch")[0]);
    expect(posts()).toEqual([["/api/research-t3/tasks/rt_0000000000000001/switch", { modelSelection: claude, strategy: "handoff" }]]);
    vi.unstubAllGlobals();
  });

  it("hides other projects' records and says how many are still active", async () => {
    server({ tasks: [first, task({ taskId: "rt_0000000000000009", projectId: "project-other", title: OTHER_PROJECT, status: "running" })] });
    await render();
    expect(host.innerHTML).not.toContain(OTHER_PROJECT);
    expect(q("[data-research-summary]").textContent).toContain("Records from other projects are not shown: 1, of which 1 may still be active.");
  });
});

describe("the four compute operations", () => {
  it("are separate buttons with separate confirmations and routes, and Cancel sends nothing", async () => {
    server({ experiments: [experiment()] });
    await render();
    const card = q('[data-research-experiment="exp_0000000000000001"]');
    const labels = [...card.querySelectorAll("[data-research-action]")].map((button) => button.textContent);
    expect(labels).toEqual(["Stop compute job", "Terminate cloud instance", "Check billing stopped", "Remove from tracking"]);
    const titles: string[] = [];
    for (const action of ["cancel", "terminate", "verify", "untrack"]) {
      await click(card.querySelector(`[data-research-action="${action}"]`));
      titles.push(dialog()!.querySelector("h2")!.textContent!);
      await click(buttons(dialog()!, "Cancel")[0]);
      expect(dialog()).toBeNull();
    }
    expect(new Set(titles).size).toBe(4);
    expect(posts()).toEqual([]);
    for (const action of ["cancel", "terminate", "verify", "untrack"]) {
      await click(card.querySelector(`[data-research-action="${action}"]`));
      await click([...dialog()!.querySelectorAll("button")].at(-1));
      if (action === "verify") expect(card.textContent).toContain("The provider did not confirm it. Billing is still unknown.");
    }
    const base = "/api/research-compute/experiments/exp_0000000000000001";
    expect(posts()).toEqual([[`${base}/cancel`, {}], [`${base}/terminate-instance`, { confirm: true }], [`${base}/verify-billing-stopped`, {}], [`${base}/untrack`, {}]]);
  });

  it("offers only what the provider declares, and shows a refusal", async () => {
    server({ experiments: [experiment({ provider: "ssh" })] }, (call) => call.method === "POST" ? new ApiError("This provider does not support job cancellation.", 501, { code: "unsupported" }) : undefined);
    await render();
    const card = q("[data-research-experiment]");
    expect([...card.querySelectorAll("[data-research-action]")].map((button) => button.getAttribute("data-research-action"))).toEqual(["cancel", "untrack"]);
    await click(card.querySelector('[data-research-action="cancel"]'));
    await click([...dialog()!.querySelectorAll("button")].at(-1));
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("does not support job cancellation");
    await openDetails(card);
    expect(card.textContent).toContain("no instance or billing check");
  });

  it("offers instance operations for a registered instance with no job", async () => {
    server({ resources: [{ id: "cr_0000000000000002", name: "Idle pod", provider: "runpod", instanceState: "configured", billingStop: "not-checked" }] });
    await render();
    const row = q('[data-research-instance="cr_0000000000000002"]');
    await click(row.querySelector('[data-research-action="terminate"]'));
    await click([...dialog()!.querySelectorAll("button")].at(-1));
    expect(posts()).toEqual([["/api/research-compute/resources/cr_0000000000000002/terminate", { confirm: true }]]);
  });

  it("flags anomalies and says when and how the state was last checked", async () => {
    server({ experiments: [
      experiment({ status: "failed", error: "An OOM or NaN/Inf marker was found in the job log." }),
      experiment({ id: "exp_0000000000000002", status: "stalled" }),
      experiment({ id: "exp_0000000000000003", status: "unknown", connectionState: "unknown", syncEvidence: "transport-error" }),
    ] });
    await render();
    expect([...host.querySelectorAll("[data-research-flag]")].map((flag) => flag.getAttribute("data-research-flag")).sort()).toEqual(["connection", "marker", "stalled"]);
    expect(fact(q('[data-research-experiment="exp_0000000000000003"]'), "checked")).toContain("connection error");
  });
});

describe("cost", () => {
  it("keeps limit, estimated, measured and unknown apart", async () => {
    server({ policy: { periodDays: 30, periodBudgetUsd: 100, maxJobUsd: null, allowedResourceIds: [] }, experiments: [experiment(), experiment({ id: "exp_0000000000000002", estimatedCostUsd: 4, actualCostUsd: 1.25 })] });
    await render();
    const cost = q("[data-research-cost]");
    expect(fact(cost, "limit")).toContain("$100.00 per 30 days");
    expect(fact(cost, "estimated")).toContain("$6.50 (jobs with an estimate: 2 of 2)");
    expect(fact(cost, "measured")).toContain("$1.25 (1 of 2 jobs)");
    expect(fact(cost, "unknown-cost")).toContain("Jobs with no estimate: 0. Jobs with an estimate but no settled cost: 1");
    expect(cost.textContent).toContain("can arrive late");
    expect(cost.textContent).toContain("RunPod volume");
  });

  it("says which jobs the estimate covers and why a cost is unknown", async () => {
    server({ experiments: [experiment({ estimatedCostUsd: 1.25 }), experiment({ id: "exp_0000000000000002", estimatedCostUsd: null })] });
    await render();
    const cost = q("[data-research-cost]");
    expect(fact(cost, "estimated")).toContain("$1.25 (jobs with an estimate: 1 of 2)");
    expect(fact(cost, "unknown-cost")).toContain("Jobs with no estimate: 1. Jobs with an estimate but no settled cost: 1");
  });

  it("invents no amount when nothing is recorded", async () => {
    server({ experiments: [experiment({ estimatedCostUsd: null })] });
    await render();
    const cost = q("[data-research-cost]");
    expect(fact(cost, "limit")).toContain("No limit set");
    expect(fact(cost, "estimated")).toContain("Not recorded");
    expect(fact(cost, "measured")).toContain("Not recorded");
    expect(cost.textContent).not.toContain("$");
    expect(costSummary([], [], 30, NOW)).toMatchObject({ estimated: null, measured: null, reserved: null });
  });
});

describe("metrics", () => {
  it("draws only recorded values and names the rest as unknown", async () => {
    const sample = (at: number, loss: number | null) => ({ at, values: { loss, gpuUtilizationPct: null } });
    server({ experiments: [experiment({ metricHistory: [sample(1000, 0.9), sample(2000, null), sample(3000, 0.4)] })] });
    await render();
    await openDetails(q("[data-research-experiment]"));
    const charts = [...host.querySelectorAll("[data-research-chart]")];
    expect(charts.map((chart) => chart.getAttribute("data-research-chart"))).toEqual(["loss"]);
    expect(charts[0]!.querySelectorAll("circle")).toHaveLength(2);
    expect([...charts[0]!.querySelectorAll("td:last-child")].map((cell) => cell.textContent)).toEqual(["0.9", "0.4"]);
    const missing = q("[data-research-not-collected]").textContent!;
    expect(missing).toContain("GPU use");
    expect(missing).not.toContain("Loss");
    expect(missing).not.toMatch(/\d/);
    expect(q("[data-research-artifacts]").textContent).toContain("Artifacts: not collected (unknown).");
  });

  it("shows no chart at all with no history", async () => {
    server({ experiments: [experiment()] });
    await render();
    await openDetails(q("[data-research-experiment]"));
    expect(host.querySelector("[data-research-chart]")).toBeNull();
    expect(host.querySelector("[data-research-metrics] svg")).toBeNull();
  });
});

describe("secrets and scope", () => {
  it("never renders or keeps a secret or another Bot's record", async () => {
    server({
      tasks: [task({ accessToken: TOKEN, operations: [{ operationId: "op_00000000000000000000000000000001", status: "accepted", retryable: false, trackingReleased: false, message: APIKEY }] })],
      experiments: [experiment(), experiment({ id: "exp_0000000000000009", botId: "intruder", title: OTHER_BOT })],
      resources: [{ id: "cr_0000000000000002", name: "Pod", provider: "runpod", instanceState: "configured", billingStop: "not-checked", target: { identityFile: SSHKEY }, apiKey: APIKEY }],
    });
    await render();
    await openDetails(host);
    for (const canary of CANARIES) expect(document.body.innerHTML).not.toContain(canary);
    expect(fx.calls.some((call) => /research-compute\/resources/.test(call.path))).toBe(false);
    const kept = JSON.stringify([keepTask(task() as never), keepExperiment(experiment() as never),
      keepBudget({ policy: null, resources: [{ id: "cr_1", name: "n", provider: "ssh", instanceState: "x", billingStop: "y", target: { identityFile: SSHKEY } } as never] })]);
    for (const canary of CANARIES) expect(kept).not.toContain(canary);
  });
});

describe("narrow windows", () => {
  it("lets every block shrink and wrap at 420px", async () => {
    server({ tasks: [task({ title: "a".repeat(200) })], experiments: [experiment({ metricHistory: [{ at: 1, values: { loss: 1 } }] })] });
    host.style.width = "420px";
    await render();
    await openDetails(host);
    const view = q("[data-research-management]");
    expect(view.className).toContain("min-w-0");
    for (const section of view.querySelectorAll(":scope > section")) expect(section.className).toContain("min-w-0");
    expect(view.innerHTML).not.toMatch(/(^|[\s"])(min-)?w-\[\d/);
    const chart = view.querySelector("[data-research-chart] svg")!.getAttribute("class");
    expect(chart).toContain("w-full");
    expect(chart).toContain("max-w-[300px]");
    expect(view.querySelector(`[title="${"a".repeat(200)}"]`)!.className).toContain("truncate");
  });
});

describe("side-panel legibility", () => {
  const long = "thread-" + "abcdef".repeat(12);

  it("wraps values instead of cutting them, and keeps lineage ids whole", async () => {
    server({ tasks: [task({ threadId: long, handoffToTaskIds: ["rt_0000000000000002"] }), task({ taskId: "rt_0000000000000002", threadId: "thread-second-0002", handoffFromTaskId: "rt_0000000000000001" })],
      experiments: [experiment({ remoteJobId: long })] });
    await render();
    await openDetails(host);
    for (const row of host.querySelectorAll("[data-research-fact]")) {
      for (const span of row.querySelectorAll(":scope > span")) {
        expect(span.className).toContain("break-words");
        expect(span.className).not.toContain("truncate");
      }
    }
    const model = q('[data-research-fact="summary-model"] > span:last-child');
    expect(model.title).toBe(model.textContent);
    const lineage = [...host.querySelectorAll("[data-research-lineage]")];
    expect(lineage).toHaveLength(2);
    for (const line of lineage) {
      expect(line.outerHTML).not.toContain("break-all");
      expect([...line.querySelectorAll("span")].map((span) => span.className)).toEqual(["whitespace-nowrap", "whitespace-nowrap"]);
    }
  });

  it("puts destructive text on the card, not the button wash", async () => {
    server({ tasks: [task({ status: "running" })], experiments: [experiment()] });
    await render();
    await openDetails(host);
    for (const button of [q("[data-research-stop]"), q('[data-research-action="terminate"]')]) {
      expect(button.className).toContain("!bg-transparent");
      expect(button.className).toContain("text-danger");
    }
  });

  it("gives dropdowns and text boxes a focus ring", async () => {
    await render();
    const classes = q("[data-research-t3]").className;
    expect(classes).toContain("data-select-trigger");
    expect(classes).toContain("focus-visible]:ring-2");
    expect(classes).toContain("focus-visible]:ring-focus");
  });
});

describe("IDs, long labels and sync phrases", () => {
  const twinA = "thread-shared-prefix-aaaa", twinB = "thread-shared-prefix-bbbb";

  it("keeps same-prefix IDs apart in tooltips and copies the ID only", async () => {
    server({ tasks: [task({ threadId: twinA, handoffToTaskIds: ["rt_0000000000000002"] }), task({ taskId: "rt_0000000000000002", threadId: twinB, handoffFromTaskId: "rt_0000000000000001" })], experiments: [experiment()] });
    await render();
    const line = q('[data-research-task="rt_0000000000000001"] [data-research-lineage]');
    expect([...line.querySelectorAll("span")].map((span) => [span.textContent, span.title])).toEqual([["thread-s…", twinA], ["thread-s…", twinB]]);
    await openDetails(host);
    for (const [kind, id] of [["thread", twinA], ["task", "rt_0000000000000001"], ["project", PROJECT], ["experiment", "exp_0000000000000001"]] as const) {
      const button = host.querySelector<HTMLButtonElement>(`button[data-research-copy="${kind}"][aria-label="Copy ${kind} ID ${id}"]`)!;
      expect(button.tabIndex).toBe(0);
      copy.copied = [];
      await click(button);
      expect(copy.copied).toEqual([id]);
    }
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("says when copying failed and leaves the whole ID readable", async () => {
    server({ tasks: [task()] });
    copy.result = "failed";
    await render();
    await click(q('[data-research-fact="summary-project"] button[data-research-copy="project"]'));
    expect(q('[data-research-fact="summary-project"] [role="alert"]').textContent).toContain(PROJECT);
  });

  it("lets the dropdown labels and the experiment title wrap", async () => {
    const selection = { instanceId: "claudeAgent", model: "claude-test-with-a-long-model-name" };
    server({ binding: bound({ modelPolicy: { defaultSelection: selection, allowedSelections: [selection] } }), tasks: [task()], experiments: [experiment()] });
    await render();
    const triggers = [...host.querySelectorAll("[data-research-task-switch] [data-select-trigger]")];
    expect(triggers).toHaveLength(2);
    for (const trigger of triggers) {
      expect(trigger.getAttribute("title")).toBe(trigger.textContent);
      expect(trigger.querySelector("span")!.className).toContain("break-words");
      expect(trigger.querySelector("span")!.className).not.toContain("truncate");
      expect(trigger.className).not.toMatch(/(^| )(absolute|h-7)( |$)/);
    }
    const title = q('[data-research-experiment] p[title="Train small model"]');
    expect(title.className).toContain("break-words");
    expect(title.className).not.toContain("truncate");
  });

  it.each([
    ["launch-response", "launch reply"],
    ["thread-read", "thread read"],
    ["project-thread-list", "project thread list"],
    ["send-response", "message reply"],
    ["transport-error", "connection error"],
  ])("says %s in words and keeps the code in the tooltip", async (code, words) => {
    server({ tasks: [task({ connectionState: "connected", lastSyncAt: "2026-12-21T00:00:00.000Z", syncEvidence: code })] });
    await render();
    const sync = q('[data-research-fact="sync"]');
    expect(sync.textContent).toContain("connected · ");
    expect(sync.textContent).toContain(words);
    expect(sync.textContent).not.toContain(code);
    expect(sync.querySelector(`[title="${code}"]`)?.textContent).toBe(words);
  });
});

describe("owner task controls", () => {
  const running = task({ status: "running" });
  const taskPath = "/api/research-t3/tasks/rt_0000000000000001";
  const open = async (state: State, over?: (call: Call) => unknown) => {
    server(state, over);
    await render();
    const card = q('[data-research-task="rt_0000000000000001"]');
    await openDetails(card);
    return card;
  };
  const type = async (area: HTMLTextAreaElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const area = (card: HTMLElement) => card.querySelector("textarea")!;

  it("sends a follow-up to the task's thread and clears the text on success", async () => {
    const card = await open({ tasks: [running] });
    const send = buttons(card, "Send instruction")[0]!;
    expect(send.disabled).toBe(true);
    expect(send.className).toContain("disabled:opacity-70");
    expect(document.getElementById(send.getAttribute("aria-describedby")!)?.textContent).toBe("Type an instruction to send it.");
    await type(area(card), "  Also report the loss.  ");
    await click(buttons(card, "Send instruction")[0]);
    expect(posts()).toEqual([[`${taskPath}/message`, { message: "Also report the loss." }]]);
    expect(area(card).value).toBe("");
    expect(card.textContent).toContain("Instruction sent.");
  });

  it("keeps the text and shows the server's error", async () => {
    const card = await open({ tasks: [running] }, (call) => call.path.endsWith("/message") ? new ApiError("A previous follow-up is unresolved.", 409, { code: "launch_outstanding" }) : undefined);
    await type(area(card), "Try again");
    await click(buttons(card, "Send instruction")[0]);
    expect(card.querySelector('[data-research-follow-up] [role="alert"]')?.textContent).toBe("A previous follow-up is unresolved.");
    expect(area(card).value).toBe("Try again");
  });

  it("does not report an unconfirmed delivery as sent", async () => {
    const card = await open({ tasks: [running] }, (call) => call.path.endsWith("/message") ? { operationId: "op_1", status: "unknown", outcomeUnknown: true } : undefined);
    await type(area(card), "Maybe");
    await click(buttons(card, "Send instruction")[0]);
    expect(area(card).value).toBe("Maybe");
    expect(card.textContent).toContain("Delivery is not confirmed.");
    expect(card.textContent).not.toContain("Instruction sent.");
  });

  it("is disabled while the request is in flight", async () => {
    let finish: (value: unknown) => void = () => {};
    const card = await open({ tasks: [running] }, (call) => call.path.endsWith("/message") ? new Promise((resolve) => { finish = resolve; }) : undefined);
    await type(area(card), "Slow one");
    await click(buttons(card, "Send instruction")[0]);
    expect(area(card).disabled).toBe(true);
    expect(buttons(card, "Send instruction")[0]!.disabled).toBe(true);
    await act(async () => { finish({}); });
    await settle();
    expect(area(card).disabled).toBe(false);
    expect(posts()).toHaveLength(1);
  });

  it.each([
    [{ status: "unknown" }, "state is unknown"],
    [{ status: "pending-launch", hasThread: false, threadId: undefined }, "no research thread yet"],
    [{ status: "waiting-input" }, "waits for approval"],
  ])("offers no composer for %o", async (over, reason) => {
    const card = await open({ tasks: [task(over)] });
    expect(card.querySelector("textarea")).toBeNull();
    expect(card.querySelector("[data-research-follow-up]")?.textContent).toContain(reason);
  });

  it("stops a research run only after a confirmation that leaves compute jobs alone", async () => {
    const card = await open({ tasks: [running], experiments: [experiment()] });
    await click(card.querySelector("[data-research-stop]"));
    expect(dialog()!.textContent).toContain("It does not stop compute jobs");
    await click(buttons(dialog()!, "Cancel")[0]);
    expect(posts()).toEqual([]);
    await click(card.querySelector("[data-research-stop]"));
    await click([...dialog()!.querySelectorAll("button")].at(-1));
    expect(posts()).toEqual([[`${taskPath}/stop`, {}]]);
    expect(card.querySelector("[data-research-stop]")!.textContent).toBe("Stop research run");
  });

  it("shows a refused stop inline, and offers no stop for a finished task", async () => {
    const card = await open({ tasks: [running] }, (call) => call.path.endsWith("/stop") ? new ApiError("This task cannot be stopped while it is completed.", 409, { code: "conflict" }) : undefined);
    await click(card.querySelector("[data-research-stop]"));
    await click([...dialog()!.querySelectorAll("button")].at(-1));
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("cannot be stopped");
    act(() => root.unmount());
    root = createRoot(host);
    expect((await open({ tasks: [task()] })).querySelector("[data-research-stop]")).toBeNull();
  });

  const RAW = "CANARY-raw-line-1\n  <img src=x onerror=alert(1)> **kept**";
  const page = (position: number, text: string, more: boolean) => ({ thread: { token: TOKEN, worktreePath: SSHKEY }, nextPosition: position, hasMore: more,
    items: [{ position, from: "assistant", text, truncated: more, secret: APIKEY }] });
  const reads = () => fx.calls.filter((call) => call.path.includes("/read")).map((call) => call.path);

  it("loads raw output only on demand, pages it, and renders it as text apart from the handoff", async () => {
    const card = await open({ tasks: [task({ handoffId: "rh_0000000000000001" })] },
      (call) => call.path === `${taskPath}/read` ? page(4, RAW, true) : call.path === `${taskPath}/read?after=4` ? page(9, "second page", false) : undefined);
    expect(reads()).toEqual([]);
    await click(buttons(card, "View saved handoff")[0]);
    await click(buttons(card, "Load raw output")[0]);
    const raw = card.querySelector<HTMLElement>("[data-research-raw]")!;
    expect(raw.querySelector("pre")!.textContent).toBe(RAW);
    expect(raw.querySelector("img")).toBeNull();
    expect(raw.innerHTML).not.toContain("max-h-");
    expect(raw.innerHTML).not.toContain("overflow-auto");
    expect(raw.querySelector("[data-research-truncated]")?.textContent).toContain("Truncated");
    await click(buttons(raw, "Load more")[0]);
    expect(reads()).toEqual([`${taskPath}/read`, `${taskPath}/read?after=4`]);
    expect([...raw.querySelectorAll("pre")].map((pre) => pre.textContent)).toEqual([RAW, "second page"]);
    expect(buttons(raw, "Load more")).toEqual([]);
    const handoff = card.querySelector<HTMLElement>("[data-research-handoff]")!;
    expect(handoff.textContent).not.toContain("CANARY-raw-line-1");
    expect(raw.textContent).not.toContain("# Raw handoff");
    expect(handoff.contains(raw) || raw.contains(handoff)).toBe(false);
    for (const canary of CANARIES) expect(document.body.innerHTML).not.toContain(canary);
  });

  it("shows a read error inline", async () => {
    const card = await open({ tasks: [running] }, (call) => call.path.includes("/read") ? new ApiError("Nothing answered.", 502, { code: "unreachable" }) : undefined);
    await click(buttons(card, "Load raw output")[0]);
    expect(card.querySelector('[data-research-raw] [role="alert"]')?.textContent).toBe("Nothing answered.");
  });
});
