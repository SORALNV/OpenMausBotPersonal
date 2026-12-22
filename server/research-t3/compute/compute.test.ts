import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ResearchError } from "../errors.ts";
import { researchFixture, type ResearchFixture } from "../testing/harness.ts";
import { computeAdapter } from "./adapters.ts";
import type { ComputePolicy, ComputeResource, Experiment } from "./schemas.ts";

const open: ResearchFixture[] = [];
afterEach(async () => { for (const fixture of open.splice(0)) await fixture.close(); });

type FakeRemote = { launches: number; cancels: number; state: string; logs: string };
function sshAdapter(remote: FakeRemote, failLaunch = false) {
  return { sshRun: async (_resource: Extract<ComputeResource, { provider: "ssh" }>, command: string) => {
    if (command.includes("stdout.log")) return remote.logs;
    if (command.includes("kill -TERM")) { remote.cancels++; return "accepted"; }
    if (command.includes("exit-code")) return remote.state;
    if (command.includes("run.sh")) {
      remote.launches++;
      if (failLaunch) throw new ResearchError("compute_unreachable", "fixture disconnected", { outcomeUnknown: true });
      remote.state = "running";
      return "accepted";
    }
    return "fixture-host";
  } };
}

async function setup(options: { remote?: FakeRemote; failLaunch?: boolean; fetch?: typeof fetch } = {}) {
  const remote = options.remote ?? { launches: 0, cancels: 0, state: "running", logs: "" };
  const f = await researchFixture({ host: { computeAdapter: { ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.remote || options.failLaunch ? sshAdapter(remote, options.failLaunch) : {}) } } });
  open.push(f);
  await f.connect();
  await f.host.service.bind("bot-a", { projectId: "proj-1" });
  return { f, remote };
}

function saveSsh(f: ResearchFixture, name = "Remote Linux") {
  const identityFile = join(f.root, "id_ed25519");
  const knownHostsFile = join(f.root, "known_hosts");
  writeFileSync(identityFile, "fixture-private-key", { mode: 0o600 });
  writeFileSync(knownHostsFile, "[example.test]:22 ssh-ed25519 fixture-host-key\n", { mode: 0o600 });
  chmodSync(identityFile, 0o600);
  const resource = f.host.compute.saveResource({ botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", name, provider: "ssh",
    target: { host: "example.test", port: 22, username: "sora", platform: "linux", knownHostsFile, identityFile, jobRoot: "/tmp/omb-jobs", allowedExecutables: ["python"] },
    hourlyRateUsd: 1, ancillaryReserveUsd: 0, maxJobUsd: 50, enabled: true });
  return resource;
}

function savePolicy(f: ResearchFixture, resourceIds: string[], over: Partial<ComputePolicy> = {}) {
  return f.host.compute.savePolicy({ botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", allowedResourceIds: resourceIds,
    allowBotSubmit: true, allowPaidProvisioning: false, autoStopOnBudget: false, stallAfterMinutes: 60, periodDays: 30,
    periodBudgetUsd: 100, maxJobUsd: 50, maxRuntimeSeconds: 3600, maxConcurrentJobs: 1, maxInstances: 1, ...over });
}

const submit = (resourceId: string, over: Record<string, unknown> = {}) => ({ action: "submit_experiment", resourceId, clientRequestId: "fixture-request-1", title: "fixture job", argv: ["python", "-c", "print('ok')"], ttlSeconds: 1800, ...over });

