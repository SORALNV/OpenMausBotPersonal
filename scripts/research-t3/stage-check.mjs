#!/usr/bin/env node
// Read-only checks of a packaged app before it is staged. It builds and installs nothing.
import { execFile } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { within } from "./config.mjs";
import { renderTable } from "./health.mjs";

/**
 * Strings the packaged server bundle must contain. The bundle is minified and keeps no file names, so a module is
 * recognised by a string literal only it holds; add one per new module (records, repro).
 */
export const SERVER_MARKERS = ["/api/research-t3", "/api/research-compute/", "/api/research-t3/health", "research-records", "reproducibility.json"];

const SERVER_DIR = join("Contents", "Resources", "server");
const CHUNK = 1024 * 1024;
const OVERLAP = 1024;
const USAGE = "Usage: node scripts/research-t3/stage-check.mjs <path to .app> [--home <dir>] [--json]";

const row = (check, status, reason) => ({ check, status, reason });
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function spawnReadOnly(command, args) {
  return new Promise((resolveRun, reject) => {
    execFile(command, args, { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 600_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(new Error(`could not run ${command}: ${error.message}`));
      else resolveRun({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

async function checkSignature(app, run) {
  try {
    const result = await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
    return result.code === 0
      ? row("code signature", "ok", "codesign --verify --deep --strict passed")
      : row("code signature", "fail", `codesign exited ${result.code}: ${(result.stderr || result.stdout).trim()}`);
  } catch (error) {
    return row("code signature", "unknown", error.message);
  }
}

/** Every file and link under `root`; links are reported, never followed. */
function walk(root, unreadable) {
  const files = [];
  const links = [];
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      unreadable.push(dir);
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) links.push(path);
      else if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  return { files, links };
}

function contains(path, pattern) {
  const handle = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(CHUNK);
    let carried = "";
    for (;;) {
      const read = readSync(handle, buffer, 0, CHUNK, null);
      const text = carried + buffer.toString("latin1", 0, read);
      // A match touching the end of a full chunk is judged with the next one, which shows the character after it.
      for (const match of text.matchAll(pattern)) if (read === 0 || match.index + match[0].length < text.length) return true;
      if (read === 0) return false;
      carried = text.slice(-OVERLAP);
    }
  } finally {
    closeSync(handle);
  }
}

function linkPointsInto(path, devDirs) {
  const target = resolve(dirname(path), readlinkSync(path));
  let real = target;
  try {
    real = realpathSync(path);
  } catch {
    /* a dangling link is judged by where it names */
  }
  return devDirs.some((dir) => within(target, dir) || within(real, dir));
}

function checkDevPaths({ files, links }, homes, unreadable) {
  const devDirs = homes.map((home) => join(home, ".t3"));
  const named = homes.map((home) => escapeRegExp(Buffer.from(home, "utf8").toString("latin1")));
  const pattern = new RegExp(`(?:/Users/[^/\\s"'\\x00]+|${named.join("|")})/\\.t3(?![A-Za-z0-9_-])`, "gi");
  const found = links.filter((path) => linkPointsInto(path, devDirs)).map((path) => `link ${path}`);
  for (const path of files) {
    try {
      if (contains(path, pattern)) found.push(path);
    } catch {
      unreadable.push(path);
    }
  }
  if (found.length) return row("no ~/.t3 paths", "fail", `${found.length} item(s) point into a ~/.t3: ${found.slice(0, 5).join(", ")}`);
  if (unreadable.length) return row("no ~/.t3 paths", "unknown", `could not read ${unreadable.length} item(s), e.g. ${unreadable[0]}`);
  return row("no ~/.t3 paths", "ok", `${files.length} files and ${links.length} links checked`);
}

function checkMarkers(app, files, markers) {
  const serverDir = join(app, SERVER_DIR);
  const bundle = files.filter((path) => within(path, serverDir) && /\.[cm]?js$/.test(path));
  if (!bundle.length) return [row("server bundle", "fail", `no JavaScript under ${serverDir}`)];
  const missing = new Set(markers);
  try {
    for (const path of bundle) {
      const text = readFileSync(path, "utf8");
      for (const marker of missing) if (text.includes(marker)) missing.delete(marker);
    }
  } catch (error) {
    return [row("server bundle", "unknown", error.message)];
  }
  return [
    row("server bundle", "ok", `${bundle.length} JavaScript file(s)`),
    ...markers.map((marker) => row(`marker ${marker}`, missing.has(marker) ? "fail" : "ok", missing.has(marker) ? "not found in the server bundle" : "found")),
  ];
}

export async function stageCheck({ app, homes, run = spawnReadOnly, markers = SERVER_MARKERS }) {
  let isDir = false;
  try {
    isDir = statSync(app).isDirectory();
  } catch {
    /* reported below */
  }
  if (!isDir) return { ok: false, checks: [row("app", "fail", `${app} is not an app folder`)] };
  const root = realpathSync(app);
  const unreadable = [];
  const tree = walk(root, unreadable);
  const checks = [await checkSignature(root, run), ...checkMarkers(root, tree.files, markers), checkDevPaths(tree, homes, unreadable)];
  return { ok: checks.every((check) => check.status === "ok"), checks };
}

/** Exit 0 only when every check is ok: unlike `health`, an unknown result blocks staging. */
export async function main(argv, overrides = {}) {
  const deps = {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    realHomes: [homedir(), userInfo().homedir],
    run: spawnReadOnly,
    markers: SERVER_MARKERS,
    ...overrides,
  };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: { home: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } }, allowPositionals: true, strict: true });
    if (!parsed.values.help && parsed.positionals.length !== 1) throw new Error("exactly one app path is required");
  } catch (error) {
    deps.err(`stage-check: ${error.message}\n${USAGE}`);
    return 2;
  }
  if (parsed.values.help) {
    deps.out(USAGE);
    return 0;
  }
  const homes = [...new Set([parsed.values.home, ...deps.realHomes].filter(Boolean).map((home) => resolve(home)))];
  const report = await stageCheck({ app: resolve(parsed.positionals[0]), homes, run: deps.run, markers: deps.markers });
  if (parsed.values.json) deps.out(JSON.stringify(report, null, 2));
  else {
    for (const line of renderTable(report.checks)) deps.out(line);
    deps.out(report.ok ? "stage check passed" : "stage check FAILED: do not stage this build");
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
