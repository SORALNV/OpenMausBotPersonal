import { describe, expect, it } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import { createUndoRoutes, type UndoRouteDeps } from "./undo.ts";

type RouteArgs = Parameters<ReturnType<typeof createUndoRoutes>>[0];

const MAC_OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const PHONE: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" };

async function undoFrom(auth: RequestAuth, headers: Record<string, string> = {}) {
  const calls: boolean[] = [];
  const deps: UndoRouteDeps = {
    refusal: () => null,
    undo: (_auth, _res, _threadId, _requestId, companion) => { calls.push(companion); },
  };
  const route = createUndoRoutes(deps);
  const args = {
    req: { headers }, res: {}, path: "/api/threads/thread-1/undo", method: "POST", auth,
    readBody: async () => ({ requestId: "req-1" }),
    json: () => undefined,
  } as unknown as RouteArgs;
  await route(args);
  return calls;
}

describe("undo route", () => {
  it("tells the undo that the request came from a paired phone", async () => {
    expect(await undoFrom(PHONE)).toEqual([true]);
  });

  it("tells the undo that the Mac's owner is not a phone", async () => {
    expect(await undoFrom(MAC_OWNER)).toEqual([false]);
  });

  it("counts the companion header as a phone", async () => {
    expect(await undoFrom(MAC_OWNER, { "x-openmausbot-companion": "1" })).toEqual([true]);
  });
});
