import { botDrivenConversation } from "../agents-turn.ts";
import { homedir } from "node:os";
import { createResearchRecordsRoutes } from "../routes/research-t3-records.ts";
import { createResearchT3Routes } from "../routes/research-t3.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import type { Store } from "../store.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import { listBackups, restoreBundle, writeBackup, type BackupDeps } from "./backup.ts";
import { ResearchConnector } from "./connector.ts";
import { credentialExpired, deliverExpiryNotices } from "./expiry-notice.ts";
import { buildHealth } from "./health.ts";
import { isResearchError } from "./errors.ts";
import { HandoffStore } from "./handoff.ts";
import type { RunCli } from "./oauth-setup.ts";
import { ResearchT3Service, toolArgsSchema } from "./service.ts";
import { ResearchT3Store } from "./store.ts";
import { ComputeStore } from "./compute/store.ts";
import { ComputeService, type ComputeServiceDeps, type ExperimentEvent } from "./compute/service.ts";
import { maskDeep, maskOutput } from "./output-redaction.ts";

/** The first handler that claims a request answers it; the rest see only what it passed on. */
const composeRoutes = (first: RouteHandler, second: RouteHandler): RouteHandler => async (ctx) => (await first(ctx)) === PASS ? second(ctx) : undefined;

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
  computeAdapter?: ComputeServiceDeps["adapter"];
}

export interface ResearchT3Host {
  service: ResearchT3Service;
  compute: ComputeService;
  route: RouteHandler;
  start(): void;
  close(): void;
  /** One monitor pass: T3 tasks, compute experiments and the sign-in expiry notice. */
  tick(): Promise<void>;
  /** Whether research_t3 is listed to this Bot in this conversation: the same on every turn of it. */
  listed(botId: string, threadId: string, automated?: boolean): boolean;
  /** Whether Research T3 holds a binding for this bot. */
  boundToResearch(botId: string): boolean;
  /** One research_t3 call. `scopeAllows` and `personTurn` are the server's own facts about the calling turn, never the model's. */
  internal(call: { botId: string; threadId: string; body: unknown; scopeAllows: () => boolean; personTurn: boolean; stillActive: () => void }): Promise<{ status: number; body: Record<string, unknown> }>;
}

