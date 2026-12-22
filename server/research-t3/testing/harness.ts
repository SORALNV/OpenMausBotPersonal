import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "../../testing/cleanup.ts";
import { createResearchT3Host, type ResearchT3Host, type ResearchT3HostDeps } from "../host.ts";
import { fakeRunCli, startFakeT3, type FakeT3, type FakeT3Options } from "./fake-t3.ts";

type OmbStore = ResearchT3HostDeps["store"];
type Change = Parameters<OmbStore["onChange"]>[0] extends (change: infer C) => void ? C : never;

/** A stand-in for the parts of the OMB store the host reads: Bots, rooms and each Bot's own conversations. */
export class FakeOmbStore {
  readonly bots = new Map<string, { id: string; threadId: string }>();
  readonly rooms = new Set<string>();
  readonly tasks = new Map<string, { openedBy?: unknown; botApi?: boolean; routineRunId?: string }>();
  readonly messages = new Map<string, Array<ReturnType<OmbStore["appendMessage"]>>>();
  readonly unread = new Set<string>();
  private listeners: Array<(change: Change) => void> = [];
  addBot(id: string, threadId = `${id}-main`): void { this.bots.set(id, { id, threadId }); }
  deleteBot(id: string): void { this.bots.delete(id); for (const listener of this.listeners) listener({ type: "bot.deleted", botId: id } as Change); }
  bot = (id: string) => this.bots.get(id) as ReturnType<OmbStore["bot"]>;
  groupByThread = (threadId: string) => (this.rooms.has(threadId) ? {} : undefined) as ReturnType<OmbStore["groupByThread"]>;
  taskByThread = (botId: string, threadId: string) => this.tasks.get(`${botId}:${threadId}`) as ReturnType<OmbStore["taskByThread"]>;
  messagesFor = (threadId: string) => (this.messages.get(threadId) ?? []) as ReturnType<OmbStore["messagesFor"]>;
  appendMessage = (threadId: string, message: Parameters<OmbStore["appendMessage"]>[1]) => {
    const full = { ...message, id: `fixture-message-${(this.messages.get(threadId)?.length ?? 0) + 1}`, at: Date.now() } as ReturnType<OmbStore["appendMessage"]>;
    this.messages.set(threadId, [...(this.messages.get(threadId) ?? []), full]);
    return full;
  };
  patchTask = (botId: string, threadId: string, patch: Parameters<OmbStore["patchTask"]>[2]) => {
    if (patch.unread) this.unread.add(`${botId}:${threadId}`);
    return null as ReturnType<OmbStore["patchTask"]>;
  };
  onChange = (listener: (change: Change) => void) => { this.listeners.push(listener); return () => { this.listeners = this.listeners.filter((one) => one !== listener); }; };
}

export interface ResearchFixture {
  root: string; home: string; data: string; directory: string; baseDir: string;
  fake: FakeT3; omb: FakeOmbStore; host: ResearchT3Host; cli: ReturnType<typeof fakeRunCli>;
  workspace(name: string): string;
  /** Saves settings and runs the OAuth setup against the fake. */
  connect(access?: "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access"): Promise<void>;
  /** A host over the same private folder, as after a server restart. */
  reopen(overrides?: Partial<ResearchT3HostDeps>): ResearchT3Host;
  clock: { now: number };
  close(): Promise<void>;
}

/** An isolated research T3 stack: a fake T3 on a free loopback port, private storage in a temp folder, nothing real touched. */
export async function researchFixture(options: { fake?: FakeT3Options; host?: Partial<ResearchT3HostDeps>; bots?: string[] } = {}): Promise<ResearchFixture> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omb-research-t3-")));
  const home = join(root, "home"), data = join(root, "data"), directory = join(data, "private"), baseDir = join(home, ".t3-research");
  mkdirSync(directory, { recursive: true, mode: 0o700 }); mkdirSync(join(home, ".local/bin"), { recursive: true }); mkdirSync(join(baseDir, "userdata"), { recursive: true });
  chmodSync(directory, 0o700);
  writeFileSync(join(home, ".local/bin/t3"), "#!/bin/sh\n", { mode: 0o755 });
  const workspace = (name: string) => { const dir = join(root, "workspaces", name); mkdirSync(dir, { recursive: true }); return realpathSync(dir); };
  const fake = await startFakeT3({ projects: [
    { id: "proj-1", title: "Project One", workspaceRoot: workspace("one") }, { id: "proj-2", title: "Project Two", workspaceRoot: workspace("two") }], ...options.fake });
  const writeEnvironmentId = () => writeFileSync(join(baseDir, "userdata", "environment-id"), `${fake.environmentId}\n`);
  writeEnvironmentId();
  const omb = new FakeOmbStore();
  for (const bot of options.bots ?? ["bot-a", "bot-b"]) omb.addBot(bot);
  const clock = { now: Date.now() };
  const cli = fakeRunCli(fake);
  const make = (overrides: Partial<ResearchT3HostDeps> = {}) => createResearchT3Host({ directory, dataDir: data, store: omb, runCli: cli, home, path: "/usr/bin:/bin", now: () => clock.now, ...options.host, ...overrides });
  const fixture: ResearchFixture = {
    root, home, data, directory, baseDir, fake, omb, cli, clock, host: make(), workspace,
    async connect(access = "approval-required") {
      writeEnvironmentId();
      fixture.host.service.configure({ baseUrl: fake.url, baseDir, oauthAccess: access });
      await fixture.host.service.connect();
    },
    reopen: (overrides) => make(overrides),
    async close() {
      const rejected = fake.rejected.splice(0);
      await fake.close(); await removeTempDir(root);
      // Every call the integration made must satisfy T3's real input schemas, unless the test sent a bad one on purpose and cleared the list.
      if (rejected.length) throw new Error(`the fake T3 rejected arguments: ${rejected.map((call) => `${call.tool}: ${call.message}`).join("; ")}`);
    },
  };
  return fixture;
}
