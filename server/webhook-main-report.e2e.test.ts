import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { isBackgroundThread } from "../shared/background-thread.ts";

it("reports a webhook's final reply once in the chosen main conversation without exposing the execution as a chat", async () => {
  const fixture = await launchVerificationServer();
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { origin: fixture.info.url, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json() as any;
    expect(response.status, `${method} ${path}`).toBe(status);
    return value;
  };
  try {
    const { bot } = await api("POST", "/api/bots", { name: "Fixture notifier" }, 201);
    const main = bot.threadId;
    const { task: previous } = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Previous notification history" }, 201);
    await api("PATCH", `/api/bots/${bot.id}`, { mainThreadChoice: main });
    const { webhook, credential } = await api("POST", "/api/webhooks", {
      botId: bot.id, name: "Fixture webhook", prompt: "Summarize the notification only.", sameConversation: true,
      payloadFilter: { type: "notification" },
    }, 201);
    const path = `/api/webhooks/${webhook.id}`;
    await api("PATCH", path, { reportToMain: true, delivery: "post" }, 400);
    expect((await api("PATCH", path, { reportToMain: true })).webhook).toMatchObject({ reportToMain: true, sameConversation: true });
    const deliver = async (id: string, type: string) => {
      const response = await fetch(credential.url, { method: "POST", headers: {
        authorization: `Bearer ${credential.secret}`, "content-type": "application/json", "idempotency-key": id,
      }, body: JSON.stringify({ type, text: "fixture event text" }) });
      expect(response.status).toBe(202);
      return response.json() as Promise<any>;
    };
    const messages = async (thread: string) => (await api("GET", `/api/threads/${thread}/messages?limit=100`)).messages;
    const before = await messages(main);
    const previousBefore = await messages(previous.threadId);
    expect((await deliver("ignored", "other")).ignored).toBe(true);
    const receipt = await deliver("notification-1", "notification");
    expect(receipt.runId).toBeTruthy();
    expect(await deliver("notification-1", "notification")).toMatchObject({ duplicate: true, runId: receipt.runId });
    await expect.poll(async () => (await messages(main)).length, { timeout: 15_000 }).toBe(before.length + 1);
    const report = (await messages(main)).at(-1);
    expect(report).toMatchObject({ role: "bot", kind: "text", text: "hello from fake claude", automation: { runId: receipt.runId } });
    const { runs } = await api("GET", "/api/routines");
    const ownRuns = runs.filter((run: any) => run.webhookId === webhook.id);
    expect(ownRuns).toHaveLength(1);
    const [run] = ownRuns;
    expect(run).toMatchObject({ status: "completed", resultsThreadId: main });
    expect(run.threadId).not.toBe(main);
    const current = (await api("GET", "/api/bots")).bots.find((candidate: any) => candidate.id === bot.id);
    expect(current.tasks.filter((task: any) => !isBackgroundThread(task)).map((task: any) => task.threadId).sort()).toEqual([main, previous.threadId].sort());
    expect(await messages(previous.threadId)).toEqual(previousBefore);
    await api("PATCH", `/api/bots/${bot.id}/tasks/${previous.threadId}`, { archivedAt: Date.now() });
    expect(await messages(previous.threadId)).toEqual(previousBefore);
    expect((await api("PATCH", path, { reportToMain: false })).webhook.reportToMain).toBeUndefined();
  } finally {
    await fixture.close();
  }
}, 45_000);
