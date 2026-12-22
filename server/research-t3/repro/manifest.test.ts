import { describe, expect, it } from "vitest";
import { experimentSchema, type Experiment } from "../compute/schemas.ts";
import { buildManifest, type Manifest } from "./manifest.ts";
import { renderMarkdown } from "./markdown.ts";

const record = (patch: Partial<Experiment> = {}): Experiment => experimentSchema.parse({
  id: "exp_0123456789abcdef", botId: "bot", environmentId: "env", projectId: "project", resourceId: "cr_0123456789abcdef", provider: "ssh",
  clientRequestId: "req", requestHash: "a".repeat(64), title: "Baseline", executable: "python3", status: "running", remoteJobId: "omb-req",
  createdAt: 1_000, updatedAt: 2_000, expiresAt: 9_000, ttlSeconds: 60, costState: "estimated", estimatedCostUsd: 1.5, actualCostUsd: null,
  reservedCostUsd: 1.5, ...patch,
});

/** Every {value, unknownReason} pair in a manifest. */
const facts = (value: unknown): Array<{ value: unknown; unknownReason: string | null }> => {
  if (typeof value !== "object" || value === null) return [];
  if ("unknownReason" in value && "value" in value) return [value as { value: unknown; unknownReason: string | null }, ...facts(value.value)];
  return Object.values(value).flatMap(facts);
};

describe("reproducibility manifest", () => {
  it("marks everything unrecorded as null with a reason and no zero", () => {
    const manifest = buildManifest(record({ estimatedCostUsd: null, costState: "unknown", costNote: "Colab has no price." }));
    for (const fact of facts(manifest)) {
      if (fact.value === null) expect(fact.unknownReason).toBeTruthy();
      else expect(fact.unknownReason).toBeNull();
    }
    for (const fact of [manifest.code.commit, manifest.code.dirty, manifest.dataset.name, manifest.model.version, manifest.seed, manifest.hardware.gpu,
      manifest.software.cuda, manifest.software.versions, manifest.hyperparameters, manifest.runCommand, manifest.logReferences, manifest.results,
      manifest.researchPurpose, manifest.hypothesis, manifest.cost.estimatedUsd, manifest.cost.measuredUsd, manifest.failureReason,
      manifest.decisionNotes, manifest.artifactReferences, manifest.checkpointReferences, manifest.startedAt]) expect(fact.value).toBeNull();
    expect(manifest.cost.unknownReason).toContain("Colab has no price.");
  });

  it("keeps supplied zero and false, and drops empty or non-finite input", () => {
    const manifest = buildManifest(record({ actualCostUsd: 0 }), { seed: 0, codeDirty: false, codeCommit: "  ", hyperparameters: {}, runCommand: [] });
    expect(manifest.seed.value).toBe(0);
    expect(manifest.code.dirty.value).toBe(false);
    expect(manifest.code.commit.value).toBeNull();
    expect(manifest.hyperparameters.value).toBeNull();
    expect(manifest.runCommand.value).toBeNull();
    expect(manifest.cost.measuredUsd.value).toBe(0);
    expect(manifest.cost.unknownReason).toBeNull();
    expect(buildManifest(record(), { seed: Number.NaN }).seed.value).toBeNull();
  });

  it("takes metrics from the history only", () => {
    const manifest = buildManifest(record({
      metrics: { loss: 99 },
      metricHistory: [{ at: 1_000, values: { loss: 2, progress: null } }, { at: 3_000, values: { loss: null, progress: null } }],
    }));
    expect(manifest.results.value).toMatchObject({ samples: 2, latest: { loss: { value: { value: 2, recordedAt: new Date(1_000).toISOString() } }, progress: { value: null } } });
  });

  it("reports a failure reason only for a failed experiment", () => {
    expect(buildManifest(record({ error: "Cancellation requested." })).failureReason.value).toBeNull();
    expect(buildManifest(record({ status: "failed", error: "OOM" })).failureReason.value).toBe("OOM");
    expect(buildManifest(record({ status: "failed" })).failureReason.unknownReason).toContain("no reason");
  });

  it("renders the same facts and unknown markers as the JSON", () => {
    const manifest = buildManifest(record({ metricHistory: [{ at: 1_000, values: { loss: 2 } }] }), { seed: 7, dataset: { name: "mnist" }, decisionNotes: "keep\n## not a heading <b>" });
    const parsed = JSON.parse(JSON.stringify(manifest)) as Manifest;
    const markdown = renderMarkdown(parsed);
    for (const text of ["- Seed: 7", "- Dataset: mnist", "- Executable: python3", "- Estimated: 1.5", "- loss: 2 (recorded",
      `- Measured: unknown (${manifest.cost.measuredUsd.unknownReason})`, `- Dataset version: unknown (${manifest.dataset.version.unknownReason})`,
      '- Decision notes: "keep\\n## not a heading &lt;b>"']) expect(markdown).toContain(text);
    expect(markdown).not.toContain("\n## not a heading");
    expect(markdown.match(/: unknown \(/gu)!.length).toBe(facts(manifest).filter((fact) => fact.value === null).length);
  });
});
