import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import * as mdb from "../message-db.ts";
import { flushLaterSaves } from "../save-batch.ts";
import { Store, type BotRecord } from "../store.ts";
import { createRoomAccess, PRIVATE_CHAT_ROOM_WRITE } from "./room-access.ts";

// Only a thread opened as a parallel room job answers to its room; a work
// thread a room conversation opened for anything else does not.
describe("laneRoomThread", () => {
  const tasks: Record<string, { openedBy?: Record<string, unknown> }> = {
    lane: { openedBy: { botId: "lead", name: "Lead", kind: "work", threadId: "room-thread", roomLane: true, at: 1 } },
    work: { openedBy: { botId: "lead", name: "Lead", kind: "work", threadId: "room-thread", at: 1 } },
  };
  const store = {
    taskByThread: (_botId: string, threadId: string) => tasks[threadId],
    groupByThread: (threadId: string) => threadId === "room-thread" ? { id: "room" } : undefined,
  } as unknown as Store;
  const { laneRoomThread } = createRoomAccess({ store });

  it("names the room thread of a parallel room job only", () => {
    expect(laneRoomThread({ botId: "e1", threadId: "lane" })).toBe("room-thread");
    expect(laneRoomThread({ botId: "e1", threadId: "work" })).toBeUndefined();
    expect(laneRoomThread({ botId: "e1", threadId: "lane", groupId: "room" })).toBeUndefined();
  });
});

it("bounds owner cross-section grants to the shared room and rechecks member permissions",()=>{
 const bots:any[]=[{id:"mail",name:"Mail",section:""},{id:"pi",name:"Pi",section:"端末管理部"},{id:"outside",name:"Outside",section:"Other"}];
 const room:any={id:"room",threadId:"room-thread",memberIds:["mail","pi"],permissions:{crossSection:true,members:{}},setupCompletedAt:1};
 const store={bot:(id:string)=>bots.find(b=>b.id===id),group:(id:string)=>id==="room"?room:undefined,groupTaskByThread:(id:string,thread:string)=>id==="room"&&thread==="room-thread"?{}:undefined,taskByThread:()=>({}),groupByThread:()=>undefined,messagesFor:()=>[]} as unknown as Store;
 const access=createRoomAccess({store});const target={groupId:"room",threadId:"room-thread",botId:"pi"};const source={threadId:"mail-thread",botId:"mail"};
 expect(access.roomHandoffProblem(target,source)).toBeUndefined();
 expect(access.roomHandoffProblem({...target,groupId:undefined,threadId:"private-pi"},source)).toContain("section");
 room.permissions.crossSection=false;expect(access.roomHandoffProblem(target,source)).toContain("section");room.permissions.crossSection=true;
 room.permissions.members.mail={response:"inherit",post:true,mention:true,coordinate:false};expect(access.roomHandoffProblem(target,source)).toContain("Coordination");delete room.permissions.members.mail;
 room.permissions.members.pi={response:"off",post:true,mention:true,coordinate:true};expect(access.roomRootProblem(target)).toContain("Speaking");delete room.permissions.members.pi;
 bots[1].visibility="admins";expect(access.roomHandoffProblem(target,source)).toContain("audience");
});

describe("roomTalks", () => {
  const bots = {
    insider: { id: "insider", name: "Insider", section: "Build" },
    stranger: { id: "stranger", name: "Stranger", section: "Elsewhere" },
  } as unknown as Record<string, BotRecord>;
  const store = {
    bot: (id: string) => bots[id],
    newestMessageId: (threadId: string) => (threadId === "talked-thread" ? "m1" : undefined),
  } as unknown as Store;
  const { roomTalks } = createRoomAccess({ store });
  const room = (over: Record<string, unknown> = {}) => ({
    id: "room", threadId: "room-thread", dm: false, memberIds: ["insider"], name: "Room", ...over,
  }) as never;

  it("returns one discriminated problem per rule", () => {
    expect(roomTalks(bots.insider!, room())).toEqual({ ok: true });
    expect(roomTalks(bots.insider!, room({ dm: true, threadId: "dm-thread" }))).toEqual({ ok: false, problem: "dm" });
    expect(roomTalks(bots.stranger!, room({ memberIds: ["insider"] }))).toEqual({ ok: false, problem: "not-member" });
    expect(roomTalks(bots.insider!, room({ memberIds: ["insider", "stranger"] }))).toEqual({ ok: false, problem: "outsider", name: "Stranger" });
    expect(roomTalks(bots.insider!, room({ setupCompletedAt: null, setupSkippedAt: null })))
      .toEqual({ ok: false, problem: "setup" });
    expect(roomTalks(bots.insider!, room({ threadId: "talked-thread", setupCompletedAt: null, setupSkippedAt: null })))
      .toEqual({ ok: true });
    expect(roomTalks(bots.insider!, room({ setupCompletedAt: 1 }))).toEqual({ ok: true });
  });
});


