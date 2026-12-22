import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../atomic.ts";
import { ResearchError } from "../errors.ts";
import { computePolicySchema, computeResourceSchema, computeSecretsSchema, computeSettingsSchema, experimentSchema, experimentsSchema, provisionOperationSchema, type ComputePolicy, type ComputeResource, type ComputeResourceInput, type ComputeSettings, type Experiment, type ProvisionOperation } from "./schemas.ts";

class PrivateFile<T> {
  private readonly path: string;
  private readonly schema: { parse(value: unknown): T };
  private readonly empty: T;
  constructor(path: string, schema: { parse(value: unknown): T }, empty: T) { this.path = path; this.schema = schema; this.empty = empty; }
  load(): T {
    if (!existsSync(this.path)) return this.empty;
    const stat = lstatSync(this.path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error("not owner-private");
    if (stat.size > 12_000_000) throw new Error("file too large");
    return this.schema.parse(JSON.parse(readFileSync(this.path, "utf8")));
  }
  save(value: T): void { writeFileAtomic(this.path, JSON.stringify(value), { mode: 0o600 }); }
}

const clone = <T,>(value: T): T => structuredClone(value);

export class ComputeStore {
  private readonly settingsFile: PrivateFile<ReturnType<typeof computeSettingsSchema.parse>>;
  private readonly secretsFile: PrivateFile<ReturnType<typeof computeSecretsSchema.parse>>;
  private readonly experimentsFile: PrivateFile<ReturnType<typeof experimentsSchema.parse>>;
  private settings: ComputeSettings = { version: 1, resources: [], policies: [], provisions: [] };
  private secrets: Record<string, string> = {};
  private experiments: Experiment[] = [];
  private failure: string | undefined;
  private readonly now: () => number;
  private readonly directory: string;

  constructor(directory: string, now: () => number = Date.now) {
    this.now = now;
    this.directory = directory;
    this.settingsFile = new PrivateFile(join(directory, "research-compute.json"), computeSettingsSchema, this.settings);
    this.secretsFile = new PrivateFile(join(directory, "research-compute-secrets.json"), computeSecretsSchema, { version: 1, secrets: {} });
    this.experimentsFile = new PrivateFile(join(directory, "research-experiments.json"), experimentsSchema, { version: 1, experiments: [] });
    this.reload();
  }

