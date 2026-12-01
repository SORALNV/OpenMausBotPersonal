import { afterEach, expect, it, vi } from "vitest";
import { botThreadsShown, personalSingleThread } from "./bot-thread-visibility";
import { botOpensTo, openBot } from "@/state/thread-navigation";

afterEach(() => vi.unstubAllEnvs());

it("opens the bot's main conversation in a Personal build, however many explicit threads it has", () => {
  vi.stubEnv("VITE_OMB_PERSONAL", "1");
  const bot = { id: "pi", threadId: "shelf", mainThreadId: "manager", tasks: [
    { threadId: "manager" }, { threadId: "mcp" }, { threadId: "shelf" },
  ] };
  expect(personalSingleThread()).toBe(true);
  expect(botThreadsShown(false)).toBe(false);
  expect(botThreadsShown(true)).toBe(false);
  expect(botOpensTo(bot, false)).toBe("manager");
  const actions: unknown[] = [];
  openBot(action => actions.push(action), bot, false);
  expect(actions).toEqual([{ type: "switchTask", botId: "pi", threadId: "manager" }]);
});

it("does not reintroduce automatic or archived threads into a single-conversation bot", () => {
  vi.stubEnv("VITE_OMB_PERSONAL", "1");
  const bot = { id: "mail", threadId: "job", mainThreadId: "main", tasks: [
    { threadId: "main" }, { threadId: "job", background: true },
    { threadId: "routine", routineRunId: "run" }, { threadId: "work", openedBy: { kind: "work" } },
    { threadId: "old", archivedAt: 1 },
  ] };
  expect(botThreadsShown(false)).toBe(false);
  expect(botOpensTo(bot, false)).toBe("main");
});

it("retains the configured upstream behavior outside the Personal build", () => {
  vi.stubEnv("VITE_OMB_PERSONAL", "0");
  expect(personalSingleThread()).toBe(false);
  expect(botThreadsShown(false)).toBe(false);
  expect(botThreadsShown(true)).toBe(true);
});
