import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathRefused, resolveInside } from "./paths.ts";

let base: string, root: string, outside: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omb-records-paths-")));
  root = join(base, "workspace");
  outside = join(base, "outside");
  mkdirSync(join(root, "memory"), { recursive: true });
  mkdirSync(outside);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const refusal = (from: string, path: string): string | undefined => {
  try {
    resolveInside(from, path);
  } catch (error) {
    if (error instanceof PathRefused) return error.code;
    throw error;
  }
  return undefined;
};

describe("resolveInside", () => {
  it("resolves existing and not yet existing paths", () => {
    expect(resolveInside(root, "memory")).toBe(join(root, "memory"));
    expect(resolveInside(root, "experiments/a/b.json")).toBe(join(root, "experiments/a/b.json"));
  });

  it("rejects absolute, traversing, empty and NUL paths", () => {
    for (const path of ["/etc/passwd", "..", "memory/../..", "../outside", "", "memory//a", "memory/", "./memory", "a\0b", "a\\..\\b", "C:\\x"]) {
      expect(refusal(root, path), JSON.stringify(path)).toBe("invalid_path");
    }
  });

  it("rejects a target and an ancestor that are symlinks leaving the root", () => {
    writeFileSync(join(outside, "secret"), "x");
    symlinkSync(join(outside, "secret"), join(root, "leak"));
    symlinkSync(outside, join(root, "memory", "out"));
    symlinkSync(join(outside, "not-there"), join(root, "dangling"));
    for (const path of ["leak", "memory/out", "memory/out/new-file", "dangling", "dangling/x"]) {
      expect(refusal(root, path), path).toBe("outside_root");
    }
  });

  it("follows a symlink that stays inside the root", () => {
    symlinkSync(join(root, "memory"), join(root, "notes"));
    expect(resolveInside(root, "notes/a.md")).toBe(join(root, "memory/a.md"));
  });

  it("refuses a file used as a folder", () => {
    writeFileSync(join(root, "file"), "x");
    expect(refusal(root, "file/a")).toBe("not_a_directory");
  });

  it("refuses a root that is a symlink, relative or missing, but allows a symlinked ancestor", () => {
    symlinkSync(outside, join(base, "link"));
    expect(refusal(join(base, "link"), "memory")).toBe("invalid_root");
    expect(refusal(`${join(base, "link")}/`, "memory")).toBe("invalid_root");
    expect(refusal("workspace", "memory")).toBe("invalid_root");
    expect(refusal(join(base, "missing"), "memory")).toBe("invalid_root");
    symlinkSync(base, join(outside, "alias"));
    expect(resolveInside(join(outside, "alias", "workspace"), "memory")).toBe(join(root, "memory"));
  });
});
