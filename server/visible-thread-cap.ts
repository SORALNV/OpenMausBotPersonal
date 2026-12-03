// A Personal build (OMB_PERSONAL_BUILD=1) keeps one visible conversation per bot. Extra open visible threads archive
// once at start, history intact, and neither the person nor the bot opens a second one: parallel work belongs in the
// bot's hidden sub-threads (sub_threads), which this cap never touches.
import { isBackgroundThread, type BackgroundThread } from "../shared/background-thread.ts";
import type { Store } from "./store.ts";

export interface VisibleThread extends BackgroundThread {
  threadId: string;
  subThread?: true;
  archivedAt?: number;
}

export function openVisibleThreads(tasks: readonly VisibleThread[]): VisibleThread[] {
  return tasks.filter((task) => !isBackgroundThread(task) && task.subThread !== true && task.archivedAt === undefined);
}

/** Every non-hidden bot keeps its main thread (mainThread()/botMainThread logic); every other open visible thread
 * archives. Archiving, never deleting: history stays. A bot whose selected thread just archived opens its main. */
export function archiveExtraVisibleThreads(store: Pick<Store, "bots" | "patchTask" | "switchTask">, mainThreadIdOf: (botId: string) => string | undefined, now = Date.now()): number {
  let archived = 0;
  for (const bot of store.bots) {
    if (bot.hidden) continue;
    const main = mainThreadIdOf(bot.id);
    const extra = openVisibleThreads(bot.tasks ?? []).filter((task) => task.threadId !== main);
    if (!extra.length) continue;
    for (const task of extra) {
      if (store.patchTask(bot.id, task.threadId, { archivedAt: now })) archived++;
    }
    if (main && extra.some((task) => task.threadId === bot.threadId)) store.switchTask(bot.id, main);
  }
  return archived;
}

/** Sub-threads carry a [sub] marker at the start of their title wherever a title is shown. */
export function markSubThreadTitles(store: Pick<Store, "bots" | "patchTask">): number {
  let marked = 0;
  for (const bot of store.bots) {
    for (const task of bot.tasks ?? []) {
      if (task.subThread === true && !task.title?.startsWith("[sub]") && store.patchTask(bot.id, task.threadId, { title: `[sub] ${task.title ?? ""}`.trim() })) marked++;
    }
  }
  return marked;
}

/** A routine run that keeps its own conversation (sameConversation) works in a hidden thread, so the
 * conversation it keeps never takes the bot's one visible slot. Other runs keep the platform default. */
export function routineThreadBackground(run: { sameConversation?: boolean } | null | undefined, personalBuild: boolean): boolean {
  return personalBuild && run?.sameConversation === true;
}

/** The person tried to start another visible conversation on a bot that already keeps one. */
export const SINGLE_VISIBLE_THREAD_REFUSAL = "This bot keeps a single visible conversation. Archive that conversation first, then a new one can start.";

/** A bot tried to open another visible thread on itself (start_thread): it already keeps the one, so its own parallel
 * work belongs in its hidden sub-threads. */
export function singleVisibleSelfThreadRefusal(tasks: readonly VisibleThread[]): string | undefined {
  return openVisibleThreads(tasks).length > 0
    ? "This build keeps one visible conversation per bot, and you already have it: finish the work here, or open a hidden sub-thread on yourself with sub_threads (up to 4, each with its own model from list_models) and read its result back or have it report here with report_back."
    : undefined;
}
