import { describe, expect, it } from "vitest";
import { companionDeletionRefusal, RESEARCH_BOUND_DELETE_REFUSAL } from "./delete-guard.ts";
import { researchFixture } from "./testing/harness.ts";

const bound = (botId: string) => botId === "bot-a";

describe("companion deletion guard for Research T3 bindings", () => {
  it("refuses a companion deletion of a bound bot, with the Mac unbind step in the message", () => {
    expect(companionDeletionRefusal({ companion: true, botId: "bot-a", bound })).toBe(RESEARCH_BOUND_DELETE_REFUSAL);
    expect(RESEARCH_BOUND_DELETE_REFUSAL).toContain("Unbind it on the Mac");
  });

  it("allows a companion deletion of an unbound bot", () => {
    expect(companionDeletionRefusal({ companion: true, botId: "bot-b", bound })).toBeNull();
  });

  it("does not refuse the Mac's own owner, bound or not", () => {
    expect(companionDeletionRefusal({ companion: false, botId: "bot-a", bound })).toBeNull();
  });

  it("reads a bound bot as bound until it is unbound, since an unbound binding keeps its record", async () => {
    const f = await researchFixture();
    try {
      await f.connect();
      await f.host.service.bind("bot-a", { projectId: "proj-1" });
      expect(f.host.boundToResearch("bot-a")).toBe(true);
      f.host.service.unbind("bot-a");
      expect(f.host.service.bindingFor("bot-a")).not.toBeNull();
      expect(f.host.boundToResearch("bot-a")).toBe(false);
      expect(f.host.boundToResearch("bot-x")).toBe(false);
    } finally {
      await f.close();
    }
  });
});
