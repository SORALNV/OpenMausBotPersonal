import { describe, expect, it } from "vitest";

import { MAX_SUB_THREADS, SUB_THREAD_MODELS, subThreadsRoute } from "./sub-threads.ts";

interface Body {
  action: string;
  title?: string;
  message?: string;
  model_selection?: unknown;
  report_back?: boolean;
}

function fixture(over: { reject?: (selection: { instanceId: string; model: string }) => string | null } = {}) {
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
      const pick = raw as { instanceId: string; model: string };
      const refused = over.reject?.(pick);
      return refused ? { ok: false as const, error: refused } : { ok: true as const, selection: pick };
    },
    ownThreads: { refusal: () => null },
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

describe("the sub-threads create model policy", () => {
  it("runs a create without model_selection on the cheap default worker", async () => {
    const f = fixture();
    const r = await f.call({ action: "create", title: "T", message: "Do the work." });
    expect(r.status).toBe(201);
    expect(f.asked).toEqual([SUB_THREAD_MODELS.default]);
    expect(f.created()!.modelSelection).toEqual(SUB_THREAD_MODELS.default);
  });

  it("climbs the chain only as far as it must: deepseek, then luna", async () => {
    const down = fixture({ reject: (sel) => sel.model === SUB_THREAD_MODELS.default.model ? "flash is down" : null });
    const deep = await down.call({ action: "create", title: "T", message: "Do the work." });
    expect(deep.status).toBe(201);
    expect(down.created()!.modelSelection).toEqual(SUB_THREAD_MODELS.deepseek);

    const both = fixture({ reject: (sel) => sel.model === SUB_THREAD_MODELS.default.model || sel.model === SUB_THREAD_MODELS.deepseek.model ? "mistral is down" : null });
    const luna = await both.call({ action: "create", title: "T", message: "Do the work." });
    expect(luna.status).toBe(201);
    expect(both.created()!.modelSelection).toEqual(SUB_THREAD_MODELS.luna);
  });

  it("refuses the create outright when the whole chain is unavailable", async () => {
    const f = fixture({ reject: () => "no engines today" });
    const r = await f.call({ action: "create", title: "T", message: "Do the work." });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("no engines today");
  });

  it("accepts an explicit strong-worker pick and refuses every other model by name", async () => {
    const strong = fixture();
    const ok = await strong.call({ action: "create", title: "T", message: "Do the work.", model_selection: SUB_THREAD_MODELS.strong });
    expect(ok.status).toBe(201);
    expect(strong.created()!.modelSelection).toEqual(SUB_THREAD_MODELS.strong);

    const f = fixture();
    const r = await f.call({ action: "create", title: "T", message: "Do the work.", model_selection: { instanceId: "antigravity", model: "gemini-4-hydrogen" } });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("one of four workers");
    expect(f.created()).toBeNull();
  });

  it("keeps the four-slot limit", () => {
    expect(MAX_SUB_THREADS).toBe(4);
  });
});
