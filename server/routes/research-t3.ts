import { z } from "zod";
import type { listBackups, restoreBundle, writeBackup } from "../research-t3/backup.ts";
import { isResearchError, ResearchError } from "../research-t3/errors.ts";
import type { Health } from "../research-t3/health.ts";
import { maskOutput } from "../research-t3/output-redaction.ts";
import { modelPolicyInputSchema, modelSelectionSchema, runtimeModeSchema } from "../research-t3/schemas.ts";
import type { ResearchT3Service } from "../research-t3/service.ts";
import type { StoreStatus } from "../research-t3/store.ts";
import type { ComputeService } from "../research-t3/compute/service.ts";
import { computeCreateInstanceSchema, computePolicySchema, computeResourceInputSchema } from "../research-t3/compute/schemas.ts";
import { fromPairedDevice } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const connectBody = z.strictObject({ confirmEnvironmentChange: z.boolean().optional() });
const disconnectBody = z.strictObject({});
const pruneBody = z.strictObject({ olderThanDays: z.number().int().min(0).max(3650).optional(), botId: z.string().min(1).max(160).optional() });
const bindBody = z.strictObject({ projectId: z.string().min(1).max(300), expectedRevision: z.number().int().min(0).optional(), runtimeMode: runtimeModeSchema.optional(),
  purpose: z.string().max(2000).nullable().optional(), modelPolicy: modelPolicyInputSchema.nullable().optional() });
const messageBody = z.strictObject({ message: z.string().min(1).max(4000) });
const switchBody = z.strictObject({ modelSelection: modelSelectionSchema, strategy: z.enum(["same-thread", "handoff"]) });

const backupBody = z.strictObject({});
const restoreBody = z.strictObject({ bundle: z.string().min(1).max(200), dryRun: z.boolean(), overwrite: z.boolean().optional() });

export interface ResearchRecovery {
  researchStatus(): StoreStatus;
  computeStatus(): StoreStatus;
  health(): Promise<Health>;
  listBackups(): ReturnType<typeof listBackups>;
  createBackup(): ReturnType<typeof writeBackup>;
  restore(name: string, opts: { dryRun: boolean; overwrite?: boolean }): ReturnType<typeof restoreBundle>;
}
/** These answer while storage is damaged: they are how the owner sees it and repairs it. */
const ALWAYS_ANSWERS = new Set(["/api/research-t3", "/api/research-t3/health", "/api/research-t3/backups", "/api/research-t3/restore"]);

const masked = <T extends { items: unknown[] }>(read: T) => {
  let count = 0;
  const items = (read.items as Array<{ text: string }>).map((item) => { const out = maskOutput(item.text); count += out.redactions; return { ...item, text: out.text }; });
  return { ...read, items, redaction: { applied: true, count } };
};

const binding = (value: ReturnType<ResearchT3Service["bindingFor"]>) => value && ({ botId: value.botId, projectId: value.projectId, workspacePath: value.workspacePath, enabled: value.enabled,
  runtimeMode: value.runtimeMode, ...(value.purpose !== undefined ? { purpose: value.purpose } : {}), ...(value.modelPolicy ? { modelPolicy: value.modelPolicy } : {}),
  ...(value.disabledReason ? { disabledReason: value.disabledReason } : {}), revision: value.revision, createdAt: value.createdAt, updatedAt: value.updatedAt });

