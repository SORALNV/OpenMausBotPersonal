// A Personal build main thread runs one of two model pairs, each the other's backup: Gemini 4 Hydrogen with
// GPT-6-Luna (max) behind it, or the reverse. The pair follows the bot's main model wherever the person moves it,
// so no other backup is ever picked and no stale saved backup survives a change.
import type { ModelSelection } from "../shared/wire.ts";
import type { Store } from "./store.ts";

export function mainThreadFallback(main: ModelSelection | undefined): ModelSelection | undefined {
  if (main?.instanceId === "antigravity" && main.model === "gemini-4-hydrogen") return { instanceId: "codex", model: "gpt-6-luna", effort: "max" };
  if (main?.instanceId === "codex" && main.model === "gpt-6-luna") return { instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" };
  return undefined;
}

/** At start: every open bot's saved backups become the pair its main model names; old ones are gone. */
export function normalizeMainThreadFallbacks(store: Pick<Store, "bots" | "patchBot">): number {
  let changed = 0;
  for (const bot of store.bots) {
    if (bot.hidden) continue;
    const derived = mainThreadFallback(bot.modelSelection);
    const fallback = derived ? [derived] : [];
    if (JSON.stringify(bot.fallback ?? []) !== JSON.stringify(fallback) && store.patchBot(bot.id, { fallback })) changed++;
  }
  return changed;
}
