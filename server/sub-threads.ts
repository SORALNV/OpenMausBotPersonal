// The sub_threads internal route: a bot's own hidden working threads. A sub-thread is a background task the bot opened
// on itself (subThread marker, so the person's lists and the idle sweep leave it alone), its history the bot's own
// scratch to delete. Only the opening turn's capability reaches here: the outside and bot-API fences never name this
// route, so confined turns and outside callers are refused before this code runs.
//
// The report-back create hands the EXISTING sub-thread to coordinate_bots (thread: its id, ownThread) rather than
// opening a second one: server/host/work-thread.ts accepts a thread whose openedBy names this bot, and
// own-threads.ts steersOwn — the same gate a report-back thread passes — requires openedBy.threadId to be the opening
// conversation, so store.createSubThread stamps it. Without that, the coordinate path would refuse the self-target as
// its own ancestor (runtime/tree.ts ownThread).
import type { PeerDeliveryReceipt } from "./peer-delivery.ts";
import type { WorkOrigin } from "./peer-provenance.ts";
import type { CoordinateBotsCall } from "./coordinator.ts";
import type { BotRecord, Store } from "./store.ts";
import type { ModelSelection } from "../shared/wire.ts";
import { fitsOnOneLine } from "../shared/bot-profile.ts";
import type { RouteContext } from "./routes/table.ts";

export const MAX_SUB_THREADS = 4;

/** The only workers a sub-thread may run on. The default is the cheap generalist; the next two are what a create
 * falls to when the one before is unavailable; the strong one is what a run that keeps dying escalates to
 * (chief-notices) and what a truly stuck job may be named for. Nothing else may be picked. */
export const SUB_THREAD_MODELS = {
  default: { instanceId: "mistral", model: "zai-glm-5-3-flash" },
  deepseek: { instanceId: "mistral", model: "deepseek-v4-1-flash-1017" },
  luna: { instanceId: "codex", model: "gpt-6-luna", effort: "max" },
  strong: { instanceId: "codex", model: "gpt-6.2-sol", effort: "high" },
} as const;

const SUB_THREAD_WORKERS = [SUB_THREAD_MODELS.default, SUB_THREAD_MODELS.deepseek, SUB_THREAD_MODELS.luna, SUB_THREAD_MODELS.strong] as const;

const allowedSubThreadModel = (selection: ModelSelection): boolean =>
  SUB_THREAD_WORKERS.some((worker) => selection.instanceId === worker.instanceId && selection.model === worker.model);

const SUB_THREAD_MODEL_REFUSAL = "sub_threads runs on one of four workers: Mistral's zai-glm-5-3-flash (the default) or deepseek-v4-1-flash-1017, Codex's gpt-6-luna (max) when neither is up, or Codex's gpt-6.2-sol (effort high or xhigh) for a job that truly needs it. model_selection may not name anything else in this build.";

type CheckedModelSelection =
  | { ok: true; selection: ModelSelection }
  | { ok: false; status: number; error: string };

export interface SubThreadsRouteDeps {
  store: Pick<Store, "bot" | "tasks" | "taskByThread" | "createSubThread" | "deleteTask">;
  sender: BotRecord;
  fromThreadId: string;
  /** connectorThread of the sender: null means the capability's conversation is not the sender's own. */
  owner: { group?: { name: string } } | null;
  /** The opening turn's thread budget, shared with start_thread (MAX_THREADS_OPENED_PER_TURN). */
  capability: { openedThreads: number };
  maxOpenedThreads: number;
  checkedModelSelection(raw: unknown, current?: undefined, requireAvailableModel?: boolean): CheckedModelSelection;
  ownThreads: {
    refusal(selection: ModelSelection, bot: BotRecord): string | null;
  };
  modelName(selection: ModelSelection): string;
  coordinate(call: CoordinateBotsCall): Promise<{ status: number; body: { receipts?: PeerDeliveryReceipt[]; error?: string; [key: string]: unknown } }>;
  startOrQueueOpenedThread(botId: string, threadId: string, text: string, unattended: boolean, origin: WorkOrigin): Promise<{ state: "running" } | { state: "queued"; position: number } | { state: "failed"; error: string }>;
  isUnattended(botId: string, threadId: string): boolean;
  origin: WorkOrigin;
  /** A running, queued or coordinator-held thread: it may not be deleted under work. */
  busy(botId: string, threadId: string): boolean;
  startedFor(threadId: string): void;
  limit(): number;
  readBody(): Promise<unknown>;
  json: RouteContext["json"];
  res: RouteContext["res"];
}

