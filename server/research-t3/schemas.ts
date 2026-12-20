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

export const ACCESS_LEVELS = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"] as const;
export const accessSchema = z.enum(ACCESS_LEVELS);
export type AccessLevel = z.infer<typeof accessSchema>;

export const TASK_STATUSES = ["pending-launch", "accepted", "running", "waiting-input", "completed", "failed", "stopped", "unknown"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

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

export const modelSelectionSchema = z.strictObject({ instanceId: text(120), model: text(200) });
export type ModelSelection = z.infer<typeof modelSelectionSchema>;

export const connectionSchema = z.strictObject({
  baseUrl: text(200),
  access: accessSchema,
  baseDir: text(1000),
  environmentId: text(200).optional(),
  serverVersion: text(100).optional(),
  modelSelection: modelSelectionSchema.optional(),
  /** Set by hand in the file only (like NativeConnect's binary): never writable through a route. */
  t3Binary: text(1000).optional(),
  createdAt: stamp,
  updatedAt: stamp,
});
export type Connection = z.infer<typeof connectionSchema>;

export const DISABLED_REASONS = ["unbound", "bot-deleted", "project-gone", "environment-changed"] as const;
export type DisabledReason = (typeof DISABLED_REASONS)[number];

export const bindingSchema = z.strictObject({
  botId: text(160),
  environmentId: text(200),
  projectId: text(300),
  workspacePath: text(4096),
  enabled: z.boolean(),
  disabledReason: z.enum(DISABLED_REASONS).optional(),
  createdAt: stamp,
  updatedAt: stamp,
  revision: z.number().int().min(1),
});
export type Binding = z.infer<typeof bindingSchema>;

export const settingsFileSchema = z.strictObject({
  version: z.literal(1),
  connection: connectionSchema.nullable(),
  bindings: z.array(bindingSchema).max(500),
});
export type SettingsFile = z.infer<typeof settingsFileSchema>;

export const credentialsSchema = z.strictObject({
  accessToken: z.string().regex(/^[\w.~+/=-]{20,4096}$/u),
  expiresAt: stamp,
  issuedAt: stamp,
  access: accessSchema,
  environmentId: text(200),
  baseUrl: text(200),
  /** Names the OAuth session the token belongs to: T3 scopes clientRequestId per session, so a new one is a new namespace. */
  epoch: z.string().regex(/^[0-9a-f]{16}$/u),
});
export type Credentials = z.infer<typeof credentialsSchema>;

export const credentialsFileSchema = z.strictObject({ version: z.literal(1), credentials: credentialsSchema.nullable() });
export type CredentialsFile = z.infer<typeof credentialsFileSchema>;

export const taskSchema = z.strictObject({
  id: z.string().regex(/^rt_[0-9a-f]{16}$/u),
  botId: text(160),
  environmentId: text(200),
  projectId: text(300),
  t3ThreadId: text(300).optional(),
  clientRequestId: z.string().regex(/^omb-rt_[0-9a-f]{16}$/u),
  /** The epoch of the credentials the launch was sent under: a same-id retry is only valid inside it. */
  sessionEpoch: z.string().regex(/^[0-9a-f]{16}$/u),
  title: text(MAX_TITLE),
  status: z.enum(TASK_STATUSES),
  t3Status: text(60).optional(),
  lastSeenAt: stamp.optional(),
  createdAt: stamp,
  updatedAt: stamp,
  error: z.string().max(600).optional(),
  /** What the owner or the status mapping wants the Bot to know about the state (e.g. an idle thread, a rolled-back run). */
  note: z.string().max(400).optional(),
  /** Set when the owner declared a launch of unknown outcome abandoned; the status is then failed. */
  abandonedAt: stamp.optional(),
  /** Kept only while no thread is known, so the same launch can be repeated with the same clientRequestId. */
  pendingMessage: z.string().max(MAX_INSTRUCTIONS + 500).optional(),
});
export type ResearchTask = z.infer<typeof taskSchema>;

export const tasksFileSchema = z.strictObject({ version: z.literal(1), tasks: z.array(taskSchema).max(MAX_TASKS) });
export type TasksFile = z.infer<typeof tasksFileSchema>;

export const settingsInputSchema = z.strictObject({
  baseUrl: z.string().optional(),
  access: accessSchema.optional(),
  baseDir: z.string().optional(),
  modelSelection: modelSelectionSchema.nullable().optional(),
});
export type SettingsInput = z.infer<typeof settingsInputSchema>;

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
