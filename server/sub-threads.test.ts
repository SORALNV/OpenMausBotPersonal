import { describe, expect, it } from "vitest";

import {
  MAX_SUB_THREADS, SUB_THREAD_MODELS, SUB_THREAD_WORKERS, subThreadLimitBackups, subThreadsRoute,
} from "./sub-threads.ts";

interface Body {
  action: string;
  title?: string;
  message?: string;
  model_selection?: unknown;
  report_back?: boolean;
}

type Pick = { instanceId: string; model: string };

function fixture(over: { reject?: (selection: Pick) => string | null; held?: (selection: Pick) => boolean; cannotRun?: (selection: Pick) => string | null } = {}) {
  const bots = [{ id: "ada", name: "Ada", threadId: "ada-main", tasks: [] as Array<Record<string, unknown>> }];
  const asked: unknown[] = [];
  let created: { title?: string; modelSelection?: unknown } | null = null;
  const responses: Array<{ status: number; body: Record<string, unknown> }> = [];
  const res = { writeHead: () => res, end: () => res } as never;
  const deps = {
    store: { bots, bot: () => bots[0], tasks: () => bots[0]!.tasks, createSubThread: (_id: string, title?: string, modelSelection?: unknown) => { created = { title, modelSelection }; const task = { threadId: "sub-1", title, modelSelection } as unknown as Record<string, unknown>; bots[0]!.tasks.push(task); return task as never; }, patchTask: () => true, taskByThread: () => undefined },
    sender: { id: "ada", name: "Ada" },
    fromThreadId: "ada-main",
    owner: { group: null },
    capability: { openedThreads: 0 },
    maxOpenedThreads: 8,
    checkedModelSelection: (raw: unknown) => {
      asked.push(raw);
      const pick = raw as Pick;
      const refused = over.reject?.(pick);
      return refused ? { ok: false as const, error: refused } : { ok: true as const, selection: pick };
    },
    ...(over.held ? { held: (selection: Pick) => over.held!(selection) } : {}),
    ownThreads: { refusal: (_selection: Pick) => over.cannotRun?.(_selection) ?? null },
    modelName: () => "m",
    coordinate: async () => ({ status: 200, body: { receipts: [{ threadId: "sub-1", requestId: "r1" }] } }),
    startOrQueueOpenedThread: async () => ({ state: "running" }),
    isUnattended: () => true,
    origin: "test",
    busy: () => false,
    startedFor: () => {},
    limit: () => 4,
    readBody: async () => ({}),
    json: (_res: unknown, status: number, body: Record<string, unknown>) => { responses.push({ status, body }); return res; },
    res,
  };
  const call = async (body: Body) => {
    const d = { ...deps, readBody: async () => body } as never;
    await subThreadsRoute(d);
    return responses.at(-1)!;
  };
  return { call, deps, asked, created: () => created, responses };
}

const on = (selection: Pick) => (other: Pick) => other.instanceId === selection.instanceId && other.model === selection.model;

