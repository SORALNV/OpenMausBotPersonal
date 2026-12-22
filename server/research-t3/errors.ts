import { redactRecordText } from "../../shared/redact.ts";

export type ResearchErrorCode =
  | "store_unavailable" | "not_connected" | "credentials_expired" | "environment_mismatch" | "invalid_base_url" | "invalid_request"
  | "unreachable" | "timeout" | "unauthorized" | "unsupported" | "t3_error" | "too_large" | "setup_failed" | "launch_outstanding"
  | "project_gone" | "project_taken" | "workspace_invalid" | "no_binding" | "binding_disabled" | "task_not_found" | "conflict" | "not_available" | "ledger_full" | "capability_denied"
  | "credential_required" | "active_experiments" | "resource_scope" | "idempotency_conflict" | "resource_busy" | "experiment_not_found"
  | "compute_unreachable" | "compute_authentication" | "compute_rate_limited" | "compute_unknown" | "compute_rejected"
  | "compute_policy_missing" | "invalid_resource" | "compute_disabled" | "ttl_exceeded" | "executable_denied" | "secret_rejected"
  | "cost_unknown" | "job_budget_exceeded" | "period_budget_exceeded" | "concurrency_limit" | "instance_limit" | "experiment_scope"
  | "tracking_released" | "invalid_state" | "confirmation_required" | "instance_live";

const STATUS: Record<ResearchErrorCode, number> = {
  store_unavailable: 503, not_connected: 409, credentials_expired: 409, environment_mismatch: 409, invalid_base_url: 400, invalid_request: 400,
  unreachable: 502, timeout: 504, unauthorized: 409, unsupported: 501, t3_error: 502, too_large: 502, setup_failed: 502, launch_outstanding: 409,
  project_gone: 404, project_taken: 409, workspace_invalid: 400, no_binding: 404, binding_disabled: 409, task_not_found: 404, conflict: 409, not_available: 409, ledger_full: 409, capability_denied: 403,
  credential_required: 409, active_experiments: 409, resource_scope: 403, idempotency_conflict: 409, resource_busy: 409, experiment_not_found: 404,
  compute_unreachable: 502, compute_authentication: 401, compute_rate_limited: 429, compute_unknown: 502, compute_rejected: 400,
  compute_policy_missing: 403, invalid_resource: 400, compute_disabled: 403, ttl_exceeded: 403, executable_denied: 403, secret_rejected: 400,
  cost_unknown: 409, job_budget_exceeded: 403, period_budget_exceeded: 403, concurrency_limit: 403, instance_limit: 403, experiment_scope: 403,
  tracking_released: 409, invalid_state: 409, confirmation_required: 400, instance_live: 409,
};

/** An error whose text is safe to show an owner or a model: every producer scrubs secrets before building one. */
export class ResearchError extends Error {
  readonly code: ResearchErrorCode;
  readonly status: number;
  /** The code T3 itself gave (OrchestratorMcpFailure.code), when the failure came from a T3 tool. */
  readonly t3Code: string | undefined;
  /** The request may have reached T3 and been acted on. Set for every failure of a launch or an interrupt after the request was sent, except the few T3 answers that prove it did not run. */
  readonly outcomeUnknown: boolean;
  constructor(code: ResearchErrorCode, message: string, extra?: { status?: number; t3Code?: string; outcomeUnknown?: boolean }) {
    super(message);
    this.name = "ResearchError";
    this.code = code;
    this.status = extra?.status ?? STATUS[code];
    this.t3Code = extra?.t3Code;
    this.outcomeUnknown = extra?.outcomeUnknown ?? false;
  }
}

/** The text with each given secret value (8 characters or more) replaced. Credential-shaped text is not touched. */
export function withoutSecretValues(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 8) out = out.split(secret).join("[redacted]");
  return out;
}

/** Removes every given secret, and any credential-shaped text, from a short message that may reach a log, a route or a model. */
export function scrub(text: string, secrets: readonly (string | undefined)[] = []): string {
  return redactRecordText(withoutSecretValues(text, secrets)).text.slice(0, 600);
}

export const isResearchError = (value: unknown): value is ResearchError => value instanceof ResearchError;
