import type { Fact, Manifest } from "./manifest.ts";

/** Keeps a recorded value on its own line and stops it being read as HTML. */
const inline = (value: unknown): string => {
  const text = typeof value === "string" && !/[\p{Cc}\u2028\u2029]/u.test(value) ? value : JSON.stringify(value);
  return text.replaceAll("<", "&lt;");
};
const line = (label: string, value: unknown) => `- ${inline(label)}: ${inline(value)}`;
const fact = (label: string, item: Fact<unknown>) =>
  item.unknownReason === null ? line(label, item.value) : `- ${inline(label)}: unknown (${inline(item.unknownReason)})`;

function resultLines(results: Manifest["results"]): string[] {
  if (results.unknownReason !== null) return [fact("Metrics", results)];
  const { samples, firstSampleAt, lastSampleAt, latest } = results.value;
  return [
    line("Samples", samples),
    line("First sample", firstSampleAt),
    line("Last sample", lastSampleAt),
    ...Object.entries(latest).map(([name, item]) => item.unknownReason === null
      ? `- ${inline(name)}: ${item.value.value} (recorded ${item.value.recordedAt})`
      : fact(name, item)),
  ];
}

export function renderMarkdown(manifest: Manifest): string {
  const section = (title: string, lines: string[]) => [`## ${title}`, "", ...lines, ""];
  return [
    `# Experiment ${inline(manifest.experimentId)}`,
    "",
    ...section("Experiment", [
      line("Title", manifest.title),
      line("Status", manifest.status),
      line("Provider", manifest.provider),
      line("Resource", manifest.resourceId),
      line("Remote job", manifest.remoteJobId),
      line("Created", manifest.createdAt),
      line("Updated", manifest.updatedAt),
      fact("Started", manifest.startedAt),
      fact("Finished", manifest.finishedAt),
      fact("Research purpose", manifest.researchPurpose),
      fact("Hypothesis", manifest.hypothesis),
    ]),
    ...section("Code, data and model", [
      fact("Code commit", manifest.code.commit),
      fact("Uncommitted changes", manifest.code.dirty),
      fact("Dataset", manifest.dataset.name),
      fact("Dataset version", manifest.dataset.version),
      fact("Model", manifest.model.name),
      fact("Model version", manifest.model.version),
      fact("Hyperparameters", manifest.hyperparameters),
      fact("Seed", manifest.seed),
    ]),
    ...section("Environment and run", [
      fact("GPU", manifest.hardware.gpu),
      fact("Hardware", manifest.hardware.description),
      fact("CUDA", manifest.software.cuda),
      fact("Software versions", manifest.software.versions),
      line("Executable", manifest.executable),
      fact("Run command", manifest.runCommand),
      fact("Logs", manifest.logReferences),
    ]),
    ...section("Results", resultLines(manifest.results)),
    ...section("Cost (USD)", [
      fact("Estimated", manifest.cost.estimatedUsd),
      fact("Measured", manifest.cost.measuredUsd),
      line("Unknown reason", manifest.cost.unknownReason ?? "none"),
    ]),
    ...section("Outcome", [
      fact("Failure reason", manifest.failureReason),
      fact("Decision notes", manifest.decisionNotes),
      fact("Artifacts", manifest.artifactReferences),
      fact("Checkpoints", manifest.checkpointReferences),
    ]),
  ].join("\n");
}
