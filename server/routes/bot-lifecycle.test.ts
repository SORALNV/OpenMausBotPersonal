import { describe, expect, it } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import { RESEARCH_BOUND_DELETE_REFUSAL } from "../research-t3/delete-guard.ts";
import { createBotLifecycleRoutes, type BotLifecycleRouteDeps } from "./bot-lifecycle.ts";

type RouteArgs = Parameters<ReturnType<typeof createBotLifecycleRoutes>>[0];

const MAC_OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const PHONE: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" };

function harness(opts: { bound?: string[]; refuse?: string | null } = {}) {
  const deleted: string[] = [];
  const deps = {
    store: { bots: [] },
    routines: () => null,
    interruptAllDirectThreads: async () => {},
    cancelDirectTurnDispatch: () => undefined,
    revokeInternalCapabilitiesForThread: () => {},
    groupTurnsForBot: () => [],
    cancelGroupTurnOperations: () => {},
    runningTurnInstance: () => undefined,
    closeOpenApprovals: () => {},
    deleteBotWithLifecycle: async (botId: string) => {
      deleted.push(botId);
      return { status: 200, body: { ok: true } };
    },
    deleteRefusal: () => opts.refuse ?? null,
    researchBound: (botId: string) => (opts.bound ?? []).includes(botId),
  } as unknown as BotLifecycleRouteDeps;
  const route = createBotLifecycleRoutes(deps);
  const remove = async (botId: string, auth: RequestAuth, headers: Record<string, string> = {}) => {
    const sent: { status?: number; body?: Record<string, unknown> } = {};
    const args = {
      req: { headers }, res: {}, path: `/api/bots/${botId}`, method: "DELETE", auth,
      json: (_res: unknown, status: number, body: Record<string, unknown>) => { sent.status = status; sent.body = body; },
    } as unknown as RouteArgs;
    await route(args);
    return sent;
  };
  return { remove, deleted };
}

describe("deleting a bot from its route", () => {
  it("refuses a paired phone for a bot that Research T3 is bound to, and deletes nothing", async () => {
    const h = harness({ bound: ["bot-a"] });
    const sent = await h.remove("bot-a", PHONE);
    expect(sent.status).toBe(409);
    expect(sent.body).toEqual({ error: RESEARCH_BOUND_DELETE_REFUSAL, code: "research_bound" });
    expect(h.deleted).toEqual([]);
  });

  it("counts the companion header alone as a phone", async () => {
    const h = harness({ bound: ["bot-a"] });
    const sent = await h.remove("bot-a", MAC_OWNER, { "x-openmausbot-companion": "1" });
    expect(sent.status).toBe(409);
    expect(h.deleted).toEqual([]);
  });

  it("still lets a paired phone delete a bot with no research binding", async () => {
    const h = harness({ bound: ["bot-a"] });
    const sent = await h.remove("bot-b", PHONE);
    expect(sent.status).toBe(200);
    expect(h.deleted).toEqual(["bot-b"]);
  });

  it("still lets the Mac's owner delete a bot that is bound", async () => {
    const h = harness({ bound: ["bot-a"] });
    const sent = await h.remove("bot-a", MAC_OWNER);
    expect(sent.status).toBe(200);
    expect(h.deleted).toEqual(["bot-a"]);
  });

  it("keeps the existing refusal first: a session without admin is refused before the binding check", async () => {
    const h = harness({ bound: ["bot-a"], refuse: "forbidden: this session lacks the admin scope" });
    const sent = await h.remove("bot-a", PHONE);
    expect(sent.status).toBe(403);
    expect(h.deleted).toEqual([]);
  });
});
