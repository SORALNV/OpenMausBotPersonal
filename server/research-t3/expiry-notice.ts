import { conversationLanguage, serverLine } from "../server-lines.ts";
import type { Store } from "../store.ts";
import type { ResearchT3Store } from "./store.ts";

/** Whether the saved credential is past its expiry. No request is ever made with such a credential. */
export const credentialExpired = (store: ResearchT3Store, now: number): boolean => {
  const credentials = store.currentCredentials();
  return Boolean(credentials && credentials.expiresAt <= now);
};

/** Tells each bound Bot's main conversation, once per credential, that the owner has to sign in again. */
export function deliverExpiryNotices(deps: { store: ResearchT3Store; omb: Pick<Store, "bot" | "groupByThread" | "messagesFor" | "appendMessage" | "patchTask">; now: number }): void {
  const credentials = deps.store.currentCredentials();
  if (!credentials || !credentialExpired(deps.store, deps.now)) return;
  const environmentId = deps.store.connection()?.environmentId;
  const marker = `<!-- research-t3-event:credential-expired:${credentials.epoch} -->`;
  for (const binding of deps.store.bindings()) {
    if (!binding.enabled || binding.environmentId !== environmentId) continue;
    const bot = deps.omb.bot(binding.botId);
    if (!bot?.threadId || deps.omb.groupByThread(bot.threadId)) continue;
    const threadId = bot.threadId;
    if (deps.omb.messagesFor(threadId).some((message) => message.kind === "text" && message.text?.includes(marker))) continue;
    const language = conversationLanguage(threadId);
    deps.omb.appendMessage(threadId, { role: "bot", kind: "text",
      text: [marker, serverLine(language, "server.notify.incident", { who: bot.name }), serverLine(language, "server.researchT3.expired")].join("\n\n") });
    deps.omb.patchTask(binding.botId, threadId, { unread: true });
  }
}
