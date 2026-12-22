/** Shown when a paired phone asks to delete a bot that Research T3 is bound to. */
export const RESEARCH_BOUND_DELETE_REFUSAL = "This bot is bound to a research connection. Unbind it on the Mac, then delete it.";

/** Refuses a deletion asked from a paired companion while the bot is bound to Research T3, or returns null. The Mac's own
 * owner is not refused: its deletion disables the binding (reason `bot-deleted`) and keeps the task ledger. */
export function companionDeletionRefusal(input: { companion: boolean; botId: string; bound: (botId: string) => boolean }): string | null {
  return input.companion && input.bound(input.botId) ? RESEARCH_BOUND_DELETE_REFUSAL : null;
}
