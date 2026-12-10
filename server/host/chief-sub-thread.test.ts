import { describe, expect, it, vi } from "vitest";

import "../server-line-packs.ts";
import { SUB_THREAD_MODELS } from "../sub-threads.ts";
import { createChiefNotices, SUB_THREAD_LUNA_LEAD, SUB_THREAD_RETRY_LEAD, SUB_THREAD_SOL_LEAD, type ChiefNoticeDeps } from "./chief-notices.ts";

const CRASH = "claude exited 3 before result: fake-claude: simulated crash before result";

function fixture(over: Partial<ChiefNoticeDeps> = {}) {
  const bots = [
    { id: "chief", name: "Clive", chiefOfStaff: true, section: "Ops", threadId: "chief-main", tasks: [] as Array<Record<string, unknown>> },
    { id: "ada", name: "Ada", section: "Ops", threadId: "ada-main", tasks: [
      { threadId: "ada-main", title: "Ada" },
      { threadId: "ada-sub", title: "[sub] Draft", subThread: true, openedBy: { botId: "ada", name: "Ada", at: 1, threadId: "ada-main" } },
      { threadId: "ada-job", title: "Invoices" },
    ] },
  ];
  const lines = new Map<string, Array<Record<string, unknown>>>();
  const store = {
    bots, bot: (id: string) => bots.find((one) => one.id === id),
    tasks: (id: string) => bots.find((one) => one.id === id)?.tasks ?? [],
    taskByThread: (id: string, threadId: string) => bots.find((one) => one.id === id)?.tasks.find((task) => task.threadId === threadId),
    groupByThread: () => undefined,
    createTask: (id: string, title: string) => {
      const task = { threadId: `notices-${Math.random()}`, title };
      bots.find((one) => one.id === id)!.tasks.push(task);
      return task;
    },
    appendMessage: (threadId: string, row: Record<string, unknown>) => {
      const line = { ...row, at: Date.now() };
      lines.set(threadId, [...(lines.get(threadId) ?? []), line]);
      return line;
    },
    patchTask: (botId: string, threadId: string, patch: Record<string, unknown>) => {
      patches.push({ botId, threadId, ...patch });
      return true;
    },
    messagesFor: (threadId: string) => lines.get(threadId) ?? [],
    activePath: (threadId: string) => lines.get(threadId) ?? [],
  };
  const patches: Array<Record<string, unknown>> = [];
  const startTurn = vi.fn(async (_botId: string, text: string, opts: { threadId: string; peerAsk?: unknown }) => {
    store.appendMessage(opts.threadId, { role: "user", kind: "text", text, peerAsk: opts.peerAsk });
  });
  const told: unknown[] = [];
  const notices = createChiefNotices({
    store: store as never, notify: (n) => told.push(n), threadBusy: () => false, botAtThreadCapacity: () => false,
    groupTurnActive: () => false, startTurn, assignerOf: () => undefined, schedule: (run) => run(), ...over,
  });
  const turnsOf = (botId: string) => startTurn.mock.calls.filter(([id]) => id === botId).map(([, text, opts]) => ({ text, threadId: opts.threadId }));
  const linesIn = (threadId: string) => lines.get(threadId) ?? [];
  const patchesOf = () => patches.map(({ botId: _botId, threadId: _threadId, ...patch }) => ({ ...patch }));
  return { notices, store, startTurn, turnsOf, told, linesIn, patches: patchesOf, chief: bots[0]!, ada: bots[1]! };
}