export function createResearchT3Host(deps: ResearchT3HostDeps): ResearchT3Host {
  const store = new ResearchT3Store(deps.directory, deps.now);
  const computeStore = new ComputeStore(deps.directory, deps.now);
  const connector = new ResearchConnector({ store, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.timeouts ? { timeouts: deps.timeouts } : {}) });
  let service!: ResearchT3Service;
  const deliverTaskEvent = (event: Parameters<NonNullable<ConstructorParameters<typeof ResearchT3Service>[0]["onTaskEvent"]>>[0]): boolean => {
    const bot = deps.store.bot(event.botId);
    const binding = service.bindingFor(event.botId);
    // The one expiry notice stands for every task's lost connection.
    if (event.kind === "connection" && credentialExpired(store, (deps.now ?? Date.now)())) return true;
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
  const deliverExperimentEvent = (event: ExperimentEvent): boolean => {
    const bot = deps.store.bot(event.botId);
    const binding = service.bindingFor(event.botId);
    const experiment = computeStore.experiment(event.experimentId);
    const resource = experiment ? computeStore.resource(experiment.resourceId) : undefined;
    if (!bot?.threadId || deps.store.groupByThread(bot.threadId) || !binding?.enabled || !experiment || !resource
      || experiment.botId !== event.botId || experiment.environmentId !== binding.environmentId || experiment.projectId !== binding.projectId
      || resource.botId !== event.botId || resource.environmentId !== binding.environmentId || resource.projectId !== binding.projectId || experiment.trackingReleasedAt) return false;
    const threadId = bot.threadId;
    const marker = `<!-- research-compute-event:${event.eventKey.replace(/[^\w:.-]/gu, "_")} -->`;
    if (deps.store.messagesFor(threadId).some((message) => message.kind === "text" && message.text?.includes(marker))) return true;
    const language = conversationLanguage(threadId);
    const noticeKey = event.kind === "completed" ? "server.notify.done" : "server.notify.incident";
    const lines = [marker, serverLine(language, noticeKey, { who: bot.name }), serverLine(language, "server.researchCompute.event", {
      experimentId: event.experimentId, title: event.title, provider: event.provider, status: event.status,
    })];
    lines.push(serverLine(language, event.kind === "completed" ? "server.researchCompute.completedNext" : "server.researchCompute.inspectNext"));
    if (event.detail) lines.push(serverLine(language, "server.researchCompute.detail", { detail: event.detail }));
    deps.store.appendMessage(threadId, { role: "bot", kind: "text", text: lines.join("\n\n") });
    deps.store.patchTask(event.botId, threadId, { unread: true });
    return true;
  };
  const compute = new ComputeService({ store: computeStore, research: service, botExists: (botId) => Boolean(deps.store.bot(botId)), onEvent: deliverExperimentEvent,
    ...(deps.now ? { now: deps.now } : {}), ...(deps.computeAdapter ? { adapter: deps.computeAdapter } : {}) });
  deps.store.onChange((change) => { if (change.type === "bot.deleted") service.botDeleted(change.botId); });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let lastTickAt: number | undefined;
  const now = deps.now ?? Date.now;
  const tick = async () => {
    await Promise.allSettled([service.syncTrackedTasks(4), compute.reconcileTracked(8)]);
    try { deliverExpiryNotices({ store, omb: deps.store, now: now() }); } catch { console.warn("research-t3: the expiry notice could not be delivered"); }
    lastTickAt = now();
  };
  const schedule = () => {
    if (closed) return;
    timer = setTimeout(() => {
      void tick().finally(schedule);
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

  const home = deps.home ?? homedir();
  const backups: BackupDeps = { directory: deps.directory, home, research: store, compute: computeStore, botExists: (botId) => Boolean(deps.store.bot(botId)), now };

  // A disabled binding keeps its record (after unbind or a deleted Bot) but grants nothing: no workspace, not bound.
  const enabledBinding = (botId: string) => {
    const binding = service.bindingFor(botId);
    return binding?.enabled === true ? binding : null;
  };

  return {
    service,
    compute,
    boundToResearch: (botId) => enabledBinding(botId) !== null,
    route: composeRoutes(createResearchT3Routes({ service, compute, recovery: {
      researchStatus: () => store.status(),
      computeStatus: () => computeStore.status(),
      health: () => buildHealth({ directory: deps.directory, home, research: store, compute: computeStore, connector, lastTickAt: () => lastTickAt, now }),
      listBackups: () => listBackups(backups),
      createBackup: () => writeBackup(backups),
      restore: (name, opts) => restoreBundle(backups, name, opts),
    } }), createResearchRecordsRoutes({
      workspaceFor: (botId) => enabledBinding(botId)?.workspacePath ?? null,
      experiment: (experimentId) => computeStore.allExperiments().find((item) => item.id === experimentId) ?? null,
    })),
    tick,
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
        const action = parsed.data.action;
        const result = ["list_compute_resources", "list_experiments", "submit_experiment", "get_experiment_status", "read_experiment_logs", "get_experiment_cost", "cancel_experiment"].includes(action)
          ? await compute.call(call.botId, parsed.data, call.stillActive)
          : await service.call(call.botId, parsed.data, call.stillActive);
        // Everything a Bot reads from research output is masked here, not only the owner's raw view.
        return { status: 200, body: { ok: true, ...maskDeep(result as Record<string, unknown>).value } };
      } catch (error) {
        if (isResearchError(error)) {
          const computeAction = ["list_compute_resources", "list_experiments", "submit_experiment", "get_experiment_status", "read_experiment_logs", "get_experiment_cost", "cancel_experiment"].includes(parsed.data.action);
          return refuse(error.status === 404 ? 409 : error.status, maskOutput(error.message).text, error.code,
            error.outcomeUnknown ? { outcomeUnknown: true, note: computeAction
              ? "The external compute request may have been accepted. Do not submit it with a new clientRequestId; call get_experiment_status to reconcile the saved experiment."
              : "The request may have reached the research T3 and been acted on. Do not repeat it; call get_task_status to find out." } : {});
        }
        if ((error as { status?: number } | null)?.status === 401) throw error;
        return refuse(502, "The research T3 request failed.", "t3_error");
      }
    },
  };
}
