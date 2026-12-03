import { describe, expect, it } from "vitest";

import { DEFAULT_SUB_THREAD_MODEL, MAX_SUB_THREADS, subThreadsRoute } from "./sub-threads.ts";
import type { TaskRecord } from "./store.ts";

interface Body {
  action: string;
  title?: string;
  message?: string;
  model_selection?: unknown;
  report_back?: boolean;
}

function fixture(over: { available?: boolean } = {}) {
  const bots = [{ id: "ada", name: "Ada", threadId: "ada-main", tasks: [] as Array<Record<string, unknown>> }];
  const asked: unknown[] = [];
  let created: { title?: string; modelSelection?: unknown } | null = null;
  const responses: Array<{ status: number; body: Record<string, unknown> }> = [];
  const res = { writeHead: () => res, end: () => res } as never;
  const deps = {
    store: { bots, bot: () => bots[0], tasks: () => bots[0]!.tasks, createSubThread: (_id: string, title?: string, modelSelection?: unknown) => { created = { title, modelSelection }; const task = { threadId: "sub-1", title, modelSelection } as unknown as Record<string, unknown>; bots[0]!.tasks.push(task); return task as unknown as TaskRecord; }, patchTask: () => true, taskByThread: () => undefined },
    sender: { id: "ada", name: "Ada" },
    fromThreadId: "ada-main",
    owner: { group: null },
    capability: { openedThreads: 0 },
    maxOpenedThreads: 8,
    checkedModelSelection: (raw: unknown) => {
      asked.push(raw);
      const pick = raw as { instanceId: string; model: string };
      return over.available === false ? { ok: false as const, error: `model instance "${pick?.instanceId}" is unavailable` } : { ok: true as const, selection: pick };
    },
    ownThreads: { refusal: () => undefined, inherited: () => ({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, approvalMode: undefined }) },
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

describe("the sub-threads create default model", () => {
  it("runs a create without model_selection on the cheap worker default", async () => {
    const f = fixture();
    const r = await f.call({ action: "create", title: "T", message: "Do the work." });
    expect(r.status).toBe(201);
    expect(f.asked).toEqual([DEFAULT_SUB_THREAD_MODEL]);
    expect(f.created()!.modelSelection).toEqual(DEFAULT_SUB_THREAD_MODEL);
  });

  it("falls back to the conversation's model when the worker default is unavailable, without an error", async () => {
    const f = fixture({ available: false });
    const r = await f.call({ action: "create", title: "T", message: "Do the work." });
    expect(r.status).toBe(201);
    expect(f.created()!.modelSelection).toEqual({ instanceId: "claude", model: "claude-sonnet-5" });
  });

  it("keeps an explicit model_selection's error an error", async () => {
    const f = fixture({ available: false });
    const r = await f.call({ action: "create", title: "T", message: "Do the work.", model_selection: { instanceId: "codex", model: "x" } });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("unavailable");
  });

  it("keeps the four-slot limit", () => {
    expect(MAX_SUB_THREADS).toBe(4);
  });
});
