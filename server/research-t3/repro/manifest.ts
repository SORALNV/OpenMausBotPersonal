import type { Experiment } from "../compute/schemas.ts";

/** A recorded value, or null with the reason nothing was recorded. */
export type Fact<T> = { value: T; unknownReason: null } | { value: null; unknownReason: string };

/** What the caller knows and the experiment record does not. The server derives none of it. */
export interface ManifestExtras {
  codeCommit?: string;
  codeDirty?: boolean;
  dataset?: { name?: string; version?: string };
  model?: { name?: string; version?: string };
  hyperparameters?: Record<string, string | number | boolean>;
  seed?: number;
  hardware?: { gpu?: string; description?: string };
  software?: { cuda?: string; versions?: Record<string, string> };
  runCommand?: string[];
  logReferences?: string[];
  decisionNotes?: string;
  artifactReferences?: string[];
}

export interface Manifest {
  version: 1;
  experimentId: string;
  title: string;
  status: Experiment["status"];
  provider: Experiment["provider"];
  resourceId: string;
  remoteJobId: string;
  createdAt: string;
  updatedAt: string;
  startedAt: Fact<string>;
  finishedAt: Fact<string>;
  researchPurpose: Fact<string>;
  hypothesis: Fact<string>;
  code: { commit: Fact<string>; dirty: Fact<boolean> };
  dataset: { name: Fact<string>; version: Fact<string> };
  model: { name: Fact<string>; version: Fact<string> };
  hyperparameters: Fact<Record<string, string | number | boolean>>;
  seed: Fact<number>;
  hardware: { gpu: Fact<string>; description: Fact<string> };
  software: { cuda: Fact<string>; versions: Fact<Record<string, string>> };
  executable: string;
  runCommand: Fact<string[]>;
  logReferences: Fact<string[]>;
  results: Fact<{ samples: number; firstSampleAt: string; lastSampleAt: string; latest: Record<string, Fact<{ value: number; recordedAt: string }>> }>;
  cost: { estimatedUsd: Fact<number>; measuredUsd: Fact<number>; unknownReason: string | null };
  failureReason: Fact<string>;
  decisionNotes: Fact<string>;
  artifactReferences: Fact<string[]>;
  checkpointReferences: Fact<string[]>;
}

const known = <T>(value: T): Fact<T> => ({ value, unknownReason: null });
const unknown = (unknownReason: string): Fact<never> => ({ value: null, unknownReason });
const NOT_SUPPLIED = "Not supplied by the caller; the experiment record has no such field.";
const supplied = <T>(value: T | undefined): Fact<T> => {
  const empty = value === undefined
    || (typeof value === "string" && value.trim() === "")
    || (typeof value === "number" && !Number.isFinite(value))
    || (typeof value === "object" && value !== null && Object.keys(value).length === 0);
  return empty ? unknown(NOT_SUPPLIED) : known(value as T);
};
const iso = (at: number) => new Date(at).toISOString();
const time = (at: number | undefined, reason: string): Fact<string> => at === undefined ? unknown(reason) : known(iso(at));

function results(history: Experiment["metricHistory"]): Manifest["results"] {
  const first = history[0], last = history.at(-1);
  if (!first || !last) return unknown("No metric sample was recorded for this experiment.");
  const names = [...new Set(history.flatMap((sample) => Object.keys(sample.values)))].sort();
  const latest = Object.fromEntries(names.map((name) => {
    const sample = history.findLast((item) => typeof item.values[name] === "number");
    return [name, sample ? known({ value: sample.values[name]!, recordedAt: iso(sample.at) }) : unknown("No recorded sample has a value for this metric.")];
  }));
  return known({ samples: history.length, firstSampleAt: iso(first.at), lastSampleAt: iso(last.at), latest });
}

function cost(record: Experiment): Manifest["cost"] {
  const estimatedUsd = record.estimatedCostUsd === null ? unknown("No estimate was recorded.") : known(record.estimatedCostUsd);
  const measuredUsd = record.actualCostUsd === null ? unknown("The provider has not reported a settled cost.") : known(record.actualCostUsd);
  const reasons = [estimatedUsd.unknownReason, measuredUsd.unknownReason].filter((reason) => reason !== null);
  if (reasons.length && record.costState === "unknown" && record.costNote) reasons.push(record.costNote);
  return { estimatedUsd, measuredUsd, unknownReason: reasons.length ? reasons.join(" ") : null };
}

function checkpoints(checkpoint: Experiment["checkpoint"]): Fact<string[]> {
  if (checkpoint.references.length) return known([...checkpoint.references]);
  if (checkpoint.state === "not-supported") return unknown("The provider adapter cannot retrieve checkpoints.");
  return unknown("No checkpoint reference was recorded.");
}

function failure(record: Experiment): Fact<string> {
  if (record.status !== "failed") return unknown(`The experiment is not recorded as failed (status: ${record.status}).`);
  return record.error ? known(record.error) : unknown("The experiment failed but no reason was recorded.");
}

export function buildManifest(record: Experiment, extras: ManifestExtras = {}): Manifest {
  return {
    version: 1,
    experimentId: record.id,
    title: record.title,
    status: record.status,
    provider: record.provider,
    resourceId: record.resourceId,
    remoteJobId: record.remoteJobId,
    createdAt: iso(record.createdAt),
    updatedAt: iso(record.updatedAt),
    startedAt: time(record.startedAt, "No start time was recorded."),
    finishedAt: time(record.finishedAt, "No finish time was recorded."),
    researchPurpose: unknown("The experiment record has no research purpose field."),
    hypothesis: unknown("The experiment record has no hypothesis field."),
    code: { commit: supplied(extras.codeCommit), dirty: supplied(extras.codeDirty) },
    dataset: { name: supplied(extras.dataset?.name), version: supplied(extras.dataset?.version) },
    model: { name: supplied(extras.model?.name), version: supplied(extras.model?.version) },
    hyperparameters: supplied(extras.hyperparameters),
    seed: supplied(extras.seed),
    hardware: { gpu: supplied(extras.hardware?.gpu), description: supplied(extras.hardware?.description) },
    software: { cuda: supplied(extras.software?.cuda), versions: supplied(extras.software?.versions) },
    executable: record.executable,
    runCommand: extras.runCommand?.length ? known([...extras.runCommand]) : unknown("Not supplied by the caller; the experiment record keeps the executable and a request hash, not the arguments."),
    logReferences: supplied(extras.logReferences),
    results: results(record.metricHistory),
    cost: cost(record),
    failureReason: failure(record),
    decisionNotes: supplied(extras.decisionNotes),
    artifactReferences: supplied(extras.artifactReferences),
    checkpointReferences: checkpoints(record.checkpoint),
  };
}
