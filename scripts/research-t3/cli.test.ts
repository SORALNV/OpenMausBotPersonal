// The research T3 operator CLI, in a temp HOME with a fake `t3` shim, an injected launchctl and a fake HTTP server standing in
// for the research server. Nothing here runs the real launchctl, the real t3, or contacts the development T3.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { main } from "./cli.mjs";
import { spawnLaunchctl } from "./launchd.mjs";
import { redactLine } from "./probe.mjs";
import { main as stageMain, SERVER_MARKERS } from "./stage-check.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const cleanup: Array<() => unknown> = [];

type Call = string[];
type Result = { code: number; stdout: string; stderr: string };

interface Rig {
  home: string;
  bin: { t3: string; claude: string; codex: string };
  env: Record<string, string>;
  calls: Call[];
  fetched: string[];
  out: string[];
  err: string[];
  loaded: boolean;
  fail: Record<string, Result>;
  run(args: string[]): Promise<Result>;
  go(args: string[], overrides?: Record<string, unknown>): Promise<number>;
  text(): string;
}

function tempDir(prefix = "omb-research-t3-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function executable(path: string, body = "#!/bin/sh\nexit 0\n"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

async function freePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function rig(): Rig {
  const home = tempDir();
  const root = tempDir("omb-research-t3-bin-");
  const marker = join(root, "t3-was-run");
  const bin = {
    t3: executable(join(root, "a", "t3"), `#!/bin/sh\ntouch '${marker}'\n`),
    claude: executable(join(root, "b", "claude")),
    codex: executable(join(root, "c", "codex")),
  };
  mkdirSync(join(home, ".t3"), { recursive: true });
  writeFileSync(join(home, ".t3", "sentinel"), "dev data");
  const env = {
    HOME: home,
    PATH: [dirname(bin.t3), dirname(bin.claude), dirname(bin.codex), "/usr/bin", "/bin"].join(":"),
    T3CODE_HOME: join(home, ".t3"),
    T3CODE_LAN: "1",
    T3CODE_THREAD_ID: "thread-1",
  };
  const state: Rig = {
    home,
    bin,
    env,
    calls: [],
    fetched: [],
    out: [],
    err: [],
    loaded: false,
    fail: {},
    async run(args) {
      state.calls.push(args);
      const forced = state.fail[args[0]];
      if (forced) return forced;
      if (args[0] === "print") return state.loaded ? { code: 0, stdout: "state = running\n\tpid = 4242\n", stderr: "" } : { code: 113, stdout: "", stderr: "Could not find service" };
      return { code: 0, stdout: "", stderr: "" };
    },
    async go(args, overrides = {}) {
      return main(args, {
        env,
        run: state.run,
        uid: 501,
        realHomes: [home],
        out: (line: string) => state.out.push(line),
        err: (line: string) => state.err.push(line),
        fetch: (input: string, init?: unknown) => {
          state.fetched.push(String(input));
          return fetch(input, init as RequestInit);
        },
        ...overrides,
      });
    },
    text: () => [...state.out, ...state.err].join("\n"),
  };
  cleanup.push(() => expect(existsSync(marker), "the CLI must never run t3").toBe(false));
  return state;
}

interface FakeResearch {
  port: number;
  requests: string[];
  server: Server;
}

async function fakeResearchServer(environment: unknown = { environmentId: "env-research-1", serverVersion: "0.1.16" }): Promise<FakeResearch> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.url === "/.well-known/t3/environment") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(environment));
    } else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { port: (server.address() as AddressInfo).port, requests, server };
}

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

let r: Rig;
let port: number;
beforeEach(async () => {
  r = rig();
  port = await freePort();
});

const flags = () => ["--port", String(port)];
const plistOf = (text: string) => text.slice(text.indexOf("<?xml"));
const strings = (xml: string, key: string) => {
  const section = new RegExp(`<key>${key}</key>\\s*<array>([\\s\\S]*?)</array>`).exec(xml)?.[1] ?? "";
  return [...section.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]);
};