it("applies owner posting grants to both public and webhook callers without widening the audience", () => {
  const mail = { id: "mail", name: "Mail", section: "" } as BotRecord;
  const pi = { id: "pi", name: "Pi", section: "端末管理部" } as BotRecord;
  const room = { id: "room", threadId: "thread", memberIds: [mail.id, pi.id], permissions: { crossSection: true, members: {} } } as import("../store.ts").GroupRecord;
  const store = { bot: (id: string) => id === mail.id ? mail : pi, messagesFor: () => [] } as unknown as Store;
  const access = createRoomAccess({ store });
  expect(access.roomTalks(mail, room)).toEqual({ ok: true });
  room.permissions!.members.mail = { response: "inherit", post: false, mention: true, coordinate: true };
  expect(access.roomTalks(mail, room)).toEqual({ ok: false, problem: "permissions" });
  expect(access.roomPostEligibility(mail, room)).toMatchObject({ ok: false, status: 403 });
  room.permissions!.members.mail.post = true;
  room.permissions!.crossSection = false;
  expect(access.roomTalks(mail, room)).toMatchObject({ ok: false, problem: "outsider" });
  room.permissions!.crossSection = true;
  pi.visibility = "admins";
  expect(access.roomTalks(mail, room)).toEqual({ ok: false, problem: "audience" });
});

describe("roomHandoffTarget", () => {
  const bots = {
    chief: { id: "chief", name: "Chief", threadId: "chief-main", section: "Sales OS" },
    member: { id: "member", name: "Member", threadId: "member-main", section: "General" },
    buyer: { id: "buyer", name: "Buyer Research", threadId: "buyer-main", section: "Sales OS" },
    gone: { id: "gone", name: "Gone", threadId: "gone-main", hidden: true },
  } as unknown as Record<string, BotRecord>;
  const rooms: Record<string, Record<string, unknown>> = {
    room: { id: "room", threadId: "room-thread", dm: false, memberIds: ["chief", "member"], name: "Room" },
    fresh: { id: "fresh", threadId: "fresh-thread", dm: false, memberIds: ["chief"], name: "Fresh", setupCompletedAt: null, setupSkippedAt: null },
    dm: { id: "dm", threadId: "dm-thread", dm: true, memberIds: ["chief"], name: "DM" },
  };
  const store = {
    bot: (id: string) => bots[id],
    group: (id: string) => rooms[id],
    groupByThread: (threadId: string) => Object.values(rooms).find(room => room.threadId === threadId),
    groupTaskByThread: (groupId: string, threadId: string) => rooms[groupId]?.threadId === threadId ? { threadId } : undefined,
    taskByThread: (botId: string, threadId: string) => bots[botId]?.threadId === threadId ? { threadId } : undefined,
    newestMessageId: () => undefined,
  } as unknown as Store;
  const { roomHandoffTarget, roomHandoffProblem } = createRoomAccess({ store, privateTo: (threadId) => threadId === "private-thread" ? "ada" : null });
  const chief = { groupId: "room", threadId: "room-thread", botId: "chief" };

  it("sends work addressed into a room to a bot outside it directly, in its own thread", () => {
    const target = roomHandoffTarget({ groupId: "room", threadId: "room-thread", botId: "buyer" }, chief);
    expect(target).toEqual({ botId: "buyer", threadId: "buyer-main" });
    expect(roomHandoffProblem(target, chief)).toBeUndefined();
  });

  it("keeps a member's work in the room, and every other room rule", () => {
    const member = { groupId: "room", threadId: "room-thread", botId: "member" };
    expect(roomHandoffTarget(member, chief)).toBe(member);
    const fromPrivate = { groupId: "room", threadId: "room-thread", botId: "buyer" };
    expect(roomHandoffTarget(fromPrivate, { threadId: "private-thread" })).toBe(fromPrivate);
    expect(roomHandoffProblem(fromPrivate, { groupId: undefined, threadId: "private-thread", botId: "chief" })).toBe(PRIVATE_CHAT_ROOM_WRITE);
    const unfinished = { groupId: "fresh", threadId: "fresh-thread", botId: "buyer" };
    expect(roomHandoffTarget(unfinished, chief)).toBe(unfinished);
    expect(roomHandoffProblem(unfinished, chief)).toBe("Destination room setup is unfinished");
    for (const node of [{ groupId: "dm", threadId: "dm-thread", botId: "buyer" }, { groupId: "room", threadId: "room-thread", botId: "gone" }, { threadId: "buyer-main", botId: "buyer" }]) {
      expect(roomHandoffTarget(node, chief)).toBe(node);
    }
  });

  it("says a bot outside the room isn't a member, and that work sent again goes to it directly", () => {
    expect(roomHandoffProblem({ groupId: "room", threadId: "room-thread", botId: "buyer" }, chief))
      .toBe("The addressed agent isn't a member of this room; work sent to it again goes to it directly, in a thread of its own");
  });
});

