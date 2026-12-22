import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { json, readBody } from "../harness/http.ts";
import { PASS } from "../routes/table.ts";
import { researchFixture, type ResearchFixture } from "./testing/harness.ts";

const open: ResearchFixture[] = [];
afterEach(async () => { for (const fixture of open.splice(0)) await fixture.close(); });
async function setup() {
  const f = await researchFixture(); open.push(f);
  await f.connect();
  await f.host.service.bind("bot-a", { projectId: "proj-1" });
  return f;
}
const notices = (f: ResearchFixture) => (f.omb.messages.get("bot-a-main") ?? []).map((message) => String((message as { text?: string }).text)).filter((text) => text.includes("research-t3-event"));
const ledgerFile = (f: ResearchFixture) => join(f.directory, "research-t3-tasks.json");
const later = async (f: ResearchFixture, host: ResearchFixture["host"], ms = 61_000) => { f.clock.now += ms; await host.tick(); };

describe("restart with work in progress", () => {
  it("launches nothing again and sends each completion notice once, across restarts", async () => {
    const f = await setup();
    await f.host.service.startTask("bot-a", { title: "Long", instructions: "go" });
    await later(f, f.host);
    const before = notices(f).length;
    expect(before).toBe(1);
    const restarted = f.reopen();
    f.fake.setStatus([...f.fake.threads.keys()][0]!, "completed");
    await later(f, restarted);
    expect(notices(f)).toHaveLength(before + 1);
    const again = f.reopen();
    await later(f, again);
    await later(f, again);
    expect(notices(f)).toHaveLength(before + 1);
    expect(f.fake.launches()).toHaveLength(1);
  });

  it("marks a launch cut off by a restart unknown, never replays it, and retries it under the same request id", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { dropBefore: true });
    const lost = await f.host.service.startTask("bot-a", { title: "Cut off", instructions: "go" });
    const file = JSON.parse(readFileSync(ledgerFile(f), "utf8"));
    file.tasks[0].status = "pending-launch";
    writeFileSync(ledgerFile(f), JSON.stringify(file), { mode: 0o600 });
    const restarted = f.reopen();
    await later(f, restarted);
    expect(restarted.service.ownerTask(String(lost.taskId)).task.status).toBe("unknown");
    expect(f.fake.launches()).toHaveLength(1);
    await restarted.service.retryUnknownTask(String(lost.taskId));
    const launches = f.fake.launches();
    expect(launches).toHaveLength(2);
    expect(launches[1]!.args.clientRequestId).toBe(launches[0]!.args.clientRequestId);
    expect(f.fake.threads.size).toBe(1);
  });
});

describe("a corrupt task ledger", () => {
  it("reports research unavailable with a reason, leaves the file alone and leaves everything else working", async () => {
    const f = await setup();
    writeFileSync(ledgerFile(f), "{not json", { mode: 0o600 });
    const restarted = f.reopen();
    expect(restarted.service.snapshot()).toMatchObject({ available: false, unavailableReason: expect.stringContaining("malformed") });
    expect(restarted.listed("bot-a", "bot-a-main")).toBe(false);
    await expect(restarted.tick()).resolves.toBeUndefined();
    await expect(restarted.service.startTask("bot-a", { title: "t", instructions: "go" })).rejects.toMatchObject({ code: "store_unavailable" });
    const req = { headers: {} } as never, res = { setHeader() {} } as never;
    const answer = await restarted.route({ req, res, url: new URL("http://x/api/bots/bot-a/profile"), path: "/api/bots/bot-a/profile", method: "GET", auth: { kind: "loopback", scopes: ["admin"] } as never, json, readBody });
    expect(answer).toBe(PASS);
    f.omb.deleteBot("bot-b");
    expect(readFileSync(ledgerFile(f), "utf8")).toBe("{not json");
  });
});

describe("an expired OAuth token", () => {
  it("asks for a reconnect, sends nothing to any address and tells the Bot's conversation once", async () => {
    const f = await setup();
    await f.host.service.startTask("bot-a", { title: "One", instructions: "go" });
    await later(f, f.host);
    const before = notices(f).length, requests = f.fake.requests.length;
    f.clock.now += 31 * 86_400_000;
    await f.host.tick();
    for (let i = 0; i < 3; i += 1) await later(f, f.host, 11 * 60_000);
    const restarted = f.reopen();
    await later(f, restarted, 11 * 60_000);
    expect(restarted.service.snapshot().connection).toMatchObject({ connected: false, needsReconnect: true });
    await expect(restarted.service.startTask("bot-a", { title: "Two", instructions: "go" })).rejects.toBeDefined();
    await expect(restarted.service.check()).rejects.toMatchObject({ code: "credentials_expired" });
    expect(f.fake.requests.length).toBe(requests);
    const added = notices(f).slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toContain("credential-expired");
    expect(added[0]).toContain("sign-in has expired");
  });
});
