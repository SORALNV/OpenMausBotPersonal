import { botDrivenConversation } from "../agents-turn.ts";
import { createResearchT3Routes } from "../routes/research-t3.ts";
import type { RouteHandler } from "../routes/table.ts";
import type { Store } from "../store.ts";
import { ResearchConnector } from "./connector.ts";
import { isResearchError } from "./errors.ts";
import type { RunCli } from "./oauth-setup.ts";
import { ResearchT3Service, toolArgsSchema } from "./service.ts";
import { ResearchT3Store } from "./store.ts";

export { RESEARCH_T3_PROMPT } from "../drivers/agents-research-t3-tool.ts";

export interface ResearchT3HostDeps {
  /** The owner-private folder the three research files live in. */
  directory: string;
  dataDir: string;
  store: Pick<Store, "bot" | "groupByThread" | "taskByThread" | "onChange">;
  fetch?: typeof fetch;
  now?: () => number;
  runCli?: RunCli;
  home?: string;
  path?: string;
  timeouts?: { call?: number; launch?: number };
}

export interface ResearchT3Host {
  service: ResearchT3Service;
  route: RouteHandler;
  /** Whether research_t3 is listed to this Bot in this conversation: the same on every turn of it. */
  listed(botId: string, threadId: string, automated?: boolean): boolean;
  /** One research_t3 call. `scopeAllows` and `personTurn` are the server's own facts about the calling turn, never the model's. */
  internal(call: { botId: string; threadId: string; body: unknown; scopeAllows: () => boolean; personTurn: boolean; stillActive: () => void }): Promise<{ status: number; body: Record<string, unknown> }>;
}

export function createResearchT3Host(deps: ResearchT3HostDeps): ResearchT3Host {
  const store = new ResearchT3Store(deps.directory, deps.now);
  const connector = new ResearchConnector({ store, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.timeouts ? { timeouts: deps.timeouts } : {}) });
  const service = new ResearchT3Service({ store, connector, dataDir: deps.dataDir, botExists: (botId) => Boolean(deps.store.bot(botId)),
    ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.runCli ? { runCli: deps.runCli } : {}), ...(deps.home ? { home: deps.home } : {}), ...(deps.path ? { path: deps.path } : {}) });
  deps.store.onChange((change) => { if (change.type === "bot.deleted") service.botDeleted(change.botId); });

  /** The Bot's own direct conversation: not a room, and not one a bot, a routine or the Bot API opened. */
  const ownConversation = (botId: string, threadId: string) => {
    if (deps.store.groupByThread(threadId)) return false;
    const task = deps.store.taskByThread(botId, threadId);
    return task ? !botDrivenConversation(task) : deps.store.bot(botId)?.threadId === threadId;
  };
  const refuse = (status: number, error: string, code: string, extra: Record<string, unknown> = {}) => ({ status, body: { error, code, ...extra } });

  return {
    service,
    route: createResearchT3Routes({ service }),
    listed: (botId, threadId, automated = false) => !automated && service.hasActiveBinding(botId) && ownConversation(botId, threadId),
    async internal(call) {
      if (!service.hasActiveBinding(call.botId) || !ownConversation(call.botId, call.threadId)) return refuse(409, "research_t3 is not available in this conversation.", "not_available");
      if (!call.scopeAllows()) return refuse(403, "This Bot's tool selection does not allow research_t3.", "scope_denied");
      if (!call.personTurn) return refuse(403, "research_t3 only runs on a turn the person's own message started.", "not_a_person_turn");
      const parsed = toolArgsSchema.safeParse(call.body);
      if (!parsed.success) return refuse(400, `research_t3 was not run: ${parsed.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}.`, "invalid_request");
      try {
        return { status: 200, body: { ok: true, ...(await service.call(call.botId, parsed.data, call.stillActive) as Record<string, unknown>) } };
      } catch (error) {
        if (isResearchError(error)) {
          return refuse(error.status === 404 ? 409 : error.status, error.message, error.code,
            error.outcomeUnknown ? { outcomeUnknown: true, note: "The request may have reached the research T3 and been acted on. Do not repeat it; call get_task_status to find out." } : {});
        }
        if ((error as { status?: number } | null)?.status === 401) throw error;
        return refuse(502, "The research T3 request failed.", "t3_error");
      }
    },
  };
}
