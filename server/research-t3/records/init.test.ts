import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyInit, planInit } from "./init.ts";
import { PROJECT_LAYOUT } from "./layout.ts";

let base: string, root: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omb-records-init-")));
  root = join(base, "workspace");
  mkdirSync(root);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const listing = () => readdirSync(root, { recursive: true }).map(String).sort();

describe("project layout init", () => {
  it("plans without writing", () => {
    const plan = planInit(root);
    expect(plan.conflicts).toEqual([]);
    expect(plan.items.map((item) => [item.path, item.action])).toEqual(PROJECT_LAYOUT.map((entry) => [entry.path, "create"]));
    expect(listing()).toEqual([]);
  });

  it("creates the layout once and does nothing the second time", () => {
    const first = applyInit(root, planInit(root));
    expect(first).toMatchObject({ ok: true, kept: [] });
    expect(listing()).toEqual(PROJECT_LAYOUT.map((entry) => entry.path).sort());
    expect(statSync(join(root, "memory")).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toMatch(/^<!-- AGENTS\.md: .+ -->\n$/u);
    const again = applyInit(root, planInit(root));
    expect(again).toEqual({ ok: true, created: [], kept: PROJECT_LAYOUT.map((entry) => entry.path) });
    expect(listing()).toEqual(PROJECT_LAYOUT.map((entry) => entry.path).sort());
  });

  it("leaves existing files byte for byte as they were", () => {
    const bytes = Buffer.from([0, 255, 13, 10, 65]);
    writeFileSync(join(root, "AGENTS.md"), bytes);
    mkdirSync(join(root, "src"), { mode: 0o700 });
    writeFileSync(join(root, "src", "a.py"), "print(1)\n");
    const mode = statSync(join(root, "src")).mode;
    const result = applyInit(root, planInit(root));
    expect(result).toMatchObject({ ok: true, kept: ["AGENTS.md", "src"] });
    expect(readFileSync(join(root, "AGENTS.md")).equals(bytes)).toBe(true);
    expect(readFileSync(join(root, "src", "a.py"), "utf8")).toBe("print(1)\n");
    expect(statSync(join(root, "src")).mode).toBe(mode);
  });

  it("does not replace a file that appears after the plan", () => {
    const plan = planInit(root);
    writeFileSync(join(root, "RESEARCH.md"), "mine");
    expect(applyInit(root, plan)).toMatchObject({ ok: true, kept: ["RESEARCH.md"] });
    expect(readFileSync(join(root, "RESEARCH.md"), "utf8")).toBe("mine");
  });

  it("blocks everything on a conflict", () => {
    writeFileSync(join(root, "memory"), "a file");
    mkdirSync(join(root, "AGENTS.md"));
    const plan = planInit(root);
    expect(plan.conflicts).toEqual([
      { path: "AGENTS.md", reason: "directory_where_file_required" },
      { path: "memory", reason: "file_where_directory_required" },
    ]);
    expect(applyInit(root, plan)).toEqual({ ok: false, code: "init_conflict", conflicts: plan.conflicts });
    expect(listing()).toEqual(["AGENTS.md", "memory"]);
  });

  it("refuses symlinks leaving the root and writes nothing", () => {
    const outside = join(base, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(root, "results"));
    symlinkSync(join(base, "new-file"), join(root, "RESEARCH.md"));
    const plan = planInit(root);
    expect(plan.conflicts).toEqual([
      { path: "RESEARCH.md", reason: "outside_root" },
      { path: "results", reason: "outside_root" },
    ]);
    expect(applyInit(root, plan).ok).toBe(false);
    expect(listing()).toEqual(["RESEARCH.md", "results"]);
    expect(readdirSync(base).sort()).toEqual(["outside", "workspace"]);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("creates only layout paths, whatever the plan names", () => {
    const plan = planInit(root);
    plan.items.push({ path: "../escaped", kind: "directory", action: "create" });
    applyInit(root, plan);
    expect(readdirSync(base)).toEqual(["workspace"]);
  });

  it("refuses a symlinked root", () => {
    symlinkSync(root, join(base, "link"));
    expect(() => planInit(join(base, "link"))).toThrow("invalid_root");
  });
});
