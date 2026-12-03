import { describe, expect, it } from "vitest";
import { archiveExtraVisibleThreads, openVisibleThreads, routineThreadBackground, SINGLE_VISIBLE_THREAD_REFUSAL, singleVisibleSelfThreadRefusal } from "./visible-thread-cap.ts";

const task = (threadId: string, extra: Record<string, unknown> = {}) => ({ threadId, title: threadId, createdAt: 1, ...extra });

describe("one visible conversation per bot", () => {
  it("counts only open, person-visible threads", () => {
    const tasks = [
      task("main"),
      task("run", { background: true }),
      task("sub", { background: true, subThread: true as const }),
      task("gone", { archivedAt: 5 }),
      task("archived-sub", { background: true, subThread: true as const, archivedAt: 5 }),
      task("routine", { routineRunId: "r-1" }),
    ];
    expect(openVisibleThreads(tasks).map((entry) => entry.threadId)).toEqual(["main"]);
  });

  it("archives every open visible thread but the main, keeping history", () => {
    const patches: Array<[string, string, Record<string, unknown>]> = [];
    const switches: string[] = [];
    const store = {
      bots: [{ id: "a", name: "Ada", hidden: false, threadId: "extra", tasks: [task("main"), task("extra"), task("sub", { background: true, subThread: true as const })] },
        { id: "hidden-bot", name: "Ghost", hidden: true, tasks: [task("ghost-1"), task("ghost-2")] }],
      patchTask: (botId: string, threadId: string, patch: Record<string, unknown>) => { patches.push([botId, threadId, patch]); return true; },
      switchTask: (botId: string, threadId: string) => { switches.push(`${botId}:${threadId}`); return null; },
    };
    expect(archiveExtraVisibleThreads(store as never, () => "main", 1234)).toBe(1);
    expect(patches).toEqual([["a", "extra", { archivedAt: 1234 }]]);
    // The bot's selected thread just archived: it opens its main instead.
    expect(switches).toEqual(["a:main"]);
  });

  it("keeps every thread when the bot has none other than its main, and refuses a second self-opened one", () => {
    const alone = [task("main")];
    expect(archiveExtraVisibleThreads({ bots: [{ id: "a", hidden: false, tasks: alone }], patchTask: () => false, switchTask: () => null } as never, () => "main")).toBe(0);
    expect(singleVisibleSelfThreadRefusal(alone)).toMatch(/sub_threads/);
    expect(singleVisibleSelfThreadRefusal([task("run", { background: true })])).toBeUndefined();
    expect(SINGLE_VISIBLE_THREAD_REFUSAL).toContain("Archive that conversation first");
  });
});

describe("a routine run that keeps its own conversation", () => {
  it("works hidden in the personal build, and visible exactly where other builds keep it", () => {
    expect(routineThreadBackground({ sameConversation: true }, true)).toBe(true);
    expect(routineThreadBackground({ sameConversation: false }, true)).toBe(false);
    expect(routineThreadBackground({ sameConversation: true }, false)).toBe(false);
    expect(routineThreadBackground(null, true)).toBe(false);
    expect(routineThreadBackground(undefined, true)).toBe(false);
  });
});
