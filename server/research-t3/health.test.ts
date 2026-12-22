import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildHealth, type Health } from "./health.ts";
import { ComputeStore } from "./compute/store.ts";
import { ResearchConnector } from "./connector.ts";
import { ResearchT3Store } from "./store.ts";
import { researchFixture, type ResearchFixture } from "./testing/harness.ts";

const open: ResearchFixture[] = [];
afterEach(async () => { for (const fixture of open.splice(0)) await fixture.close(); });
async function setup(connect = true) {
  const f = await researchFixture(); open.push(f);
  chmodSync(f.baseDir, 0o700);
  if (connect) { await f.connect(); await f.host.service.bind("bot-a", { projectId: "proj-1" }); }
  return f;
}
const urls: string[] = [];
async function health(f: ResearchFixture, lastTickAt: number | null = f.clock.now): Promise<Health> {
  const research = new ResearchT3Store(f.directory, () => f.clock.now);
  const fetchSpy = vi.fn(async (url: unknown, init?: RequestInit) => { urls.push(String(url)); return fetch(String(url), init); });
  return buildHealth({ directory: f.directory, home: f.home, research, compute: new ComputeStore(f.directory),
    connector: new ResearchConnector({ store: research, fetch: fetchSpy as unknown as typeof fetch }), lastTickAt: () => lastTickAt ?? undefined, now: () => f.clock.now });
}
const statuses = (value: Health) => Object.fromEntries(value.checks.map((one) => [one.id, one.status]));

describe("research T3 health", () => {
  it("is all ok when connected, monitored and private, and names no secret, instruction or path", async () => {
    const f = await setup();
    await f.host.service.startTask("bot-a", { title: "t", instructions: "very secret instructions" });
    const value = await health(f);
    expect(statuses(value)).toEqual({ connection: "ok", environment: "ok", token_expiry: "ok", task_ledger: "ok", compute_ledger: "ok", unknown_tasks: "ok", poller: "ok", base_dir: "ok", file_modes: "ok" });
    expect(value.ok).toBe(true);
    const text = JSON.stringify(value);
    const token = JSON.parse(readFileSync(join(f.directory, "research-t3-credentials.json"), "utf8")).credentials.accessToken as string;
    for (const canary of [token, f.fake.approverToken, f.fake.environmentId, f.root, "very secret instructions", f.fake.url]) expect(text).not.toContain(canary);
  });

  it("reports unknown as unknown, never ok, before anything is configured", async () => {
    const f = await setup(false);
    const value = await health(f, null);
    expect(statuses(value)).toMatchObject({ connection: "unknown", environment: "unknown", token_expiry: "unknown", poller: "unknown", base_dir: "unknown", file_modes: "unknown" });
    expect(value.ok).toBe(false);
  });

  it("fails on a different or unreachable server, trying only the pinned loopback address", async () => {
    const f = await setup();
    urls.length = 0;
    f.fake.environmentId = "someone-else";
    expect(statuses(await health(f)).environment).toBe("fail");
    await f.fake.close();
    const down = await health(f);
    expect(down.checks.find((one) => one.id === "environment")).toMatchObject({ status: "fail", detail: "The research T3 is not reachable." });
    expect(urls).toEqual([`${f.fake.url}/.well-known/t3/environment`, `${f.fake.url}/.well-known/t3/environment`]);
  });

  it("warns under three days, fails after expiry, and warns on a stale monitor and unknown tasks", async () => {
    const f = await setup();
    f.fake.hook("t3_thread_launch", { dropBefore: true });
    await f.host.service.startTask("bot-a", { title: "t", instructions: "go" });
    const tick = f.clock.now;
    f.clock.now += 28 * 86_400_000;
    expect(statuses(await health(f, tick))).toMatchObject({ token_expiry: "warn", poller: "warn", unknown_tasks: "warn" });
    f.clock.now += 3 * 86_400_000;
    expect(statuses(await health(f))).toMatchObject({ token_expiry: "fail", connection: "fail" });
  });

  it("fails on a damaged ledger, a loose file, a loose base folder and a base folder inside ~/.t3", async () => {
    const f = await setup();
    chmodSync(f.baseDir, 0o755);
    expect(statuses(await health(f)).base_dir).toBe("fail");
    const settings = join(f.directory, "research-t3.json");
    const stored = JSON.parse(readFileSync(settings, "utf8"));
    stored.connection.baseDir = join(f.home, ".t3", "research");
    writeFileSync(settings, JSON.stringify(stored), { mode: 0o600 });
    expect(statuses(await health(f)).base_dir).toBe("fail");
    chmodSync(join(f.directory, "research-t3-credentials.json"), 0o644);
    const value = statuses(await health(f));
    expect(value).toMatchObject({ task_ledger: "fail", unknown_tasks: "unknown", connection: "unknown" });
    writeFileSync(settings, "{bad", { mode: 0o600 });
    expect(statuses(await health(f)).file_modes).toBe("fail");
  });
});