describe("plist", () => {
  it("renders the research service: label, loopback, port, base dir, --no-browser, workspace, restart policy", async () => {
    expect(await r.go(["plist", ...flags(), "--home", r.home])).toBe(0);
    const xml = plistOf(r.out.join("\n"));
    const base = join(r.home, ".t3-research");
    const workspace = join(r.home, "research-t3-workspace");
    expect(xml).toContain("<key>Label</key>\n  <string>com.sora.t3code.research</string>");
    expect(strings(xml, "ProgramArguments")).toEqual([r.bin.t3, "serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base, "--no-browser", workspace]);
    expect(xml).toContain(`<key>WorkingDirectory</key>\n  <string>${workspace}</string>`);
    expect(xml).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(xml).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
    expect(xml).toMatch(/<key>ExitTimeOut<\/key>\s*<integer>30<\/integer>/);
    expect(xml).toContain(`<string>${join(base, "launchd-logs", "stdout.log")}</string>`);
    expect(xml).not.toContain("--lan");
  });

  it("puts the directories of t3, claude and codex found at generation time on a minimal PATH", async () => {
    await r.go(["plist", ...flags(), "--home", r.home]);
    const xml = plistOf(r.out.join("\n"));
    const path = /<key>PATH<\/key>\s*<string>(.*?)<\/string>/.exec(xml)?.[1]?.split(":");
    expect(path).toEqual([dirname(r.bin.t3), dirname(r.bin.claude), dirname(r.bin.codex), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
  });

  it("warns when claude or codex is missing, and honors --t3-bin and --extra-path", async () => {
    const only = tempDir("omb-research-t3-only-");
    const shim = executable(join(only, "t3"));
    const extra = tempDir("omb-research-t3-extra-");
    expect(await r.go(["plist", ...flags(), "--home", r.home, "--t3-bin", shim, "--extra-path", extra], { env: { ...r.env, PATH: "/usr/bin:/bin" } })).toBe(0);
    expect(r.err.join("\n")).toMatch(/no `claude` found/);
    expect(r.err.join("\n")).toMatch(/no `codex` found/);
    const xml = plistOf(r.out.join("\n"));
    expect(strings(xml, "ProgramArguments")[0]).toBe(shim);
    expect(xml).toContain(`<string>${only}:${extra}:/usr/bin:/bin:/usr/sbin:/sbin</string>`);
  });

  it("escapes XML in paths", async () => {
    const base = join(r.home, "a&b<c>");
    await r.go(["plist", ...flags(), "--home", r.home, "--base-dir", base]);
    expect(r.out.join("\n")).toContain(`${join(r.home, "a&amp;b&lt;c&gt;")}`);
  });

  it("--write puts the plist under --plist-dir only", async () => {
    const plistDir = join(r.home, "agents");
    expect(await r.go(["plist", "--write", ...flags(), "--home", r.home, "--plist-dir", plistDir])).toBe(0);
    const file = join(plistDir, "com.sora.t3code.research.plist");
    expect(readFileSync(file, "utf8")).toContain("<string>com.sora.t3code.research</string>");
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(r.calls).toEqual([]);
  });

  it("fails with a clear message when no t3 can be found", async () => {
    expect(await r.go(["plist", ...flags(), "--home", r.home], { env: { ...r.env, PATH: "/usr/bin:/bin" } })).toBe(1);
    expect(r.err.join("\n")).toMatch(/no `t3` found on PATH/);
  });
});

describe("environment scrubbing", () => {
  it("gives the service exactly HOME, PATH and T3CODE_HOME=<research dir>, never the caller's T3CODE_* values", async () => {
    await r.go(["plist", ...flags(), "--home", r.home]);
    const xml = plistOf(r.out.join("\n"));
    const section = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml)?.[1] ?? "";
    expect([...section.matchAll(/<key>(.*?)<\/key>/g)].map((m) => m[1])).toEqual(["HOME", "PATH", "T3CODE_HOME"]);
    expect(section).toContain(`<key>T3CODE_HOME</key>\n    <string>${join(r.home, ".t3-research")}</string>`);
    expect(xml).not.toContain("T3CODE_LAN");
    expect(xml).not.toContain("T3CODE_THREAD_ID");
    expect(xml).not.toContain(join(r.home, ".t3") + "<");
    expect(r.err.join("\n")).toMatch(/scrubbed from the service environment: T3CODE_HOME, T3CODE_LAN, T3CODE_THREAD_ID/);
  });

  it.skipIf(process.platform !== "darwin")("runs launchctl with its own minimal environment, not the caller's", async () => {
    const dump = join(tempDir(), "env.txt");
    const fake = executable(join(tempDir(), "launchctl"), `#!/bin/sh\nenv > '${dump}'\nexit 0\n`);
    const previous = { ...process.env };
    process.env.T3CODE_LAN = "1";
    process.env.T3CODE_HOME = join(r.home, ".t3");
    try {
      expect((await spawnLaunchctl(fake, r.home)(["print", "gui/501/x"])).code).toBe(0);
    } finally {
      for (const name of ["T3CODE_LAN", "T3CODE_HOME"]) {
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
      }
    }
    const names = readFileSync(dump, "utf8").split("\n").map((line) => line.split("=")[0]).filter((name) => name && !["PWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"].includes(name));
    expect(names.sort()).toEqual(["HOME", "PATH"]);
  });
});

describe("install", () => {
  it("is a dry run by default: prints the plan and the plist, changes nothing, calls nothing", async () => {
    expect(await r.go(["install", ...flags(), "--home", r.home])).toBe(0);
    expect(r.out[0]).toMatch(/^DRY RUN: nothing was changed/);
    expect(r.text()).toContain("launchctl bootstrap gui/501");
    expect(r.text()).toContain("<key>Label</key>");
    expect(r.calls).toEqual([]);
    for (const path of [".t3-research", "research-t3-workspace", "Library"]) expect(existsSync(join(r.home, path)), path).toBe(false);
  });

  it("--yes creates private dirs and logs, writes the plist and bootstraps the user domain", async () => {
    expect(await r.go(["install", "--yes", ...flags(), "--home", r.home])).toBe(0);
    const base = join(r.home, ".t3-research");
    const plist = join(r.home, "Library", "LaunchAgents", "com.sora.t3code.research.plist");
    expect(r.calls).toEqual([["print", "gui/501/com.sora.t3code.research"], ["bootstrap", "gui/501", plist]]);
    expect(statSync(base).mode & 0o777).toBe(0o700);
    expect(statSync(join(base, "launchd-logs")).mode & 0o777).toBe(0o700);
    for (const log of ["stdout.log", "stderr.log"]) expect(statSync(join(base, "launchd-logs", log)).mode & 0o777).toBe(0o600);
    expect(statSync(join(r.home, "research-t3-workspace")).isDirectory()).toBe(true);
    expect(readFileSync(plist, "utf8")).toContain(`<string>${base}</string>`);
  });

  it("--yes on a loaded service boots it out first, then bootstraps the new plist", async () => {
    r.loaded = true;
    expect(await r.go(["install", "--yes", ...flags(), "--home", r.home])).toBe(0);
    expect(r.calls.map((call) => call[0])).toEqual(["print", "bootout", "bootstrap"]);
  });

  it("--yes refuses when the port is taken, names the owner, and writes and calls nothing more", async () => {
    const research = await fakeResearchServer();
    expect(await r.go(["install", "--yes", "--port", String(research.port), "--home", r.home])).toBe(3);
    expect(r.err.join("\n")).toMatch(/already in use by a T3 server \(environment env-research-1\)/);
    expect(r.calls.map((call) => call[0])).toEqual(["print"]);
    expect(existsSync(join(r.home, ".t3-research"))).toBe(false);
    expect(existsSync(join(r.home, "Library"))).toBe(false);
  });

  it("reports a launchctl failure", async () => {
    r.fail.bootstrap = { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
    expect(await r.go(["install", "--yes", ...flags(), "--home", r.home])).toBe(1);
    expect(r.err.join("\n")).toMatch(/launchctl bootstrap failed \(5\): Bootstrap failed/);
  });
});

describe("refusals", () => {
  const commands = ["plist", "install", "uninstall", "start", "stop", "status", "logs", "health", "rotate-logs"];

  it.each(commands)("%s refuses port 3773 before any launchctl call or request", async (command) => {
    expect(await r.go([command, "--yes", "--port", "3773", "--home", r.home])).toBe(1);
    expect(r.err.join("\n")).toMatch(/refusing port 3773/);
    expect(r.calls).toEqual([]);
    expect(r.fetched).toEqual([]);
  });

  it.each(["abc", "80", "70000", "3774.5"])("rejects the invalid port %s", async (bad) => {
    expect(await r.go(["status", "--port", bad, "--home", r.home])).toBe(1);
    expect(r.calls).toEqual([]);
  });

  it.each(commands)("%s refuses the development base dir ~/.t3", async (command) => {
    expect(await r.go([command, "--yes", ...flags(), "--home", r.home, "--base-dir", join(r.home, ".t3")])).toBe(1);
    expect(r.err.join("\n")).toMatch(/development T3 data directory/);
    expect(r.calls).toEqual([]);
    expect(r.fetched).toEqual([]);
  });

  it("refuses a base dir inside or around ~/.t3, through a symlink, and the real user's ~/.t3", async () => {
    const alias = join(r.home, "alias");
    symlinkSync(join(r.home, ".t3"), alias);
    const realHome = tempDir("omb-research-t3-real-");
    mkdirSync(join(realHome, ".t3"));
    for (const base of [join(r.home, ".t3", "research"), alias, join(alias, "child"), r.home, dirname(r.home)]) {
      expect(await r.go(["plist", ...flags(), "--home", r.home, "--base-dir", base]), base).toBe(1);
    }
    expect(await r.go(["plist", ...flags(), "--home", r.home, "--base-dir", join(realHome, ".t3")], { realHomes: [realHome] })).toBe(1);
    expect(await r.go(["plist", ...flags(), "--home", r.home, "--base-dir", join(r.home, ".t3-research")])).toBe(0);
  });

  it("compares case-insensitively and by whole segments, and follows a linked ~/.t3", async () => {
    for (const base of [join(r.home, ".T3"), join(r.home, ".T3", "research"), join(r.home, ".t3", "..x"), join(r.home, ".t3", "..x", "deeper")]) {
      expect(await r.go(["plist", ...flags(), "--home", r.home, "--base-dir", base]), base).toBe(1);
    }
    expect(await r.go(["plist", ...flags(), "--home", r.home, "--base-dir", join(r.home, ".t3..x")])).toBe(0);
  });

  it("refuses the dev service label, a workspace inside ~/.t3 or equal to a home, and relative paths", async () => {
    expect(await r.go(["plist", ...flags(), "--home", r.home, "--label", "com.t3tools.t3code.service"])).toBe(1);
    expect(await r.go(["plist", ...flags(), "--home", r.home, "--label", "com.t3tools.other"])).toBe(1);
    expect(await r.go(["plist", ...flags(), "--home", r.home, "--workspace", join(r.home, ".t3", "projects")])).toBe(1);
    expect(await r.go(["plist", ...flags(), "--home", r.home, "--workspace", r.home])).toBe(1);
    expect(await r.go(["plist", ...flags(), "--home", r.home, "--base-dir", "relative/dir"])).toBe(1);
  });

  it("takes values from RESEARCH_T3_* variables but never from the caller's T3CODE_* ones", async () => {
    const env = { ...r.env, RESEARCH_T3_PORT: "3773" };
    expect(await r.go(["plist", "--home", r.home], { env })).toBe(1);
    const ok = { ...r.env, RESEARCH_T3_PORT: String(port), RESEARCH_T3_LABEL: "com.example.research-test" };
    expect(await r.go(["plist", "--home", r.home], { env: ok })).toBe(0);
    expect(r.out.join("\n")).toContain("com.example.research-test");
    expect(r.out.join("\n")).not.toContain(`${join(r.home, ".t3")}<`);
  });

  it("rejects unknown commands and flags", async () => {
    expect(await r.go(["frobnicate"])).toBe(2);
    expect(await r.go(["status", "--nope"])).toBe(2);
    expect(await r.go([])).toBe(2);
  });
});

describe("start, stop, uninstall", () => {
  it("start kickstarts a loaded service and leaves it alone", async () => {
    r.loaded = true;
    expect(await r.go(["start", ...flags(), "--home", r.home])).toBe(0);
    expect(r.calls).toEqual([["print", "gui/501/com.sora.t3code.research"], ["kickstart", "gui/501/com.sora.t3code.research"]]);
  });

  it("start without an installed plist says to install first", async () => {
    expect(await r.go(["start", ...flags(), "--home", r.home])).toBe(1);
    expect(r.err.join("\n")).toMatch(/run `install --yes` first/);
    expect(r.calls.map((call) => call[0])).toEqual(["print"]);
  });

  it("start bootstraps an installed, unloaded service when the port is free, and refuses a taken port", async () => {
    await r.go(["install", "--yes", ...flags(), "--home", r.home]);
    r.calls.length = 0;
    expect(await r.go(["start", ...flags(), "--home", r.home])).toBe(0);
    expect(r.calls.map((call) => call[0])).toEqual(["print", "bootstrap"]);

    r.calls.length = 0;
    const research = await fakeResearchServer();
    expect(await r.go(["start", "--port", String(research.port), "--home", r.home])).toBe(3);
    expect(r.calls.map((call) => call[0])).toEqual(["print"]);
    expect(r.err.join("\n")).toMatch(/never used as a fallback/);
  });

  it("start reports a port held by a process that is not a T3 server", async () => {
    await r.go(["install", "--yes", ...flags(), "--home", r.home]);
    r.calls.length = 0;
    const blocker = createServer((_, response) => response.writeHead(500).end("nope"));
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { blocker.close(() => resolve()); blocker.closeAllConnections(); }));
    expect(await r.go(["start", "--port", String((blocker.address() as AddressInfo).port), "--home", r.home])).toBe(3);
    expect(r.err.join("\n")).toMatch(/already in use by another process/);
  });

  it("stop boots out a loaded service and keeps the plist; a stopped one is a no-op", async () => {
    r.loaded = true;
    expect(await r.go(["stop", ...flags(), "--home", r.home])).toBe(0);
    expect(r.calls).toEqual([["print", "gui/501/com.sora.t3code.research"], ["bootout", "gui/501/com.sora.t3code.research"]]);
    r.calls.length = 0;
    r.loaded = false;
    expect(await r.go(["stop", ...flags(), "--home", r.home])).toBe(0);
    expect(r.calls.map((call) => call[0])).toEqual(["print"]);
    expect(r.out.join("\n")).toMatch(/not loaded/);
  });

  it("uninstall is a dry run by default; --yes boots out and removes the plist but keeps the data", async () => {
    await r.go(["install", "--yes", ...flags(), "--home", r.home]);
    const plist = join(r.home, "Library", "LaunchAgents", "com.sora.t3code.research.plist");
    r.calls.length = 0;
    expect(await r.go(["uninstall", ...flags(), "--home", r.home])).toBe(0);
    expect(r.calls).toEqual([]);
    expect(existsSync(plist)).toBe(true);

    r.loaded = true;
    expect(await r.go(["uninstall", "--yes", ...flags(), "--home", r.home])).toBe(0);
    expect(r.calls.map((call) => call[0])).toEqual(["print", "bootout"]);
    expect(existsSync(plist)).toBe(false);
    expect(existsSync(join(r.home, ".t3-research"))).toBe(true);
  });
});

describe("status", () => {
  it("reports environment id, version, launchd state and that it differs from the dev T3", async () => {
    const research = await fakeResearchServer();
    r.loaded = true;
    const base = join(r.home, ".t3-research");
    mkdirSync(join(base, "userdata"), { recursive: true });
    writeFileSync(join(base, "userdata", "server-runtime.json"), JSON.stringify({ pid: 4242, port: research.port, host: "127.0.0.1", secret: "must-not-print" }));
    expect(await r.go(["status", "--port", String(research.port), "--home", r.home])).toBe(0);
    const text = r.out.join("\n");
    expect(text).toContain("research T3 is up");
    expect(text).toContain("environmentId:  env-research-1");
    expect(text).toContain("serverVersion:  0.1.16");
    expect(text).toContain("state running, pid 4242");
    expect(text).toContain("base dir yes, port yes (dev 3773), label yes");
    expect(text).not.toContain("must-not-print");
    expect(research.requests).toEqual(["GET /.well-known/t3/environment"]);
  });

  it("--json is machine-readable and carries the isolation comparison", async () => {
    const research = await fakeResearchServer({ environment: { environmentId: "env-nested", serverVersion: "0.1.17" } });
    expect(await r.go(["status", "--json", "--port", String(research.port), "--home", r.home])).toBe(0);
    const report = JSON.parse(r.out.join("\n"));
    expect(report).toMatchObject({ ok: true, port: research.port, environment: { environmentId: "env-nested", serverVersion: "0.1.17" }, isolation: { baseDirDiffers: true, portDiffers: true, labelDiffers: true } });
  });

  it("is unhealthy, with the reason, when the server is down, answers without an id, or the runtime file disagrees", async () => {
    expect(await r.go(["status", ...flags(), "--home", r.home])).toBe(1);
    expect(r.out.join("\n")).toMatch(/research T3 is NOT healthy[\s\S]*not reachable/);

    r.out.length = 0;
    const anonymous = await fakeResearchServer({ hello: "world" });
    expect(await r.go(["status", "--port", String(anonymous.port), "--home", r.home])).toBe(1);
    expect(r.out.join("\n")).toMatch(/without an environment id/);

    r.out.length = 0;
    const research = await fakeResearchServer();
    const base = join(r.home, ".t3-research");
    mkdirSync(join(base, "userdata"), { recursive: true });
    writeFileSync(join(base, "userdata", "server-runtime.json"), JSON.stringify({ port: 3773 }));
    expect(await r.go(["status", "--port", String(research.port), "--home", r.home])).toBe(1);
    expect(r.out.join("\n")).toMatch(/server-runtime.json says port 3773/);
  });
});

describe("the development T3 stays untouched", () => {
  it("through a full install, start, status, stop, uninstall cycle only the research label, port and directories are involved", async () => {
    const research = await fakeResearchServer();
    const devBefore = readFileSync(join(r.home, ".t3", "sentinel"), "utf8");
    const mine = ["--home", r.home];
    await r.go(["install", "--yes", ...flags(), ...mine]);
    await r.go(["start", ...flags(), ...mine]);
    r.loaded = true;
    await r.go(["status", "--port", String(research.port), ...mine]);
    await r.go(["logs", ...flags(), ...mine]);
    await r.go(["stop", ...flags(), ...mine]);
    await r.go(["uninstall", "--yes", ...flags(), ...mine]);

    expect(r.calls.length).toBeGreaterThan(0);
    for (const call of r.calls) expect(call.join(" ")).not.toMatch(/com\.t3tools|t3code\.service/);
    for (const url of r.fetched) expect(new URL(url).port).not.toBe("3773");
    expect(readFileSync(join(r.home, ".t3", "sentinel"), "utf8")).toBe(devBefore);
    expect(existsSync(join(r.home, ".t3", "userdata"))).toBe(false);
    expect(r.text()).toContain("the dev T3 was not contacted");
  });
});

describe("logs", () => {
  it("masks pairing URLs and secrets by default, shows them with --raw, and repairs loose permissions", async () => {
    await r.go(["install", "--yes", ...flags(), "--home", r.home]);
    const log = join(r.home, ".t3-research", "launchd-logs", "stdout.log");
    writeFileSync(log, "starting\nPair: http://127.0.0.1:3774/pair#token=abc123SECRET\nauth token=xyz789\nlast line\n");
    chmodSync(log, 0o644);
    r.out.length = 0;
    expect(await r.go(["logs", "--stream", "out", "--lines", "10", ...flags(), "--home", r.home])).toBe(0);
    expect(r.out.join("\n")).not.toMatch(/abc123SECRET|xyz789/);
    expect(r.out.join("\n")).toContain("last line");
    expect(r.err.join("\n")).toMatch(/one-time pairing URL/);
    expect(statSync(log).mode & 0o777).toBe(0o600);

    r.out.length = 0;
    expect(await r.go(["logs", "--raw", "--stream", "out", ...flags(), "--home", r.home])).toBe(0);
    expect(r.out.join("\n")).toContain("abc123SECRET");
  });

  it("redactLine masks a bare bearer token, of any length", () => {
    expect(redactLine("sent Authorization: Bearer abc and Bearer abcdefghijkl.mnop")).not.toMatch(/abc\b|abcdefghijkl/);
    expect(redactLine("Bearer xyz")).toBe("Bearer <redacted>");
  });

  it("redactLine leaves ordinary URLs alone", () => {
    expect(redactLine("listening on http://127.0.0.1:3774/")).toBe("listening on http://127.0.0.1:3774/");
    expect(redactLine("open http://127.0.0.1:3774/pair?token=abc")).toBe("open http://127.0.0.1:3774/pair?<redacted>");
  });

  it("validates its flags", async () => {
    expect(await r.go(["logs", "--lines", "0", ...flags(), "--home", r.home])).toBe(2);
    expect(await r.go(["logs", "--stream", "nope", ...flags(), "--home", r.home])).toBe(2);
  });
});

describe("as a program", () => {
  it("prints the plist from a subprocess in a temp home and refuses port 3773", () => {
    const env = { HOME: r.home, PATH: r.env.PATH };
    const ok = spawnSync(process.execPath, [CLI, "plist", "--home", r.home, "--port", String(port)], { env, encoding: "utf8" });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("<string>com.sora.t3code.research</string>");
    const refused = spawnSync(process.execPath, [CLI, "install", "--home", r.home, "--port", "3773"], { env, encoding: "utf8" });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/refusing port 3773/);
    expect(existsSync(join(r.home, ".t3-research"))).toBe(false);
  });
});

function privateFile(path: string, body: string, mode = 0o600): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, mode);
  return path;
}

