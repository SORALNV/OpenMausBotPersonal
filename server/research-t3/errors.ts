export type ResearchErrorCode =
  | "store_unavailable" | "not_connected" | "credentials_expired" | "environment_mismatch" | "invalid_base_url" | "invalid_request"
  | "unreachable" | "timeout" | "unauthorized" | "unsupported" | "t3_error" | "too_large" | "setup_failed" | "launch_outstanding"
  | "project_gone" | "project_taken" | "workspace_invalid" | "no_binding" | "binding_disabled" | "task_not_found" | "conflict" | "not_available" | "ledger_full" | "capability_denied";

const STATUS: Record<ResearchErrorCode, number> = {
  store_unavailable: 503, not_connected: 409, credentials_expired: 409, environment_mismatch: 409, invalid_base_url: 400, invalid_request: 400,
  unreachable: 502, timeout: 504, unauthorized: 409, unsupported: 501, t3_error: 502, too_large: 502, setup_failed: 502, launch_outstanding: 409,
  project_gone: 404, project_taken: 409, workspace_invalid: 400, no_binding: 404, binding_disabled: 409, task_not_found: 404, conflict: 409, not_available: 409, ledger_full: 409, capability_denied: 403,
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

/** Removes every given secret (and any bearer-looking token) from text that may reach a log, a route or a model. */
export function scrub(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 8) out = out.split(secret).join("[redacted]");
  return out.replace(/Bearer\s+[^\s"'<>]+/giu, "Bearer [redacted]").replace(/\b(eyJ[\w-]{10,}\.[\w.-]{10,})/gu, "[redacted]").slice(0, 600);
}

export const isResearchError = (value: unknown): value is ResearchError => value instanceof ResearchError;
