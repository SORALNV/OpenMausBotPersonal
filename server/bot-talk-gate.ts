// A Personal build's bot-to-bot talk: bots speak to each other only in the room named ALL. No bot opens or continues a thread
// on a teammate, posts into a teammate's thread, speaks to another room or reaches a bot at another place on its own.
// Security invariant: every path that carries one bot's words to another passes routeBotTalk or the room checks below, so a
// refusal here cannot be bypassed by choosing a different tool, thread mode or room.
import type { GroupRecord } from "./store.ts";

/** The one switch: a Personal build enforces it, every other build keeps the upstream behaviour. */
export const botTalkRoomOnly = (): boolean => process.env.OMB_PERSONAL_BUILD === "1";

/** The room's name, compared without case or surrounding space. */
export const BOT_TALK_ROOM_NAME = "ALL";

type RoomFacts = Pick<GroupRecord, "id" | "name" | "dm" | "memberIds">;
type BotFacts = { id: string; name: string };

const isBotTalkRoom = (room: Pick<RoomFacts, "name" | "dm">): boolean =>
  !room.dm && room.name.trim().toUpperCase() === BOT_TALK_ROOM_NAME;

/** The ALL room; absent when there is none, or when two rooms claim the name and none can be trusted to be the one. */
export function botTalkRoom<Room extends RoomFacts>(rooms: readonly Room[]): Room | undefined {
  const found = rooms.filter(isBotTalkRoom);
  return found.length === 1 ? found[0] : undefined;
}

export const NO_BOT_TALK_ROOM =
  `Bots talk to each other only in the room named ${BOT_TALK_ROOM_NAME}, and there is no such room. Do not retry: tell the person to create a room named ${BOT_TALK_ROOM_NAME} with the bots that should work together.`;

export const BOT_TALK_ELSEWHERE_REFUSED =
  `Bots talk to each other only in the room named ${BOT_TALK_ROOM_NAME}: no thread on a teammate, no other room and no bot at another place. Nothing was sent. Use coordinate_bots without group_id and thread, which delivers to ${BOT_TALK_ROOM_NAME}, or tell the person.`;

export const BOT_TALK_THREAD_REFUSED =
  `Posting into a teammate's thread is not available: bots talk to each other only in the room named ${BOT_TALK_ROOM_NAME}. Send it with coordinate_bots, which delivers to ${BOT_TALK_ROOM_NAME}.`;

export const BOT_TALK_START_THREAD_REFUSED =
  `start_thread opens a thread on yourself only. Bots talk to each other only in the room named ${BOT_TALK_ROOM_NAME}: use coordinate_bots for a teammate.`;

export const BOT_TALK_PROMPT =
  ` On this build every coordinate_bots call is delivered to the room named ${BOT_TALK_ROOM_NAME}, whatever group_id or thread says, and only members of ${BOT_TALK_ROOM_NAME} can be reached: bots never get a thread of their own with a teammate. Name the teammate in the message.`;

const SENDER_NOT_IN_ROOM =
  `You are not in the room named ${BOT_TALK_ROOM_NAME}, so you cannot talk to other bots. Nothing was sent: tell the person to add you to ${BOT_TALK_ROOM_NAME}, or finish the work yourself.`;

const notMember = (names: readonly string[]): string =>
  `${names.join(", ")} ${names.length === 1 ? "is" : "are"} not in the room named ${BOT_TALK_ROOM_NAME}, so ${names.length === 1 ? "it" : "they"} cannot be reached by a bot. Nothing was sent: tell the person to add ${names.length === 1 ? "it" : "them"} to ${BOT_TALK_ROOM_NAME}.`;

export type BotTalkRoute =
  | { applies: false }
  | { applies: true; ok: true; room: RoomFacts }
  | { applies: true; ok: false; status: number; error: string };

/** A call that names only the sender is its own thread's (start_thread's report_back, a sub-thread, steering one's own thread). */
export function talksToOthers(senderId: string, targetIds: readonly string[]): boolean {
  return targetIds.some((id) => id !== senderId);
}

/**
 * Where a coordinate call from `sender` goes. `reachesOthers` is false for the call that targets only the sender.
 * `isLinked` tells a bot of another place from one here: those can never be members of the ALL room.
 */
export function routeBotTalk(input: {
  enabled?: boolean;
  sender: BotFacts;
  targets: readonly BotFacts[];
  rooms: readonly RoomFacts[];
  isLinked?: (botId: string) => boolean;
  /** An ownThread or post the sender aims at a teammate. */
  post?: boolean;
}): BotTalkRoute {
  const { sender, targets, rooms, post } = input;
  if (!(input.enabled ?? botTalkRoomOnly()) || !talksToOthers(sender.id, targets.map((target) => target.id))) return { applies: false };
  if (post) return { applies: true, ok: false, status: 403, error: BOT_TALK_THREAD_REFUSED };
  if (targets.some((target) => input.isLinked?.(target.id))) return { applies: true, ok: false, status: 403, error: BOT_TALK_ELSEWHERE_REFUSED };
  const room = botTalkRoom(rooms);
  if (!room) return { applies: true, ok: false, status: 409, error: NO_BOT_TALK_ROOM };
  if (!room.memberIds.includes(sender.id)) return { applies: true, ok: false, status: 403, error: SENDER_NOT_IN_ROOM };
  const outside = targets.filter((target) => target.id !== sender.id && !room.memberIds.includes(target.id));
  if (outside.length) return { applies: true, ok: false, status: 403, error: notMember(outside.map((target) => target.name)) };
  return { applies: true, ok: true, room };
}

/** A room a bot may post into on its own: the ALL room, or any room in a build that does not enforce this. */
export function botMayPostInRoom(room: Pick<RoomFacts, "name" | "dm">, enabled: boolean = botTalkRoomOnly()): string | undefined {
  return !enabled || isBotTalkRoom(room)
    ? undefined
    : `Bots speak to each other only in the room named ${BOT_TALK_ROOM_NAME}. This post was not sent: say it in your reply, or post it in ${BOT_TALK_ROOM_NAME} if teammates need it.`;
}

/** Whether a bot's mention in its reply may start another bot's turn in this room. */
export function mentionsMayChain(room: Pick<RoomFacts, "name" | "dm">, enabled: boolean = botTalkRoomOnly()): boolean {
  return !enabled || isBotTalkRoom(room);
}