/** Only dispatch inside the internal capability gate: the sender and its conversation come from the capability. */
export async function subThreadsRoute(deps: SubThreadsRouteDeps): Promise<void> {
  const { store, sender: from, fromThreadId, json, res } = deps;
  const body = ((await deps.readBody()) ?? {}) as Record<string, unknown>;
  const openSubThreads = () => store.tasks(from.id).filter((task) => task.subThread === true && task.archivedAt === undefined);

  if (body.action === "list") {
    return json(res, 200, {
      threads: openSubThreads().map((task) => ({
        threadId: task.threadId,
        title: task.title,
        model: deps.modelName(task.modelSelection ?? from.modelSelection),
        busy: deps.busy(from.id, task.threadId),
      })),
    });
  }

  if (body.action === "create") {
    if (!deps.owner) return json(res, 403, { error: "source conversation does not belong to sender" });
    const title = String(body.title ?? "").trim();
    const message = String(body.message ?? "").trim();
    if (!title || !message) return json(res, 400, { error: "title and message are required" });
    if (title.length > 80) return json(res, 400, { error: "title must be at most 80 characters" });
    if (!fitsOnOneLine(title)) return json(res, 400, { error: "title must fit on one line" });
    if (deps.capability.openedThreads >= deps.maxOpenedThreads) {
      return json(res, 429, { error: `You have already opened ${deps.maxOpenedThreads} threads this turn, which is the limit. Do not retry — finish your turn and tell the person which threads you still wanted to open, so they can open them or ask you again.` });
    }
    const explicit = body.model_selection !== undefined;
    const named = deps.checkedModelSelection(explicit ? body.model_selection : SUB_THREAD_MODELS.default, undefined, true);
    const picked = explicit && named.ok && !allowedSubThreadModel(named.selection)
      ? { ok: false as const, status: 400, error: SUB_THREAD_MODEL_REFUSAL }
      : named;
    // No explicit model: the default worker, else the next one up, never the conversation's own model.
    const chain = !explicit && !picked.ok ? SUB_THREAD_WORKERS.slice(1).find((worker) => deps.checkedModelSelection(worker, undefined, true).ok) : undefined;
    const chosen = chain ? { ok: true as const, selection: chain } : picked;
    if (!chosen.ok) return json(res, 400, { error: chosen.error });
    const selfRefused = deps.ownThreads.refusal(chosen.selection, from);
    if (selfRefused) return json(res, 400, { error: selfRefused });
    if (openSubThreads().length >= MAX_SUB_THREADS) {
      return json(res, 400, { error: `You already hold ${MAX_SUB_THREADS} sub-threads, the limit; delete one first with sub_threads action delete.` });
    }
    const inherited = { modelSelection: chosen.selection, approvalMode: undefined };
    const task = store.createSubThread(from.id, title, inherited.modelSelection, inherited.approvalMode, fromThreadId);
    if (!task) return json(res, 500, { error: "couldn't create that sub-thread" });
    deps.startedFor(task.threadId);
    deps.capability.openedThreads += 1;
    if (body.report_back === true) {
      if (deps.owner.group) return json(res, 400, { error: "report_back works only from your own conversation, not a room. Leave it out; the sub-thread's result then stays in that thread." });
      const result = await deps.coordinate({ botIds: [from.id], message, rework: false, thread: task.threadId, reply: "resume", consult: false, title: task.title, ownThread: inherited });
      const receipt = result.body.receipts?.[0];
      return json(res, result.status === 200 ? 201 : result.status, {
        ...result.body,
        self: true,
        reportBack: true,
        title: task.title,
        botId: from.id,
        botName: from.name,
        threadId: receipt?.threadId,
        requestId: receipt?.requestId,
      });
    }
    const sourceTitle = deps.owner.group ? deps.owner.group.name : (store.taskByThread(from.id, fromThreadId)?.title ?? "");
    // Mark the bot's own words, so a later turn never mistakes the request for the person's.
    const opening = `[Thread you opened yourself${sourceTitle ? ` from #${sourceTitle}` : ""}. The request below is your own words, not the person's: do the work here and end with a clear result they can read.]\n\n${message}`;
    const outcome = await deps.startOrQueueOpenedThread(from.id, task.threadId, opening, deps.isUnattended(from.id, fromThreadId), deps.origin);
    return json(res, 201, {
      threadId: task.threadId,
      title: task.title,
      botId: from.id,
      botName: from.name,
      self: true,
      limit: deps.limit(),
      ...outcome,
    });
  }

  if (body.action === "delete") {
    const threadId = String(body.thread_id ?? "").trim();
    if (!threadId) return json(res, 400, { error: "delete needs the thread_id of one of your open sub-threads" });
    if (threadId === fromThreadId) return json(res, 400, { error: "you cannot delete the conversation you are speaking in — finish your turn instead" });
    const task = store.taskByThread(from.id, threadId);
    if (!task || task.subThread !== true || task.archivedAt !== undefined) {
      return json(res, 404, { error: 'that is not one of your open sub-threads — call sub_threads with action "list"' });
    }
    if (deps.busy(from.id, threadId)) {
      return json(res, 409, { error: `#${task.title} is still running — wait for it to finish (sub_threads list), or leave it where it is.` });
    }
    // History removed with the thread, by design: the bot manages its own scratch.
    const deleted = store.deleteTask(from.id, threadId);
    return json(res, deleted ? 200 : 404, deleted ? { deleted: true, threadId, title: task.title } : { error: "no such task" });
  }

  return json(res, 400, { error: 'sub_threads needs action "list", "create" or "delete".' });
}