/** Owner-only settings for the research T3 integration. Nothing here returns the credential; a Bot has no way to reach it. */
export function createResearchT3Routes(deps: { service: ResearchT3Service; compute: ComputeService; recovery: ResearchRecovery }): RouteHandler {
  const { service, compute, recovery } = deps;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const bound = path.match(/^\/api\/bots\/([\w-]+)\/research-binding$/u);
    const botTasks = path.match(/^\/api\/bots\/([\w-]+)\/research-tasks$/u);
    const botComputePolicy = path.match(/^\/api\/bots\/([\w-]+)\/research-compute-policy$/u);
    const computeResource = path.match(/^\/api\/research-compute\/resources\/([a-z0-9_]+)$/u);
    const computeResourceAction = path.match(/^\/api\/research-compute\/resources\/([a-z0-9_]+)\/(create-instance|terminate|verify-billing-stopped)$/u);
    const computeAction = path.match(/^\/api\/research-compute\/experiments\/(exp_[0-9a-f]{16})\/(cancel|terminate-instance|verify-billing-stopped|untrack)$/u);
    const provisionReconcile = path.match(/^\/api\/research-compute\/provisions\/(cp_[0-9a-f]{16})\/reconcile$/u);
    if (path !== "/api/research-t3" && !path.startsWith("/api/research-t3/") && !path.startsWith("/api/research-compute/") && !bound && !botTasks && !botComputePolicy) return PASS;
    // Security: a paired phone holds admin scope on loopback, so the scope alone does not prove the owner is at this app.
    if (fromPairedDevice(req, auth) || !auth.scopes.includes("admin")) return json(res, 403, { error: "Owner scope required", code: "owner_required" });
    res.setHeader("Cache-Control", "no-store");
    const body = async <S extends z.ZodType>(schema: S): Promise<z.infer<S>> => {
      const parsed = schema.safeParse(method === "GET" || method === "DELETE" ? {} : (await readBody(req, 20_000)) ?? {});
      if (!parsed.success) throw new ResearchError("invalid_request", "The request body is not valid.");
      return parsed.data;
    };
    try {
      // A damaged ledger reads as empty: refuse rather than answer "no tasks" or "no binding".
      const stored = ALWAYS_ANSWERS.has(path) ? { ok: true as const } : path.startsWith("/api/research-compute/") || botComputePolicy ? recovery.computeStatus() : recovery.researchStatus();
      if (!stored.ok) throw new ResearchError("store_unavailable", stored.reason);
      if (path === "/api/research-t3/health" && method === "GET") return json(res, 200, await recovery.health());
      if (path === "/api/research-t3/backups") {
        if (method === "GET") return json(res, 200, { backups: recovery.listBackups() });
        if (method === "POST") { await body(backupBody); return json(res, 200, { backup: recovery.createBackup() }); }
        return json(res, 405, { error: "method not allowed" });
      }
      if (path === "/api/research-t3/restore" && method === "POST") {
        const input = await body(restoreBody);
        return json(res, 200, recovery.restore(input.bundle, { dryRun: input.dryRun, ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }) }));
      }
      if (bound) {
        const botId = bound[1]!;
        if (method === "GET") return json(res, 200, { binding: binding(service.bindingFor(botId)) });
        if (method === "PUT") return json(res, 200, { binding: binding(await service.bind(botId, await body(bindBody))) });
        if (method === "DELETE") return json(res, 200, { binding: binding(service.unbind(botId)) });
        return json(res, 405, { error: "method not allowed" });
      }
      if (botTasks) {
        if (method === "GET") return json(res, 200, service.listOwnerTasks(botTasks[1]!));
        return json(res, 405, { error: "method not allowed" });
      }
      if (botComputePolicy) {
        const botId = botComputePolicy[1]!;
        if (method === "GET") return json(res, 200, compute.ownerPolicy(botId));
        if (method === "PUT") {
          const input = await body(computePolicySchema);
          if (input.botId !== botId) throw new ResearchError("invalid_request", "The Bot ID in the policy must match the route.");
          return json(res, 200, { policy: compute.savePolicy(input) });
        }
        return json(res, 405, { error: "method not allowed" });
      }
      if (path === "/api/research-compute/capabilities" && method === "GET") return json(res, 200, { providers: compute.capabilities() });
      if (path === "/api/research-compute/resources") {
        if (method === "GET") {
          const url = new URL(req.url ?? path, "http://localhost");
          return json(res, 200, compute.ownerResources(url.searchParams.get("botId") ?? undefined));
        }
        if (method === "PUT") return json(res, 200, { resource: compute.saveResource(await body(computeResourceInputSchema)) });
        return json(res, 405, { error: "method not allowed" });
      }
      if (computeResource) {
        if (method === "DELETE") { await body(z.strictObject({})); compute.removeResource(computeResource[1]!); return json(res, 200, { removed: true }); }
        return json(res, 405, { error: "method not allowed" });
      }
      if (computeResourceAction && method === "POST") {
        const [, resourceId, action] = computeResourceAction;
        if (action === "create-instance") return json(res, 200, await compute.createInstance({ ...(await body(computeCreateInstanceSchema.omit({ resourceId: true }))), resourceId }));
        if (action === "terminate") { const input = await body(z.strictObject({ confirm: z.literal(true) })); return json(res, 200, await compute.ownerTerminateResource(resourceId!, input.confirm)); }
        await body(z.strictObject({})); return json(res, 200, await compute.ownerVerifyResourceBilling(resourceId!));
      }
      if (path === "/api/research-compute/provisions" && method === "GET") {
        const url = new URL(req.url ?? path, "http://localhost");
        return json(res, 200, { provisions: compute.ownerProvisions(url.searchParams.get("botId") ?? undefined) });
      }
      if (provisionReconcile && method === "POST") {
        const input = await body(z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("provider-absent") }), z.strictObject({ kind: z.literal("adopt-resource"), providerResourceId: z.string().min(1).max(120) })]));
        return json(res, 200, await compute.resolveProvision(provisionReconcile[1]!, input));
      }
      if (path === "/api/research-compute/experiments" && method === "GET") {
        const url = new URL(req.url ?? path, "http://localhost");
        return json(res, 200, { experiments: compute.ownerExperiments(url.searchParams.get("botId") ?? undefined) });
      }
      if (computeAction && method === "POST") {
        const [, experimentId, action] = computeAction;
        if (action === "cancel") { await body(z.strictObject({})); return json(res, 200, await compute.ownerCancel(experimentId!)); }
        if (action === "terminate-instance") { const input = await body(z.strictObject({ confirm: z.literal(true) })); return json(res, 200, await compute.ownerTerminate(experimentId!, input.confirm)); }
        if (action === "verify-billing-stopped") { await body(z.strictObject({})); return json(res, 200, await compute.verifyBilling(experimentId!)); }
        await body(z.strictObject({})); return json(res, 200, { experiment: compute.ownerUntrack(experimentId!) });
      }
      if (path === "/api/research-t3") {
        if (method === "GET") return json(res, 200, service.snapshot());
        if (method === "PUT") { service.configure(await readBody(req, 20_000)); return json(res, 200, service.snapshot()); }
        return json(res, 405, { error: "method not allowed" });
      }
      if (method === "POST" && path === "/api/research-t3/connect") { await service.connect(await body(connectBody)); return json(res, 200, service.snapshot()); }
      if (method === "POST" && path === "/api/research-t3/disconnect") { await body(disconnectBody); service.disconnect(); return json(res, 200, service.snapshot()); }
      if (method === "GET" && path === "/api/research-t3/projects") return json(res, 200, await service.projects());
      if (method === "GET" && path === "/api/research-t3/capabilities") {
        const url = new URL(req.url ?? "/api/research-t3/capabilities", "http://localhost");
        return json(res, 200, await service.capabilities(url.searchParams.get("search") ?? undefined, url.searchParams.get("refresh") === "1"));
      }
      if (method === "GET" && path === "/api/research-t3/tasks") return json(res, 200, service.listAllTasks());
      if (method === "POST" && path === "/api/research-t3/tasks/prune") return json(res, 200, service.pruneTasks(await body(pruneBody)));
      const reconcile = path.match(/^\/api\/research-t3\/tasks\/([\w-]+)\/reconcile$/u);
      if (method === "POST" && reconcile) { await body(z.strictObject({})); return json(res, 200, await service.reconcileTask(reconcile[1]!)); }
      const retry = path.match(/^\/api\/research-t3\/tasks\/([\w-]+)\/retry$/u);
      if (method === "POST" && retry) { await body(z.strictObject({})); return json(res, 200, await service.retryUnknownTask(retry[1]!)); }
      const release = path.match(/^\/api\/research-t3\/tasks\/([\w-]+)\/release-tracking$/u);
      if (method === "POST" && release) { await body(z.strictObject({})); return json(res, 200, await service.releaseTracking(release[1]!)); }
      const switchModel = path.match(/^\/api\/research-t3\/tasks\/(rt_[0-9a-f]{16})\/switch$/u);
      if (method === "POST" && switchModel) {
        const input = await body(switchBody);
        return json(res, 200, await service.ownerSwitchTask(switchModel[1]!, input.modelSelection, input.strategy));
      }
      const handoff = path.match(/^\/api\/research-t3\/tasks\/(rt_[0-9a-f]{16})\/handoff$/u);
      if (method === "GET" && handoff) return json(res, 200, service.readTaskHandoff(handoff[1]!));
      const followUp = path.match(/^\/api\/research-t3\/tasks\/(rt_[0-9a-f]{16})\/(message|stop)$/u);
      if (method === "POST" && followUp) {
        const [, taskId, action] = followUp;
        if (action === "message") {
          const { message } = await body(messageBody);
          const operation = await service.sendMessage(service.ownerTask(taskId!).botId, taskId!, message);
          return json(res, 200, { ...service.ownerTask(taskId!).task, operation });
        }
        await body(z.strictObject({}));
        const { interrupt } = await service.stopTask(service.ownerTask(taskId!).botId, taskId!);
        return json(res, 200, { ...service.ownerTask(taskId!).task, interrupt });
      }
      const readOutput = path.match(/^\/api\/research-t3\/tasks\/(rt_[0-9a-f]{16})\/read$/u);
      if (method === "GET" && readOutput) {
        const after = new URL(req.url ?? path, "http://localhost").searchParams.get("after");
        if (after !== null && !/^\d{1,15}$/u.test(after)) throw new ResearchError("invalid_request", "after must be a non-negative integer.");
        return json(res, 200, masked(await service.readTask(service.ownerTask(readOutput[1]!).botId, readOutput[1]!, after === null ? undefined : Number(after))));
      }
      const operation = path.match(/^\/api\/research-t3\/tasks\/(rt_[0-9a-f]{16})\/operations\/(op_[0-9a-f]{32})\/(reconcile|retry|release-tracking)$/u);
      if (method === "POST" && operation) {
        await body(z.strictObject({}));
        const [, taskId, operationId, action] = operation;
        if (action === "reconcile") return json(res, 200, await service.reconcileOperation(taskId!, operationId!));
        if (action === "retry") return json(res, 200, await service.retryOperation(taskId!, operationId!));
        return json(res, 200, await service.releaseOperation(taskId!, operationId!));
      }
      if (method === "POST" && path === "/api/research-t3/check") return json(res, 200, { ...(await service.check()), ok: true });
      return json(res, path.startsWith("/api/research-t3/") ? 404 : 405, { error: "not found" });
    } catch (error) {
      if (isResearchError(error)) return json(res, error.status, { error: error.message, code: error.code });
      const status = (error as { status?: number } | null)?.status;
      if (status === 413 || status === 400) return json(res, status, { error: "The request body is not valid.", code: "invalid_request" });
      console.warn("research-t3: route failed", error instanceof Error ? error.name : "error");
      return json(res, 500, { error: "The research T3 request failed.", code: "t3_error" });
    }
  };
}
