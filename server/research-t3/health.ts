import { existsSync, lstatSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { backupDirectory } from "./backup.ts";
import { validResearchBaseDir } from "./base-dir.ts";
import type { ComputeStore } from "./compute/store.ts";
import type { ResearchConnector } from "./connector.ts";
import { isResearchError } from "./errors.ts";
import type { ResearchT3Store } from "./store.ts";

export type HealthStatus = "ok" | "warn" | "fail" | "unknown";
export interface HealthCheck { id: string; status: HealthStatus; detail: string }
export interface Health { ok: boolean; checkedAt: string; checks: HealthCheck[] }

export interface HealthDeps {
  directory: string;
  home: string;
  research: ResearchT3Store;
  compute: ComputeStore;
  connector: Pick<ResearchConnector, "probeEnvironment">;
  lastTickAt(): number | undefined;
  now(): number;
}

const PRIVATE_FILES = ["research-t3.json", "research-t3-credentials.json", "research-t3-tasks.json", "research-compute.json", "research-compute-secrets.json", "research-experiments.json"];
const EXPIRY_WARN_MS = 3 * 86_400_000;
/** The monitor ticks every 15 seconds; a tick bounded by T3 timeouts can take a while longer. */
export const POLLER_STALE_MS = 90_000;

const check = (id: string, status: HealthStatus, detail: string): HealthCheck => ({ id, status, detail });

function connectionChecks(deps: HealthDeps): HealthCheck[] {
  const stored = deps.research.status().ok, connection = deps.research.connection(), credentials = deps.research.currentCredentials(), now = deps.now();
  if (!stored) return [check("connection", "unknown", "Research storage is unavailable."), check("token_expiry", "unknown", "Research storage is unavailable.")];
  let link: HealthCheck;
  if (!connection) link = check("connection", "unknown", "No research server is configured.");
  else if (!connection.environmentId) link = check("connection", "fail", "No research server environment is pinned. Connect it.");
  else if (!credentials) link = check("connection", "fail", "Not connected. The environment is pinned.");
  else if (credentials.environmentId !== connection.environmentId || credentials.baseUrl !== connection.baseUrl) link = check("connection", "fail", "The saved credential belongs to a different research server. Connect again.");
  else if (credentials.expiresAt <= now) link = check("connection", "fail", "Reconnect required: the credential has expired.");
  else link = check("connection", "ok", "Connected, with a pinned environment.");
  const expiry = !credentials ? check("token_expiry", "unknown", "No credential is stored.")
    : credentials.expiresAt <= now ? check("token_expiry", "fail", "The credential has expired. Reconnect.")
      : credentials.expiresAt - now < EXPIRY_WARN_MS ? check("token_expiry", "warn", "The credential expires in under 3 days.")
        : check("token_expiry", "ok", "The credential is valid for at least 3 more days.");
  return [link, expiry];
}

async function environmentCheck(deps: HealthDeps): Promise<HealthCheck> {
  const connection = deps.research.status().ok ? deps.research.connection() : null;
  if (!connection?.environmentId) return check("environment", "unknown", "No pinned environment to compare with.");
  try {
    // Only the pinned loopback address: probeEnvironment refuses anything else and follows no redirect.
    const identity = await deps.connector.probeEnvironment(connection.baseUrl);
    return identity.environmentId === connection.environmentId
      ? check("environment", "ok", "The server at the pinned address is the pinned research server.")
      : check("environment", "fail", "The server at the pinned address is not the pinned research server.");
  } catch (error) {
    return check("environment", "fail", isResearchError(error) ? error.message : "The research server could not be checked.");
  }
}

function ledgerChecks(deps: HealthDeps): HealthCheck[] {
  const tasks = deps.research.status(), compute = deps.compute.status();
  const unknown = tasks.ok ? deps.research.allTasks().filter((task) => task.status === "unknown").length : null;
  return [
    tasks.ok ? check("task_ledger", "ok", "The task ledger loaded.") : check("task_ledger", "fail", tasks.reason),
    compute.ok ? check("compute_ledger", "ok", "The compute ledger loaded.") : check("compute_ledger", "fail", compute.reason),
    unknown === null ? check("unknown_tasks", "unknown", "The task ledger is unavailable.")
      : unknown ? check("unknown_tasks", "warn", `${unknown} task(s) have an unknown outcome. Reconcile them.`) : check("unknown_tasks", "ok", "No task has an unknown outcome."),
  ];
}

function pollerCheck(deps: HealthDeps): HealthCheck {
  const last = deps.lastTickAt();
  if (last === undefined) return check("poller", "unknown", "The monitor has not run yet.");
  const age = Math.max(0, Math.round((deps.now() - last) / 1000));
  return check("poller", deps.now() - last > POLLER_STALE_MS ? "warn" : "ok", `The monitor last ran ${age}s ago.`);
}

function baseDirCheck(deps: HealthDeps): HealthCheck {
  const connection = deps.research.status().ok ? deps.research.connection() : null;
  if (!connection) return check("base_dir", "unknown", "No research base folder is configured.");
  const name = basename(connection.baseDir);
  try { validResearchBaseDir(connection.baseDir, deps.home); }
  catch { return check("base_dir", "fail", `${name} is, is inside, or contains the development folder ~/.t3.`); }
  try {
    const info = lstatSync(connection.baseDir);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return check("base_dir", "fail", `${name} is not a folder this user owns.`);
    if (info.mode & 0o077) return check("base_dir", "fail", `${name} is readable by other users; it should be mode 0700.`);
    return check("base_dir", "ok", `${name} is owner-only and separate from the development folder.`);
  } catch { return check("base_dir", "fail", `${name} does not exist or cannot be read.`); }
}

function fileModeCheck(deps: HealthDeps): HealthCheck {
  try {
    const backups = backupDirectory(deps.directory, deps.home);
    const files = [...PRIVATE_FILES.map((name) => join(deps.directory, name)),
      ...(existsSync(backups) ? readdirSync(backups).map((name) => join(backups, name)) : [])].filter((file) => existsSync(file));
    if (!files.length) return check("file_modes", "unknown", "No private research file exists yet.");
    const loose = files.filter((file) => { const info = lstatSync(file); return !info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600; });
    return loose.length ? check("file_modes", "fail", `Not mode 0600 and owner-owned: ${loose.map((file) => basename(file)).slice(0, 5).join(", ")}.`)
      : check("file_modes", "ok", `${files.length} private file(s) are mode 0600.`);
  } catch { return check("file_modes", "unknown", "The private files could not be inspected."); }
}

/** A read-only report. `ok` only when every check is ok: unknown is never counted as healthy. */
export async function buildHealth(deps: HealthDeps): Promise<Health> {
  const environment = await environmentCheck(deps);
  const [connection, expiry] = connectionChecks(deps);
  const checks = [connection!, environment, expiry!, ...ledgerChecks(deps), pollerCheck(deps), baseDirCheck(deps), fileModeCheck(deps)];
  return { ok: checks.every((one) => one.status === "ok"), checkedAt: new Date(deps.now()).toISOString(), checks };
}