/** A research base dir as a running T3 leaves it, in the temp home. */
function researchBase() {
  const base = join(r.home, ".t3-research");
  mkdirSync(base, { recursive: true });
  chmodSync(base, 0o700);
  privateFile(join(base, "userdata", "environment-id"), "env-research-1\n");
  const log = privateFile(join(base, "userdata", "logs", "server.log"), "line one\n");
  return { base, log };
}

const uid = process.getuid?.() ?? 0;
const statusOf = (check: string) => new RegExp(`^${check}\\s{2,}(\\w+)`, "m").exec(r.out.join("\n"))?.[1];
const health = async (healthPort: number, extra: string[] = [], overrides: Record<string, unknown> = {}) => {
  r.out.length = 0;
  return r.go(["health", "--port", String(healthPort), "--home", r.home, ...extra], { uid, ...overrides });
};

describe("health", () => {
  it("is ok for a running, private research server, reading only the well-known endpoint and launchctl print", async () => {
    const research = await fakeResearchServer();
    const { log } = researchBase();
    privateFile(join(r.home, ".t3-research", "userdata", "secrets", "token.bin"), "SECRET-TOKEN");
    r.loaded = true;
    expect(await health(research.port)).toBe(0);
    for (const check of ["base dir", "port", "environment-id file", "server", "environment match", "launchd job", "server.log size", "private files"]) {
      expect(statusOf(check), check).toBe("ok");
    }
    expect(research.requests).toEqual(["GET /.well-known/t3/environment"]);
    expect(r.calls).toEqual([["print", "gui/501/com.sora.t3code.research"]]);
    expect(r.text()).not.toContain("SECRET-TOKEN");
    expect(statSync(log).mode & 0o777).toBe(0o600);
  });

  it("fails on a missing base dir and a dead server, and reports the comparison as unknown", async () => {
    expect(await health(port)).toBe(1);
    expect(statusOf("base dir")).toBe("fail");
    expect(statusOf("environment-id file")).toBe("fail");
    expect(statusOf("server")).toBe("fail");
    expect(statusOf("environment match")).toBe("unknown");
    expect(statusOf("server.log size")).toBe("unknown");
    expect(statusOf("private files")).toBe("unknown");
    expect(statusOf("launchd job")).toBe("warn");
  });

  it("fails on a different environment id, a readable base dir, or a loose log, without repairing them", async () => {
    const research = await fakeResearchServer({ environmentId: "env-other" });
    const { base, log } = researchBase();
    chmodSync(base, 0o755);
    chmodSync(log, 0o644);
    expect(await health(research.port)).toBe(1);
    expect(statusOf("environment match")).toBe("fail");
    expect(statusOf("base dir")).toBe("fail");
    expect(statusOf("private files")).toBe("fail");
    expect(statSync(log).mode & 0o777).toBe(0o644);
    expect(statSync(base).mode & 0o777).toBe(0o755);
  });

  it("never turns an unknown launchctl answer into ok, and warns about a large log without failing", async () => {
    const research = await fakeResearchServer();
    const { log } = researchBase();
    writeFileSync(log, Buffer.alloc(1024 * 1024 + 1));
    r.fail.print = { code: 1, stdout: "", stderr: "Operation not permitted" };
    expect(await health(research.port, ["--log-warn-mb", "1"])).toBe(0);
    expect(statusOf("launchd job")).toBe("unknown");
    expect(statusOf("server.log size")).toBe("warn");
    expect(await health(research.port, [], { run: () => Promise.reject(new Error("no launchctl here")) })).toBe(0);
    expect(statusOf("launchd job")).toBe("unknown");
  });

  it("does not follow a log or environment-id link out of the base dir, and --json lists the checks", async () => {
    const research = await fakeResearchServer();
    const { log } = researchBase();
    rmSync(log);
    symlinkSync(join(r.home, ".t3", "sentinel"), log);
    expect(await health(research.port, ["--json"])).toBe(1);
    const report = JSON.parse(r.out.join("\n"));
    expect(report.ok).toBe(false);
    expect(report.checks.find((check: { check: string }) => check.check === "server.log size").status).toBe("fail");
  });
});

