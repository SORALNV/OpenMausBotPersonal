# Bots talk only in the ALL room

On a Personal build (`OMB_PERSONAL_BUILD=1`) one bot reaches another bot only in the room named `ALL`.
The switch is `botTalkRoomOnly()` in `server/bot-talk-gate.ts`; every other build keeps the upstream behaviour.

| Path | Result |
|---|---|
| `coordinate_bots` to a teammate | Delivered to `ALL`, whatever `group_id` and `thread` say. The result comes back in `ALL` and resumes the sender. |
| A teammate outside `ALL`, or a sender outside `ALL` | Refused with a message that names who to add. Nothing is sent. |
| No room named `ALL`, or two of them | Refused: the person creates or renames one. |
| `post_to_thread` into a teammate's thread | Refused. |
| `start_thread` with another bot's id | Refused. A bot's own thread is unchanged. |
| `post_to_room` into any other room | Refused; `ALL` is allowed. |
| A bot's `@mention` in another room | No longer starts the mentioned bot's turn. A person's own `@mention` still does. |
| `room_plan` in another room | Refused, and the room's plan is left out of the prompt: the plan is shared by every bot in the room. |
| A bot at another place (bot link) | Refused. |

A bot never gets a thread of its own on a teammate: the room is the only record of bot talk.

## Check

`server/bot-talk-gate.test.ts` covers the rules; `server/bot-talk-room.test.ts` drives them against a fixture server. `server/room-roots.e2e.test.ts` (the Personal build cases) shows a bot's `@mention` chain running in `ALL` and starting nobody elsewhere, and `server/routes/room-plan.test.ts` covers the plan refusal.
