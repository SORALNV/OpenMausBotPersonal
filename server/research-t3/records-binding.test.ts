import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PASS } from "../routes/table.ts";
import { researchFixture, type ResearchFixture } from "./testing/harness.ts";

/** The owner's records route, through the host's composed route as the server calls it. */
async function records(f: ResearchFixture, method: string, path: string, body?: unknown): Promise<{ passed: true } | { status: number; body: unknown }> {
  let sent: { status: number; body: unknown } | undefined;
  const json = (_res: unknown, status: number, payload: unknown) => { sent = { status, body: payload }; };
  const args = {
    req: { headers: {} }, res: { setHeader() {} }, url: new URL(`http://x${path}`), path, method,
    auth: { kind: "loopback", scopes: ["admin"] }, json, readBody: async () => body ?? null,
  };
  const out = await f.host.route(args as never);
  return out === PASS ? { passed: true } : { status: sent!.status, body: sent!.body };
}

const INIT = "/api/bots/bot-a/research-records/init";

describe("research records follow the enabled binding only", () => {
  it("answers records while the Bot is bound", async () => {
    const f = await researchFixture();
    try {
      await f.connect();
      await f.host.service.bind("bot-a", { projectId: "proj-1" });
      expect(await records(f, "GET", "/api/bots/bot-a/research-records")).toMatchObject({ status: 200 });
      expect(await records(f, "POST", INIT, { dryRun: true })).toMatchObject({ status: 200 });
    } finally {
      await f.close();
    }
  });

  it("refuses records after unbind and writes nothing into the project", async () => {
    const f = await researchFixture();
    try {
      await f.connect();
      await f.host.service.bind("bot-a", { projectId: "proj-1" });
      f.host.service.unbind("bot-a");
      expect(f.host.service.bindingFor("bot-a")).toMatchObject({ enabled: false, disabledReason: "unbound" });
      expect(await records(f, "GET", "/api/bots/bot-a/research-records")).toMatchObject({ status: 404 });
      expect(await records(f, "POST", INIT, { dryRun: false })).toMatchObject({ status: 404 });
      expect(await records(f, "POST", "/api/bots/bot-a/research-records/read", { paths: ["AGENTS.md"] })).toMatchObject({ status: 404 });
      expect(existsSync(join(f.workspace("one"), "RESEARCH.md"))).toBe(false);
      expect(existsSync(join(f.workspace("one"), "AGENTS.md"))).toBe(false);
    } finally {
      await f.close();
    }
  });

  it("refuses records once the Bot itself is deleted", async () => {
    const f = await researchFixture();
    try {
      await f.connect();
      await f.host.service.bind("bot-a", { projectId: "proj-1" });
      f.omb.deleteBot("bot-a");
      expect(f.host.service.bindingFor("bot-a")).toMatchObject({ enabled: false, disabledReason: "bot-deleted" });
      expect(await records(f, "GET", "/api/bots/bot-a/research-records")).toMatchObject({ status: 404 });
    } finally {
      await f.close();
    }
  });

  it("answers records again after a rebind", async () => {
    const f = await researchFixture();
    try {
      await f.connect();
      await f.host.service.bind("bot-a", { projectId: "proj-1" });
      const unbound = f.host.service.unbind("bot-a");
      expect(await records(f, "GET", "/api/bots/bot-a/research-records")).toMatchObject({ status: 404 });
      await f.host.service.bind("bot-a", { projectId: "proj-1", expectedRevision: unbound.revision });
      expect(f.host.boundToResearch("bot-a")).toBe(true);
      expect(await records(f, "GET", "/api/bots/bot-a/research-records")).toMatchObject({ status: 200 });
    } finally {
      await f.close();
    }
  });
});
