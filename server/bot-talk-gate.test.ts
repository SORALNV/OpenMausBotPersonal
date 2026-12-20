import { describe, expect, it } from "vitest";

import {
  BOT_TALK_ELSEWHERE_REFUSED, BOT_TALK_THREAD_REFUSED, NO_BOT_TALK_ROOM,
  botMayPostInRoom, botTalkRoom, mentionsMayChain, routeBotTalk, talksToOthers,
} from "./bot-talk-gate.ts";

const room = (id: string, name: string, memberIds: string[], dm = false) => ({ id, name, dm, memberIds });
const bot = (id: string) => ({ id, name: `Bot ${id}` });
const all = room("all", "ALL", ["a", "b", "c"]);

describe("the ALL room", () => {
  it("is the one room named ALL, however it is written", () => {
    expect(botTalkRoom([room("x", "Side", []), all])?.id).toBe("all");
    expect(botTalkRoom([room("l", " all ", ["a"])])?.id).toBe("l");
  });
  it("is nothing when there is none, a direct chat is named ALL, or two rooms claim it", () => {
    expect(botTalkRoom([room("x", "Side", [])])).toBeUndefined();
    expect(botTalkRoom([room("d", "ALL", ["a"], true)])).toBeUndefined();
    expect(botTalkRoom([all, room("l", "all", ["a"])])).toBeUndefined();
  });
});

describe("routing a bot's call to a teammate", () => {
  const route = (input: Partial<Parameters<typeof routeBotTalk>[0]> & { targets: { id: string; name: string }[] }) =>
    routeBotTalk({ enabled: true, sender: bot("a"), rooms: [all, room("side", "Side", ["a", "b"])], ...input });

  it("sends a call to members to ALL", () => {
    expect(route({ targets: [bot("b")] })).toMatchObject({ applies: true, ok: true, room: { id: "all" } });
    expect(route({ targets: [bot("b"), bot("c")] })).toMatchObject({ applies: true, ok: true });
  });
  it("leaves a build that does not enforce it alone", () => {
    expect(route({ enabled: false, targets: [bot("zzz")] })).toEqual({ applies: false });
  });
  it("leaves a call to oneself alone: start_thread's report_back and a sub-thread are not bot talk", () => {
    expect(route({ targets: [bot("a")] })).toEqual({ applies: false });
    expect(route({ targets: [bot("a")], post: true })).toEqual({ applies: false });
    expect(talksToOthers("a", ["a"])).toBe(false);
  });
  it("refuses a bot outside ALL by name and sends nothing", () => {
    const refused = route({ targets: [bot("b"), bot("zzz")] });
    expect(refused).toMatchObject({ applies: true, ok: false, status: 403 });
    expect(refused.applies && !refused.ok && refused.error).toContain("Bot zzz is not in the room named ALL");
  });
  it("refuses a sender outside ALL", () => {
    expect(route({ sender: bot("zzz"), targets: [bot("b")] })).toMatchObject({ ok: false, status: 403, error: expect.stringContaining("You are not in the room named ALL") });
  });
  it("refuses everything when there is no ALL room", () => {
    expect(route({ rooms: [room("side", "Side", ["a", "b"])], targets: [bot("b")] })).toMatchObject({ ok: false, status: 409, error: NO_BOT_TALK_ROOM });
  });
  it("refuses a post into a teammate's thread and a bot at another place", () => {
    expect(route({ targets: [bot("b")], post: true })).toMatchObject({ ok: false, error: BOT_TALK_THREAD_REFUSED });
    expect(route({ targets: [bot("b")], isLinked: (id) => id === "b" })).toMatchObject({ ok: false, error: BOT_TALK_ELSEWHERE_REFUSED });
  });
});

describe("the other rooms", () => {
  it("only ALL takes a bot's own post and follows its mentions", () => {
    expect(botMayPostInRoom(all, true)).toBeUndefined();
    expect(botMayPostInRoom(room("side", "Side", []), true)).toContain("only in the room named ALL");
    expect(botMayPostInRoom(room("side", "Side", []), false)).toBeUndefined();
    expect(mentionsMayChain(all, true)).toBe(true);
    expect(mentionsMayChain(room("side", "Side", []), true)).toBe(false);
    expect(mentionsMayChain(room("side", "Side", []), false)).toBe(true);
  });
});
