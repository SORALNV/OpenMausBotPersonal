import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { ResearchError } from "../errors.ts";
import type { Binding } from "../schemas.ts";
import type { ResearchT3Service } from "../service.ts";
import type { ToolArgs } from "../service.ts";
import { computeAdapter, computeCapabilities, type ComputeAdapterDeps } from "./adapters.ts";
import { computeCreateInstanceSchema, computePolicySchema, computeResourceInputSchema, computeSubmitSchema, hasControlCharacters, type ComputePolicy, type ComputeResource, type ComputeResourceInput, type ComputeSubmit, type Experiment } from "./schemas.ts";
import { ComputeStore } from "./store.ts";

const ACTIVE = new Set(["reserved", "submitting", "running", "stalled", "unknown"]);
const SECRETISH = /(?:bearer\s+[a-z0-9._~+/-]{12,}|(?:api[_-]?key|token|password|secret)\s*[=:]\s*\S+)/iu;
const round = (value: number) => Math.ceil(value * 100) / 100;
const UNKNOWN_METRICS = { gpuUtilizationPct: null, vramUsedMb: null, gpuTemperatureC: null, gpuPowerW: null, cpuUtilizationPct: null, ramUsedMb: null, diskFreeBytes: null, loss: null, progress: null };
const METRIC_KEYS = new Set(Object.keys(UNKNOWN_METRICS));

function parseLogMetrics(text: string): { metrics: Record<string, number | null>; progressHash?: string; anomaly: boolean } {
  const metrics: Record<string, number | null> = { ...UNKNOWN_METRICS };
  let progressHash: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    if (line.startsWith("OMB_METRIC ")) {
      try {
        const value: unknown = JSON.parse(line.slice(11));
        if (value && typeof value === "object" && !Array.isArray(value)) for (const [key, candidate] of Object.entries(value)) {
          if (METRIC_KEYS.has(key)) metrics[key] = typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null;
        }
      } catch { /* malformed metrics remain unknown */ }
    } else if (line.startsWith("OMB_PROGRESS ")) progressHash = createHash("sha256").update(line.slice(12)).digest("hex");
  }
  const anomaly = /(?:cuda\s+)?out of memory|\boom\b|(?:^|\W)(?:nan|inf)(?:inite)?(?:$|\W)/imu.test(text);
  return { metrics, ...(progressHash ? { progressHash } : {}), anomaly };
}
export type ExperimentView = Omit<Experiment, "requestHash" | "executable">;

export interface ExperimentEvent {
  botId: string;
  experimentId: string;
  eventKey: string;
  kind: "completed" | "failed" | "stalled" | "connection" | "budget" | "ttl" | "billing";
  status: string;
  title: string;
  provider: string;
  detail?: string;
}

export interface ComputeServiceDeps {
  store: ComputeStore;
  research: ResearchT3Service;
  now?: () => number;
  adapter?: ComputeAdapterDeps;
  onEvent?: (event: ExperimentEvent) => boolean;
  botExists: (botId: string) => boolean;
}

