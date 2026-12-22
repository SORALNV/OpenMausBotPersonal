import { z } from "zod";
import type { Experiment } from "../research-t3/compute/schemas.ts";
import { ResearchError, isResearchError } from "../research-t3/errors.ts";
import { applyInit, planInit } from "../research-t3/records/init.ts";
import { buildIndex, MAX_SELECTION_BYTES, MAX_SELECTION_PATHS, readSelection } from "../research-t3/records/index.ts";
import { PathRefused, resolveRoot } from "../research-t3/records/paths.ts";
import { buildManifest } from "../research-t3/repro/manifest.ts";
import { writeManifest } from "../research-t3/repro/write.ts";
import { fromPairedDevice } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const initBody = z.strictObject({ dryRun: z.boolean() });
const readRequest = z.strictObject({
  paths: z.array(z.string().min(1).max(500)).max(MAX_SELECTION_PATHS),
  maxBytes: z.number().int().min(0).max(MAX_SELECTION_BYTES),
});
const manifestBody = z.strictObject({ experimentId: z.string().regex(/^exp_[0-9a-f]{16}$/u) });

const MANIFEST_STATUS: Record<string, number> = { invalid_experiment_id: 400, manifest_exists: 409, unsafe_path: 409, write_failed: 500 };

export interface ResearchRecordsDeps {
  /** The bound Project's workspace folder for a Bot, or null when the Bot has no research binding. */
  workspaceFor(botId: string): string | null;
  experiment(experimentId: string): Experiment | null;
}

/**
 * Owner-only routes over a bound Bot's research records. Reads return the index, a dry-run plan, or redacted file
 * contents the owner named. Nothing here runs a model, a task or a compute action.
 */
export function createResearchRecordsRoutes(deps: ResearchRecordsDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const records = path.match(/^\/api\/bots\/([\w-]+)\/research-records$/u);
    const action = path.match(/^\/api\/bots\/([\w-]+)\/research-records\/(init|read|manifest)$/u);
    if (!records && !action) return PASS;
    if (fromPairedDevice(req, auth) || !auth.scopes.includes("admin")) return json(res, 403, { error: "Owner scope required", code: "owner_required" });
    res.setHeader("Cache-Control", "no-store");
    const botId = (records ?? action)![1]!;
    const body = async <S extends z.ZodType>(schema: S): Promise<z.infer<S>> => {
      const parsed = schema.safeParse((await readBody(req, 20_000)) ?? {});
      if (!parsed.success) throw new ResearchError("invalid_request", "The request body is not valid.");
      return parsed.data;
    };
    try {
      const workspace = deps.workspaceFor(botId);
      if (!workspace) throw new ResearchError("no_binding", "This Bot has no research project bound.");
      let root: string;
      try {
        root = resolveRoot(workspace);
      } catch (error) {
        if (error instanceof PathRefused) throw new ResearchError("workspace_invalid", "The bound research workspace is not a folder this owner can use.");
        throw error;
      }
      if (records && method === "GET") return json(res, 200, { index: buildIndex(root), init: planInit(root) });
      if (!action || method !== "POST") return json(res, 405, { error: "method not allowed" });
      const kind = action[2];
      if (kind === "init") {
        const input = await body(initBody);
        const plan = planInit(root);
        if (input.dryRun) return json(res, 200, { plan });
        const result = applyInit(root, plan);
        if (!result.ok) return json(res, 409, { error: "Some standard folders or files are in the way.", code: result.code, conflicts: result.conflicts });
        return json(res, 200, { result });
      }
      if (kind === "read") {
        const input = await body(readRequest);
        return json(res, 200, readSelection(root, input));
      }
      const input = await body(manifestBody);
      const experiment = deps.experiment(input.experimentId);
      if (!experiment || experiment.botId !== botId) throw new ResearchError("experiment_not_found", "That experiment is not recorded for this Bot.");
      const result = writeManifest(root, buildManifest(experiment));
      if (!result.ok) {
        const status = MANIFEST_STATUS[result.code] ?? 500;
        return json(res, status, { error: "The reproducibility manifest was not written.", code: result.code });
      }
      return json(res, 200, { written: result.written, redactedCount: result.redactedCount });
    } catch (error) {
      if (isResearchError(error)) return json(res, error.status, { error: error.message, code: error.code });
      console.warn("research-records: route failed", error instanceof Error ? error.name : "error");
      return json(res, 500, { error: "The research records request failed.", code: "t3_error" });
    }
  };
}
