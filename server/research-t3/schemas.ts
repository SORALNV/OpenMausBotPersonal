import { z } from "zod";
import { ResearchError } from "./errors.ts";

/** The development T3 Code server's port: the research connector never talks to it. */
export const DEV_T3_PORT = 3773;
export const DEFAULT_RESEARCH_PORT = 3774;
export const DEFAULT_RESEARCH_BASE_URL = `http://127.0.0.1:${DEFAULT_RESEARCH_PORT}`;
export const MAX_TITLE = 120;
export const MAX_INSTRUCTIONS = 20_000;
export const MAX_TASKS = 5000;
/** The ledger stays well below the size the loader accepts, so a full ledger is refused cleanly instead of becoming unreadable. */
export const MAX_LEDGER_BYTES = 6_000_000;

export const OAUTH_ACCESS_LEVELS = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"] as const;
export const oauthAccessSchema = z.enum(OAUTH_ACCESS_LEVELS);
export type OAuthAccessLevel = z.infer<typeof oauthAccessSchema>;

/** T3 Code 0.1.16's t3_thread_launch runtimeMode enum. Read-only is an OAuth client ceiling, not a thread mode. */
export const T3_RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;
export const runtimeModeSchema = z.enum(T3_RUNTIME_MODES);
export type T3RuntimeMode = z.infer<typeof runtimeModeSchema>;