describe("rotate-logs", () => {
  const rotateLogs = async (extra: string[] = []) => {
    r.out.length = 0;
    return r.go(["rotate-logs", ...flags(), "--home", r.home, ...extra], { user: "owner" });
  };
  const listing = (log: string) => readdirSync(dirname(log)).sort();

  it("is a dry run without --yes and prints a newsyslog snippet", async () => {
    const { log } = researchBase();
    expect(await rotateLogs()).toBe(0);
    expect(r.out[0]).toMatch(/^DRY RUN/);
    expect(listing(log)).toEqual(["server.log"]);
    expect(r.out.join("\n")).toContain(`${log}  owner:staff  600  5  51200  *  N`);
    expect(r.out.join("\n")).toContain("never writes /etc");
  });

  it("--yes keeps the last N rotated files, all 0600", async () => {
    const { log } = researchBase();
    chmodSync(log, 0o644);
    for (const number of [1, 2, 3, 7]) privateFile(`${log}.${number}`, `old ${number}`, 0o644);
    expect(await rotateLogs(["--yes", "--keep", "3"])).toBe(0);
    expect(listing(log)).toEqual(["server.log", "server.log.1", "server.log.2", "server.log.3"]);
    expect([1, 2, 3].map((number) => readFileSync(`${log}.${number}`, "utf8"))).toEqual(["line one\n", "old 1", "old 2"]);
    expect(readFileSync(log, "utf8")).toBe("");
    for (const name of listing(log)) expect(statSync(join(dirname(log), name)).mode & 0o777, name).toBe(0o600);
  });

  it("keeps five by default, and rotates when the job is loaded but not running", async () => {
    const { log } = researchBase();
    r.fail.print = { code: 0, stdout: "\tstate = not running\n", stderr: "" };
    for (let round = 0; round < 7; round += 1) {
      writeFileSync(log, `round ${round}`);
      expect(await rotateLogs(["--yes"])).toBe(0);
    }
    expect(listing(log)).toHaveLength(6);
  });

  it.each([
    ["running", { code: 0, stdout: "state = running\n", stderr: "" }],
    ["about to be restarted", { code: 0, stdout: "state = spawn scheduled\n", stderr: "" }],
    ["unknown", { code: 1, stdout: "", stderr: "Operation not permitted" }],
  ])("refuses while the job is %s", async (_, printed) => {
    const { log } = researchBase();
    r.fail.print = printed;
    expect(await rotateLogs(["--yes"])).toBe(1);
    expect(listing(log)).toEqual(["server.log"]);
    expect(readFileSync(log, "utf8")).toBe("line one\n");
  });

  it("refuses while something listens on the port, or when the log links outside the base dir", async () => {
    const { log } = researchBase();
    const research = await fakeResearchServer();
    expect(await r.go(["rotate-logs", "--yes", "--port", String(research.port), "--home", r.home])).toBe(1);
    expect(listing(log)).toEqual(["server.log"]);
    rmSync(log);
    symlinkSync(join(r.home, ".t3", "sentinel"), log);
    expect(await rotateLogs(["--yes"])).toBe(1);
    expect(readFileSync(join(r.home, ".t3", "sentinel"), "utf8")).toBe("dev data");
    expect(listing(log)).toEqual(["server.log"]);
  });

  it("validates --keep and has nothing to do without a log", async () => {
    expect(await rotateLogs(["--keep", "0"])).toBe(1);
    expect(await rotateLogs(["--yes"])).toBe(0);
    expect(r.out.join("\n")).toContain("nothing to rotate");
  });
});

