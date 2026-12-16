// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

import { roomPin } from "./message-menu";

it("pins and unpins a room message on the thread it belongs to", () => {
  const dispatch = vi.fn();
  const message = { id: "m1", role: "bot", kind: "text", text: "Pin me", at: 1 } as const;
  const pin = roomPin({ id: "room", threadId: "side", pinnedMessageId: undefined }, message, dispatch)!;
  expect(pin.pinned).toBe(false);
  pin.onToggle();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "pinGroupMessage", groupId: "room", threadId: "side", messageId: "m1" });

  const unpin = roomPin({ id: "room", threadId: "side", pinnedMessageId: "m1" }, message, dispatch)!;
  expect(unpin.pinned).toBe(true);
  unpin.onToggle();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "pinGroupMessage", groupId: "room", threadId: "side", messageId: "" });
});
