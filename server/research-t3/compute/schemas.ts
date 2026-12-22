import { z } from "zod";

const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[0-9a-f]{16}$`, "u"));
export function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const point = character.codePointAt(0)!;
    if (point <= 0x1f || point === 0x7f) return true;
  }
  return false;
}
const safeText = (max: number) => z.string().trim().min(1).max(max).refine((value) => !hasControlCharacters(value));
const usd = z.number().finite().min(0).max(10_000_000);

export const COMPUTE_PROVIDERS = ["ssh", "vast-ai", "runpod", "colab"] as const;
export const computeProviderSchema = z.enum(COMPUTE_PROVIDERS);
export type ComputeProvider = z.infer<typeof computeProviderSchema>;

const sshTargetSchema = z.strictObject({
  host: z.string().min(1).max(253).regex(/^[a-zA-Z0-9.:[\]-]+$/u),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1).max(120).regex(/^[\w.-]+$/u),
  platform: z.enum(["linux", "jetson", "windows"]),
  knownHostsFile: z.string().min(1).max(1000),
  identityFile: z.string().min(1).max(1000),
  jobRoot: z.string().min(1).max(1000),
  allowedExecutables: z.array(z.string().min(1).max(200).regex(/^[\w./+-]+$/u)).min(1).max(30),
});

const vastTargetSchema = z.strictObject({
  instanceId: z.string().regex(/^\d{1,20}$/u).optional(),
  jobRoot: z.string().min(1).max(1000).default("/workspace/.omb-jobs"),
  allowedExecutables: z.array(z.string().min(1).max(200).regex(/^[\w./+-]+$/u)).min(1).max(30),
});

const runpodTargetSchema = z.strictObject({
  podId: z.string().min(1).max(120).regex(/^[\w-]+$/u).optional(),
  jobRoot: z.string().min(1).max(1000).default("/workspace/.omb-jobs"),
  allowedExecutables: z.array(z.string().min(1).max(200).regex(/^[\w./+-]+$/u)).min(1).max(30),
});

const vastProvisionSchema = z.strictObject({ offerId: z.string().regex(/^\d{1,20}$/u), image: safeText(500), diskGb: z.number().int().min(1).max(2000), priceUsdPerHour: usd });
const runpodProvisionSchema = z.strictObject({ name: safeText(120), image: safeText(500), gpuId: safeText(200), gpuCount: z.number().int().min(1).max(16), containerDiskGb: z.number().int().min(1).max(2000), volumeGb: z.number().int().min(0).max(10_000), templateId: z.string().min(1).max(120).optional() });

const colabTargetSchema = z.strictObject({ notebookUrl: z.string().url().max(2000).optional() });

export const computeResourceInputSchema = z.discriminatedUnion("provider", [
  z.strictObject({
    id: id("cr").optional(), botId: safeText(160), environmentId: safeText(200), projectId: safeText(300),
    name: safeText(120), provider: z.literal("ssh"), target: sshTargetSchema,
    hourlyRateUsd: usd.nullable().optional(), ancillaryReserveUsd: usd.default(0), maxJobUsd: usd.optional(),
    enabled: z.boolean().default(true),
  }),
  z.strictObject({
    id: id("cr").optional(), botId: safeText(160), environmentId: safeText(200), projectId: safeText(300),
    name: safeText(120), provider: z.literal("vast-ai"), target: vastTargetSchema,
    provisioning: vastProvisionSchema.optional(),
    hourlyRateUsd: usd, ancillaryReserveUsd: usd, maxJobUsd: usd.optional(), enabled: z.boolean().default(true),
    credential: z.string().min(20).max(4096).optional(),
  }),
  z.strictObject({
    id: id("cr").optional(), botId: safeText(160), environmentId: safeText(200), projectId: safeText(300),
    name: safeText(120), provider: z.literal("runpod"), target: runpodTargetSchema,
    provisioning: runpodProvisionSchema.optional(),
    hourlyRateUsd: usd, ancillaryReserveUsd: usd, maxJobUsd: usd.optional(), enabled: z.boolean().default(true),
    credential: z.string().min(20).max(4096).optional(),
  }),
  z.strictObject({
    id: id("cr").optional(), botId: safeText(160), environmentId: safeText(200), projectId: safeText(300),
    name: safeText(120), provider: z.literal("colab"), target: colabTargetSchema,
    hourlyRateUsd: z.null().optional(), ancillaryReserveUsd: usd.default(0), maxJobUsd: usd.optional(), enabled: z.boolean().default(false),
  }),
]);
export type ComputeResourceInput = z.infer<typeof computeResourceInputSchema>;

const resourceFields = {
  id: id("cr"), botId: safeText(160), environmentId: safeText(200), projectId: safeText(300), name: safeText(120),
  hourlyRateUsd: usd.nullable().optional(), ancillaryReserveUsd: usd, maxJobUsd: usd.optional(), enabled: z.boolean(),
  instanceState: z.enum(["not-applicable", "configured", "termination-requested", "terminated", "unknown"]).default("not-applicable"),
  billingStop: z.enum(["not-applicable", "not-checked", "resource-absent", "unknown"]).default("not-applicable"),
  instanceExpiresAt: z.number().int().nonnegative().optional(),
};
export const computeResourceSchema = z.discriminatedUnion("provider", [
  z.strictObject({ ...resourceFields, provider: z.literal("ssh"), target: sshTargetSchema }),
  z.strictObject({ ...resourceFields, provider: z.literal("vast-ai"), target: vastTargetSchema, provisioning: vastProvisionSchema.optional() }),
  z.strictObject({ ...resourceFields, provider: z.literal("runpod"), target: runpodTargetSchema, provisioning: runpodProvisionSchema.optional() }),
  z.strictObject({ ...resourceFields, provider: z.literal("colab"), target: colabTargetSchema }),
]);
export type ComputeResource = z.infer<typeof computeResourceSchema>;

export const provisionOperationSchema = z.strictObject({
  id: id("cp"), botId: safeText(160), environmentId: safeText(200), projectId: safeText(300), resourceId: id("cr"), provider: z.enum(["vast-ai", "runpod"]),
  clientRequestId: z.string().min(1).max(128), requestHash: z.string().regex(/^[0-9a-f]{64}$/u),
  status: z.enum(["submitting", "created", "failed", "unknown", "resolved-absent", "terminated"]), providerResourceId: safeText(200).optional(),
  estimatedMaxCostUsd: usd, ttlSeconds: z.number().int().min(1).max(31_536_000), expiresAt: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(), error: z.string().max(600).optional(),
});
export type ProvisionOperation = z.infer<typeof provisionOperationSchema>;

export const computePolicySchema = z.strictObject({
  botId: safeText(160), environmentId: safeText(200), projectId: safeText(300),
  allowedResourceIds: z.array(id("cr")).max(100),
  allowBotSubmit: z.boolean().default(false),
  allowPaidProvisioning: z.boolean().default(false),
  autoStopOnBudget: z.boolean().default(false),
  stallAfterMinutes: z.number().int().min(1).max(10080).default(120),
  periodDays: z.number().int().min(1).max(365).default(30),
  periodBudgetUsd: usd.nullable().default(null),
  maxJobUsd: usd.nullable().default(null),
  maxRuntimeSeconds: z.number().int().min(1).max(31_536_000).default(86_400),
  maxConcurrentJobs: z.number().int().min(1).max(100).default(1),
  maxInstances: z.number().int().min(0).max(100).default(0),
});
export type ComputePolicy = z.infer<typeof computePolicySchema>;

export const EXPERIMENT_STATUSES = ["reserved", "submitting", "running", "completed", "failed", "cancelled", "stalled", "unknown"] as const;
export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number];
export const COST_STATES = ["estimated", "actual", "unknown"] as const;
export const experimentSchema = z.strictObject({
  id: id("exp"), botId: safeText(160), environmentId: safeText(200), projectId: safeText(300), bindingRevision: z.number().int().nonnegative().default(0), resourceId: id("cr"),
  provider: computeProviderSchema, clientRequestId: z.string().min(1).max(128), requestHash: z.string().regex(/^[0-9a-f]{64}$/u),
  title: safeText(160), executable: safeText(200), status: z.enum(EXPERIMENT_STATUSES),
  remoteJobId: safeText(200), createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().optional(), finishedAt: z.number().int().nonnegative().optional(),
  expiresAt: z.number().int().nonnegative(), ttlSeconds: z.number().int().min(1).max(31_536_000),
  costState: z.enum(COST_STATES), estimatedCostUsd: usd.nullable(), actualCostUsd: usd.nullable(), reservedCostUsd: usd.nullable(),
  costNote: z.string().max(600).optional(), lastSyncAt: z.number().int().nonnegative().optional(),
  syncEvidence: z.enum(["submit-response", "provider-status", "transport-error"]).optional(),
  connectionState: z.enum(["connected", "disconnected", "unknown"]).default("unknown"),
  metrics: z.record(z.string().max(120), z.number().finite().nullable()).default({}),
  metricHistory: z.array(z.strictObject({ at: z.number().int().nonnegative(), values: z.record(z.string().max(120), z.number().finite().nullable()) })).max(1000).default([]),
  checkpoint: z.strictObject({ state: z.enum(["available", "not-supported", "unknown"]), references: z.array(z.string().max(1000)).max(20) }).default({ state: "unknown", references: [] }),
  progressHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(), lastProgressAt: z.number().int().nonnegative().optional(),
  error: z.string().max(600).optional(), notificationKeys: z.array(z.string().min(1).max(200)).max(100).default([]),
  trackingReleasedAt: z.number().int().nonnegative().optional(),
  /** Restored from a backup: not monitored (until its TTL) and never announced until the owner acts on it. */
  restoredHold: z.boolean().optional(),
  instanceTermination: z.enum(["not-requested", "requested", "confirmed", "unknown"]).default("not-requested"),
  billingStop: z.enum(["not-checked", "resource-absent", "unknown"]).default("not-checked"),
});
export type Experiment = z.infer<typeof experimentSchema>;

export const computeSettingsSchema = z.strictObject({
  version: z.literal(1), resources: z.array(computeResourceSchema).max(500), policies: z.array(computePolicySchema).max(500), provisions: z.array(provisionOperationSchema).max(5000).default([]),
});
export type ComputeSettings = z.infer<typeof computeSettingsSchema>;
export const computeSecretsSchema = z.strictObject({ version: z.literal(1), secrets: z.record(id("cr"), z.string().min(1).max(32_000)) });
export type ComputeSecrets = z.infer<typeof computeSecretsSchema>;
export const experimentsSchema = z.strictObject({ version: z.literal(1), experiments: z.array(experimentSchema).max(10_000) });

export const computeSubmitSchema = z.strictObject({
  action: z.literal("submit_experiment"), resourceId: id("cr"), clientRequestId: z.string().min(1).max(128),
  title: safeText(160), argv: z.array(z.string().max(4000).refine((value) => !hasControlCharacters(value))).min(1).max(64),
  ttlSeconds: z.number().int().min(1).max(31_536_000),
});
export type ComputeSubmit = z.infer<typeof computeSubmitSchema>;

export const computeCreateInstanceSchema = z.strictObject({
  resourceId: id("cr"), clientRequestId: z.string().min(1).max(128), confirmCharges: z.literal(true),
  estimatedMaxCostUsd: usd, ttlSeconds: z.number().int().min(1).max(31_536_000),
});