describe("the final plist", () => {
  it("creates files owner-only through Umask", async () => {
    await r.go(["plist", ...flags(), "--home", r.home]);
    expect(plistOf(r.out.join("\n"))).toMatch(/<key>Umask<\/key>\s*<integer>63<\/integer>/);
  });

  const plutil = "/usr/bin/plutil";
  const title = existsSync(plutil) ? "passes plutil -lint" : `plutil -lint SKIPPED: ${plutil} is not available on this machine`;
  it.skipIf(!existsSync(plutil))(title, async () => {
    const dir = tempDir("omb-research-t3-plist-");
    expect(await r.go(["plist", "--write", ...flags(), "--home", r.home, "--plist-dir", dir])).toBe(0);
    const file = join(dir, "com.sora.t3code.research.plist");
    const lint = spawnSync(plutil, ["-lint", file], { encoding: "utf8" });
    expect(lint.stdout + lint.stderr).toContain("OK");
    expect(lint.status).toBe(0);
    const parsed = JSON.parse(spawnSync(plutil, ["-convert", "json", "-o", "-", file], { encoding: "utf8" }).stdout);
    expect(parsed).toMatchObject({ Label: "com.sora.t3code.research", Umask: 0o077, KeepAlive: { SuccessfulExit: false }, ThrottleInterval: 10, ExitTimeOut: 30 });
    expect(Object.keys(parsed.EnvironmentVariables).sort()).toEqual(["HOME", "PATH", "T3CODE_HOME"]);
  });
});

