import { botDrivenConversation } from "../agents-turn.ts";
import { createResearchT3Routes } from "../routes/research-t3.ts";
import type { RouteHandler } from "../routes/table.ts";
import type { Store } from "../store.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import { ResearchConnector } from "./connector.ts";
import { isResearchError } from "./errors.ts";
import { HandoffStore } from "./handoff.ts";
import type { RunCli } from "./oauth-setup.ts";
import { ResearchT3Service, toolArgsSchema } from "./service.ts";
import { ResearchT3Store } from "./store.ts";

export { RESEARCH_T3_PROMPT } from "../drivers/agents-research-t3-tool.ts";

export interface ResearchT3HostDeps {
  /** The owner-private folder the three research files live in. */
  directory: string;
  dataDir: string;
  store: Pick<Store, "bot" | "groupByThread" | "taskByThread" | "onChange" | "messagesFor" | "appendMessage" | "patchTask">;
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
  start(): void;
  close(): void;
  /** Whether research_t3 is listed to this Bot in this conversation: the same on every turn of it. */
  listed(botId: string, threadId: string, automated?: boolean): boolean;
  /** One research_t3 call. `scopeAllows` and `personTurn` are the server's own facts about the calling turn, never the model's. */
  internal(call: { botId: string; threadId: string; body: unknown; scopeAllows: () => boolean; personTurn: boolean; stillActive: () => void }): Promise<{ status: number; body: Record<string, unknown> }>;
}

export function createResearchT3Host(deps: ResearchT3HostDeps): ResearchT3Host {
  const store = new ResearchT3Store(deps.directory, deps.now);
  const connector = new ResearchConnector({ store, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.timeouts ? { timeouts: deps.timeouts } : {}) });
  let service!: ResearchT3Service;
  const deliverTaskEvent = (event: Parameters<NonNullable<ConstructorParameters<typeof ResearchT3Service>[0]["onTaskEvent"]>>[0]): boolean => {
    const bot = deps.store.bot(event.botId);
    const binding = service.bindingFor(event.botId);
    if (!bot?.threadId || deps.store.groupByThread(bot.threadId) || !binding?.enabled || binding.environmentId !== store.connection()?.environmentId) return false;
    const task = store.task(event.taskId);
    if (!task || task.botId !== event.botId || task.environmentId !== binding.environmentId || task.projectId !== binding.projectId) return false;
    const threadId = bot.threadId;
    const marker = `<!-- research-t3-event:${event.eventKey.replace(/[^\w:.-]/gu, "_")} -->`;
    if (deps.store.messagesFor(threadId).some((message) => message.kind === "text" && message.text?.includes(marker))) return true;
    const language = conversationLanguage(threadId);
    const notifyKey = event.kind === "waiting-input" ? "server.notify.question" : event.kind === "completed" ? "server.notify.done" : event.kind === "running" ? "server.notify.researchStarted" : "server.notify.incident";
    const lines = [
      marker,
      serverLine(language, notifyKey, { who: bot.name }),
      serverLine(language, "server.researchT3.task", { taskId: event.taskId, status: event.status, threadId: event.threadId ?? "unknown" }),
    ];
    if (event.kind === "running") lines.push(serverLine(language, "server.researchT3.started"));
    else if (event.kind === "waiting-input") lines.push(serverLine(language, "server.researchT3.waiting"));
    else if (event.kind === "stalled") lines.push(serverLine(language, "server.researchT3.stalled"));
    else if (event.kind === "connection") lines.push(serverLine(language, event.status === "connected" ? "server.researchT3.reconnected" : "server.researchT3.connection"));
    else if (event.kind === "failed" || event.kind === "stopped") lines.push(serverLine(language, "server.researchT3.inspect"));
    if (event.detail && event.kind === "completed") lines.push(serverLine(language, "server.researchT3.original", { output: event.detail }));
    deps.store.appendMessage(threadId, { role: "bot", kind: "text", text: lines.join("\n\n") });
    deps.store.patchTask(event.botId, threadId, { unread: true });
    return true;
  };
  service = new ResearchT3Service({ store, connector, handoffs: new HandoffStore(deps.directory), dataDir: deps.dataDir, botExists: (botId) => Boolean(deps.store.bot(botId)), onTaskEvent: deliverTaskEvent,
    ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.runCli ? { runCli: deps.runCli } : {}), ...(deps.home ? { home: deps.home } : {}), ...(deps.path ? { path: deps.path } : {}) });
  deps.store.onChange((change) => { if (change.type === "bot.deleted") service.botDeleted(change.botId); });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const schedule = () => {
    if (closed) return;
    timer = setTimeout(() => {
      void service.syncTrackedTasks(4).catch(() => undefined).finally(schedule);
      timer?.unref?.();
    }, 15_000);
    timer.unref?.();
  };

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
    start() { if (!timer && !closed) schedule(); },
    close() { closed = true; if (timer) clearTimeout(timer); timer = undefined; },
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
