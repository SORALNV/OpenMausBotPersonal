import { describe, expect, it } from "vitest";

import { mainThreadFallback, normalizeMainThreadFallbacks } from "./main-thread-fallback.ts";

describe("the two main-thread model pairs", () => {
  it("names luna (max) behind hydrogen, and hydrogen (high) behind luna", () => {
    expect(mainThreadFallback({ instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" }))
      .toEqual({ instanceId: "codex", model: "gpt-6-luna", effort: "max" });
    expect(mainThreadFallback({ instanceId: "codex", model: "gpt-6-luna", effort: "max" }))
      .toEqual({ instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" });
  });

  it("names no backup for any other main model", () => {
    expect(mainThreadFallback(undefined)).toBeUndefined();
    expect(mainThreadFallback({ instanceId: "antigravity", model: "gemini-4-neon" })).toBeUndefined();
    expect(mainThreadFallback({ instanceId: "codex", model: "gpt-6.2-sol" })).toBeUndefined();
    expect(mainThreadFallback({ instanceId: "mistral", model: "zai-glm-5-3-flash" })).toBeUndefined();
  });

  it("rewrites every open bot's saved backups to the pair, and leaves hidden bots alone", () => {
    const bots = [
      { id: "a", hidden: false, modelSelection: { instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" }, fallback: [{ instanceId: "antigravity", model: "gemini-4-argon" }] },
      { id: "b", hidden: false, modelSelection: { instanceId: "codex", model: "gpt-6-luna", effort: "max" }, fallback: undefined },
      { id: "c", hidden: false, modelSelection: { instanceId: "mistral", model: "zai-glm-5-3-flash" }, fallback: [{ instanceId: "antigravity", model: "gemini-4-argon" }] },
      { id: "d", hidden: true, modelSelection: { instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" }, fallback: [{ instanceId: "antigravity", model: "gemini-4-argon" }] },
    ];
    const patches: Array<[string, { fallback?: unknown }]> = [];
    const changed = normalizeMainThreadFallbacks({
      bots: bots as never,
      patchBot: (id: string, patch: { fallback?: unknown }) => { patches.push([id, patch]); return true; },
    } as never);
    expect(changed).toBe(3);
    expect(patches).toEqual([
      ["a", { fallback: [{ instanceId: "codex", model: "gpt-6-luna", effort: "max" }] }],
      ["b", { fallback: [{ instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" }] }],
      ["c", { fallback: [] }],
    ]);
  });
});
