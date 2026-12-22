import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listBackups, restoreBundle, writeBackup, type BackupDeps } from "./backup.ts";
import { ComputeStore } from "./compute/store.ts";
import { ResearchT3Store } from "./store.ts";
import { researchFixture, type ResearchFixture } from "./testing/harness.ts";

const open: ResearchFixture[] = [];
afterEach(async () => { for (const fixture of open.splice(0)) await fixture.close(); });
const SECRET = "canary-compute-secret-0123456789";
const RESOURCE = "cr_0000000000000000";

async function setup() {
  const f = await researchFixture(); open.push(f);
  await f.connect();
  await f.host.service.bind("bot-a", { projectId: "proj-1" });
  writeFileSync(join(f.directory, "research-compute-secrets.json"), JSON.stringify({ version: 1, secrets: { [RESOURCE]: SECRET } }), { mode: 0o600 });
  return f;
}
const deps = (f: ResearchFixture): BackupDeps => ({ directory: f.directory, home: f.home, research: new ResearchT3Store(f.directory, () => f.clock.now),
  compute: new ComputeStore(f.directory, () => f.clock.now), botExists: (id) => f.omb.bots.has(id), now: () => f.clock.now });
const token = (f: ResearchFixture) => JSON.parse(readFileSync(join(f.directory, "research-t3-credentials.json"), "utf8")).credentials.accessToken as string;
const folder = (f: ResearchFixture) => join(f.baseDir, "openmausbot-backups");
const live = (f: ResearchFixture, name: string) => readFileSync(join(f.directory, name), "utf8");
const notices = (f: ResearchFixture) => (f.omb.messages.get("bot-a-main") ?? []).length;

