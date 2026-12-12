// A Personal build main thread runs one of two model pairs, each the other's backup: Gemini 4 Hydrogen with
// GPT-6-Luna (max) behind it, or the reverse. The pair follows the bot's main model wherever the person moves it,
// so no other backup is ever picked and no stale saved backup survives a change. Hydrogen's quota and Luna's credits
// can be held at the same time, which leaves the pair dry and a routine with nowhere to run; the person's own Mistral
// Vibe quota sits behind the pair as the last resort, so the chain is never empty.
import type { ModelSelection } from "../shared/wire.ts";
import type { Store } from "./store.ts";

/** Behind the pair: the person's Vibe quota, the last resort that keeps the main thread's chain from running dry.
 * The Flash worker, not the full GLM 5.3: what falls this far is a day's ordinary work, the cheap output spends the
 * Vibe quota slowest, and Flash still reads images while the full model does not, so a bot on its last resort stays
 * able to see what the person sends it. */
export const MAIN_THREAD_LAST_RESORT: ModelSelection = { instanceId: "mistralVibe", model: "zai-glm-5-3-flash" };

export function mainThreadFallback(main: ModelSelection | undefined): ModelSelection | undefined {
  if (main?.instanceId === "antigravity" && main.model === "gemini-4-hydrogen") return { instanceId: "codex", model: "gpt-6-luna", effort: "max" };
  if (main?.instanceId === "codex" && main.model === "gpt-6-luna") return { instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" };
  return undefined;
}

/** At start: every open bot's saved backups become the pair its main model names plus the last resort; old ones are gone. */
export function normalizeMainThreadFallbacks(store: Pick<Store, "bots" | "patchBot">): number {
  let changed = 0;
  for (const bot of store.bots) {
    if (bot.hidden) continue;
    const derived = mainThreadFallback(bot.modelSelection);
    const fallback = derived ? [derived, MAIN_THREAD_LAST_RESORT] : [];
    if (JSON.stringify(bot.fallback ?? []) !== JSON.stringify(fallback) && store.patchBot(bot.id, { fallback })) changed++;
  }
  return changed;
}