describe("the sub-threads create model policy", () => {
  it("runs a create without model_selection on the cheap default worker", async () => {
    const f = fixture();
    const r = await f.call({ action: "create", title: "T", message: "Do the work." });
    expect(r.status).toBe(201);
    expect(f.asked).toEqual([SUB_THREAD_MODELS.default]);
    expect(f.created()!.modelSelection).toEqual(SUB_THREAD_MODELS.default);
  });

  it("climbs the whole worker chain, one worker at a time, and stops at the first that is up", async () => {
    for (const [index, worker] of SUB_THREAD_WORKERS.entries()) {
      const down = new Set(SUB_THREAD_WORKERS.slice(0, index).map((one) => `${one.instanceId}/${one.model}`));
      const f = fixture({ reject: (selection) => down.has(`${selection.instanceId}/${selection.model}`) ? "down" : null });
      const r = await f.call({ action: "create", title: "T", message: "Do the work." });
      expect(r.status, worker.model).toBe(201);
      expect(f.created()!.modelSelection, worker.model).toEqual(worker);
    }
  });

  it("skips a worker a limit or a sign-out holds, and takes the first worker left when every one of them is held", async () => {
    const mistralHeld = fixture({ held: (selection) => selection.instanceId === "mistral" });
    const vibe = await mistralHeld.call({ action: "create", title: "T", message: "Do the work." });
    expect(vibe.status).toBe(201);
    expect(mistralHeld.created()!.modelSelection).toEqual(SUB_THREAD_MODELS.vibeFlash);

    // A held worker that is also down is passed over like any other down one.
    const flashDown = fixture({ reject: (selection) => on(SUB_THREAD_MODELS.default)(selection) ? "down" : null, held: on(SUB_THREAD_MODELS.deepseek) });
    await flashDown.call({ action: "create", title: "T", message: "Do the work." });
    expect(flashDown.created()!.modelSelection).toEqual(SUB_THREAD_MODELS.vibeFlash);

    const allHeld = fixture({ held: () => true });
    const any = await allHeld.call({ action: "create", title: "T", message: "Do the work." });
    expect(any.status).toBe(201);
    expect(allHeld.created()!.modelSelection).toEqual(SUB_THREAD_MODELS.default);
  });

  it("accepts every worker named outright, Mistral Vibe's free GLM included, and refuses every other model by name", async () => {
    for (const worker of [SUB_THREAD_MODELS.strong, SUB_THREAD_MODELS.vibeFlash, SUB_THREAD_MODELS.vibeDeepseek, SUB_THREAD_MODELS.vibeGlm,
      { instanceId: "mistralVibe", model: "zai-glm-5-3-flash-vibe-free" }]) {
      const f = fixture();
      const r = await f.call({ action: "create", title: "T", message: "Do the work.", model_selection: worker });
      expect(r.status, `${worker.instanceId}/${worker.model}`).toBe(201);
      expect(f.created()!.modelSelection).toEqual(worker);
    }
    for (const refused of [{ instanceId: "antigravity", model: "gemini-4-hydrogen" }, { instanceId: "mistralVibe", model: "mistral-large-4-0" },
      { instanceId: "mistral", model: "zai-glm-5-3" }]) {
      const f = fixture();
      const r = await f.call({ action: "create", title: "T", message: "Do the work.", model_selection: refused });
      expect(r.status).toBe(400);
      expect(String(r.body.error)).toContain("runs only on its own workers");
      expect(f.created()).toBeNull();
    }
  });

  it("skips a worker whose engine is not installed or signed out, and refuses only when none is left", async () => {
    const noVibe = (selection: Pick) => selection.instanceId === "mistralVibe" ? "its engine is unavailable" : null;
    const f = fixture({ reject: (selection) => selection.instanceId === "mistral" ? "its model is not offered" : null, cannotRun: noVibe });
    const r = await f.call({ action: "create", title: "T", message: "Do the work." });
    expect(r.status).toBe(201);
    expect(f.created()!.modelSelection).toEqual(SUB_THREAD_MODELS.luna);

    const none = fixture({ cannotRun: () => "its engine is unavailable" });
    const refused = await none.call({ action: "create", title: "T", message: "Do the work." });
    expect(refused.status).toBe(400);
    expect(String(refused.body.error)).toContain("its engine is unavailable");
    expect(none.created()).toBeNull();
  });

  it("refuses the create outright when the whole chain is unavailable", async () => {
    const f = fixture({ reject: () => "no engines today" });
    const r = await f.call({ action: "create", title: "T", message: "Do the work." });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("no engines today");
  });

  it("keeps the four-slot limit", () => {
    expect(MAX_SUB_THREADS).toBe(4);
  });
});

describe("the workers a sub-thread's limit hands over to", () => {
  it("takes the Mistral Vibe workers before Codex, leaves the strong worker out, and never the one on it now", () => {
    expect(subThreadLimitBackups(SUB_THREAD_MODELS.default)).toEqual([
      SUB_THREAD_MODELS.deepseek, SUB_THREAD_MODELS.vibeFlash, SUB_THREAD_MODELS.vibeDeepseek, SUB_THREAD_MODELS.vibeGlm, SUB_THREAD_MODELS.luna,
    ]);
    expect(subThreadLimitBackups(SUB_THREAD_MODELS.vibeGlm)).toEqual([
      SUB_THREAD_MODELS.default, SUB_THREAD_MODELS.deepseek, SUB_THREAD_MODELS.vibeFlash, SUB_THREAD_MODELS.vibeDeepseek, SUB_THREAD_MODELS.luna,
    ]);
    expect(subThreadLimitBackups(SUB_THREAD_MODELS.luna).map((worker) => worker.instanceId)).toEqual(["mistral", "mistral", "mistralVibe", "mistralVibe", "mistralVibe"]);
    for (const current of SUB_THREAD_WORKERS) expect(subThreadLimitBackups(current)).not.toContainEqual(SUB_THREAD_MODELS.strong);
    // A thread already on the strong worker keeps every other worker as its way back.
    expect(subThreadLimitBackups(SUB_THREAD_MODELS.strong)).toHaveLength(6);
  });
});