describe("compute adapters", () => {
  it("declares only available operations and refuses Colab automation", async () => {
    const { f } = await setup();
    const capabilities = f.host.compute.capabilities();
    expect(capabilities.find((item) => item.provider === "ssh")?.operations).toContain("submit_job");
    expect(capabilities.find((item) => item.provider === "ssh")?.operations).not.toContain("create_instance");
    expect(capabilities.find((item) => item.provider === "vast-ai")?.operations).toContain("terminate_instance");
    expect(capabilities.find((item) => item.provider === "runpod")?.operations).toContain("verify_billing_stopped");
    expect(capabilities.find((item) => item.provider === "colab")).toMatchObject({ operations: [], manualOnlyReason: expect.stringContaining("No supported public") });
    const resource = saveSsh(f);
    await expect(computeAdapter("colab").submit(resource, undefined, {} as Experiment, ["python"])).rejects.toMatchObject({ code: "unsupported" });
    await expect(computeAdapter("ssh").createInstance(resource, "", "request")).rejects.toMatchObject({ code: "unsupported" });
  });

  it("checks provider pricing before RunPod provisioning and returns an idempotent result without a second create", async () => {
    const requests: Array<{ url: string; method: string; key?: string }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input); const method = init?.method ?? "GET"; requests.push({ url, method, key: new Headers(init?.headers).get("Idempotency-Key") ?? undefined });
      if (url.includes("/catalog/gpus/")) return Response.json({ price: { secure: 0.2, community: 0.3 } });
      if (url.endsWith("/v2/pods") && method === "POST") return Response.json({ id: "pod-fixture-1" }, { status: 201 });
      throw new Error(`unexpected provider fixture call: ${method} ${url}`);
    };
    const { f } = await setup({ fetch: fetcher });
    const resource = f.host.compute.saveResource({ botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", name: "RunPod template", provider: "runpod",
      target: { jobRoot: "/workspace/.omb-jobs", allowedExecutables: ["python"] },
      provisioning: { name: "fixture", image: "owner/image:tag", gpuId: "NVIDIA RTX A4000", gpuCount: 1, containerDiskGb: 20, volumeGb: 0 },
      credential: "runpod-fixture-token-123456", hourlyRateUsd: 0.35, ancillaryReserveUsd: 0.1, maxJobUsd: 20, enabled: true });
    savePolicy(f, [resource.id], { allowPaidProvisioning: false });
    const blocked = await f.host.compute.createInstance({ resourceId: resource.id, clientRequestId: "provision-1", confirmCharges: true, estimatedMaxCostUsd: 2, ttlSeconds: 1800 }).catch((error: unknown) => error);
    expect(blocked).toMatchObject({ code: "confirmation_required" });
    expect(requests).toHaveLength(0);
    savePolicy(f, [resource.id], { allowPaidProvisioning: true });
    await expect(f.host.compute.createInstance({ resourceId: resource.id, clientRequestId: "provision-too-large", confirmCharges: true, estimatedMaxCostUsd: 20.01, ttlSeconds: 1800 }))
      .rejects.toMatchObject({ code: "job_budget_exceeded" });
    f.host.compute.saveResource({ id: resource.id, botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", name: "RunPod template", provider: "runpod",
      target: { jobRoot: "/workspace/.omb-jobs", allowedExecutables: ["python"] },
      provisioning: { name: "fixture", image: "owner/image:tag", gpuId: "NVIDIA RTX A4000", gpuCount: 1, containerDiskGb: 20, volumeGb: 0 },
      hourlyRateUsd: 0.25, ancillaryReserveUsd: 0.1, maxJobUsd: 20, enabled: true });
    await expect(f.host.compute.createInstance({ resourceId: resource.id, clientRequestId: "provision-price-mismatch", confirmCharges: true, estimatedMaxCostUsd: 2, ttlSeconds: 1800 }))
      .rejects.toMatchObject({ code: "job_budget_exceeded" });
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(0);
    f.host.compute.saveResource({ id: resource.id, botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", name: "RunPod template", provider: "runpod",
      target: { jobRoot: "/workspace/.omb-jobs", allowedExecutables: ["python"] },
      provisioning: { name: "fixture", image: "owner/image:tag", gpuId: "NVIDIA RTX A4000", gpuCount: 1, containerDiskGb: 20, volumeGb: 0 },
      hourlyRateUsd: 0.35, ancillaryReserveUsd: 0.1, maxJobUsd: 20, enabled: true });
    const created = await f.host.compute.createInstance({ resourceId: resource.id, clientRequestId: "provision-1", confirmCharges: true, estimatedMaxCostUsd: 2, ttlSeconds: 1800 });
    const duplicate = await f.host.compute.createInstance({ resourceId: resource.id, clientRequestId: "provision-1", confirmCharges: true, estimatedMaxCostUsd: 2, ttlSeconds: 1800 });
    expect(created).toMatchObject({ duplicate: false, operation: { status: "created", providerResourceId: "pod-fixture-1" } });
    expect(duplicate).toMatchObject({ duplicate: true, operation: { providerResourceId: "pod-fixture-1" } });
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);
    expect(() => f.host.compute.removeResource(resource.id)).toThrow(expect.objectContaining({ code: "instance_live" }));
    const second = f.host.compute.saveResource({ botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", name: "Second RunPod template", provider: "runpod",
      target: { jobRoot: "/workspace/.omb-jobs", allowedExecutables: ["python"] },
      provisioning: { name: "fixture-2", image: "owner/image:tag", gpuId: "NVIDIA RTX A4000", gpuCount: 1, containerDiskGb: 20, volumeGb: 0 },
      credential: "runpod-fixture-token-234567", hourlyRateUsd: 0.35, ancillaryReserveUsd: 0.1, maxJobUsd: 20, enabled: true });
    savePolicy(f, [resource.id, second.id], { allowPaidProvisioning: true });
    await expect(f.host.compute.createInstance({ resourceId: second.id, clientRequestId: "provision-second", confirmCharges: true, estimatedMaxCostUsd: 2, ttlSeconds: 1800 }))
      .rejects.toMatchObject({ code: "instance_limit" });
    expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);
    expect(requests.find((request) => request.method === "POST")?.key).toMatch(/^omb-[a-f0-9]{60}$/u);
    expect(f.host.compute.ownerResources("bot-a").resources[0]).not.toHaveProperty("credential");
    expect(JSON.stringify(f.host.compute.ownerResources("bot-a"))).not.toContain("runpod-fixture-token");
    expect(() => f.host.compute.saveResource({ botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", name: "Duplicate Pod profile", provider: "runpod",
      target: { podId: "pod-fixture-1", jobRoot: "/workspace/.omb-jobs", allowedExecutables: ["python"] }, credential: "another-fixture-token-123456", hourlyRateUsd: 0.35, ancillaryReserveUsd: 0.1, maxJobUsd: 20, enabled: true }))
      .toThrow(expect.objectContaining({ code: "invalid_resource" }));
  });

  it("uses Vast's instance-specific endpoint before confirming absence and never trusts a list omission", async () => {
    let present = true;
    const urls: string[] = [];
    const adapter = computeAdapter("vast-ai", { fetch: async (input) => {
      const url = String(input); urls.push(url);
      if (url === "https://console.vast.ai/api/v0/instances/123/") return present ? Response.json({ instances: { id: 123 } }) : Response.json({ error: "not found" }, { status: 404 });
      if (url === "https://console.vast.ai/api/v0/instances/") return Response.json({ instances: [] });
      throw new Error(`unexpected Vast fixture call: ${url}`);
    } });
    const resource = { id: "cr_fixture", botId: "bot-a", environmentId: "env-fixture", projectId: "proj-1", name: "Vast", provider: "vast-ai" as const,
      target: { instanceId: "123", jobRoot: "/workspace/.omb-jobs", allowedExecutables: ["python"] }, hourlyRateUsd: 1, ancillaryReserveUsd: 0,
      enabled: true, instanceState: "configured" as const, billingStop: "not-checked" as const, createdAt: 1, updatedAt: 1 };
    expect(await adapter.verifyBillingStopped(resource, "vast-fixture-token-123456")).toMatchObject({ state: "unknown" });
    present = false;
    expect(await adapter.verifyBillingStopped(resource, "vast-fixture-token-123456")).toMatchObject({ state: "resource-absent" });
    expect(urls).toEqual(["https://console.vast.ai/api/v0/instances/123/", "https://console.vast.ai/api/v0/instances/123/"]);
  });
});