export class ComputeService {
  private readonly now: () => number;
  private readonly deps: ComputeServiceDeps;
  private readonly inFlight = new Set<string>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly monitorIntervalMs = 60_000;
  constructor(deps: ComputeServiceDeps) { this.deps = deps; this.now = deps.now ?? Date.now; }
  private get store() { return this.deps.store; }
  private adapter(provider: ComputeResource["provider"]) { return computeAdapter(provider, this.deps.adapter); }
  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const old = this.chains.get(key) ?? Promise.resolve();
    const current = old.catch(() => undefined).then(work); this.chains.set(key, current);
    void current.finally(() => { if (this.chains.get(key) === current) this.chains.delete(key); }).catch(() => undefined);
    return current;
  }
  private activeBinding(botId: string): Binding {
    const binding = this.deps.research.activeBinding(botId);
    if (!this.deps.botExists(botId)) throw new ResearchError("invalid_request", "No such Bot.", { status: 404 });
    return binding;
  }
  private exactResource(botId: string, binding: Binding, resourceId: string): ComputeResource {
    const resource = this.store.resource(resourceId);
    if (!resource || !resource.enabled || resource.botId !== botId || resource.environmentId !== binding.environmentId || resource.projectId !== binding.projectId) throw new ResearchError("resource_scope", "That compute resource is not allowlisted for this Bot's current project.", { status: 403 });
    if ((resource.provider === "vast-ai" && !resource.target.instanceId) || (resource.provider === "runpod" && !resource.target.podId)) throw new ResearchError("invalid_state", "This owner resource profile has no provisioned instance yet.");
    return resource;
  }
  private policy(botId: string, binding: Binding): ComputePolicy {
    const policy = this.store.policy(botId, binding.environmentId, binding.projectId);
    if (!policy) throw new ResearchError("compute_policy_missing", "The owner has not configured compute policy for this research project.", { status: 403 });
    return policy;
  }
  capabilities() { return computeCapabilities(this.deps.adapter); }
  ownerResources(botId?: string) {
    const rows = this.store.resources().filter((resource) => !botId || resource.botId === botId);
    return { resources: rows.map((resource) => ({ ...resource, credentialConfigured: Boolean(this.store.secret(resource.id)), target: resource.provider === "ssh"
      ? { host: resource.target.host, port: resource.target.port, username: resource.target.username, platform: resource.target.platform, identityFileConfigured: true, knownHostsConfigured: true }
      : resource.target })) };
  }
  ownerPolicy(botId: string) {
    const binding = this.deps.research.bindingFor(botId);
    return { policy: binding ? this.store.policy(botId, binding.environmentId, binding.projectId) ?? null : null,
      resources: this.store.resources().filter((resource) => resource.botId === botId && resource.environmentId === binding?.environmentId && resource.projectId === binding?.projectId)
        .map((resource) => ({ id: resource.id, name: resource.name, provider: resource.provider, enabled: resource.enabled, instanceState: resource.instanceState,
          billingStop: resource.billingStop, hourlyRateUsd: resource.hourlyRateUsd ?? null, ancillaryReserveUsd: resource.ancillaryReserveUsd, maxJobUsd: resource.maxJobUsd ?? null,
          credentialConfigured: Boolean(this.store.secret(resource.id)), capabilities: this.adapter(resource.provider).capabilities })) };
  }
  private validateSshFiles(input: Extract<ComputeResourceInput, { provider: "ssh" }>) {
    if (!isAbsolute(input.target.identityFile) || !isAbsolute(input.target.knownHostsFile)) throw new ResearchError("invalid_resource", "SSH key and known-hosts file paths must be absolute owner-managed paths.");
    const windowsRoot = /^[a-z]:[\\/]/iu.test(input.target.jobRoot) || /^\\\\[^\\]+\\[^\\]+/u.test(input.target.jobRoot);
    if (input.target.platform === "windows" ? !windowsRoot : !input.target.jobRoot.startsWith("/")) throw new ResearchError("invalid_resource", "The remote SSH job root must be an absolute path for its operating system.");
    for (const [path, privateKey] of [[input.target.identityFile, true], [input.target.knownHostsFile, false]] as const) {
      let stat;
      try { stat = lstatSync(path); } catch { throw new ResearchError("invalid_resource", "The SSH identity or known-hosts file is not readable."); }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (privateKey ? (stat.mode & 0o077) !== 0 : (stat.mode & 0o022) !== 0)) throw new ResearchError("invalid_resource", privateKey ? "The SSH private key must be owner-owned, regular, non-symlink and mode 0600 or stricter." : "The known-hosts file must be owner-owned, regular, non-symlink and not group/world writable.");
    }
  }
  saveResource(input: unknown): ComputeResource {
    const parsed = computeResourceInputSchema.safeParse(input);
    if (!parsed.success) throw new ResearchError("invalid_request", "Compute resource settings are invalid.");
    const value = parsed.data;
    const credential = "credential" in value ? value.credential : undefined;
    const binding = this.activeBinding(value.botId);
    if (!binding.enabled || binding.environmentId !== value.environmentId || binding.projectId !== value.projectId) throw new ResearchError("resource_scope", "A compute resource must match the Bot's current Research T3 binding.", { status: 403 });
    if (value.provider === "ssh") this.validateSshFiles(value);
    if (value.provider === "colab" && (value.enabled || credential)) throw new ResearchError("unsupported", "Colab profiles are informational and cannot be enabled for automated jobs.");
    if ((value.provider === "vast-ai" || value.provider === "runpod") && !credential && !this.store.secret(value.id ?? "")) throw new ResearchError("credential_required", "Set the provider API key in the owner-only resource request.");
    const prior = value.id ? this.store.resource(value.id) : undefined;
    if (prior && prior.provider !== value.provider) throw new ResearchError("invalid_resource", "A saved resource cannot be changed to another provider; remove it after the external resource is safely terminated.");
    if (prior && prior.provider !== "ssh" && prior.provider !== "colab") {
      const priorId = prior.provider === "vast-ai" ? prior.target.instanceId : prior.target.podId;
      const nextId = value.provider === "vast-ai" ? value.target.instanceId : value.provider === "runpod" ? value.target.podId : undefined;
      if (priorId && priorId !== nextId && (prior.instanceState !== "terminated" || prior.billingStop !== "resource-absent")) throw new ResearchError("invalid_state", "The tracked cloud instance must be terminated and billing absence verified before changing its provider ID.");
      if (priorId && nextId === undefined && (prior.instanceState !== "terminated" || prior.billingStop !== "resource-absent")) throw new ResearchError("invalid_state", "The cloud instance ID cannot be cleared before termination and provider absence are confirmed.");
    }
    return this.store.putResource(value);
  }
  removeResource(id: string): void { this.store.removeResource(id); }
  savePolicy(value: unknown): ComputePolicy {
    const parsed = computePolicySchema.safeParse(value);
    if (!parsed.success) throw new ResearchError("invalid_request", "Compute policy settings are invalid.");
    const binding = this.activeBinding(parsed.data.botId);
    if (parsed.data.environmentId !== binding.environmentId || parsed.data.projectId !== binding.projectId) throw new ResearchError("resource_scope", "Compute policy must match the Bot's current Research T3 binding.", { status: 403 });
    return this.store.putPolicy(parsed.data);
  }
  ownerExperiments(botId?: string) { return this.store.allExperiments().filter((item) => !botId || item.botId === botId).map((item) => this.publicExperiment(item)); }
  ownerProvisions(botId?: string) { return this.store.provisions().filter((item) => !botId || item.botId === botId); }
  private publicExperiment(item: Experiment): ExperimentView {
    const { requestHash: _requestHash, executable: _executable, ...view } = item;
    return view;
  }
  listExperiments(botId: string) {
    const binding = this.activeBinding(botId);
    const policy = this.store.policy(botId, binding.environmentId, binding.projectId);
    if (!policy?.allowBotSubmit) throw new ResearchError("compute_disabled", "Compute tools are disabled for this Bot by its owner.", { status: 403 });
    return { experiments: this.store.experimentsFor(botId, binding.environmentId, binding.projectId).filter((item) => !item.trackingReleasedAt).map((item) => this.publicExperiment(item)) };
  }
  listResources(botId: string) {
    const binding = this.activeBinding(botId); const policy = this.policy(botId, binding);
    if (!policy.allowBotSubmit) throw new ResearchError("compute_disabled", "The owner has not allowed this Bot to use compute resources.", { status: 403 });
    return { resources: policy.allowedResourceIds.map((id) => this.exactResource(botId, binding, id)).map((resource) => ({
      id: resource.id, name: resource.name, provider: resource.provider, enabled: resource.enabled,
      capabilities: this.adapter(resource.provider).capabilities,
      costEstimate: { state: resource.hourlyRateUsd === null || resource.hourlyRateUsd === undefined ? "unknown" : "estimated", hourlyRateUsd: resource.hourlyRateUsd ?? null, ancillaryReserveUsd: resource.ancillaryReserveUsd },
    })) };
  }
  private validatedRequest(botId: string, input: ComputeSubmit): { binding: Binding; policy: ComputePolicy; resource: ComputeResource; digest: string } {
    const binding = this.activeBinding(botId); const policy = this.policy(botId, binding);
    if (!policy.allowBotSubmit) throw new ResearchError("compute_disabled", "The owner has not allowed this Bot to submit compute jobs.", { status: 403 });
    if (!policy.allowedResourceIds.includes(input.resourceId)) throw new ResearchError("resource_scope", "That resource is not in this project's allowlist.", { status: 403 });
    const resource = this.exactResource(botId, binding, input.resourceId);
    const adapter = this.adapter(resource.provider);
    if (!adapter.capabilities.operations.includes("submit_job")) throw new ResearchError("unsupported", "This resource provider does not support automated job submission.");
    if (input.ttlSeconds > policy.maxRuntimeSeconds) throw new ResearchError("ttl_exceeded", "The requested runtime exceeds the owner's maximum TTL.");
    const executable = input.argv[0]!;
    if (!resource.target || !("allowedExecutables" in resource.target) || !resource.target.allowedExecutables.includes(executable)) throw new ResearchError("executable_denied", "The executable is not on this resource's owner-configured allowlist.", { status: 403 });
    if (input.argv.some((arg) => hasControlCharacters(arg) || SECRETISH.test(arg))) throw new ResearchError("secret_rejected", "Command arguments that look like credentials or control data are not accepted.", { status: 400 });
    const digest = createHash("sha256").update(JSON.stringify({ resourceId: input.resourceId, argv: input.argv, ttlSeconds: input.ttlSeconds, title: input.title })).digest("hex");
    return { binding, policy, resource, digest };
  }
  private estimate(resource: ComputeResource, policy: ComputePolicy, ttl: number) {
    const rate = resource.hourlyRateUsd;
    if (rate === undefined || rate === null) throw new ResearchError("cost_unknown", "The owner must set a cost rate, including 0 for a non-metered SSH host, before the Bot can submit a job.");
    const estimate = round(rate * ttl / 3600 + resource.ancillaryReserveUsd);
    const cap = [resource.maxJobUsd, policy.maxJobUsd].filter((value): value is number => value !== undefined && value !== null).reduce((smallest, value) => Math.min(smallest, value), Number.POSITIVE_INFINITY);
    if (estimate > cap) throw new ResearchError("job_budget_exceeded", "The estimated job cost is above the owner-configured per-job limit.", { status: 403 });
    return estimate;
  }
  private budgetUsage(botId: string, environmentId: string, projectId: string, policy: ComputePolicy): number {
    const after = this.now() - policy.periodDays * 86_400_000;
    const experiments = this.store.experimentsFor(botId, environmentId, projectId).filter((item) => item.createdAt >= after)
      .reduce((sum, item) => sum + (item.actualCostUsd ?? item.reservedCostUsd ?? 0), 0);
    const provisions = this.store.provisions().filter((item) => item.botId === botId && item.environmentId === environmentId && item.projectId === projectId && item.createdAt >= after && ["submitting", "unknown", "created"].includes(item.status))
      .reduce((sum, item) => sum + item.estimatedMaxCostUsd, 0);
    return experiments + provisions;
  }
  submit(botId: string, value: unknown, stillActive: () => void = () => {}): Promise<Record<string, unknown>> {
    const parsed = computeSubmitSchema.safeParse(value);
    if (!parsed.success) throw new ResearchError("invalid_request", "The compute request is invalid.");
    const input = parsed.data; const { binding, policy, resource, digest } = this.validatedRequest(botId, input);
    const existing = this.store.experimentsFor(botId, binding.environmentId, binding.projectId).find((item) => item.clientRequestId === input.clientRequestId);
    if (existing) {
      if (existing.requestHash !== digest || existing.resourceId !== input.resourceId) throw new ResearchError("idempotency_conflict", "clientRequestId was already used for a different request.");
      return Promise.resolve({ experiment: this.publicExperiment(existing), duplicate: true });
    }
    const estimate = this.estimate(resource, policy, input.ttlSeconds);
    if (policy.periodBudgetUsd !== null && this.budgetUsage(botId, binding.environmentId, binding.projectId, policy) + estimate > policy.periodBudgetUsd) throw new ResearchError("period_budget_exceeded", "This job would exceed the owner's rolling-period budget. No external request was made.", { status: 403 });
    const concurrent = this.store.experimentsFor(botId, binding.environmentId, binding.projectId).filter((item) => ACTIVE.has(item.status));
    if (concurrent.length >= policy.maxConcurrentJobs) throw new ResearchError("concurrency_limit", "The owner-configured active-job limit has been reached.", { status: 403 });
    const activeResources = new Set(concurrent.map((item) => item.resourceId));
    const provisionedResources = this.store.resources().filter((item) => item.botId === botId && item.environmentId === binding.environmentId && item.projectId === binding.projectId
      && item.instanceState !== "terminated" && ((item.provider === "vast-ai" && Boolean(item.target.instanceId)) || (item.provider === "runpod" && Boolean(item.target.podId)))).map((item) => item.id);
    const occupiedInstances = new Set([...activeResources, ...provisionedResources]);
    if (!occupiedInstances.has(resource.id) && occupiedInstances.size >= policy.maxInstances) throw new ResearchError("instance_limit", "The owner-configured active-instance limit has been reached.", { status: 403 });
    const experiment = this.store.createExperiment({ botId, environmentId: binding.environmentId, projectId: binding.projectId, resourceId: resource.id,
      bindingRevision: binding.revision,
      provider: resource.provider, clientRequestId: input.clientRequestId, requestHash: digest, title: input.title, executable: input.argv[0]!, status: "submitting",
      remoteJobId: `omb-${input.clientRequestId}`, expiresAt: this.now() + input.ttlSeconds * 1000, ttlSeconds: input.ttlSeconds, costState: "estimated",
      estimatedCostUsd: estimate, actualCostUsd: null, reservedCostUsd: estimate, costNote: "Owner-configured estimate; provider settlement and ancillary costs may differ.",
      connectionState: "unknown", metrics: {}, metricHistory: [], checkpoint: { state: this.adapter(resource.provider).capabilities.operations.includes("get_checkpoint") ? "unknown" : "not-supported", references: [] },
      notificationKeys: [], instanceTermination: "not-requested", billingStop: "not-checked" });
    if (experiment.duplicate) return Promise.resolve({ experiment: this.publicExperiment(experiment.experiment), duplicate: true });
    const id = experiment.experiment.id;
    return this.serial(resource.id, async () => {
      if (this.inFlight.has(id)) return { experiment: this.publicExperiment(this.store.experiment(id)!), duplicate: true };
      this.inFlight.add(id);
      try {
        stillActive();
        await this.adapter(resource.provider).submit(resource, this.store.secret(resource.id), experiment.experiment, input.argv);
        const updated = this.store.patchExperiment(id, { status: "running", startedAt: this.now(), lastSyncAt: this.now(), syncEvidence: "submit-response", connectionState: "connected" });
        return { experiment: this.publicExperiment(updated), duplicate: false };
      } catch (error) {
        const uncertain = error instanceof ResearchError && error.outcomeUnknown;
        const updated = this.store.patchExperiment(id, { status: uncertain ? "unknown" : "failed", connectionState: uncertain ? "unknown" : "connected",
          syncEvidence: "transport-error", error: error instanceof ResearchError ? error.message : "Provider submission failed." });
        if (uncertain) this.emit(updated, "connection", "unknown", "The provider may have accepted the job. It was not retried.");
        throw error;
      } finally { this.inFlight.delete(id); }
    });
  }
  private ownExperiment(botId: string, id: string) {
    const binding = this.activeBinding(botId); const policy = this.policy(botId, binding);
    if (!policy.allowBotSubmit) throw new ResearchError("compute_disabled", "Compute tools are disabled for this Bot by its owner.", { status: 403 });
    const experiment = this.store.experiment(id);
    if (!experiment || experiment.botId !== botId || experiment.environmentId !== binding.environmentId || experiment.projectId !== binding.projectId || !policy.allowedResourceIds.includes(experiment.resourceId)) throw new ResearchError("experiment_scope", "That experiment does not belong to this Bot's bound project.", { status: 403 });
    if (experiment.trackingReleasedAt) throw new ResearchError("tracking_released", "This experiment has been untracked; the external job may still be running.");
    return { binding, policy, experiment, resource: this.exactResource(botId, binding, experiment.resourceId) };
  }
  async status(botId: string, id: string) { const { experiment } = this.ownExperiment(botId, id); return this.publicExperiment(await this.syncOne(experiment, true)); }
  async logs(botId: string, id: string) {
    const { experiment, resource } = this.ownExperiment(botId, id);
    if (!this.adapter(resource.provider).capabilities.operations.includes("fetch_logs")) throw new ResearchError("unsupported", "This provider does not support log retrieval.");
    return this.adapter(resource.provider).logs(resource, this.store.secret(resource.id), experiment);
  }
  async getCost(botId: string, id: string) {
    const { experiment, resource } = this.ownExperiment(botId, id);
    if (!this.adapter(resource.provider).capabilities.operations.includes("get_cost")) throw new ResearchError("unsupported", "This provider does not expose cost lookup through the adapter.");
    const cost = await this.adapter(resource.provider).cost(resource, this.store.secret(resource.id), experiment);
    const next = this.store.patchExperiment(id, { costState: cost.state, actualCostUsd: cost.state === "actual" ? cost.amountUsd : experiment.actualCostUsd, costNote: cost.note });
    return { cost, estimate: { state: "estimated", amountUsd: next.estimatedCostUsd, reservedUsd: next.reservedCostUsd, note: "Owner-configured estimate; provider settlement and ancillary costs may differ." } };
  }
  async cancelJob(botId: string, id: string) {
    const { experiment, resource } = this.ownExperiment(botId, id);
    if (!ACTIVE.has(experiment.status)) throw new ResearchError("invalid_state", "Only active or unknown experiments can be cancelled.");
    if (!this.adapter(resource.provider).capabilities.operations.includes("cancel_job")) throw new ResearchError("unsupported", "This provider does not support job cancellation.");
    try {
      const result = await this.adapter(resource.provider).cancel(resource, this.store.secret(resource.id), experiment);
      const next = this.store.patchExperiment(id, { status: result.accepted ? "unknown" : "unknown", error: "Cancellation was requested; provider status must confirm the job stopped.", connectionState: "connected", syncEvidence: "provider-status" });
      return { experiment: this.publicExperiment(next), cancellationAccepted: result.accepted, instanceTerminated: false, billingStop: "not-checked" };
    } catch (error) { this.store.patchExperiment(id, { status: "unknown", connectionState: "unknown", syncEvidence: "transport-error" }); throw error; }
  }
  untrack(botId: string, id: string): ExperimentView {
    const { experiment } = this.ownExperiment(botId, id);
    return this.publicExperiment(this.store.untrack(experiment.id));
  }
  ownerUntrack(id: string): ExperimentView {
    const experiment = this.store.experiment(id);
    if (!experiment) throw new ResearchError("experiment_not_found", "No tracked experiment has that ID.", { status: 404 });
    return this.publicExperiment(this.store.untrack(id));
  }
  async ownerCancel(id: string) {
    const experiment = this.store.experiment(id); if (!experiment) throw new ResearchError("experiment_not_found", "No tracked experiment has that ID.", { status: 404 });
    const resource = this.store.resource(experiment.resourceId); if (!resource) throw new ResearchError("resource_scope", "The experiment resource profile is missing.");
    if (!this.adapter(resource.provider).capabilities.operations.includes("cancel_job")) throw new ResearchError("unsupported", "This provider does not support job cancellation.");
    const result = await this.adapter(resource.provider).cancel(resource, this.store.secret(resource.id), experiment);
    return { experiment: this.publicExperiment(this.store.patchExperiment(id, { restoredHold: undefined, status: "unknown", connectionState: "connected", syncEvidence: "provider-status", error: "Cancellation requested; verify status separately." })), cancellationAccepted: result.accepted, instanceTerminated: false };
  }
  async ownerTerminate(id: string, confirm: boolean) {
    if (!confirm) throw new ResearchError("confirmation_required", "Explicit owner confirmation is required to terminate an instance.", { status: 400 });
    const experiment = this.store.experiment(id); if (!experiment) throw new ResearchError("experiment_not_found", "No tracked experiment has that ID.", { status: 404 });
    const resource = this.store.resource(experiment.resourceId); if (!resource) throw new ResearchError("resource_scope", "The experiment resource profile is missing.");
    if (!this.adapter(resource.provider).capabilities.operations.includes("terminate_instance")) throw new ResearchError("unsupported", "This resource cannot be terminated through the adapter.");
    const secret = this.store.secret(resource.id); if (!secret) throw new ResearchError("credential_required", "Provider credentials are missing.");
    try {
      const result = await this.adapter(resource.provider).terminate(resource, secret);
      const next = this.store.patchExperiment(id, { instanceTermination: "requested", billingStop: "not-checked", error: "Termination was requested. Verify provider resource absence separately." });
      this.store.patchResource(resource.id, { instanceState: "termination-requested", billingStop: "not-checked" });
      return { experiment: this.publicExperiment(next), accepted: result.accepted, providerResourceId: result.providerResourceId };
    } catch (error) { this.store.patchExperiment(id, { instanceTermination: "unknown", billingStop: "unknown" }); throw error; }
  }
  async ownerTerminateResource(resourceId: string, confirm: boolean) {
    if (!confirm) throw new ResearchError("confirmation_required", "Explicit owner confirmation is required to terminate an instance.", { status: 400 });
    const resource = this.store.resource(resourceId);
    if (!resource) throw new ResearchError("invalid_resource", "No compute resource has that ID.", { status: 404 });
    const adapter = this.adapter(resource.provider);
    if (!adapter.capabilities.operations.includes("terminate_instance")) throw new ResearchError("unsupported", "This resource cannot be terminated through the adapter.");
    const secret = this.store.secret(resource.id); if (!secret) throw new ResearchError("credential_required", "Provider credentials are missing.");
    try {
      const result = await adapter.terminate(resource, secret);
      const updated = this.store.patchResource(resourceId, { instanceState: "termination-requested", billingStop: "not-checked" });
      const experiment = this.store.allExperiments().find((item) => item.resourceId === resourceId && !item.trackingReleasedAt);
      if (experiment) this.emit(experiment, "billing", "unknown", "Instance termination was requested. Billing stop still needs provider confirmation.");
      return { resource: updated, accepted: result.accepted, providerResourceId: result.providerResourceId, billingStop: "not-checked" };
    } catch (error) {
      this.store.patchResource(resourceId, { instanceState: "unknown", billingStop: "unknown" });
      throw error;
    }
  }
  async ownerVerifyResourceBilling(resourceId: string) {
    const resource = this.store.resource(resourceId);
    if (!resource) throw new ResearchError("invalid_resource", "No compute resource has that ID.", { status: 404 });
    const adapter = this.adapter(resource.provider);
    if (!adapter.capabilities.operations.includes("verify_billing_stopped")) throw new ResearchError("unsupported", "This provider cannot verify resource absence through the adapter.");
    const secret = this.store.secret(resource.id); if (!secret) throw new ResearchError("credential_required", "Provider credentials are missing.");
    const verification = await adapter.verifyBillingStopped(resource, secret);
    const updated = this.store.patchResource(resourceId, { billingStop: verification.state, ...(verification.state === "resource-absent" ? { instanceState: "terminated" } : {}) });
    if (verification.state === "resource-absent") for (const provision of this.store.provisions().filter((item) => item.resourceId === resourceId && item.status === "created")) this.store.patchProvision(provision.id, { status: "terminated" });
    return { resource: updated, verification };
  }
  async createInstance(value: unknown) {
    const parsed = computeCreateInstanceSchema.safeParse(value);
    if (!parsed.success) throw new ResearchError("invalid_request", "The instance request is invalid.");
    const input = parsed.data;
    const resource = this.store.resource(input.resourceId);
    if (!resource || (resource.provider !== "vast-ai" && resource.provider !== "runpod")) throw new ResearchError("invalid_resource", "Choose a registered Vast.ai or RunPod profile.", { status: 404 });
    const binding = this.activeBinding(resource.botId);
    if (binding.environmentId !== resource.environmentId || binding.projectId !== resource.projectId) throw new ResearchError("resource_scope", "The resource profile no longer matches the Bot's active Research T3 binding.", { status: 403 });
    const policy = this.policy(resource.botId, binding);
    if (!policy.allowPaidProvisioning || !input.confirmCharges) throw new ResearchError("confirmation_required", "The owner must enable paid provisioning and confirm this specific charge before an instance request.", { status: 403 });
    if (!policy.allowedResourceIds.includes(resource.id)) throw new ResearchError("resource_scope", "The resource must be allowlisted in this Bot's compute policy before it can be provisioned.", { status: 403 });
    if (input.ttlSeconds > policy.maxRuntimeSeconds) throw new ResearchError("ttl_exceeded", "The requested instance lifetime exceeds the owner-configured maximum TTL.");
    const reserve = round(input.estimatedMaxCostUsd);
    const digest = this.store.fingerprint({ resourceId: resource.id, ttlSeconds: input.ttlSeconds, estimatedMaxCostUsd: reserve, provider: resource.provider, provisioning: resource.provisioning });
    const scopedProvisions = this.store.provisions().filter((item) => item.botId === resource.botId && item.environmentId === resource.environmentId && item.projectId === resource.projectId);
    const existing = scopedProvisions.find((item) => item.clientRequestId === input.clientRequestId);
    if (existing) {
      if (existing.requestHash !== digest || existing.resourceId !== resource.id || existing.provider !== resource.provider) throw new ResearchError("idempotency_conflict", "The provisioning clientRequestId is already associated with another request.");
      return { operation: existing, duplicate: true };
    }
    const alreadyPresent = resource.provider === "vast-ai" ? Boolean(resource.target.instanceId) : Boolean(resource.target.podId);
    if (alreadyPresent || !resource.provisioning) throw new ResearchError("invalid_state", "This profile is already provisioned or has no owner-configured provisioning template.");
    if (scopedProvisions.some((item) => ["submitting", "unknown"].includes(item.status))) throw new ResearchError("resource_busy", "A previous instance request in this project has an unknown outcome. Reconcile it before another create request.");
    const activeInstances = this.store.resources().filter((item) => item.botId === resource.botId && item.environmentId === resource.environmentId && item.projectId === resource.projectId && item.provider !== "ssh" && item.provider !== "colab" && item.instanceState !== "terminated" && (item.provider === "vast-ai" ? Boolean(item.target.instanceId) : Boolean(item.target.podId))).length;
    if (policy.maxInstances < 1 || activeInstances >= policy.maxInstances) throw new ResearchError("instance_limit", "The owner-configured instance limit has been reached.", { status: 403 });
    const estimate = this.estimate(resource, policy, input.ttlSeconds);
    const jobCap = [resource.maxJobUsd, policy.maxJobUsd].filter((value): value is number => value !== undefined && value !== null).reduce((smallest, value) => Math.min(smallest, value), Number.POSITIVE_INFINITY);
    if (reserve > jobCap) throw new ResearchError("job_budget_exceeded", "The owner-confirmed maximum is above the configured per-job limit.", { status: 403 });
    if (input.estimatedMaxCostUsd < estimate) throw new ResearchError("job_budget_exceeded", "The confirmed maximum must cover the current owner-configured estimate.", { status: 403 });
    if (policy.periodBudgetUsd !== null && this.budgetUsage(resource.botId, resource.environmentId, resource.projectId, policy) + reserve > policy.periodBudgetUsd) throw new ResearchError("period_budget_exceeded", "This instance would exceed the owner-configured rolling-period budget. No provider request was made.", { status: 403 });
    const secret = this.store.secret(resource.id); if (!secret) throw new ResearchError("credential_required", "Provider credentials are missing.");
    const pending = this.store.beginProvision({ botId: resource.botId, environmentId: resource.environmentId, projectId: resource.projectId, resourceId: resource.id, provider: resource.provider,
      clientRequestId: input.clientRequestId, requestHash: digest, status: "submitting", estimatedMaxCostUsd: reserve, ttlSeconds: input.ttlSeconds,
      expiresAt: this.now() + input.ttlSeconds * 1000 });
    if (pending.duplicate) return { operation: pending.operation, duplicate: true };
    try {
      const result = await this.adapter(resource.provider).createInstance(resource, secret, input.clientRequestId);
      const created = this.store.patchProvision(pending.operation.id, { status: "created", providerResourceId: result.providerResourceId });
      this.store.assignProvisionedInstance(resource.id, result.providerResourceId, created.expiresAt);
      return { operation: created, duplicate: false };
    } catch (error) {
      const uncertain = error instanceof ResearchError && error.outcomeUnknown;
      this.store.patchProvision(pending.operation.id, { status: uncertain ? "unknown" : "failed", error: error instanceof ResearchError ? error.message : "Provider instance creation failed." });
      if (uncertain) this.store.patchResource(resource.id, { instanceState: "unknown", billingStop: "unknown" });
      throw error;
    }
  }
  async resolveProvision(id: string, resolution: { kind: "provider-absent" } | { kind: "adopt-resource"; providerResourceId: string }) {
    const operation = this.store.provision(id);
    if (!operation) throw new ResearchError("invalid_resource", "No saved provisioning operation has that ID.", { status: 404 });
    if (operation.status !== "unknown") throw new ResearchError("invalid_state", "Only an unknown provisioning operation can be reconciled.");
    const resource = this.store.resource(operation.resourceId);
    if (!resource || resource.botId !== operation.botId || resource.environmentId !== operation.environmentId || resource.projectId !== operation.projectId || resource.provider !== operation.provider) throw new ResearchError("resource_scope", "The saved resource no longer matches this provisioning operation.");
    if (resolution.kind === "provider-absent") {
      const updated = this.store.patchProvision(id, { status: "resolved-absent", error: "The owner confirmed the provider has no resource for this operation. No retry was issued." });
      this.store.patchResource(resource.id, { instanceState: "not-applicable", billingStop: "resource-absent" });
      return { operation: updated, resolution: "provider-absent" };
    }
    const providerResourceId = resolution.providerResourceId;
    if (operation.provider === "vast-ai" ? !/^\d{1,20}$/u.test(providerResourceId) : !/^[\w-]{1,120}$/u.test(providerResourceId)) throw new ResearchError("invalid_request", "The provider resource ID format is invalid.");
    const probe: ComputeResource = resource.provider === "vast-ai"
      ? { ...resource, target: { ...resource.target, instanceId: providerResourceId } }
      : { ...resource, target: { ...resource.target, podId: providerResourceId } };
    const secret = this.store.secret(resource.id); if (!secret) throw new ResearchError("credential_required", "Provider credentials are missing.");
    const described = await this.adapter(resource.provider).describe(probe, secret);
    const found = resource.provider === "vast-ai" ? Boolean(described.resource) : Boolean(described.resource && typeof described.resource === "object");
    if (!found) throw new ResearchError("compute_unknown", "The provider could not confirm this instance ID. The operation remains unknown and will not be retried.", { outcomeUnknown: true });
    const updated = this.store.patchProvision(id, { status: "created", providerResourceId, error: "The owner supplied an instance ID and the provider confirmed it exists." });
    this.store.assignProvisionedInstance(resource.id, providerResourceId, operation.expiresAt);
    return { operation: updated, resolution: "adopt-resource" };
  }
  async verifyBilling(id: string) {
    const experiment = this.store.experiment(id); if (!experiment) throw new ResearchError("experiment_not_found", "No tracked experiment has that ID.", { status: 404 });
    const resource = this.store.resource(experiment.resourceId); if (!resource) throw new ResearchError("resource_scope", "The experiment resource profile is missing.");
    if (!this.adapter(resource.provider).capabilities.operations.includes("verify_billing_stopped")) throw new ResearchError("unsupported", "This provider cannot verify resource absence through the adapter.");
    const secret = this.store.secret(resource.id); if (!secret) throw new ResearchError("credential_required", "Provider credentials are missing.");
    const result = await this.adapter(resource.provider).verifyBillingStopped(resource, secret);
    const updated = this.store.patchExperiment(id, { billingStop: result.state, ...(result.state === "resource-absent" ? { instanceTermination: "confirmed" } : {}) });
    if (result.state === "resource-absent") {
      this.store.patchResource(resource.id, { instanceState: "terminated", billingStop: result.state });
      for (const provision of this.store.provisions().filter((item) => item.resourceId === resource.id && item.status === "created")) this.store.patchProvision(provision.id, { status: "terminated" });
    }
    return { experiment: this.publicExperiment(updated), verification: result };
  }
  private emit(experiment: Experiment, kind: ExperimentEvent["kind"], status: string, detail?: string): void {
    const key = `experiment:${experiment.id}:${kind}:${status}`;
    if (experiment.restoredHold || experiment.notificationKeys.includes(key)) return;
    const accepted = this.deps.onEvent?.({ botId: experiment.botId, experimentId: experiment.id, eventKey: key, kind, status, title: experiment.title, provider: experiment.provider, ...(detail ? { detail } : {}) }) ?? false;
    if (accepted) this.store.patchExperiment(experiment.id, { notificationKeys: [...experiment.notificationKeys, key].slice(-100) });
  }
  private async syncOne(original: Experiment, force = false): Promise<Experiment> {
    const current = this.store.experiment(original.id) ?? original;
    if (current.trackingReleasedAt) return current;
    if (!ACTIVE.has(current.status)) {
      const kind = current.status === "completed" ? "completed" : current.status === "failed" ? "failed" : undefined;
      const key = kind ? `experiment:${current.id}:${kind}:${current.status}` : undefined;
      if (kind && key && !current.notificationKeys.includes(key) && (!current.lastSyncAt || this.now() - current.lastSyncAt >= this.monitorIntervalMs)) {
        const resource = this.store.resource(current.resourceId);
        const log = resource && this.adapter(resource.provider).capabilities.operations.includes("fetch_logs")
          ? await this.adapter(resource.provider).logs(resource, this.store.secret(resource.id), current).catch(() => ({ text: "", truncated: false })) : { text: "", truncated: false };
        const excerpt = log.text.trim().slice(-800);
        this.emit(current, kind, current.status, excerpt ? `Log excerpt:\n${excerpt}` : current.error);
        this.store.patchExperiment(current.id, { lastSyncAt: this.now() });
      }
      return current;
    }
    if (!force && current.lastSyncAt && this.now() - current.lastSyncAt < (current.status === "unknown" ? 60_000 : this.monitorIntervalMs)) return current;
    const resource = this.store.resource(current.resourceId);
    if (!resource || resource.botId !== current.botId || resource.environmentId !== current.environmentId || resource.projectId !== current.projectId) return this.store.patchExperiment(current.id, { status: "unknown", connectionState: "unknown", syncEvidence: "transport-error" });
    const policy = this.store.policy(current.botId, current.environmentId, current.projectId);
    if (this.now() >= current.expiresAt) {
      try {
        const result = await this.adapter(resource.provider).cancel(resource, this.store.secret(resource.id), current);
        const next = this.store.patchExperiment(current.id, { status: "unknown", connectionState: "connected", syncEvidence: "provider-status", error: result.accepted ? "TTL elapsed; cancellation requested and awaits status confirmation." : "TTL elapsed; job state is not confirmed." });
        this.emit(next, "ttl", "unknown", "Maximum runtime elapsed. Cancellation was requested; verify the external job status.");
        return next;
      } catch { const next = this.store.patchExperiment(current.id, { status: "unknown", connectionState: "unknown", syncEvidence: "transport-error" }); this.emit(next, "ttl", "unknown", "Maximum runtime elapsed, but cancellation could not be confirmed."); return next; }
    }
    try {
      const adapter = this.adapter(resource.provider);
      const result = await adapter.status(resource, this.store.secret(resource.id), current);
      const logText = (await adapter.logs(resource, this.store.secret(resource.id), current).catch(() => ({ text: "", truncated: false }))).text;
      const parsedLog = parseLogMetrics(logText);
      const anomaly = parsedLog.anomaly;
      const lastProgressAt = parsedLog.progressHash && parsedLog.progressHash !== current.progressHash ? this.now() : current.lastProgressAt;
      const staleAfterMs = (policy?.stallAfterMinutes ?? 120) * 60_000;
      const stalled = result.status === "running" && this.now() - (lastProgressAt ?? current.startedAt ?? current.createdAt) > staleAfterMs;
      const nextStatus = anomaly ? "failed" : stalled ? "stalled" : result.status === "unknown" ? "unknown" : result.status;
      const metrics = { ...UNKNOWN_METRICS, ...result.metrics, ...parsedLog.metrics };
      const next = this.store.patchExperiment(current.id, { status: nextStatus, connectionState: "connected", lastSyncAt: this.now(), syncEvidence: "provider-status",
        metrics, metricHistory: [...current.metricHistory, { at: this.now(), values: metrics }].slice(-1000),
        ...(parsedLog.progressHash ? { progressHash: parsedLog.progressHash } : {}), ...(lastProgressAt ? { lastProgressAt } : {}),
        ...(nextStatus === "failed" ? { finishedAt: this.now(), error: anomaly ? "An OOM or NaN/Inf marker was found in the job log." : result.detail ?? "The job failed." } : {}),
        ...(nextStatus === "completed" || nextStatus === "cancelled" ? { finishedAt: this.now() } : {}) });
      if (next.status !== current.status) {
        if (next.status === "completed") this.emit(next, "completed", next.status);
        else if (next.status === "failed") this.emit(next, "failed", next.status, next.error);
      } else if (next.status === "stalled" && current.status !== "stalled") this.emit(next, "stalled", "stalled", "No progress marker has been observed within the configured stall window.");
      const budget = policy?.periodBudgetUsd;
      if (budget !== null && budget !== undefined) {
        const usage = this.budgetUsage(current.botId, current.environmentId, current.projectId, policy!);
        if (usage >= budget * 0.8) this.emit(next, "budget", usage >= budget ? "limit" : "warning", usage >= budget ? "The configured period budget is reserved or recorded as used." : "At least 80% of the configured period budget is reserved or recorded as used.");
        if (usage >= budget && policy?.autoStopOnBudget && ACTIVE.has(next.status)) await this.adapter(resource.provider).cancel(resource, this.store.secret(resource.id), next).catch(() => undefined);
      }
      return next;
    } catch (error) {
      const next = this.store.patchExperiment(current.id, { status: "unknown", connectionState: "unknown", lastSyncAt: this.now(), syncEvidence: "transport-error", error: error instanceof ResearchError ? error.message : "Provider status could not be checked." });
      this.emit(next, "connection", "unknown", error instanceof ResearchError && error.code === "compute_authentication" ? "Provider authentication failed; the job was not restarted." : "Provider status could not be checked; the job was not restarted.");
      return next;
    }
  }
  async reconcileTracked(limit = 8): Promise<void> {
    for (const provision of this.store.provisions().filter((item) => item.status === "created").slice(0, 8)) {
      const resource = this.store.resource(provision.resourceId);
      const hasId = resource && ((resource.provider === "vast-ai" && resource.target.instanceId) || (resource.provider === "runpod" && resource.target.podId));
      if (resource && !hasId && provision.providerResourceId) this.store.assignProvisionedInstance(resource.id, provision.providerResourceId, provision.expiresAt);
    }
    for (const resource of this.store.resources().filter((item) => item.instanceExpiresAt && item.instanceExpiresAt <= this.now() && ["configured", "termination-requested"].includes(item.instanceState))) {
      const secret = this.store.secret(resource.id);
      if (!secret || !this.adapter(resource.provider).capabilities.operations.includes("terminate_instance")) continue;
      try {
        if (resource.instanceState === "configured") {
          await this.adapter(resource.provider).terminate(resource, secret);
          this.store.patchResource(resource.id, { instanceState: "termination-requested", billingStop: "not-checked" });
        } else {
          const checked = await this.adapter(resource.provider).verifyBillingStopped(resource, secret);
          this.store.patchResource(resource.id, { billingStop: checked.state, ...(checked.state === "resource-absent" ? { instanceState: "terminated" } : {}) });
        }
      } catch { this.store.patchResource(resource.id, { instanceState: "unknown", billingStop: "unknown" }); }
    }
    for (const experiment of this.store.allExperiments().filter((item) => !item.trackingReleasedAt && ACTIVE.has(item.status)
      && (!item.restoredHold || this.now() >= item.expiresAt)).slice(0, Math.max(1, Math.min(limit, 32)))) await this.syncOne(experiment);
  }
  async call(botId: string, args: ToolArgs, stillActive: () => void = () => {}): Promise<Record<string, unknown>> {
    switch (args.action) {
      case "list_compute_resources": return this.listResources(botId);
      case "list_experiments": return this.listExperiments(botId);
      case "submit_experiment": return this.submit(botId, args, stillActive);
      case "get_experiment_status": return { experiment: await this.status(botId, args.experimentId) };
      case "read_experiment_logs": return await this.logs(botId, args.experimentId);
      case "get_experiment_cost": return await this.getCost(botId, args.experimentId);
      case "cancel_experiment": return await this.cancelJob(botId, args.experimentId);
      default: throw new ResearchError("invalid_request", "The requested compute action is not available.");
    }
  }
}