describe("a sub-thread's own failure handling", () => {
  it("tells the thread that opened it with one line, and starts no turn and tells nobody else", () => {
    const f = fixture();
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH, facts: { stopReason: "interrupted" } });
    const line = f.linesIn("ada-main").at(-1) as { tool?: { name?: string; ok?: boolean }; threadRef?: { threadId?: string } };
    expect(line.tool?.ok).toBe(false);
    expect(line.tool?.name).toContain('Sub-thread "[sub] Draft" stopped without finishing');
    expect(line.tool?.name).toContain(CRASH);
    expect(line.threadRef?.threadId).toBe("ada-sub");
    expect(f.startTurn).not.toHaveBeenCalled();
    expect(f.told).toEqual([]);
    expect(f.turnsOf("chief")).toEqual([]);
    // The worker's own thread stays untouched by the notice path.
    expect(f.linesIn("ada-sub")).toEqual([]);
  });

  it("climbs the restart chain — same worker, then luna, then sol — and only then reports to the opener", () => {
    const f = fixture();
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toEqual([{ threadId: "ada-sub", text: expect.stringContaining(SUB_THREAD_RETRY_LEAD) }]);
    expect(f.turnsOf("ada")[0]!.text).toContain("Continue the request above from where it stopped");
    expect(f.patches()).toEqual([]);
    expect(f.linesIn("ada-main")).toEqual([]);
    // The same-worker restart fails: it moves up to luna and starts again.
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(2);
    expect(f.turnsOf("ada")[1]!.text).toContain(SUB_THREAD_LUNA_LEAD);
    expect(f.patches()).toEqual([{ modelSelection: SUB_THREAD_MODELS.luna }]);
    // The luna run fails too: it moves up to the strong worker and starts again.
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(3);
    expect(f.turnsOf("ada")[2]!.text).toContain(SUB_THREAD_SOL_LEAD);
    expect(f.patches()).toEqual([{ modelSelection: SUB_THREAD_MODELS.luna }, { modelSelection: SUB_THREAD_MODELS.strong }]);
    // The strong run fails too: the opener hears now, and nothing starts again.
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(3);
    const line = f.linesIn("ada-main").at(-1) as { tool?: { name?: string } };
    expect(line.tool?.name).toContain("stopped again after its automatic restart");
  });

  it("climbs a Mistral Vibe worker's run the same way — same worker once, then luna, then sol", () => {
    const f = fixture();
    const sub = f.ada.tasks.find((task) => task.threadId === "ada-sub") as Record<string, unknown>;
    sub.modelSelection = { ...SUB_THREAD_MODELS.vibeFlash };
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(1);
    expect(f.turnsOf("ada")[0]!.text).toContain(SUB_THREAD_RETRY_LEAD);
    expect(f.patches()).toEqual([]);
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(2);
    expect(f.turnsOf("ada")[1]!.text).toContain(SUB_THREAD_LUNA_LEAD);
    expect(f.patches()).toEqual([{ modelSelection: SUB_THREAD_MODELS.luna }]);
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(3);
    expect(f.turnsOf("ada")[2]!.text).toContain(SUB_THREAD_SOL_LEAD);
    expect(f.patches()).toEqual([{ modelSelection: SUB_THREAD_MODELS.luna }, { modelSelection: SUB_THREAD_MODELS.strong }]);
    // The strong run fails too: the opener hears now, and nothing starts again.
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(3);
    expect(f.linesIn("ada-main")).toHaveLength(1);
  });

  it("climbs straight from luna to sol when the worker was created on luna, and never past sol", () => {
    const f = fixture();
    const sub = f.ada.tasks.find((task) => task.threadId === "ada-sub") as Record<string, unknown>;
    sub.modelSelection = { ...SUB_THREAD_MODELS.luna };
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(1);
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(2);
    expect(f.turnsOf("ada")[1]!.text).toContain(SUB_THREAD_SOL_LEAD);
    expect(f.patches()).toEqual([{ modelSelection: SUB_THREAD_MODELS.strong }]);
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(2);
    expect(f.linesIn("ada-main")).toHaveLength(1);
  });

  it("never climbs past a worker that already runs the strong model: one retry, then the opener hears", () => {
    const f = fixture();
    const sub = f.ada.tasks.find((task) => task.threadId === "ada-sub") as Record<string, unknown>;
    sub.modelSelection = { ...SUB_THREAD_MODELS.strong };
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(1);
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH });
    expect(f.turnsOf("ada")).toHaveLength(1);
    expect(f.patches()).toEqual([]);
    expect(f.linesIn("ada-main")).toHaveLength(1);
  });

  it.each<[string, { detail: string; facts?: Record<string, unknown> }]>([
    ["a stop someone pressed", { detail: CRASH, facts: { stopReason: "interrupted" } }],
    ["an AI that declined", { detail: "stopped (stop reason: refusal).", facts: { stopReason: "refusal" } }],
    ["a tool call the person denied", { detail: "tool operations failed", facts: { stopReason: "tool_error" } }],
  ])("never restarts %s: the opener hears at once", (_what, failure) => {
    const f = fixture();
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", ...failure } as never);
    expect(f.startTurn).not.toHaveBeenCalled();
    expect(f.linesIn("ada-main")).toHaveLength(1);
  });

  it("restarts a stall the watchdog stopped, once, where a teammate's thread would only report", () => {
    const f = fixture();
    f.notices.reportIncident({ kind: "stalled", bot: f.ada as never, threadId: "ada-sub", detail: "no activity for 20 minutes — the turn was stopped" });
    expect(f.turnsOf("ada")).toHaveLength(1);
    expect(f.turnsOf("ada")[0]!.threadId).toBe("ada-sub");
    expect(f.turnsOf("chief")).toEqual([]);
  });

  it("skips the notice when the opener's thread is gone", () => {
    const f = fixture();
    f.ada.tasks = f.ada.tasks.filter((task) => task.threadId !== "ada-main");
    f.notices.reportIncident({ kind: "failed", bot: f.ada as never, threadId: "ada-sub", detail: CRASH, facts: { stopReason: "interrupted" } });
    expect(f.startTurn).not.toHaveBeenCalled();
    expect(f.told).toEqual([]);
    expect(f.linesIn("ada-main")).toEqual([]);
  });
});