  /** Reads the three files again, replacing everything held in memory. */
  reload(): void {
    const directory = this.directory, now = this.now;
    this.failure = undefined;
    this.settings = { version: 1, resources: [], policies: [], provisions: [] }; this.secrets = {}; this.experiments = [];
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (lstatSync(realpathSync(directory)).mode & 0o077) !== 0) throw new Error("not private");
      this.settings = computeSettingsSchema.parse(this.settingsFile.load());
      this.secrets = computeSecretsSchema.parse(this.secretsFile.load()).secrets;
      this.experiments = experimentsSchema.parse(this.experimentsFile.load()).experiments;
      if (this.settings.provisions.some((item) => item.status === "submitting")) {
        const provisions = this.settings.provisions.map((item): ProvisionOperation => item.status === "submitting" ? { ...item, status: "unknown", updatedAt: now(), error: "The server stopped during instance provisioning; provider creation may or may not have succeeded." } : item);
        this.settingsFile.save({ ...this.settings, provisions }); this.settings = { ...this.settings, provisions };
      }
    } catch {
      this.failure = "Compute storage is unavailable because a private file is unsafe or malformed.";
      this.settings = { version: 1, resources: [], policies: [], provisions: [] }; this.secrets = {}; this.experiments = [];
    }
  }

  status(): { ok: true } | { ok: false; reason: string } { return this.failure ? { ok: false, reason: this.failure } : { ok: true }; }
  private writable(): void { if (this.failure) throw new ResearchError("store_unavailable", this.failure); }
  /** Everything but the secrets. */
  ledger(): { settings: ComputeSettings; experiments: Experiment[] } { return clone({ settings: this.settings, experiments: this.experiments }); }
  secretValues(): string[] { return Object.values(this.secrets); }
  resources(): ComputeResource[] { return clone(this.settings.resources); }
  resource(id: string): ComputeResource | undefined { const value = this.settings.resources.find((item) => item.id === id); return value && clone(value); }
  policy(botId: string, environmentId: string, projectId: string): ComputePolicy | undefined { const value = this.settings.policies.find((item) => item.botId === botId && item.environmentId === environmentId && item.projectId === projectId); return value && clone(value); }
  secret(resourceId: string): string | undefined { return this.secrets[resourceId]; }
  allExperiments(): Experiment[] { return clone(this.experiments); }
  provisions(): ProvisionOperation[] { return clone(this.settings.provisions); }
  provision(id: string): ProvisionOperation | undefined { const value = this.settings.provisions.find((item) => item.id === id); return value && clone(value); }
  experiment(id: string): Experiment | undefined { const value = this.experiments.find((item) => item.id === id); return value && clone(value); }
  experimentsFor(botId: string, environmentId: string, projectId: string): Experiment[] { return clone(this.experiments.filter((item) => item.botId === botId && item.environmentId === environmentId && item.projectId === projectId)); }

  putResource(input: ComputeResourceInput): ComputeResource {
    this.writable();
    const id = input.id ?? `cr_${randomBytes(8).toString("hex")}`;
    const existing = this.settings.resources.find((item) => item.id === id);
    if (existing && existing.provider !== input.provider) throw new ResearchError("invalid_resource", "A resource ID cannot be changed to a different provider.");
    if (this.settings.provisions.some((item) => item.resourceId === id && ["submitting", "unknown"].includes(item.status))) {
      throw new ResearchError("invalid_state", "A provisioning request for this resource is still unresolved. Reconcile it before editing the profile.");
    }
    const credential = "credential" in input ? input.credential : undefined;
    const raw = { ...input } as Record<string, unknown>;
    delete raw.credential;
    const targetId = input.provider === "vast-ai" ? input.target.instanceId : input.provider === "runpod" ? input.target.podId : undefined;
    if (targetId && this.settings.resources.some((item) => item.id !== id && item.provider === input.provider
      && (item.provider === "vast-ai" ? item.target.instanceId : item.provider === "runpod" ? item.target.podId : undefined) === targetId)) {
      throw new ResearchError("invalid_resource", "That provider instance is already tracked by another resource profile.");
    }
    const priorTargetId = existing?.provider === "vast-ai" ? existing.target.instanceId : existing?.provider === "runpod" ? existing.target.podId : undefined;
    const sameProviderResource = Boolean(existing && existing.provider === input.provider && targetId === priorTargetId);
    const lifecycle = sameProviderResource && existing
      ? { instanceState: existing.instanceState, billingStop: existing.billingStop, ...(existing.instanceExpiresAt ? { instanceExpiresAt: existing.instanceExpiresAt } : {}) }
      : targetId || ((input.provider === "vast-ai" || input.provider === "runpod") && input.provisioning)
        ? { instanceState: "configured" as const, billingStop: targetId ? "not-checked" as const : "not-applicable" as const }
        : { instanceState: "not-applicable" as const, billingStop: "not-applicable" as const };
    const value = computeResourceSchema.parse({ ...raw, id, ...lifecycle });
    const oldSecret = this.secrets[id];
    const nextSecrets = { ...this.secrets };
    if (credential) nextSecrets[id] = credential;
    if (!credential && !oldSecret && value.provider !== "ssh" && value.provider !== "colab") throw new ResearchError("credential_required", "A provider credential must be set by the owner before saving this resource.");
    if (value.provider === "ssh" && !value.target.identityFile) throw new ResearchError("credential_required", "An owner-selected SSH identity file is required.");
    if (value.provider === "ssh" || value.provider === "colab") delete nextSecrets[id];
    const next = [...this.settings.resources.filter((item) => item.id !== id), value];
    this.settingsFile.save({ ...this.settings, resources: next });
    if (credential || oldSecret) this.secretsFile.save({ version: 1, secrets: nextSecrets });
    this.settings = { ...this.settings, resources: next }; this.secrets = nextSecrets;
    return clone(value);
  }

  removeResource(id: string): void {
    this.writable();
    const resource = this.settings.resources.find((item) => item.id === id);
    if (resource && (resource.provider === "vast-ai" || resource.provider === "runpod")) {
      const providerResourceId = resource.provider === "vast-ai" ? resource.target.instanceId : resource.target.podId;
      if (providerResourceId && (resource.instanceState !== "terminated" || resource.billingStop !== "resource-absent")) {
        throw new ResearchError("instance_live", "A cloud resource profile cannot be removed until the provider confirms the instance is absent and billing has stopped.");
      }
    }
    const active = this.experiments.some((item) => item.resourceId === id && ["reserved", "submitting", "running", "stalled", "unknown"].includes(item.status));
    if (active || this.settings.provisions.some((item) => item.resourceId === id && ["submitting", "unknown"].includes(item.status))) throw new ResearchError("active_experiments", "The resource has an active or unknown experiment or instance request. Reconcile it before removing the profile.");
    const next = this.settings.resources.filter((item) => item.id !== id);
    const policies = this.settings.policies.map((policy) => ({ ...policy, allowedResourceIds: policy.allowedResourceIds.filter((resourceId) => resourceId !== id) }));
    const secrets = { ...this.secrets }; delete secrets[id];
    this.settingsFile.save({ ...this.settings, resources: next, policies }); this.secretsFile.save({ version: 1, secrets });
    this.settings = { ...this.settings, resources: next, policies }; this.secrets = secrets;
  }
  patchResource(id: string, patch: Partial<Pick<ComputeResource, "instanceState" | "billingStop">>): ComputeResource {
    this.writable();
    const current = this.resource(id);
    if (!current) throw new ResearchError("invalid_resource", "No compute resource has that ID.", { status: 404 });
    const next = this.settings.resources.map((item) => item.id === id ? computeResourceSchema.parse({ ...item, ...patch }) : item);
    this.settingsFile.save({ ...this.settings, resources: next }); this.settings = { ...this.settings, resources: next };
    return clone(next.find((item) => item.id === id)!);
  }
  assignProvisionedInstance(resourceId: string, providerResourceId: string, expiresAt: number): ComputeResource {
    this.writable();
    const current = this.resource(resourceId);
    if (!current || (current.provider !== "vast-ai" && current.provider !== "runpod")) throw new ResearchError("invalid_resource", "No provisionable cloud resource has that ID.", { status: 404 });
    const target = current.provider === "vast-ai" ? { ...current.target, instanceId: providerResourceId } : { ...current.target, podId: providerResourceId };
    const value = computeResourceSchema.parse({ ...current, target, instanceState: "configured", billingStop: "not-checked", instanceExpiresAt: expiresAt });
    const next = this.settings.resources.map((item) => item.id === resourceId ? value : item);
    this.settingsFile.save({ ...this.settings, resources: next }); this.settings = { ...this.settings, resources: next };
    return clone(value);
  }
  beginProvision(input: Omit<ProvisionOperation, "id" | "createdAt" | "updatedAt">): { operation: ProvisionOperation; duplicate: boolean } {
    this.writable();
    const existing = this.settings.provisions.find((item) => item.botId === input.botId && item.environmentId === input.environmentId && item.projectId === input.projectId && item.clientRequestId === input.clientRequestId);
    if (existing) {
      if (existing.requestHash !== input.requestHash || existing.resourceId !== input.resourceId || existing.provider !== input.provider) throw new ResearchError("idempotency_conflict", "The provisioning clientRequestId is already associated with another request.");
      return { operation: clone(existing), duplicate: true };
    }
    const operation = provisionOperationSchema.parse({ ...input, id: `cp_${randomBytes(8).toString("hex")}`, createdAt: this.now(), updatedAt: this.now() });
    const next = [...this.settings.provisions, operation];
    this.settingsFile.save({ ...this.settings, provisions: next }); this.settings = { ...this.settings, provisions: next };
    return { operation: clone(operation), duplicate: false };
  }
  patchProvision(id: string, patch: Partial<Omit<ProvisionOperation, "id" | "botId" | "environmentId" | "projectId" | "resourceId" | "provider" | "clientRequestId" | "requestHash" | "createdAt">>): ProvisionOperation {
    this.writable();
    if (!this.provision(id)) throw new ResearchError("invalid_resource", "No provisioning operation has that ID.", { status: 404 });
    const next = this.settings.provisions.map((item) => item.id === id ? provisionOperationSchema.parse({ ...item, ...patch, updatedAt: this.now() }) : item);
    this.settingsFile.save({ ...this.settings, provisions: next }); this.settings = { ...this.settings, provisions: next };
    return clone(next.find((item) => item.id === id)!);
  }

  putPolicy(input: ComputePolicy): ComputePolicy {
    this.writable();
    const policy = computePolicySchema.parse(input);
    for (const id of policy.allowedResourceIds) {
      const resource = this.resource(id);
      if (!resource || resource.botId !== policy.botId || resource.environmentId !== policy.environmentId || resource.projectId !== policy.projectId) throw new ResearchError("resource_scope", "Every allowed resource must belong to this Bot, environment and project.");
    }
    const next = [...this.settings.policies.filter((item) => !(item.botId === policy.botId && item.environmentId === policy.environmentId && item.projectId === policy.projectId)), policy];
    this.settingsFile.save({ ...this.settings, policies: next }); this.settings = { ...this.settings, policies: next };
    return clone(policy);
  }

  createExperiment(input: Omit<Experiment, "id" | "createdAt" | "updatedAt">): { experiment: Experiment; duplicate: boolean } {
    this.writable();
    const existing = this.experiments.find((item) => item.botId === input.botId && item.environmentId === input.environmentId && item.projectId === input.projectId && item.clientRequestId === input.clientRequestId);
    if (existing) {
      if (existing.requestHash !== input.requestHash || existing.resourceId !== input.resourceId) throw new ResearchError("idempotency_conflict", "clientRequestId was already used for a different experiment request.");
      return { experiment: clone(existing), duplicate: true };
    }
    if (this.experiments.some((item) => item.resourceId === input.resourceId && ["reserved", "submitting", "running", "stalled", "unknown"].includes(item.status) && item.clientRequestId !== input.clientRequestId)) throw new ResearchError("resource_busy", "This resource has an active or unknown experiment, including one whose MausBot tracking was released. Reconcile or stop it before starting another.");
    const at = this.now();
    const experiment = experimentSchema.parse({ ...input, id: `exp_${randomBytes(8).toString("hex")}`, createdAt: at, updatedAt: at });
    const next = [...this.experiments, experiment];
    this.experimentsFile.save({ version: 1, experiments: next }); this.experiments = next;
    return { experiment: clone(experiment), duplicate: false };
  }

  patchExperiment(id: string, patch: Partial<Omit<Experiment, "id" | "botId" | "environmentId" | "projectId" | "resourceId" | "clientRequestId" | "requestHash" | "createdAt">>): Experiment {
    this.writable();
    const current = this.experiment(id);
    if (!current) throw new ResearchError("experiment_not_found", "No tracked experiment has that ID.", { status: 404 });
    const next = this.experiments.map((item) => item.id === id ? experimentSchema.parse({ ...item, ...patch, updatedAt: this.now() }) : item);
    this.experimentsFile.save({ version: 1, experiments: next }); this.experiments = next;
    return clone(next.find((item) => item.id === id)!);
  }

  fingerprint(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
  untrack(id: string): Experiment { return this.patchExperiment(id, { trackingReleasedAt: this.now() }); }
}