describe("a room job in a thread of its own", () => {
  const room = { id: "room", threadId: "room-thread", dm: false, memberIds: ["e1"], name: "Room" };
  const store = {
    bot: (id: string) => ({ id, name: id, threadId: `${id}-main` }),
    group: () => room,
    groupByThread: (threadId: string) => threadId === "room-thread" ? room : undefined,
    taskByThread: (_botId: string, threadId: string) => threadId === "lane"
      ? { openedBy: { botId: "lead", name: "Lead", kind: "work", threadId: "room-thread", roomLane: true, at: 1 } } : undefined,
  } as unknown as Store;
  const { roomHandoffProblem } = createRoomAccess({ store });

  it("stops once its member leaves the room", () => {
    expect(roomHandoffProblem({ botId: "e1", threadId: "lane" })).toBeUndefined();
    room.memberIds = [];
    expect(roomHandoffProblem({ botId: "e1", threadId: "lane" })).toMatch(/^The addressed agent is no longer a member of this room, so its room job stopped/);
  });
});

describe("roomHandoffProblem", () => {
  const bots = {
    coder: { id: "coder", name: "Coder", visibility: { people: ["ada@acme.test"] } },
    tester: { id: "tester", name: "Tester", visibility: { people: ["ada@acme.test"] } },
    outsider: { id: "outsider", name: "Outsider" },
  } as unknown as Record<string, BotRecord>;
  const store = {
    bot: (id: string) => bots[id],
    taskByThread: (botId: string, threadId: string) => threadId.startsWith(botId) ? { threadId } : undefined,
  } as unknown as Store;
  const { roomHandoffProblem } = createRoomAccess({ store });
  const from = { botId: "coder", threadId: "coder-chat" };

  it("lets a bot reach its own thread whatever its audience, and keeps the audience rule for every other bot", () => {
    expect(roomHandoffProblem({ botId: "coder", threadId: "coder-review" }, from)).toBeUndefined();
    expect(roomHandoffProblem({ botId: "tester", threadId: "tester-work" }, from)).toBeUndefined();
    expect(roomHandoffProblem({ botId: "outsider", threadId: "outsider-work" }, from)).toMatch(/./);
  });
});

describe("roomSetupPending on a cold store", () => {
  const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("checks a talked-in room without hydrating its transcript", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const pendingRoom = store.createGroup("Pending", [bot.id]);
    const talkedRoom = store.createGroup("Talked", [bot.id]);
    store.appendMessage(talkedRoom.threadId, { role: "user", kind: "text", text: "Hello room" });
    flushLaterSaves();

    const cold = new Store(selection);
    const read = vi.spyOn(mdb, "readThread");
    try {
      const { roomSetupPending } = createRoomAccess({ store: cold });
      expect(roomSetupPending(cold.group(pendingRoom.id)!)).toBe(true);
      expect(roomSetupPending(cold.group(talkedRoom.id)!)).toBe(false);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });
});
