import { z } from "zod";
import { isResearchError, ResearchError } from "../research-t3/errors.ts";
import { modelPolicyInputSchema, modelSelectionSchema, runtimeModeSchema } from "../research-t3/schemas.ts";
import type { ResearchT3Service } from "../research-t3/service.ts";
import { PASS, type RouteHandler } from "./table.ts";

const connectBody = z.strictObject({ confirmEnvironmentChange: z.boolean().optional() });
const disconnectBody = z.strictObject({});
const pruneBody = z.strictObject({ olderThanDays: z.number().int().min(0).max(3650).optional(), botId: z.string().min(1).max(160).optional() });
const bindBody = z.strictObject({ projectId: z.string().min(1).max(300), expectedRevision: z.number().int().min(0).optional(), runtimeMode: runtimeModeSchema.optional(),
  purpose: z.string().max(2000).nullable().optional(), modelPolicy: modelPolicyInputSchema.nullable().optional() });
const switchBody = z.strictObject({ modelSelection: modelSelectionSchema, strategy: z.enum(["same-thread", "handoff"]) });

const binding = (value: ReturnType<ResearchT3Service["bindingFor"]>) => value && ({ botId: value.botId, projectId: value.projectId, workspacePath: value.workspacePath, enabled: value.enabled,
  runtimeMode: value.runtimeMode, ...(value.purpose !== undefined ? { purpose: value.purpose } : {}), ...(value.modelPolicy ? { modelPolicy: value.modelPolicy } : {}),
  ...(value.disabledReason ? { disabledReason: value.disabledReason } : {}), revision: value.revision, createdAt: value.createdAt, updatedAt: value.updatedAt });

/** Owner-only settings for the research T3 integration. Nothing here returns the credential; a Bot has no way to reach it. */
export function createResearchT3Routes(deps: { service: ResearchT3Service }): RouteHandler {
  const { service } = deps;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const bound = path.match(/^\/api\/bots\/([\w-]+)\/research-binding$/u);
    const botTasks = path.match(/^\/api\/bots\/([\w-]+)\/research-tasks$/u);
    if (path !== "/api/research-t3" && !path.startsWith("/api/research-t3/") && !bound && !botTasks) return PASS;
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Owner scope required", code: "owner_required" });
    res.setHeader("Cache-Control", "no-store");
    const body = async <S extends z.ZodType>(schema: S): Promise<z.infer<S>> => {
      const parsed = schema.safeParse(method === "GET" || method === "DELETE" ? {} : (await readBody(req, 20_000)) ?? {});
      if (!parsed.success) throw new ResearchError("invalid_request", "The request body is not valid.");
      return parsed.data;
    };
    try {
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