export const TASK_STATUSES = ["pending-launch", "accepted", "running", "waiting-input", "completed", "failed", "stopped", "unknown"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_CONNECTION_STATES = ["connected", "disconnected", "unknown"] as const;
export const TASK_SYNC_EVIDENCE = ["launch-response", "thread-read", "project-thread-list", "send-response", "transport-error"] as const;
export const TASK_OPERATION_STATUSES = ["pending-send", "accepted", "failed", "unknown"] as const;

const text = (max: number) => z.string().min(1).max(max);
const CONTROL = /\p{Cc}/gu;

/** Text from T3 (or anyone else) made safe to persist and to show: control characters out, bounded length. */
export function clipText(value: string, max: number): string {
  const clean = value.replace(CONTROL, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}
/** An identifier T3 supplied: kept only if it is a plain bounded string, never clipped into a different identifier. */
export const T3_ID = /^[^\p{Cc}]{1,300}$/u;
const stamp = z.number().int().nonnegative();

const modelOptionValueSchema = z.union([z.string().max(120), z.boolean()]);
export const modelSelectionSchema = z.strictObject({
  instanceId: text(120), model: text(200),
  options: z.record(z.string().min(1).max(120), modelOptionValueSchema).optional().refine((value) => !value || Object.keys(value).length <= 20, "Too many model options."),
});
export type ModelSelection = z.infer<typeof modelSelectionSchema>;

export const MODEL_SWITCH_CONDITIONS = ["rate-limited", "quota-exhausted", "model-unavailable", "authentication"] as const;
export const modelSwitchConditionSchema = z.enum(MODEL_SWITCH_CONDITIONS);
export type ModelSwitchCondition = z.infer<typeof modelSwitchConditionSchema>;
export const modelPolicySchema = z.strictObject({
  defaultSelection: modelSelectionSchema.nullable().optional(),
  allowedSelections: z.array(modelSelectionSchema).max(20).optional(),
  /** Stable keys derived by the owner UI from the allowed candidate list. */
  priority: z.array(text(400)).max(20).optional(),
  allowBotSwitch: z.boolean().optional(),
  autoSwitch: z.boolean().optional(),
  switchConditions: z.array(modelSwitchConditionSchema).max(MODEL_SWITCH_CONDITIONS.length).optional(),
});
export type ModelPolicy = z.infer<typeof modelPolicySchema>;

export const modelOptionDefinitionSchema = z.looseObject({
  id: text(120), values: z.array(modelOptionValueSchema).max(100), default: modelOptionValueSchema.nullish(),
});
export const capabilityModelSchema = z.looseObject({ id: text(200), label: text(200).optional(), options: z.array(modelOptionDefinitionSchema).max(50).optional() });
export const capabilityProviderSchema = z.looseObject({
  providerInstanceId: text(120), displayName: text(200).nullish(), driverKind: text(120),
  constraints: z.array(z.string().max(500)).max(30).default([]), models: z.array(capabilityModelSchema).max(200).default([]),
  omittedModels: z.number().int().nonnegative().optional(), canRunChildTask: z.boolean().optional(),
});
export const capabilitiesSchema = z.looseObject({
  providers: z.array(capabilityProviderSchema).max(100),
  features: z.record(z.string(), z.union([z.boolean(), z.string(), z.number()])).optional(),
});
export type ProviderCapabilities = z.infer<typeof capabilityProviderSchema> & { available: boolean; availability: "available" | "unavailable" | "unknown" };
export type CapabilitiesSnapshot = { environmentId: string; fetchedAt: number; providers: ProviderCapabilities[]; features?: Record<string, boolean | string | number>; search?: string; complete: boolean };
export const FAILURE_KINDS = ["rate-limited", "quota-exhausted", "model-unavailable", "authentication", "unknown"] as const;
export type ProviderFailureKind = (typeof FAILURE_KINDS)[number];

const connectionFields = {
  baseUrl: text(200),
  oauthAccess: oauthAccessSchema,
  baseDir: text(1000),
  environmentId: text(200).optional(),
  serverVersion: text(100).optional(),
  modelSelection: modelSelectionSchema.optional(),
  /** Set by hand in the file only (like NativeConnect's binary): never writable through a route. */
  t3Binary: text(1000).optional(),
  createdAt: stamp,
  updatedAt: stamp,
};
export const connectionSchema = z.strictObject(connectionFields);
export type Connection = z.infer<typeof connectionSchema>;

const { oauthAccess: _oauthAccess, ...legacyConnectionFields } = connectionFields;
const legacyConnectionSchema = z.strictObject({
  ...legacyConnectionFields,
  access: oauthAccessSchema,
}).transform(({ access, ...connection }) => ({ ...connection, oauthAccess: access }));

export const DISABLED_REASONS = ["unbound", "bot-deleted", "project-gone", "environment-changed"] as const;
export type DisabledReason = (typeof DISABLED_REASONS)[number];

export const bindingSchema = z.strictObject({
  botId: text(160),
  environmentId: text(200),
  projectId: text(300),
  workspacePath: text(4096),
  runtimeMode: runtimeModeSchema,
  purpose: z.string().max(2000).optional(),
  modelPolicy: modelPolicySchema.optional(),
  enabled: z.boolean(),
  disabledReason: z.enum(DISABLED_REASONS).optional(),
  createdAt: stamp,
  updatedAt: stamp,
  revision: z.number().int().min(1),
});
export type Binding = z.infer<typeof bindingSchema>;

const legacyBindingSchema = z.strictObject({
  botId: text(160), environmentId: text(200), projectId: text(300), workspacePath: text(4096), enabled: z.boolean(),
  disabledReason: z.enum(DISABLED_REASONS).optional(), createdAt: stamp, updatedAt: stamp, revision: z.number().int().min(1),
}).transform((binding) => ({ ...binding, runtimeMode: "approval-required" as const }));

export const settingsFileSchema = z.union([
  z.strictObject({ version: z.literal(2), connection: connectionSchema.nullable(), bindings: z.array(bindingSchema).max(500) }),
  z.strictObject({ version: z.literal(1), connection: z.union([connectionSchema, legacyConnectionSchema]).nullable(), bindings: z.array(z.union([bindingSchema, legacyBindingSchema])).max(500) }),
]).transform((file) => ({ ...file, version: 2 as const }));
export type SettingsFile = z.infer<typeof settingsFileSchema>;

export const credentialsSchema = z.strictObject({
  accessToken: z.string().regex(/^[\w.~+/=-]{20,4096}$/u),
  expiresAt: stamp,
  issuedAt: stamp,
  oauthAccess: oauthAccessSchema,
  environmentId: text(200),
  baseUrl: text(200),
  /** Names the OAuth session the token belongs to: T3 scopes clientRequestId per session, so a new one is a new namespace. */
  epoch: z.string().regex(/^[0-9a-f]{16}$/u),
});
export type Credentials = z.infer<typeof credentialsSchema>;

const legacyCredentialsSchema = z.strictObject({
  accessToken: z.string().regex(/^[\w.~+/=-]{20,4096}$/u), expiresAt: stamp, issuedAt: stamp, access: oauthAccessSchema,
  environmentId: text(200), baseUrl: text(200), epoch: z.string().regex(/^[0-9a-f]{16}$/u),
}).transform(({ access, ...credentials }) => ({ ...credentials, oauthAccess: access }));

export const credentialsFileSchema = z.union([
  z.strictObject({ version: z.literal(2), credentials: credentialsSchema.nullable() }),
  z.strictObject({ version: z.literal(1), credentials: z.union([credentialsSchema, legacyCredentialsSchema]).nullable() }),
]).transform((file) => ({ ...file, version: 2 as const }));
export type CredentialsFile = z.infer<typeof credentialsFileSchema>;

const operationId = z.string().regex(/^op_[0-9a-f]{32}$/u);
const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const taskOperationSchema = z.strictObject({
  id: operationId,
  messageHash: hash,
  clientRequestId: text(300),
  sessionEpoch: z.string().regex(/^[0-9a-f]{16}$/u),
  status: z.enum(TASK_OPERATION_STATUSES),
  createdAt: stamp,
  updatedAt: stamp,
  message: z.string().max(4000).optional(),
  t3MessageId: text(300).optional(),
  runId: text(300).optional(),
  error: z.string().max(600).optional(),
  trackingReleasedAt: stamp.optional(),
});
export type TaskOperation = z.infer<typeof taskOperationSchema>;

export const taskSchema = z.strictObject({
  id: z.string().regex(/^rt_[0-9a-f]{16}$/u),
  botId: text(160),
  environmentId: text(200),
  projectId: text(300),
  t3ThreadId: text(300).optional(),
  threadProviderInstanceId: text(120).optional(),
  threadModel: text(200).optional(),
  modelSelection: modelSelectionSchema.optional(),
  clientRequestId: z.string().regex(/^omb-rt_[0-9a-f]{16}$/u),
  /** The epoch of the credentials the launch was sent under: a same-id retry is only valid inside it. */
  sessionEpoch: z.string().regex(/^[0-9a-f]{16}$/u),
  title: text(MAX_TITLE),
  sourceInstructions: z.string().max(MAX_INSTRUCTIONS).optional(),
  status: z.enum(TASK_STATUSES),
  t3Status: text(60).optional(),
  lastSeenAt: stamp.optional(),
  /** Most recent successful or failed read-only sync, its evidence, and reachability are kept separately from task status. */
  lastSyncAt: stamp.optional(),
  nextSyncAt: stamp.optional(),
  syncFailures: z.number().int().nonnegative().max(20).optional(),
  connectionState: z.enum(TASK_CONNECTION_STATES).optional(),
  syncEvidence: z.enum(TASK_SYNC_EVIDENCE).optional(),
  lastStateChangeAt: stamp.optional(),
  lastRunId: text(300).optional(),
  notificationPending: z.boolean().optional(),
  connectionNotificationPending: z.boolean().optional(),
  /** At-most-once in the OMB main conversation; the persisted marker is also embedded in the message for crash recovery. */
  notificationKeys: z.array(text(200)).max(100).optional(),
  /** Stable clientRequestIds for extra messages sent to this existing Thread. */
  operations: z.array(taskOperationSchema).max(50).optional(),
  createdAt: stamp,
  updatedAt: stamp,
  error: z.string().max(600).optional(),
  failureKind: z.enum(FAILURE_KINDS).optional(),
  resultText: z.string().max(4000).optional(),
  resultRunId: text(300).optional(),
  handoffId: z.string().regex(/^rh_[0-9a-f]{16}$/u).optional(),
  handoffFromTaskId: z.string().regex(/^rt_[0-9a-f]{16}$/u).optional(),
  handoffToTaskIds: z.array(z.string().regex(/^rt_[0-9a-f]{16}$/u)).max(20).optional(),
  /** What the owner or the status mapping wants the Bot to know about the state (e.g. an idle thread, a rolled-back run). */
  note: z.string().max(400).optional(),
  /** Set when the owner declared a launch of unknown outcome abandoned; the status is then failed. */
  abandonedAt: stamp.optional(),
  /** The owner stopped tracking an unknown launch here; this never means the T3 thread was stopped. */
  trackingReleasedAt: stamp.optional(),
  /** Restored from a backup: not polled or announced until the owner reconciles it. */
  restoredHold: z.boolean().optional(),
  /** The owner may retry only by explicitly asking to reuse the original T3 request id in the same OAuth session. */
  ownerRetryCount: z.number().int().nonnegative().optional(),
  lastOwnerRetryAt: stamp.optional(),
  /** Requested Bot mode and its OAuth-capped launch mode, kept separately from provider/harness enforcement. */
  runtimeMode: runtimeModeSchema.optional(),
  effectiveRuntimeMode: runtimeModeSchema.optional(),
  t3RuntimeMode: runtimeModeSchema.optional(),
  /** Kept only while no thread is known, so the same launch can be repeated with the same clientRequestId. */
  pendingMessage: z.string().max(MAX_INSTRUCTIONS + 500).optional(),
});
export type ResearchTask = z.infer<typeof taskSchema>;

export const tasksFileSchema = z.strictObject({ version: z.literal(1), tasks: z.array(taskSchema).max(MAX_TASKS) });
export type TasksFile = z.infer<typeof tasksFileSchema>;

export const settingsInputSchema = z.strictObject({
  baseUrl: z.string().optional(),
  oauthAccess: oauthAccessSchema.optional(),
  baseDir: z.string().optional(),
  modelSelection: modelSelectionSchema.nullable().optional(),
});
export type SettingsInput = z.infer<typeof settingsInputSchema>;

export const modelPolicyInputSchema = modelPolicySchema.extend({
  defaultSelection: modelSelectionSchema.nullable().optional(),
  allowedSelections: z.array(modelSelectionSchema).max(20),
  priority: z.array(text(400)).max(20),
  allowBotSwitch: z.boolean(),
  autoSwitch: z.boolean(),
  switchConditions: z.array(modelSwitchConditionSchema).max(MODEL_SWITCH_CONDITIONS.length),
});

/** The connector accepts only a loopback IP literal and never the development T3's port. Returns the normalised origin. */
export function validateBaseUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ResearchError("invalid_base_url", "The research T3 address is not a valid URL."); }
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  const loopback = /^127(?:\.\d{1,3}){3}$/u.test(host) || host === "::1";
  if (url.protocol !== "http:" || !loopback) throw new ResearchError("invalid_base_url", "The research T3 must be an http address on this Mac's loopback interface (127.0.0.1).");
  if (url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) throw new ResearchError("invalid_base_url", "The research T3 address must be just host and port.");
  const port = Number(url.port);
  if (!url.port || !Number.isInteger(port) || port < 1024 || port > 65535) throw new ResearchError("invalid_base_url", "Give the research T3 port explicitly (1024-65535).");
  if (port === DEV_T3_PORT) throw new ResearchError("invalid_base_url", `Port ${DEV_T3_PORT} is the development T3 Code. The research T3 must use its own port.`);
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}
