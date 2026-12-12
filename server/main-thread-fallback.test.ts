import { describe, expect, it } from "vitest";

import { MAIN_THREAD_LAST_RESORT, mainThreadFallback, normalizeMainThreadFallbacks } from "./main-thread-fallback.ts";

const LUNA = { instanceId: "codex", model: "gpt-6-luna", effort: "max" };
const HYDROGEN = { instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" };
const VIBE_GLM = { instanceId: "mistralVibe", model: "zai-glm-5-3-flash" };

describe("the two main-thread model pairs", () => {
  it("names luna (max) behind hydrogen, and hydrogen (high) behind luna", () => {
    expect(mainThreadFallback({ instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" })).toEqual(LUNA);
    expect(mainThreadFallback({ instanceId: "codex", model: "gpt-6-luna", effort: "max" })).toEqual(HYDROGEN);
  });

  it("names no backup for any other main model", () => {
    expect(mainThreadFallback(undefined)).toBeUndefined();
    expect(mainThreadFallback({ instanceId: "antigravity", model: "gemini-4-neon" })).toBeUndefined();
    expect(mainThreadFallback({ instanceId: "codex", model: "gpt-6.2-sol" })).toBeUndefined();
    expect(mainThreadFallback({ instanceId: "mistral", model: "zai-glm-5-3-flash" })).toBeUndefined();
  });

  it("keeps the person's Vibe quota as the last resort, since hydrogen and luna can be held at once", () => {
    expect(MAIN_THREAD_LAST_RESORT).toEqual(VIBE_GLM);
  });
});

describe("the saved backups at start", () => {
  it("rewrites every open bot's backups to its pair plus the last resort, and leaves hidden bots alone", () => {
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
      ["a", { fallback: [LUNA, VIBE_GLM] }],
      ["b", { fallback: [HYDROGEN, VIBE_GLM] }],
      ["c", { fallback: [] }],
    ]);
  });

  it("drops a stale saved backup instead of keeping it beside the pair and the last resort", () => {
    const patches: Array<[string, { fallback?: unknown }]> = [];
    normalizeMainThreadFallbacks({
      bots: [{ id: "a", hidden: false, modelSelection: { instanceId: "codex", model: "gpt-6-luna", effort: "max" }, fallback: [{ instanceId: "codex", model: "gpt-6.2-sol", effort: "high" }, VIBE_GLM] }] as never,
      patchBot: (id: string, patch: { fallback?: unknown }) => { patches.push([id, patch]); return true; },
    } as never);
    expect(patches).toEqual([["a", { fallback: [HYDROGEN, VIBE_GLM] }]]);
  });

  it("rewrites nothing when the saved backups already are the pair and the last resort", () => {
    const patchBot = () => { throw new Error("a restart must not rewrite backups that are already right"); };
    const changed = normalizeMainThreadFallbacks({
      bots: [{ id: "a", hidden: false, modelSelection: { instanceId: "antigravity", model: "gemini-4-hydrogen", variant: "high" }, fallback: [LUNA, VIBE_GLM] }] as never,
      patchBot,
    } as never);
    expect(changed).toBe(0);
  });
});
