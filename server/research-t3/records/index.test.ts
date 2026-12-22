import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildIndex, MAX_SOURCE_FILE_BYTES, readSelection } from "./index.ts";

const CANARY = "sk-canary0123456789abcdefXYZ";
let base: string, root: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omb-records-index-")));
  root = join(base, "workspace");
  mkdirSync(join(root, "memory"), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), "read me\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const read = (paths: string[], maxBytes = 10_000) => readSelection(root, { paths, maxBytes });

describe("selective read", () => {
  it("indexes existing standard entries without contents", () => {
    writeFileSync(join(root, "memory", "a.md"), "private words");
    writeFileSync(join(root, "other.txt"), "no");
    mkdirSync(join(base, "outside"));
    symlinkSync(join(base, "outside"), join(root, "logs"));
    const index = buildIndex(root);
    expect(index.map((entry) => entry.path)).toEqual(["AGENTS.md", "memory"]);
    for (const entry of index) expect(Object.keys(entry).sort()).toEqual(["kind", "mtime", "path", "size"]);
    expect(index[0]).toMatchObject({ kind: "file", size: 8 });
    expect(JSON.stringify(index)).not.toContain("read me");
  });

  it("returns only requested layout files and says why others are refused", () => {
    mkdirSync(join(base, "outside"));
    writeFileSync(join(base, "outside", "s"), "outside");
    writeFileSync(join(root, ".env"), "x");
    writeFileSync(join(root, "other.txt"), "x");
    writeFileSync(join(root, "memory", ".hidden"), "x");
    writeFileSync(join(root, "memory", "bin"), Buffer.from([1, 0, 2]));
    writeFileSync(join(root, "memory", "big"), Buffer.alloc(MAX_SOURCE_FILE_BYTES + 1, 97));
    symlinkSync(join(base, "outside", "s"), join(root, "memory", "escape"));
    symlinkSync(join(root, "other.txt"), join(root, "memory", "alias"));
    symlinkSync(join(root, ".env"), join(root, "memory", "env"));
    linkSync(join(base, "outside", "s"), join(root, "memory", "hard"));
    const result = read(["AGENTS.md", "other.txt", "memory", "AGENTS.md/x", "../outside/s", "memory/nope", "memory/.hidden",
      "memory/bin", "memory/big", "memory/escape", "memory/alias", "memory/env", "memory/hard"]);
    expect(result.files.map((file) => file.path)).toEqual(["AGENTS.md"]);
    expect(Object.fromEntries(result.refused.map((item) => [item.path, item.reason]))).toEqual({
      "other.txt": "not_in_layout", "memory": "not_in_layout", "AGENTS.md/x": "not_a_directory", "../outside/s": "invalid_path",
      "memory/nope": "not_found", "memory/.hidden": "hidden", "memory/bin": "binary", "memory/big": "file_too_large",
      "memory/escape": "outside_root", "memory/alias": "not_in_layout", "memory/env": "hidden", "memory/hard": "hard_linked",
    });
  });

  it("caps the total bytes without splitting a character", () => {
    writeFileSync(join(root, "memory", "a"), "ééééé");
    writeFileSync(join(root, "memory", "b"), "more");
    const result = read(["memory/a", "memory/b"], 5);
    expect(result.files).toEqual([
      { path: "memory/a", content: "éé", bytes: 4, truncated: true, redacted: false },
      { path: "memory/b", content: "m", bytes: 1, truncated: true, redacted: false },
    ]);
    expect(result.totalBytes).toBe(5);
    expect(read(["memory/a"], 1).refused).toEqual([{ path: "memory/a", reason: "byte_cap" }]);
    expect(read(["memory/a"], 0).refused).toEqual([{ path: "memory/a", reason: "byte_cap" }]);
    expect(read(["memory/a"], Number.NaN).files).toEqual([]);
  });

  it("redacts secrets before cutting and keeps line breaks", () => {
    writeFileSync(join(root, "memory", "s"), `line one\nkey ${CANARY}\n-----BEGIN PRIVATE KEY-----\nMIIBcanary\n-----END PRIVATE KEY-----\nlast\n`);
    const [file] = read(["memory/s"]).files;
    expect(file!.content).toBe("line one\nkey [redacted secret]\n[redacted private key]\nlast\n");
    expect(file!.redacted).toBe(true);
    for (let cap = 1; cap < 60; cap += 1) expect(JSON.stringify(read(["memory/s"], cap))).not.toContain("canary");
  });

  it("refuses a private key block with no end", () => {
    writeFileSync(join(root, "memory", "half"), "-----BEGIN PRIVATE KEY-----\nMIIBcanary\n");
    expect(read(["memory/half"]).refused).toEqual([{ path: "memory/half", reason: "incomplete_private_key" }]);
  });
});
