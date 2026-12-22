import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import type { ComputeProvider, ComputeResource, Experiment } from "./schemas.ts";
import { ResearchError, withoutSecretValues } from "../errors.ts";
import { redactRecordText } from "../../../shared/redact.ts";

const execFileAsync = promisify(execFile);
const MAX_LOG_BYTES = 64 * 1024;
/** Log text for the owner and the Bot: the known secret is removed, then every credential shape. Not cut to a message
 * length, which `scrub` does; the caller keeps the last MAX_LOG_BYTES. */
const redactOutput = (text: string, secret?: string) => redactRecordText(withoutSecretValues(text, [secret])).text;
export type ComputeOperation = "describe_resource" | "create_instance" | "submit_job" | "get_status" | "fetch_logs" | "cancel_job" | "collect_artifacts" | "get_checkpoint" | "get_cost" | "terminate_instance" | "verify_billing_stopped";
export interface AdapterCapabilities {
  provider: ComputeProvider;
  operations: ComputeOperation[];
  manualOnlyReason?: string;
  notes: string[];
}
export interface AdapterStatus {
  status: "running" | "completed" | "failed" | "cancelled" | "unknown";
  metrics: Record<string, number | null>;
  evidence: "remote-supervisor" | "provider-control-plane" | "transport-error";
  detail?: string;
}
export interface CostView {
  state: "estimated" | "actual" | "unknown";
  currency: "USD";
  amountUsd: number | null;
  ancillary: "included" | "not-included" | "unknown";
  note: string;
}
export interface ComputeAdapter {
  readonly capabilities: AdapterCapabilities;
  describe(resource: ComputeResource, secret?: string): Promise<Record<string, unknown>>;
  createInstance(resource: ComputeResource, secret: string, clientRequestId: string): Promise<{ providerResourceId: string }>;
  submit(resource: ComputeResource, secret: string | undefined, experiment: Experiment, argv: string[]): Promise<void>;
  status(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<AdapterStatus>;
  logs(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<{ text: string; truncated: boolean }>;
  cancel(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<{ accepted: boolean; detail?: string }>;
  cost(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<CostView>;
  terminate(resource: ComputeResource, secret: string): Promise<{ accepted: boolean; providerResourceId: string }>;
  verifyBillingStopped(resource: ComputeResource, secret: string): Promise<{ state: "resource-absent" | "unknown"; note: string }>;
}

export interface ComputeAdapterDeps {
  fetch?: typeof fetch;
  sshRun?: (resource: Extract<ComputeResource, { provider: "ssh" }>, command: string) => Promise<string>;
  timeoutMs?: number;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const windowsCommandLineQuote = (value: string) => {
  let result = '"'; let slashes = 0;
  for (const char of value) {
    if (char === "\\") { slashes++; continue; }
    if (char === '"') result += `${"\\".repeat(slashes * 2 + 1)}"`;
    else result += `${"\\".repeat(slashes)}${char}`;
    slashes = 0;
  }
  return `${result}${"\\".repeat(slashes * 2)}"`;
};
const safeJobId = (id: string) => {
  if (!/^exp_[0-9a-f]{16}$/u.test(id)) throw new ResearchError("invalid_request", "Invalid experiment ID.");
  return id;
};

function shellScripts(resource: ComputeResource, experiment: Experiment, argv?: string[]): { launch: string; status: string; logs: string; cancel: string } {
  const id = safeJobId(experiment.id);
  if (resource.provider === "colab") throw new ResearchError("unsupported", "Colab is manual-only.");
  if (resource.provider === "ssh" && resource.target.platform === "windows") {
    const target = resource.target;
    const root = target.jobRoot.replaceAll("'", "''").replace(/[\\/]+$/u, "");
    const dir = `${root}\\${id}`;
    const status = `$d=${psQuote(dir)}; if (Test-Path "$d\\exit-code") { $c=[int](Get-Content "$d\\exit-code" -Raw); if ($c -eq 0) { 'completed' } else { 'failed' } } elseif (Test-Path "$d\\pid") { try { Get-Process -Id ([int](Get-Content "$d\\pid" -Raw)) -ErrorAction Stop | Out-Null; 'running' } catch { 'unknown' } } else { 'unknown' }`;
    const logs = `Get-Content -Path ${psQuote(`${dir}\\stdout.log`)} -Raw -ErrorAction SilentlyContinue; Get-Content -Path ${psQuote(`${dir}\\stderr.log`)} -Raw -ErrorAction SilentlyContinue`;
    const cancel = `try { $p=[int](Get-Content ${psQuote(`${dir}\\pid`)} -Raw); & taskkill.exe /PID $p /T /F | Out-Null; if ($LASTEXITCODE -eq 0) { 'accepted' } else { 'unknown' } } catch { 'unknown' }`;
    if (!argv) return { launch: "", status, logs, cancel };
    const executable = psQuote(argv[0]!);
    const args = psQuote(argv.slice(1).map(windowsCommandLineQuote).join(" "));
    const supervisor = `$ErrorActionPreference='Stop'; $p=Start-Process -FilePath ${executable} -ArgumentList ${args} -WorkingDirectory ${psQuote(target.jobRoot)} -RedirectStandardOutput ${psQuote(`${dir}\\stdout.log`)} -RedirectStandardError ${psQuote(`${dir}\\stderr.log`)} -PassThru -WindowStyle Hidden; Set-Content -NoNewline -Path ${psQuote(`${dir}\\pid`)} -Value $p.Id; $p.WaitForExit(); Set-Content -NoNewline -Path ${psQuote(`${dir}\\exit-code.tmp`)} -Value $p.ExitCode; Move-Item -Force ${psQuote(`${dir}\\exit-code.tmp`)} ${psQuote(`${dir}\\exit-code`)}`;
    const encodedSupervisor = Buffer.from(supervisor, "utf16le").toString("base64");
    const launch = `$ErrorActionPreference='Stop'; New-Item -ItemType Directory -Force -Path ${psQuote(dir)} | Out-Null; Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand','${encodedSupervisor}') -WorkingDirectory ${psQuote(target.jobRoot)} -WindowStyle Hidden | Out-Null; 'accepted'`;
    const encoded = Buffer.from(launch, "utf16le").toString("base64");
    return { launch: `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`, status, logs, cancel };
  }
  const target = resource.target;
  const root = target.jobRoot.replace(/\/+$/u, "");
  const dir = `${root}/${id}`;
  const status = `d=${shellQuote(dir)}; if [ -s "$d/exit-code" ]; then c=$(cat "$d/exit-code"); if [ "$c" = 0 ]; then echo completed; else echo failed; fi; elif [ -s "$d/pid" ] && kill -0 "$(cat "$d/pid")" 2>/dev/null; then echo running; else echo unknown; fi`;
  const logs = `d=${shellQuote(dir)}; for f in stdout.log stderr.log; do if [ -f "$d/$f" ]; then tail -c ${MAX_LOG_BYTES} "$d/$f"; fi; done`;
  const cancel = `d=${shellQuote(dir)}; if [ -s "$d/pid" ]; then kill -TERM "$(cat "$d/pid")" 2>/dev/null && echo accepted || echo unknown; else echo unknown; fi`;
  if (!argv) return { launch: "", status, logs, cancel };
  const command = argv.map(shellQuote).join(" ");
  const run = `#!/bin/sh\nset -u\ncd ${shellQuote(target.jobRoot)} || exit 125\n${command} >${shellQuote(`${dir}/stdout.log`)} 2>${shellQuote(`${dir}/stderr.log`)} &\nchild=$!\nprintf '%s' "$child" >${shellQuote(`${dir}/pid`)}\ntrap 'kill -TERM "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; code=143; printf "%s" "$code" >${shellQuote(`${dir}/exit-code.tmp`)}; mv ${shellQuote(`${dir}/exit-code.tmp`)} ${shellQuote(`${dir}/exit-code`)}; exit "$code"' TERM INT\nwait "$child"\ncode=$?\nprintf '%s' "$code" >${shellQuote(`${dir}/exit-code.tmp`)}\nmv ${shellQuote(`${dir}/exit-code.tmp`)} ${shellQuote(`${dir}/exit-code`)}\nexit "$code"\n`;
  const b64 = Buffer.from(run, "utf8").toString("base64");
  return { launch: `set -eu; d=${shellQuote(dir)}; mkdir -p "$d"; printf %s ${shellQuote(b64)} | base64 -d >"$d/run.sh"; chmod 700 "$d/run.sh"; nohup "$d/run.sh" >/dev/null 2>&1 </dev/null & p=$!; printf '%s' "$p" >"$d/pid"; echo accepted`, status, logs, cancel };
}

async function defaultSshRun(resource: Extract<ComputeResource, { provider: "ssh" }>, command: string): Promise<string> {
  const host = resource.target.host.includes(":") && !resource.target.host.startsWith("[") ? `[${resource.target.host}]` : resource.target.host;
  const argv = ["-F", "/dev/null", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "IdentitiesOnly=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", `UserKnownHostsFile=${resource.target.knownHostsFile}`, "-i", resource.target.identityFile, "-p", String(resource.target.port), `${resource.target.username}@${host}`, command];
  try {
    const result = await execFileAsync("ssh", argv, { timeout: 20_000, maxBuffer: 128 * 1024, windowsHide: true });
    return result.stdout.trim();
  } catch (error) {
    const value = error as { code?: number | string; killed?: boolean };
    if (value.killed || value.code === "ETIMEDOUT") throw new ResearchError("timeout", "The SSH request timed out; the remote job outcome is unknown.", { outcomeUnknown: true });
    throw new ResearchError("compute_unreachable", "The registered SSH host could not be reached; no other host was tried.", { outcomeUnknown: true });
  }
}

class SshAdapter implements ComputeAdapter {
  readonly capabilities: AdapterCapabilities = { provider: "ssh", operations: ["describe_resource", "submit_job", "get_status", "fetch_logs", "cancel_job", "get_cost"], notes: ["Host-key verification is mandatory; only owner-registered hosts are accepted.", "Cost and billing-stop status are not reported by this adapter."] };
  private readonly run: NonNullable<ComputeAdapterDeps["sshRun"]>;
  constructor(deps: ComputeAdapterDeps) { this.run = deps.sshRun ?? defaultSshRun; }
  private target(resource: ComputeResource) { if (resource.provider !== "ssh") throw new ResearchError("unsupported", "Wrong adapter."); return resource; }
  async describe(resource: ComputeResource): Promise<Record<string, unknown>> {
    const target = this.target(resource);
    const command = target.target.platform === "windows" ? "powershell.exe -NoLogo -NoProfile -Command '$env:COMPUTERNAME'" : "hostname; uname -s";
    return { provider: "ssh", output: await this.run(target, command), host: target.target.host, platform: target.target.platform };
  }
  async createInstance(): Promise<{ providerResourceId: string }> { throw new ResearchError("unsupported", "SSH hosts are owner-registered; this adapter cannot provision them."); }
  async submit(resource: ComputeResource, _secret: string | undefined, experiment: Experiment, argv: string[]): Promise<void> {
    const target = this.target(resource);
    const scripts = shellScripts(target, experiment, argv);
    await this.run(target, scripts.launch);
  }
  async status(resource: ComputeResource, _secret: string | undefined, experiment: Experiment): Promise<AdapterStatus> {
    const target = this.target(resource); const output = await this.run(target, shellScripts(target, experiment).status);
    const status = parseRemoteStatus(output);
    return { status, metrics: {}, evidence: "remote-supervisor" };
  }
  async logs(resource: ComputeResource, _secret: string | undefined, experiment: Experiment) { const raw = await this.run(this.target(resource), shellScripts(resource, experiment).logs); const text = redactOutput(raw); return { text: text.slice(-MAX_LOG_BYTES), truncated: text.length > MAX_LOG_BYTES }; }
  async cancel(resource: ComputeResource, _secret: string | undefined, experiment: Experiment) { const output = await this.run(this.target(resource), shellScripts(resource, experiment).cancel); return { accepted: output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).at(-1) === "accepted" }; }
  async cost(): Promise<CostView> { return { state: "unknown", currency: "USD", amountUsd: null, ancillary: "unknown", note: "SSH does not provide a billing API to this monitor." }; }
  async terminate(): Promise<{ accepted: boolean; providerResourceId: string }> { throw new ResearchError("unsupported", "SSH hosts cannot be terminated by this adapter."); }
  async verifyBillingStopped() { return { state: "unknown" as const, note: "No billing control plane is connected for this SSH host." }; }
}

abstract class RestAdapter implements ComputeAdapter {
  abstract readonly capabilities: AdapterCapabilities;
  protected readonly fetcher: typeof fetch;
  protected readonly timeoutMs: number;
  constructor(deps: ComputeAdapterDeps) { this.fetcher = deps.fetch ?? fetch; this.timeoutMs = deps.timeoutMs ?? 12_000; }
  protected async request(url: string, init: RequestInit, secret: string): Promise<{ response: Response; data: unknown }> {
    let response: Response;
    try { response = await this.fetcher(url, { ...init, redirect: "error", headers: { ...init.headers, ...this.auth(secret) }, signal: AbortSignal.timeout(this.timeoutMs) }); }
    catch { throw new ResearchError("compute_unreachable", "The provider request timed out or disconnected; the experiment outcome remains unknown.", { outcomeUnknown: true }); }
    let data: unknown;
    try { data = await response.clone().json(); } catch { data = await response.text().catch(() => ""); }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new ResearchError("compute_authentication", "Provider authentication failed or lacks permission.");
      if (response.status === 429) throw new ResearchError("compute_rate_limited", "The provider rate-limited this request.");
      if (response.status >= 500) throw new ResearchError("compute_unknown", "The provider returned an error; the outcome may be unknown.", { outcomeUnknown: true });
      throw new ResearchError("compute_rejected", `The provider rejected the request (${response.status}).`, { status: response.status });
    }
    return { response, data };
  }
  protected abstract auth(secret: string): Record<string, string>;
  abstract describe(resource: ComputeResource, secret?: string): Promise<Record<string, unknown>>;
  abstract createInstance(resource: ComputeResource, secret: string, clientRequestId: string): Promise<{ providerResourceId: string }>;
  abstract submit(resource: ComputeResource, secret: string | undefined, experiment: Experiment, argv: string[]): Promise<void>;
  abstract status(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<AdapterStatus>;
  abstract logs(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<{ text: string; truncated: boolean }>;
  abstract cancel(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<{ accepted: boolean; detail?: string }>;
  abstract cost(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<CostView>;
  abstract terminate(resource: ComputeResource, secret: string): Promise<{ accepted: boolean; providerResourceId: string }>;
  abstract verifyBillingStopped(resource: ComputeResource, secret: string): Promise<{ state: "resource-absent" | "unknown"; note: string }>;
  protected resource<P extends "vast-ai" | "runpod">(resource: ComputeResource, provider: P): Extract<ComputeResource, { provider: P }> {
    if (resource.provider !== provider) throw new ResearchError("unsupported", "Wrong adapter.");
    return resource as Extract<ComputeResource, { provider: P }>;
  }
}

const outputText = (data: unknown) => {
  if (typeof data === "string") return data;
  if (data && typeof data === "object") {
    const value = data as { stdout?: unknown; output?: unknown; result?: unknown; stderr?: unknown };
    if (typeof value.stdout === "string") return value.stdout;
    if (typeof value.output === "string") return value.output;
    if (typeof value.result === "string") return value.result;
    return JSON.stringify(data);
  }
  return String(data ?? "");
};
const parseRemoteStatus = (text: string): AdapterStatus["status"] => {
  const last = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).at(-1);
  return ["running", "completed", "failed", "unknown"].includes(last ?? "") ? last as AdapterStatus["status"] : "unknown";
};

class VastAdapter extends RestAdapter {
  readonly capabilities: AdapterCapabilities = { provider: "vast-ai", operations: ["describe_resource", "create_instance", "submit_job", "get_status", "fetch_logs", "cancel_job", "get_cost", "terminate_instance", "verify_billing_stopped"], notes: ["Instance creation uses an owner-selected offer, image, disk and price; the owner API requires explicit confirmation.", "The adapter does not claim account-level cost settlement; reported cost remains unknown.", "Destroying the instance is distinct from cancelling the job and verifying resource absence."] };
  protected auth(secret: string) { return { Authorization: `Bearer ${secret}`, Accept: "application/json", "Content-Type": "application/json" }; }
  private id(resource: ComputeResource) { const id = this.resource(resource, "vast-ai").target.instanceId; if (!id) throw new ResearchError("invalid_resource", "This Vast profile has no provisioned instance."); return id; }
  private async command(resource: ComputeResource, secret: string, command: string): Promise<string> {
    const { data } = await this.request(`https://console.vast.ai/api/v0/instances/command/${this.id(resource)}`, { method: "PUT", body: JSON.stringify({ command }) }, secret);
    if (data && typeof data === "object" && typeof (data as { result_url?: unknown }).result_url === "string") {
      let resultUrl: URL;
      try { resultUrl = new URL((data as { result_url: string }).result_url); } catch { throw new ResearchError("compute_unknown", "Vast returned an invalid command-result reference.", { outcomeUnknown: true }); }
      if (resultUrl.protocol !== "https:" || !["console.vast.ai", "cloud.vast.ai", "s3.amazonaws.com"].includes(resultUrl.hostname) || resultUrl.username || resultUrl.password) throw new ResearchError("compute_unknown", "Vast returned an untrusted command-result reference.", { outcomeUnknown: true });
      let result: Response;
      try { result = await this.fetcher(resultUrl.toString(), { method: "GET", redirect: "error", signal: AbortSignal.timeout(this.timeoutMs) }); }
      catch { throw new ResearchError("compute_unknown", "Vast command output could not be retrieved. The command may still have run.", { outcomeUnknown: true }); }
      if (!result.ok) throw new ResearchError("compute_unknown", "Vast command output could not be retrieved. The command may still have run.", { outcomeUnknown: true });
      return await result.text();
    }
    return outputText(data);
  }
  async describe(resource: ComputeResource, secret?: string) {
    const target = this.resource(resource, "vast-ai").target;
    if (!secret) throw new ResearchError("credential_required", "Vast API credentials are missing.");
    const { data } = await this.request("https://console.vast.ai/api/v0/instances/", { method: "GET" }, secret);
    const rows = Array.isArray(data) ? data : data && typeof data === "object" && Array.isArray((data as { instances?: unknown[] }).instances) ? (data as { instances: unknown[] }).instances : [];
    const instance = target.instanceId ? rows.find((row) => row && typeof row === "object" && String((row as { id?: unknown }).id) === target.instanceId) : undefined;
    return instance && typeof instance === "object" ? { provider: "vast-ai", resource: instance } : { provider: "vast-ai", resource: null };
  }
  async createInstance(resource: ComputeResource, secret: string, clientRequestId: string) {
    const profile = this.resource(resource, "vast-ai");
    if (!profile.provisioning) throw new ResearchError("unsupported", "No owner-provisioned Vast offer template is configured.");
    if (profile.target.instanceId) throw new ResearchError("invalid_state", "This profile already has a Vast instance.");
    const { offerId, image, diskGb, priceUsdPerHour } = profile.provisioning;
    const query = encodeURIComponent(JSON.stringify({ id: { eq: Number(offerId) }, limit: 1 }));
    const quote = await this.request(`https://console.vast.ai/api/v0/bundles/?q=${query}`, { method: "GET" }, secret);
    const offers = quote.data && typeof quote.data === "object" ? (quote.data as { offers?: unknown }).offers : undefined;
    const offer = Array.isArray(offers) ? offers.find((row) => row && typeof row === "object" && String((row as { id?: unknown }).id) === offerId) : undefined;
    const rate = offer && typeof offer === "object" ? (offer as { dph_total?: unknown }).dph_total : undefined;
    if (typeof rate !== "number" || !Number.isFinite(rate)) throw new ResearchError("cost_unknown", "The current Vast offer rate could not be verified. No instance was created.");
    const hourlyCeiling = Math.min(priceUsdPerHour, profile.hourlyRateUsd ?? Number.NEGATIVE_INFINITY);
    if (rate > hourlyCeiling) throw new ResearchError("job_budget_exceeded", "The current Vast offer rate exceeds an owner-approved hourly ceiling. No instance was created.", { status: 403 });
    const { data } = await this.request(`https://console.vast.ai/api/v0/asks/${offerId}/`, { method: "PUT", body: JSON.stringify({ image, disk: diskGb, runtype: "ssh_direct", label: `omb-${createHash("sha256").update(clientRequestId).digest("hex").slice(0, 12)}` }) }, secret);
    const id = data && typeof data === "object" ? (data as { new_contract?: unknown }).new_contract : undefined;
    if (typeof id !== "string" && typeof id !== "number") throw new ResearchError("compute_unknown", "Vast accepted the request but did not return a reliable instance ID. Do not retry; inspect the provider and reconcile.", { outcomeUnknown: true });
    return { providerResourceId: String(id) };
  }
  async submit(resource: ComputeResource, secret: string | undefined, experiment: Experiment, argv: string[]) {
    if (!secret) throw new ResearchError("credential_required", "Vast API credentials are missing.");
    const scripts = shellScripts(resource, experiment, argv); await this.command(resource, secret, scripts.launch);
  }
  async status(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<AdapterStatus> {
    if (!secret) throw new ResearchError("credential_required", "Vast API credentials are missing.");
    const text = await this.command(resource, secret, shellScripts(resource, experiment).status);
    return { status: parseRemoteStatus(text), metrics: {}, evidence: "remote-supervisor" };
  }
  async logs(resource: ComputeResource, secret: string | undefined, experiment: Experiment) {
    if (!secret) throw new ResearchError("credential_required", "Vast API credentials are missing.");
    const text = redactOutput(await this.command(resource, secret, shellScripts(resource, experiment).logs), secret); return { text: text.slice(-MAX_LOG_BYTES), truncated: text.length > MAX_LOG_BYTES };
  }
  async cancel(resource: ComputeResource, secret: string | undefined, experiment: Experiment) {
    if (!secret) throw new ResearchError("credential_required", "Vast API credentials are missing.");
    const text = await this.command(resource, secret, shellScripts(resource, experiment).cancel); return { accepted: text.includes("accepted") };
  }
  async cost(): Promise<CostView> { return { state: "unknown", currency: "USD", amountUsd: null, ancillary: "unknown", note: "Vast compute, storage and bandwidth rates vary; no settled per-experiment charge was returned." }; }
  async terminate(resource: ComputeResource, secret: string) {
    const id = this.id(resource);
    await this.request(`https://console.vast.ai/api/v0/instances/${id}`, { method: "DELETE" }, secret);
    return { accepted: true, providerResourceId: id };
  }
  async verifyBillingStopped(resource: ComputeResource, secret: string) {
    const id = this.id(resource);
    try {
      await this.request(`https://console.vast.ai/api/v0/instances/${encodeURIComponent(id)}/`, { method: "GET" }, secret);
      return { state: "unknown" as const, note: "The provider still returns this instance; billing may continue." };
    } catch (error) {
      if (error instanceof ResearchError && error.code === "compute_rejected" && error.status === 404) {
        return { state: "resource-absent" as const, note: "The provider's instance-specific endpoint reports this instance as absent. This is not an account-level settlement or bandwidth-charge guarantee." };
      }
      throw error;
    }
  }
}

class RunpodAdapter extends RestAdapter {
  readonly capabilities: AdapterCapabilities = { provider: "runpod", operations: ["describe_resource", "create_instance", "submit_job", "get_status", "fetch_logs", "cancel_job", "get_cost", "terminate_instance", "verify_billing_stopped"], notes: ["Pod creation uses an owner-configured template and a stable idempotency key.", "Provider cost settlement is not exposed here and remains unknown.", "Stopping compute and terminating a Pod are different; volumes may remain billable."] };
  protected auth(secret: string) { return { Authorization: `Bearer ${secret}`, Accept: "application/json", "Content-Type": "application/json" }; }
  private id(resource: ComputeResource) { const id = this.resource(resource, "runpod").target.podId; if (!id) throw new ResearchError("invalid_resource", "This RunPod profile has no provisioned Pod."); return id; }
  private url(resource: ComputeResource, tail = "") { return `https://api.runpod.io/v2/pods/${encodeURIComponent(this.id(resource))}${tail}`; }
  private async exec(resource: ComputeResource, secret: string, command: string): Promise<string> {
    const { data } = await this.request(this.url(resource, "/exec"), { method: "POST", body: JSON.stringify({ command: ["sh", "-lc", command], timeoutSeconds: 20 }) }, secret);
    if (data && typeof data === "object") {
      const result = data as { timedOut?: unknown; exitCode?: unknown };
      if (result.timedOut === true) throw new ResearchError("compute_unknown", "RunPod stopped waiting for this Pod command; it may still be running.", { outcomeUnknown: true });
      if (typeof result.exitCode === "number" && result.exitCode !== 0) throw new ResearchError("compute_rejected", "RunPod Pod command exited unsuccessfully.");
    }
    return outputText(data);
  }
  async describe(resource: ComputeResource, secret?: string) {
    if (!secret) throw new ResearchError("credential_required", "RunPod API credentials are missing.");
    const { data } = await this.request(this.url(resource), { method: "GET" }, secret); return { provider: "runpod", resource: data };
  }
  async createInstance(resource: ComputeResource, secret: string, clientRequestId: string) {
    const profile = this.resource(resource, "runpod");
    if (!profile.provisioning) throw new ResearchError("unsupported", "No owner-provisioned RunPod template is configured.");
    if (profile.target.podId) throw new ResearchError("invalid_state", "This profile already has a RunPod Pod.");
    const spec = profile.provisioning;
    const quote = await this.request(`https://api.runpod.io/v2/catalog/gpus/${encodeURIComponent(spec.gpuId)}?include=AVAILABILITY&product=POD&count=${spec.gpuCount}`, { method: "GET" }, secret);
    const price = quote.data && typeof quote.data === "object" ? (quote.data as { price?: unknown }).price : undefined;
    const rateOptions = price && typeof price === "object" ? [(price as { secure?: unknown }).secure, (price as { community?: unknown }).community].filter((item): item is number => typeof item === "number" && Number.isFinite(item) && item >= 0) : [];
    if (!rateOptions.length) throw new ResearchError("cost_unknown", "RunPod did not return a current Pod GPU price. No instance was created.");
    const maximumHourlyRate = Math.max(...rateOptions) * spec.gpuCount;
    if (profile.hourlyRateUsd === undefined || profile.hourlyRateUsd === null || maximumHourlyRate > profile.hourlyRateUsd) throw new ResearchError("job_budget_exceeded", "The current RunPod GPU price exceeds the owner-approved hourly rate. No instance was created.", { status: 403 });
    const body = { name: spec.name, image: spec.image, ...(spec.templateId ? { templateId: spec.templateId } : {}), gpu: { id: spec.gpuId, count: spec.gpuCount }, disk: spec.containerDiskGb, ...(spec.volumeGb > 0 ? { mounts: { persistent: { size: spec.volumeGb, path: "/workspace" } } } : {}) };
    const key = `omb-${createHash("sha256").update(clientRequestId).digest("hex").slice(0, 60)}`;
    const { data } = await this.request("https://api.runpod.io/v2/pods", { method: "POST", headers: { "Idempotency-Key": key }, body: JSON.stringify(body) }, secret);
    const id = data && typeof data === "object" ? (data as { id?: unknown }).id : undefined;
    if (typeof id !== "string" || !id) throw new ResearchError("compute_unknown", "RunPod returned no reliable Pod ID. Do not retry; reconcile the provider before another create request.", { outcomeUnknown: true });
    return { providerResourceId: id };
  }
  async submit(resource: ComputeResource, secret: string | undefined, experiment: Experiment, argv: string[]) {
    if (!secret) throw new ResearchError("credential_required", "RunPod API credentials are missing.");
    await this.exec(resource, secret, shellScripts(resource, experiment, argv).launch);
  }
  async status(resource: ComputeResource, secret: string | undefined, experiment: Experiment): Promise<AdapterStatus> {
    if (!secret) throw new ResearchError("credential_required", "RunPod API credentials are missing.");
    const result = parseRemoteStatus(await this.exec(resource, secret, shellScripts(resource, experiment).status));
    return { status: result, metrics: {}, evidence: "remote-supervisor" };
  }
  async logs(resource: ComputeResource, secret: string | undefined, experiment: Experiment) {
    if (!secret) throw new ResearchError("credential_required", "RunPod API credentials are missing.");
    const text = redactOutput(await this.exec(resource, secret, shellScripts(resource, experiment).logs), secret); return { text: text.slice(-MAX_LOG_BYTES), truncated: text.length > MAX_LOG_BYTES };
  }
  async cancel(resource: ComputeResource, secret: string | undefined, experiment: Experiment) {
    if (!secret) throw new ResearchError("credential_required", "RunPod API credentials are missing.");
    const text = await this.exec(resource, secret, shellScripts(resource, experiment).cancel); return { accepted: text.includes("accepted") };
  }
  async cost(): Promise<CostView> { return { state: "unknown", currency: "USD", amountUsd: null, ancillary: "unknown", note: "RunPod usage and storage charges are not confirmed by a per-experiment settled-cost endpoint here." }; }
  async terminate(resource: ComputeResource, secret: string) {
    const id = this.id(resource);
    await this.request(this.url(resource), { method: "DELETE" }, secret); return { accepted: true, providerResourceId: id };
  }
  async verifyBillingStopped(resource: ComputeResource, secret: string) {
    try { await this.request(this.url(resource), { method: "GET" }, secret); return { state: "unknown" as const, note: "The Pod is still returned by the provider; storage or other charges may continue." }; }
    catch (error) { if (error instanceof ResearchError && error.code === "compute_rejected" && error.status === 404) return { state: "resource-absent" as const, note: "The provider reports this Pod as absent. This does not establish that attached network volumes have no charges." }; throw error; }
  }
}

class ColabAdapter implements ComputeAdapter {
  readonly capabilities: AdapterCapabilities = { provider: "colab", operations: [], manualOnlyReason: "No supported public Colab control-plane job API was found. Managed runtimes have variable lifetime; remote-control and UI-bypass use is restricted on free runtimes.", notes: ["This profile is informational only. No credentials or automated session operations are accepted."] };
  private unsupported(): never { throw new ResearchError("unsupported", "Colab is manual-only; this adapter will not automate notebook UI or remote-control a managed runtime."); }
  async describe(): Promise<Record<string, unknown>> { return this.unsupported(); }
  async createInstance(): Promise<{ providerResourceId: string }> { return this.unsupported(); }
  async submit(): Promise<void> { return this.unsupported(); }
  async status(): Promise<AdapterStatus> { return this.unsupported(); }
  async logs(): Promise<{ text: string; truncated: boolean }> { return this.unsupported(); }
  async cancel(): Promise<{ accepted: boolean }> { return this.unsupported(); }
  async cost(): Promise<CostView> { return this.unsupported(); }
  async terminate(): Promise<{ accepted: boolean; providerResourceId: string }> { return this.unsupported(); }
  async verifyBillingStopped(): Promise<{ state: "unknown"; note: string }> { return this.unsupported(); }
}

export function computeAdapter(provider: ComputeProvider, deps: ComputeAdapterDeps = {}): ComputeAdapter {
  if (provider === "ssh") return new SshAdapter(deps);
  if (provider === "vast-ai") return new VastAdapter(deps);
  if (provider === "runpod") return new RunpodAdapter(deps);
  return new ColabAdapter();
}

export function computeCapabilities(deps: ComputeAdapterDeps = {}): AdapterCapabilities[] {
  return (["ssh", "vast-ai", "runpod", "colab"] as const).map((provider) => computeAdapter(provider, deps).capabilities);
}
