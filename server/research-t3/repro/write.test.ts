import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { experimentSchema } from "../compute/schemas.ts";
import { buildManifest, type ManifestExtras } from "./manifest.ts";
import { renderMarkdown } from "./markdown.ts";
import { writeManifest } from "./write.ts";

const ID = "exp_0123456789abcdef";
const manifest = (extras: ManifestExtras = {}) => buildManifest(experimentSchema.parse({
  id: ID, botId: "bot", environmentId: "env", projectId: "project", resourceId: "cr_0123456789abcdef", provider: "ssh",
  clientRequestId: "req", requestHash: "a".repeat(64), title: "Baseline", executable: "python3", status: "completed", remoteJobId: "omb-req",
  createdAt: 1_000, updatedAt: 2_000, expiresAt: 9_000, ttlSeconds: 60, costState: "estimated", estimatedCostUsd: 1, actualCostUsd: null, reservedCostUsd: 1,
}), extras);

let base: string, root: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omb-repro-")));
  root = join(base, "workspace");
  mkdirSync(root);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const file = (name: string) => join(root, "experiments", ID, name);

describe("writeManifest", () => {
  it("writes matching JSON and Markdown", () => {
    const value = manifest({ seed: 3 });
    expect(writeManifest(root, value)).toEqual({ ok: true, written: [`experiments/${ID}/reproducibility.json`, `experiments/${ID}/reproducibility.md`], redactedCount: 0 });
    const parsed = JSON.parse(readFileSync(file("reproducibility.json"), "utf8"));
    expect(parsed).toEqual(value);
    expect(readFileSync(file("reproducibility.md"), "utf8")).toBe(renderMarkdown(parsed));
  });

  it("masks secrets, including ones only recognisable beside their name, and counts them", () => {
    const value = manifest({
      decisionNotes: "used Bearer canaryBearer000",
      codeCommit: "sk-canaryAAAAAAAAAAAAAAAA",
      hyperparameters: { api_key: "canaryKeyValue", learning_rate: "0.1", max_tokens: 4096 },
      software: { versions: { AUTH_TOKEN: "canaryVersion" } },
      runCommand: ["train.py", "--token", "canary with spaces", "--password=canaryInline", "--epochs", "3"],
      logReferences: ["-----BEGIN PRIVATE KEY-----\ncanaryNoEnd", "-----BEGIN PRIVATE KEY-----\ncanaryPem\n-----END PRIVATE KEY-----"],
    });
    const result = writeManifest(root, value);
    expect(result).toMatchObject({ ok: true, redactedCount: 8 });
    const json = readFileSync(file("reproducibility.json"), "utf8");
    const markdown = readFileSync(file("reproducibility.md"), "utf8");
    for (const text of [json, markdown]) expect(text).not.toContain("canary");
    expect(JSON.parse(json).hyperparameters.value).toEqual({ api_key: "[redacted]", learning_rate: "0.1", max_tokens: 4096 });
    expect(JSON.parse(json).runCommand.value.slice(-2)).toEqual(["--epochs", "3"]);
  });

  it("refuses a second write and keeps the first file", () => {
    writeManifest(root, manifest({ seed: 1 }));
    const before = readFileSync(file("reproducibility.json"));
    expect(writeManifest(root, manifest({ seed: 2 }))).toEqual({ ok: false, code: "manifest_exists" });
    expect(readFileSync(file("reproducibility.json")).equals(before)).toBe(true);
    rmSync(file("reproducibility.json"));
    expect(writeManifest(root, manifest())).toEqual({ ok: false, code: "manifest_exists" });
    expect(existsSync(file("reproducibility.json"))).toBe(false);
  });

  it("refuses an experiment id that is not one", () => {
    for (const experimentId of ["../../escape", `${ID}/..`, "exp_XYZ", ""]) {
      expect(writeManifest(root, { ...manifest(), experimentId })).toEqual({ ok: false, code: "invalid_experiment_id" });
    }
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses a symlink leaving the workspace", () => {
    const outside = join(base, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(root, "experiments"));
    expect(writeManifest(root, manifest())).toEqual({ ok: false, code: "unsafe_path", reason: "outside_root" });
    expect(readdirSync(outside)).toEqual([]);
  });
});