describe("stage-check", () => {
  function fakeApp(body = SERVER_MARKERS.map((marker) => `"${marker}"`).join(";")) {
    const app = join(tempDir("omb-stage-"), "Fake.app");
    privateFile(join(app, "Contents", "Resources", "server", "index.js"), body);
    privateFile(join(app, "Contents", "Resources", "app.asar"), `{"note":"${r.home}/.t3-research is fine; (~/.t3) in a message is fine"}`);
    return app;
  }
  const codesigned: string[][] = [];
  const stage = async (app: string, code = 0) => {
    r.out.length = 0;
    return stageMain([app, "--home", r.home], {
      realHomes: [r.home],
      out: (line: string) => r.out.push(line),
      err: (line: string) => r.err.push(line),
      run: async (command: string, args: string[]) => {
        codesigned.push([command, ...args]);
        return { code, stdout: "", stderr: code ? "a sealed resource is missing" : "" };
      },
    });
  };

  it("passes a signed app with every marker and no ~/.t3 path", async () => {
    const app = fakeApp();
    codesigned.length = 0;
    expect(await stage(app)).toBe(0);
    expect(codesigned).toEqual([["/usr/bin/codesign", "--verify", "--deep", "--strict", realpathSync(app)]]);
    expect(statusOf("code signature")).toBe("ok");
  });

  it("fails on a bad signature, a missing marker, or a missing bundle", async () => {
    expect(await stage(fakeApp(), 1)).toBe(1);
    expect(statusOf("code signature")).toBe("fail");
    expect(await stage(fakeApp('"/api/research-t3"'))).toBe(1);
    expect(r.out.join("\n")).toMatch(/marker \/api\/research-t3\/health\s+fail/);
    const app = fakeApp();
    rmSync(join(app, "Contents", "Resources", "server"), { recursive: true });
    expect(await stage(app)).toBe(1);
    expect(statusOf("server bundle")).toBe("fail");
    expect(await stage(join(app, "nope"))).toBe(1);
  });

  it("fails on a text or a link that points into ~/.t3, including across a read boundary", async () => {
    for (const body of [`"${r.home}/.t3/userdata"`, '"/Users/someone/.T3"', `${"x".repeat(1024 * 1024 - 5)} ${r.home}/.t3/x`]) {
      const app = fakeApp();
      privateFile(join(app, "Contents", "Resources", "config.json"), body);
      expect(await stage(app), body.slice(-40)).toBe(1);
      expect(statusOf("no ~/.t3 paths")).toBe("fail");
    }
    const app = fakeApp();
    symlinkSync(join(r.home, ".t3", "sentinel"), join(app, "Contents", "Resources", "linked"));
    expect(await stage(app)).toBe(1);
    expect(statusOf("no ~/.t3 paths")).toBe("fail");
  });

  it("needs exactly one app path", async () => {
    expect(await stageMain([], { err: () => {} })).toBe(2);
  });
});
