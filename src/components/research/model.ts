import { ApiError } from "@/state/store";
import { intlLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

export type ModelOptionValue = string | boolean;
export interface ModelSelection { instanceId: string; model: string; options?: Record<string, ModelOptionValue> }
export interface ModelPolicy { defaultSelection: ModelSelection | null; allowedSelections: ModelSelection[]; priority: string[]; allowBotSwitch: boolean; autoSwitch: boolean; switchConditions: string[] }

export const selectionKey = (selection: ModelSelection) => `${selection.instanceId}/${selection.model}/${JSON.stringify(Object.fromEntries(Object.entries(selection.options ?? {}).sort(([a], [b]) => a.localeCompare(b))))}`;
const emptyPolicy = (): ModelPolicy => ({ defaultSelection: null, allowedSelections: [], priority: [], allowBotSwitch: false, autoSwitch: false, switchConditions: [] });
export const policyOf = (policy?: ModelPolicy): ModelPolicy => ({ ...emptyPolicy(), ...policy, defaultSelection: policy?.defaultSelection ?? null,
  allowedSelections: policy?.allowedSelections ?? [], priority: policy?.priority?.length ? policy.priority : (policy?.allowedSelections ?? []).map(selectionKey), switchConditions: policy?.switchConditions ?? [] });

export const short = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id);
export const when = (at: string | number) => new Date(at).toLocaleString(intlLocale(), { dateStyle: "short", timeStyle: "short" });
export const usd = (amount: number) => new Intl.NumberFormat(intlLocale(), { style: "currency", currency: "USD" }).format(amount);

const ERROR_KEYS: Record<string, LocaleKey> = {
  owner_required: "researchT3.error.ownerRequired",
  not_connected: "researchT3.error.notConnected",
  credentials_expired: "researchT3.error.expired",
  unauthorized: "researchT3.error.expired",
  project_gone: "researchT3.error.projectGone",
  project_taken: "researchT3.error.projectTaken",
  unsupported: "researchT3.error.unsupported",
  conflict: "researchT3.error.conflict",
  workspace_invalid: "researchT3.error.workspaceInvalid",
  invalid_base_url: "researchT3.error.invalidBaseUrl",
  store_unavailable: "researchT3.error.storeUnavailable",
  launch_outstanding: "researchT3.error.launchOutstanding",
  capability_denied: "researchT3.error.capabilityDenied",
  environment_mismatch: "researchT3.error.environmentMismatch",
  unreachable: "researchT3.error.connectionFailed",
  timeout: "researchT3.error.connectionFailed",
  setup_failed: "researchT3.error.connectionFailed",
  t3_error: "researchT3.error.connectionFailed",
  too_large: "researchT3.error.connectionFailed",
};
/** The server's own sentence says why a connection failed; it is already free of secrets. */
const WITH_DETAIL = new Set(["unreachable", "timeout", "setup_failed", "t3_error", "too_large"]);

export const codeOf = (error: unknown): string => {
  if (!(error instanceof ApiError)) return "";
  const code = error.body?.code;
  if (typeof code === "string") return code;
  return error.status === 403 ? "owner_required" : error.status === 404 ? "not_found" : "";
};

export function problem(error: unknown): string {
  const code = codeOf(error);
  if (code === "not_found") return t("researchT3.error.notOffered");
  const key = ERROR_KEYS[code];
  if (key) return WITH_DETAIL.has(code) && error instanceof Error && error.message ? `${t(key)} ${error.message}` : t(key);
  return error instanceof Error && error.message ? error.message : t("researchT3.error.generic");
}

export interface TaskOperation { operationId: string; status: string; retryable: boolean; trackingReleased: boolean; error?: string }
export interface TaskRow {
  taskId: string; threadId?: string; title: string; projectId: string; status: string; t3Status?: string;
  providerInstanceId?: string; model?: string; modelSelection?: ModelSelection; failureKind?: string;
  handoffId?: string; handoffFromTaskId?: string; handoffToTaskIds?: string[];
  runtimeMode?: string; effectiveRuntimeMode?: string; t3RuntimeMode?: string;
  connectionState?: string; lastSyncAt?: string; syncEvidence?: string; createdAt?: string; updatedAt?: string;
  hasThread: boolean; retryable: boolean; trackingReleased: boolean; error?: string; operations: TaskOperation[];
}

export interface Experiment {
  id: string; botId: string; projectId: string; resourceId: string; provider: string; title: string; status: string; remoteJobId: string;
  createdAt: number; updatedAt: number; startedAt?: number; finishedAt?: number; lastSyncAt?: number; syncEvidence?: string; connectionState: string; error?: string;
  estimatedCostUsd: number | null; actualCostUsd: number | null; costNote?: string;
  metricHistory: Array<{ at: number; values: Record<string, number | null> }>;
  checkpoint: { state: string; references: string[] };
  trackingReleasedAt?: number; instanceTermination: string; billingStop: string;
}