describe("research backups", () => {
  it("writes an owner-private bundle under the research base folder with no credential in it", async () => {
    const f = await setup();
    await f.host.service.startTask("bot-a", { title: "t", instructions: "go" });
    const made = writeBackup(deps(f));
    const path = join(folder(f), made.name);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(folder(f)).mode & 0o777).toBe(0o700);
    const text = readFileSync(path, "utf8");
    for (const canary of [token(f), SECRET, f.fake.approverToken]) expect(text).not.toContain(canary);
    expect(JSON.parse(text)).toMatchObject({ version: 1, settings: { connection: { environmentId: f.fake.environmentId } }, bindings: [{ botId: "bot-a" }], cursors: { tasks: [expect.any(Object)] } });
    expect(listBackups(deps(f))).toEqual([{ name: made.name, size: made.size, createdAt: made.createdAt }]);
  });

  it("refuses to export a record that carries a saved credential, or a damaged store", async () => {
    const f = await setup();
    const started = await f.host.service.startTask("bot-a", { title: "t", instructions: "go" });
    const stores = deps(f);
    stores.research.patchTask(String(started.taskId), { resultText: `leaked ${token(f)}` });
    expect(() => writeBackup(stores)).toThrow(/credential appears/u);
    writeFileSync(join(f.directory, "research-t3-tasks.json"), "{bad", { mode: 0o600 });
    expect(() => writeBackup(deps(f))).toThrow(/malformed/u);
    expect(existsSync(folder(f))).toBe(false);
  });

  it("plans the same files in a dry run, refuses over live files, and keeps a .bak when told to overwrite", async () => {
    const f = await setup();
    const { name } = writeBackup(deps(f));
    const before = live(f, "research-t3.json");
    await f.host.service.bind("bot-b", { projectId: "proj-2" });
    const changed = live(f, "research-t3.json");
    const stores = deps(f);
    const plan = restoreBundle(stores, name, { dryRun: true });
    expect(plan).toMatchObject({ dryRun: true, requiresOverwrite: true });
    expect(plan.files.map((one) => one.file)).toEqual(["research-t3.json", "research-t3-tasks.json", "research-compute.json", "research-experiments.json"]);
    expect(() => restoreBundle(stores, name, { dryRun: false })).toThrow(/overwrite/u);
    expect(live(f, "research-t3.json")).toBe(changed);
    const done = restoreBundle(stores, name, { dryRun: false, overwrite: true });
    const backup = done.files[0]!.backup!;
    expect(live(f, backup)).toBe(changed);
    expect(statSync(join(f.directory, backup)).mode & 0o777).toBe(0o600);
    expect(done.available).toBe(true);
    expect(live(f, "research-t3.json")).not.toBe(changed);
    expect(JSON.parse(live(f, "research-t3.json"))).toEqual(JSON.parse(before));
    expect(stores.research.bindings().map((binding) => binding.botId)).toEqual(["bot-a"]);
    expect(token(f)).toBeTruthy();
  });

  it("repairs a damaged ledger from a bundle", async () => {
    const f = await setup();
    const { name } = writeBackup(deps(f));
    writeFileSync(join(f.directory, "research-t3-tasks.json"), "{bad", { mode: 0o600 });
    const stores = deps(f);
    expect(stores.research.status().ok).toBe(false);
    const done = restoreBundle(stores, name, { dryRun: false, overwrite: true });
    expect(done.available).toBe(true);
    expect(live(f, done.files.find((one) => one.file === "research-t3-tasks.json")!.backup ?? done.files[0]!.backup!)).toBeTruthy();
  });

  it("leaves restored work waiting for the owner: nothing is launched or announced until reconcile", async () => {
    const f = await setup();
    const running = await f.host.service.startTask("bot-a", { title: "Running", instructions: "go" });
    const compute = new ComputeStore(f.directory, () => f.clock.now);
    compute.createExperiment({ botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", bindingRevision: 1, resourceId: RESOURCE, provider: "ssh",
      clientRequestId: "one", requestHash: "0".repeat(64), title: "exp", executable: "python3", status: "running", remoteJobId: "job", expiresAt: f.clock.now + 30 * 86_400_000,
      ttlSeconds: 100, costState: "unknown", estimatedCostUsd: null, actualCostUsd: null, reservedCostUsd: null, connectionState: "unknown", metrics: {}, metricHistory: [],
      checkpoint: { state: "unknown", references: [] }, notificationKeys: [], instanceTermination: "not-requested", billingStop: "not-checked" });
    const { name } = writeBackup(deps(f));
    restoreBundle(deps(f), name, { dryRun: false, overwrite: true });
    const restarted = f.reopen();
    f.fake.setStatus([...f.fake.threads.keys()][0]!, "completed");
    const calls = f.fake.calls.length, before = notices(f);
    for (let i = 0; i < 3; i += 1) { f.clock.now += 61_000; await restarted.tick(); }
    expect(f.fake.calls.length).toBe(calls);
    expect(f.fake.launches()).toHaveLength(1);
    expect(notices(f)).toBe(before);
    expect(restarted.service.ownerTask(String(running.taskId)).task).toMatchObject({ status: "running", restoredHold: true });
    expect(restarted.compute.ownerExperiments()[0]).toMatchObject({ status: "running" });
    await restarted.service.reconcileTask(String(running.taskId));
    expect(restarted.service.ownerTask(String(running.taskId)).task.restoredHold).toBeUndefined();
    f.clock.now += 61_000;
    await restarted.tick();
    expect(f.fake.launches()).toHaveLength(1);
  });

  it("disables a restored binding whose Bot is gone", async () => {
    const f = await setup();
    const { name } = writeBackup(deps(f));
    f.omb.bots.delete("bot-a");
    const stores = deps(f);
    restoreBundle(stores, name, { dryRun: false, overwrite: true });
    expect(stores.research.binding("bot-a")).toMatchObject({ enabled: false, disabledReason: "bot-deleted" });
  });

  it("refuses a malformed or loose bundle and a name that is not from the list, writing nothing", async () => {
    const f = await setup();
    const { name } = writeBackup(deps(f));
    const snapshot = readdirSync(f.directory).sort(), before = live(f, "research-t3.json");
    const restore = (bundle: string) => () => restoreBundle(deps(f), bundle, { dryRun: false, overwrite: true });
    chmodSync(join(folder(f), name), 0o644);
    expect(restore(name)).toThrow(/damaged/u);
    chmodSync(join(folder(f), name), 0o600);
    const bundle = JSON.parse(readFileSync(join(folder(f), name), "utf8"));
    writeFileSync(join(folder(f), name), JSON.stringify({ ...bundle, extra: 1 }), { mode: 0o600 });
    expect(restore(name)).toThrow(/damaged/u);
    for (const bad of ["../research-t3.json", `../openmausbot-backups/${name}`, "a/b", "..", "backup-20260101T000000000Z-ffff.json"]) expect(restore(bad), bad).toThrow();
    expect(readdirSync(f.directory).sort()).toEqual(snapshot);
    expect(live(f, "research-t3.json")).toBe(before);
  });

  it("refuses a bundle that points at the development server or its folder", async () => {
    const f = await setup();
    const { name } = writeBackup(deps(f));
    const path = join(folder(f), name), bundle = JSON.parse(readFileSync(path, "utf8")), before = live(f, "research-t3.json");
    for (const change of [{ baseUrl: "http://127.0.0.1:3773" }, { baseDir: join(f.home, ".t3") }]) {
      writeFileSync(path, JSON.stringify({ ...bundle, settings: { connection: { ...bundle.settings.connection, ...change } } }), { mode: 0o600 });
      expect(() => restoreBundle(deps(f), name, { dryRun: false, overwrite: true })).toThrow(/development/u);
    }
    expect(live(f, "research-t3.json")).toBe(before);
  });

  it("keeps no backup inside a Project workspace", async () => {
    const f = await setup();
    const settings = join(f.directory, "research-t3.json");
    const stored = JSON.parse(readFileSync(settings, "utf8"));
    stored.bindings[0].workspacePath = f.baseDir;
    writeFileSync(settings, JSON.stringify(stored), { mode: 0o600 });
    expect(() => writeBackup(deps(f))).toThrow(/workspace/u);
    expect(existsSync(folder(f))).toBe(false);
  });
});
