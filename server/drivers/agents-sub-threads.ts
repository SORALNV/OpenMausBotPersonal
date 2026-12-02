import type { Json } from "./agents-client.ts";

type Api = (path: string, init?: { method?: string; body?: string }) => Promise<Json & { error?: unknown; [key: string]: unknown }>;

const subThreadCreateText = (r: { [key: string]: unknown }, title: string, reportBack: boolean): { text: string; isError?: boolean } => {
  const threadId = String(r.threadId ?? "");
  const threadTitle = String(r.title ?? title).replace(/^\[sub\] /u, "") || title;
  const opened = `Opened sub-thread #${threadTitle} on yourself [thread id: ${threadId}]. The person never sees it.`;
  if (reportBack) {
    return { text: `${opened} It starts when this turn ends, and its result comes back to this conversation and resumes you automatically (assignment id: ${String(r.requestId ?? "unknown")}). Finish your turn; do not check or wait for it in this turn.` };
  }
  if (r.state === "running") {
    return { text: `${opened} It is running now, in parallel with this conversation, and its result stays in that thread — read it later with session_read (sub_threads list finds it again).` };
  }
  if (r.state === "queued") {
    const position = Number(r.position) || 1;
    const limit = Number(r.limit) || 0;
    return { text: `${opened} You are at your limit of ${limit} threads running at once, so it is ${position === 1 ? "first" : `${position}th`} in line and starts as soon as one of them finishes — nothing more to do.` };
  }
  return { text: `${opened} It could not start: ${String(r.error ?? "unknown reason")}. The sub-thread exists but nothing is running in it; tell the person.`, isError: true };
};

/** The sub_threads tool: a bot's own hidden working threads (server/sub-threads.ts route). */
export async function callSubThreadsTool(args: Record<string, unknown>, api: Api, botId: string, threadId: string): Promise<{ text: string; isError?: boolean }> {
  const action = String(args.action ?? "").trim();
  if (!action) return { text: 'sub_threads needs action "list", "create" or "delete".', isError: true };
  const body: Record<string, unknown> = { action, fromBotId: botId, fromThreadId: threadId };
  if (action === "create") {
    const title = String(args.title ?? "").trim();
    const message = String(args.message ?? "").trim();
    if (!title || !message) return { text: "sub_threads create needs title (one short line) and message (the complete first message).", isError: true };
    body.title = title;
    body.message = message;
    if (args.model_selection !== undefined) {
      const fields = args.model_selection && typeof args.model_selection === "object" && !Array.isArray(args.model_selection) ? args.model_selection as Record<string, unknown> : null;
      const instanceId = typeof fields?.instanceId === "string" ? fields.instanceId.trim() : "";
      const model = typeof fields?.model === "string" ? fields.model.trim() : "";
      const effort = fields?.effort;
      if (!instanceId || !model || (effort !== undefined && (typeof effort !== "string" || !effort.trim()))) {
        return { text: "sub_threads model_selection needs instanceId and model, as list_models gives them, and effort only from that engine's efforts.", isError: true };
      }
      body.model_selection = { instanceId, model, ...(typeof effort === "string" ? { effort: effort.trim() } : {}) };
    }
    if (args.report_back === true) body.report_back = true;
    return subThreadCreateText(await api("/api/internal/sub-threads", { method: "POST", body: JSON.stringify(body) }), title, args.report_back === true);
  }
  if (action === "delete") {
    const target = String(args.thread_id ?? "").trim();
    if (!target) return { text: 'sub_threads delete needs the thread_id from sub_threads list.', isError: true };
    body.thread_id = target;
    const r = await api("/api/internal/sub-threads", { method: "POST", body: JSON.stringify(body) });
    return { text: `Deleted sub-thread #${String(r.title ?? "").replace(/^\[sub\] /u, "")} [thread id: ${String(r.threadId ?? target)}]. Its slot is free again.` };
  }
  if (action === "list") {
    return { text: JSON.stringify(await api("/api/internal/sub-threads", { method: "POST", body: JSON.stringify(body) })) };
  }
  return { text: 'sub_threads needs action "list", "create" or "delete".', isError: true };
}