export interface ComputeResource { id: string; name: string; provider: string; instanceState: string; billingStop: string }
export interface ComputeBudget { policy: { periodDays: number; periodBudgetUsd: number | null; maxJobUsd: number | null } | null; resources: ComputeResource[] }
export interface Provision { botId: string; projectId: string; status: string; estimatedMaxCostUsd: number; createdAt: number }

// Only the fields named here are kept in memory: anything else a response carries is dropped on arrival.
const only = <T extends object>(source: T, keys: ReadonlyArray<keyof T>): T =>
  Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]])) as T;

export const keepTask = (task: TaskRow): TaskRow => ({
  ...only(task, ["taskId", "threadId", "title", "projectId", "status", "t3Status", "providerInstanceId", "model", "failureKind", "handoffId", "handoffFromTaskId", "handoffToTaskIds",
    "runtimeMode", "effectiveRuntimeMode", "t3RuntimeMode", "connectionState", "lastSyncAt", "syncEvidence", "createdAt", "updatedAt", "hasThread", "retryable", "trackingReleased", "error"]),
  ...(task.modelSelection ? { modelSelection: only(task.modelSelection, ["instanceId", "model", "options"]) } : {}),
  operations: (task.operations ?? []).map((operation) => only(operation, ["operationId", "status", "retryable", "trackingReleased", "error"])),
});

export const keepExperiment = (item: Experiment): Experiment => ({
  ...only(item, ["id", "botId", "projectId", "resourceId", "provider", "title", "status", "remoteJobId", "createdAt", "updatedAt", "startedAt", "finishedAt", "lastSyncAt",
    "syncEvidence", "connectionState", "error", "estimatedCostUsd", "actualCostUsd", "costNote", "trackingReleasedAt", "instanceTermination", "billingStop"]),
  metricHistory: (item.metricHistory ?? []).map((sample) => ({ at: sample.at, values: { ...sample.values } })),
  checkpoint: { state: item.checkpoint?.state ?? "unknown", references: item.checkpoint?.references ?? [] },
});

export const keepBudget = (answer: ComputeBudget): ComputeBudget => ({
  policy: answer.policy ? only(answer.policy, ["periodDays", "periodBudgetUsd", "maxJobUsd"]) : null,
  resources: (answer.resources ?? []).map((resource) => only(resource, ["id", "name", "provider", "instanceState", "billingStop"])),
});

export const keepProvision = (item: Provision): Provision => only(item, ["botId", "projectId", "status", "estimatedMaxCostUsd", "createdAt"]);

export const ACTIVE_JOB = new Set(["reserved", "submitting", "running", "stalled", "unknown"]);

export function anomalies(item: Experiment): Array<"marker" | "stalled" | "connection"> {
  const found: Array<"marker" | "stalled" | "connection"> = [];
  // The monitor records one sentence for either marker; it does not say which of the two was seen.
  if (item.error?.includes("OOM or NaN/Inf")) found.push("marker");
  if (item.status === "stalled") found.push("stalled");
  if (item.connectionState === "disconnected" || (item.connectionState !== "connected" && item.syncEvidence === "transport-error")) found.push("connection");
  return found;
}

export interface CostSummary { jobs: number; estimated: number | null; measured: number | null; measuredJobs: number; estimatedJobs: number; unestimatedJobs: number; unsettledJobs: number; reserved: number | null }

const total = (values: number[]): number | null => values.length ? values.reduce((sum, value) => sum + value, 0) : null;

export function costSummary(experiments: Experiment[], provisions: Provision[], periodDays: number | undefined, now: number): CostSummary {
  const after = periodDays === undefined ? 0 : now - periodDays * 86_400_000;
  const jobs = experiments.filter((item) => item.createdAt >= after);
  const measured = jobs.flatMap((item) => typeof item.actualCostUsd === "number" ? [item.actualCostUsd] : []);
  const estimated = jobs.flatMap((item) => typeof item.estimatedCostUsd === "number" ? [item.estimatedCostUsd] : []);
  return {
    jobs: jobs.length,
    estimated: total(estimated),
    estimatedJobs: estimated.length,
    measured: total(measured),
    measuredJobs: measured.length,
    unsettledJobs: jobs.length - measured.length,
    unestimatedJobs: jobs.filter((item) => typeof item.actualCostUsd !== "number" && typeof item.estimatedCostUsd !== "number").length,
    reserved: total(provisions.filter((item) => item.createdAt >= after && ["submitting", "unknown", "created"].includes(item.status)).map((item) => item.estimatedMaxCostUsd)),
  };
}

export const METRICS = ["loss", "progress", "gpuUtilizationPct", "vramUsedMb", "gpuTemperatureC", "gpuPowerW", "cpuUtilizationPct", "ramUsedMb", "diskFreeBytes"] as const;
export type Metric = (typeof METRICS)[number];
export interface Point { at: number; value: number }

export const series = (item: Experiment, metric: Metric): Point[] => item.metricHistory.flatMap((sample) => {
  const value = sample.values[metric];
  return typeof value === "number" && Number.isFinite(value) ? [{ at: sample.at, value }] : [];
});