describe("compute safety and monitoring", () => {
  it("enforces TTL, rolling budget and resource allowlists before remote execution", async () => {
    const { f, remote } = await setup({ remote: { launches: 0, cancels: 0, state: "running", logs: "" } });
    const resource = saveSsh(f);
    savePolicy(f, [resource.id], { periodBudgetUsd: 0 });
    expect(() => f.host.compute.submit("bot-a", submit(resource.id))).toThrow(expect.objectContaining({ code: "period_budget_exceeded" }));
    savePolicy(f, [resource.id], { periodBudgetUsd: 100, maxRuntimeSeconds: 60 });
    expect(() => f.host.compute.submit("bot-a", submit(resource.id, { ttlSeconds: 61 }))).toThrow(expect.objectContaining({ code: "ttl_exceeded" }));
    savePolicy(f, [], { periodBudgetUsd: 100 });
    expect(() => f.host.compute.submit("bot-a", submit(resource.id))).toThrow(expect.objectContaining({ code: "resource_scope" }));
    expect(remote.launches).toBe(0);
  });

  it("keeps ambiguous submission unknown across restart and duplicate client IDs never relaunch", async () => {
    const remote = { launches: 0, cancels: 0, state: "unknown", logs: "" };
    const { f } = await setup({ remote, failLaunch: true });
    const resource = saveSsh(f); savePolicy(f, [resource.id]);
    const ambiguous = await f.host.internal({ botId: "bot-a", threadId: "bot-a-main", body: submit(resource.id), scopeAllows: () => true, personTurn: true, stillActive: () => {} });
    expect(ambiguous).toMatchObject({ body: { outcomeUnknown: true, note: expect.stringContaining("get_experiment_status") } });
    expect(f.host.compute.ownerExperiments("bot-a")).toMatchObject([{ status: "unknown", connectionState: "unknown" }]);
    const reopened = f.reopen();
    expect(reopened.compute.ownerExperiments("bot-a")).toMatchObject([{ status: "unknown", connectionState: "unknown" }]);
    const duplicate = await reopened.compute.submit("bot-a", submit(resource.id));
    expect(duplicate).toMatchObject({ duplicate: true, experiment: { status: "unknown" } });
    expect(() => reopened.compute.submit("bot-a", submit(resource.id, { clientRequestId: "fixture-request-2" }))).toThrow(expect.objectContaining({ code: "concurrency_limit" }));
    await reopened.compute.reconcileTracked();
    expect(remote.launches).toBe(1);
  });

  it("keeps uncertain paid provisioning reserved and blocks a new id until owner reconciliation", async () => {
    const calls: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input); const method = init?.method ?? "GET"; calls.push(`${method} ${url}`);
      if (url.includes("/catalog/gpus/")) return Response.json({ price: { secure: 0.2, community: 0.3 } });
      if (url.endsWith("/v2/pods") && method === "POST") throw new Error("fixture connection lost after request");
      throw new Error(`unexpected provider fixture call: ${method} ${url}`);
    };
    const { f } = await setup({ fetch: fetcher });
    const resource = f.host.compute.saveResource({ botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", name: "RunPod template", provider: "runpod",
      target: { jobRoot: "/workspace/.omb-jobs", allowedExecutables: ["python"] },
      provisioning: { name: "fixture", image: "owner/image:tag", gpuId: "NVIDIA RTX A4000", gpuCount: 1, containerDiskGb: 20, volumeGb: 0 },
      credential: "runpod-fixture-token-123456", hourlyRateUsd: 0.35, ancillaryReserveUsd: 0.1, maxJobUsd: 20, enabled: true });
    savePolicy(f, [resource.id], { allowPaidProvisioning: true });
    const request = { resourceId: resource.id, clientRequestId: "provision-uncertain", confirmCharges: true as const, estimatedMaxCostUsd: 2, ttlSeconds: 1800 };
    await expect(f.host.compute.createInstance(request)).rejects.toMatchObject({ outcomeUnknown: true });
    const operation = f.host.compute.ownerProvisions("bot-a")[0]!;
    expect(operation).toMatchObject({ status: "unknown", clientRequestId: request.clientRequestId });
    const count = calls.length;
    await expect(f.host.compute.createInstance({ ...request, clientRequestId: "provision-new-id" })).rejects.toMatchObject({ code: "resource_busy" });
    const duplicate = await f.host.compute.createInstance(request);
    expect(duplicate).toMatchObject({ duplicate: true, operation: { status: "unknown" } });
    expect(calls).toHaveLength(count);
    const reopened = f.reopen();
    expect(reopened.compute.ownerProvisions("bot-a")[0]).toMatchObject({ status: "unknown" });
    const resolved = await reopened.compute.resolveProvision(operation.id, { kind: "provider-absent" });
    expect(resolved).toMatchObject({ operation: { status: "resolved-absent" }, resolution: "provider-absent" });
  });

  it("reconciles OOM/NaN failures and sends one event only to the bound Bot main conversation", async () => {
    const remote = { launches: 0, cancels: 0, state: "running", logs: "OMB_PROGRESS epoch-1\n" };
    const { f } = await setup({ remote });
    const resource = saveSsh(f); savePolicy(f, [resource.id]);
    await f.host.compute.submit("bot-a", submit(resource.id));
    remote.state = "failed"; remote.logs = "NaN in loss: OMB_METRIC {\"loss\":NaN}\n";
    f.clock.now += 61_000;
    await f.host.compute.reconcileTracked();
    f.clock.now += 61_000;
    await f.host.compute.reconcileTracked();
    const messages = f.omb.messages.get("bot-a-main") ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toContain("Compute experiment");
    expect(f.omb.messages.get("bot-b-main") ?? []).toHaveLength(0);
    expect(f.omb.messages.has("room-thread")).toBe(false);
    expect(f.host.compute.ownerExperiments("bot-a")[0]).toMatchObject({ status: "failed", connectionState: "connected", metricHistory: [{ values: { loss: null } }] });
  });

  it("returns the end of a long log, redacted, not its first 600 characters", async () => {
    const remote = { launches: 0, cancels: 0, state: "running", logs: "" };
    const { f } = await setup({ remote });
    const resource = saveSsh(f); savePolicy(f, [resource.id]);
    await f.host.compute.submit("bot-a", submit(resource.id));
    const experiment = f.host.compute.ownerExperiments("bot-a")[0]!;
    remote.logs = `${"progress line\n".repeat(200)}API_KEY=abcdefgh-secret-value\nDONE-MARKER\n`;
    const logs = await f.host.compute.logs("bot-a", experiment.id);
    expect(logs.text).toContain("DONE-MARKER");
    expect(logs.text).not.toContain("abcdefgh-secret-value");
    expect(logs.text).toContain("API_KEY=[redacted]");
    expect(logs.text.length).toBeGreaterThan(600);
  });

  it("keeps cancel, terminate, billing verification and untrack as separate actions", async () => {
    let podExists = true;
    const calls: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input); const method = init?.method ?? "GET"; calls.push(`${method} ${url}`);
      if (url.endsWith("/exec") && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { command: string[] };
        return Response.json({ stdout: body.command.join(" ").includes("kill -TERM") ? "accepted" : body.command.join(" ").includes("run.sh") ? "accepted" : "running", exitCode: 0 });
      }
      if (url.endsWith("/pods/pod-fixture-live") && method === "DELETE") { podExists = false; return Response.json({ id: "pod-fixture-live" }); }
      if (url.endsWith("/pods/pod-fixture-live") && method === "GET") return podExists ? Response.json({ id: "pod-fixture-live" }) : Response.json({ error: "not found" }, { status: 404 });
      throw new Error(`unexpected provider fixture call: ${method} ${url}`);
    };
    const { f } = await setup({ fetch: fetcher });
    const resource = f.host.compute.saveResource({ botId: "bot-a", environmentId: f.fake.environmentId, projectId: "proj-1", name: "RunPod", provider: "runpod",
      target: { podId: "pod-fixture-live", jobRoot: "/workspace/.omb-jobs", allowedExecutables: ["python"] }, credential: "runpod-fixture-token-123456", hourlyRateUsd: 0.2, ancillaryReserveUsd: 0, maxJobUsd: 20, enabled: true });
    savePolicy(f, [resource.id]);
    const started = await f.host.compute.submit("bot-a", submit(resource.id));
    const expId = (started.experiment as { id: string }).id;
    const cancelled = await f.host.compute.ownerCancel(expId);
    expect(cancelled).toMatchObject({ cancellationAccepted: true, instanceTerminated: false, experiment: { status: "unknown" } });
    expect(calls.filter((call) => call.endsWith("/exec"))).toHaveLength(2);
    await f.host.compute.ownerTerminateResource(resource.id, true);
    expect(calls.filter((call) => call.startsWith("DELETE "))).toHaveLength(1);
    expect(f.host.compute.ownerResources("bot-a").resources[0]).toMatchObject({ instanceState: "termination-requested", billingStop: "not-checked" });
    const verified = await f.host.compute.ownerVerifyResourceBilling(resource.id);
    expect(verified).toMatchObject({ verification: { state: "resource-absent" }, resource: { instanceState: "terminated", billingStop: "resource-absent" } });
    const requestsBeforeUntrack = calls.length;
    f.host.compute.ownerUntrack(expId);
    expect(calls).toHaveLength(requestsBeforeUntrack);
    expect(f.host.compute.ownerExperiments("bot-a")[0]?.trackingReleasedAt).toBeTypeOf("number");
  });
});
