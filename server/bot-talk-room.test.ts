import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE_CLI = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const TEST_CAPABILITY_KEY = "bot-talk-fixture-capability";

let PORT = 0;
let WEBHOOK_PORT = 0;
let BASE = "";
let child: ChildProcess;
let home: string;
let fakeClaudeDump = "";
let mentionerDump = "";
let stderr = "";
const OUTSIDE_BOT = "Outside Bot";

interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

const api = async (method: string, path: string, body?: unknown): Promise<ApiResult> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const parsed: unknown = await res.json().catch(() => ({}));
  // SAFETY: the harness answers every /api route with a JSON object; anything else fails an assertion.
  return { status: res.status, body: (parsed ?? {}) as Record<string, unknown> };
};

const startTurn = async (botId: string, threadId: string): Promise<string> => {
  const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-openmausbot-test-capability": TEST_CAPABILITY_KEY },
    body: JSON.stringify({ botId, threadId, kind: "agents", skillAuthoring: true }),
  });
  return (await minted.json() as { token: string }).token;
};

const internal = async (method: string, path: string, body?: unknown): Promise<ApiResult> => {
  const url = new URL(path, BASE);
  const claims = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  const botId = String(claims.fromBotId ?? claims.botId ?? url.searchParams.get("fromBotId") ?? url.searchParams.get("botId") ?? "");
  const threadId = String(claims.fromThreadId ?? claims.threadId ?? url.searchParams.get("fromThreadId") ?? "");
  return asTurn(await startTurn(botId, threadId), method, path, body);
};

const asTurn = async (token: string, method: string, path: string, body?: unknown): Promise<ApiResult> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const parsed: unknown = await res.json().catch(() => ({}));
  // SAFETY: same contract as `api` above — internal routes answer JSON too.
  return { status: res.status, body: (parsed ?? {}) as Record<string, unknown> };
};

const field = (body: Record<string, unknown>, ...path: string[]): unknown => {
  let cursor: unknown = body;
  for (const key of path) {
    if (cursor === null || typeof cursor !== "object") return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
};

const str = (value: unknown): string => (typeof value === "string" ? value : "");

interface StoredMessage {
  id: string;
  role: string;
  kind: string;
  text?: string;
  from?: { botId: string; name: string };
  peerPost?: { unattended?: boolean };
  tool?: { name: string; ok?: boolean };
  comm?: { groupId: string; withName: string };
  card?: { requestId?: string; tool?: string; title?: string };
}

const messagesOf = async (threadId: string): Promise<StoredMessage[]> => {
  const { body } = await api("GET", `/api/threads/${threadId}/messages`);
  const messages = field(body, "messages");
  // SAFETY: /api/threads/:id/messages answers with the thread transcript.
  return Array.isArray(messages) ? (messages as StoredMessage[]) : [];
};

const patchFixtureBot = async (id: string, body: Record<string, unknown>) => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const patched = await api("PATCH", `/api/bots/${id}`, body);
    const retryable = patched.status === 409 && str(patched.body.error).startsWith("A bot is working right now,");
    if (!retryable || Date.now() >= deadline) {
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
};

const makeBot = async (
  name: string,
  section: string,
  instanceId = "claude",
): Promise<{ id: string; threadId: string }> => {
  const created = await api("POST", "/api/bots");
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = str(field(created.body, "bot", "id"));
  await patchFixtureBot(id, {
    name,
    section,
    modelSelection: { instanceId, model: "claude-sonnet-5" },
  });
  return { id, threadId: str(field(created.body, "bot", "threadId")) };
};

const makeRoom = async (
  name: string,
  memberIds: string[],
  section: string,
  // A case that must prove no turn ran picks a responder that would certainly have run.
  defaultResponder: Record<string, unknown> = { kind: "mentions" },
): Promise<{ id: string; threadId: string }> => {
  const created = await api("POST", "/api/groups", {
    name,
    memberIds,
    section,
    // An unfinished room setup is not open for posting; finishing it keeps these cases about posting rules.
    setup: { bulletin: "", defaultResponder },
  });
  expect(created.status).toBe(201);
  return {
    id: str(field(created.body, "group", "id")),
    threadId: str(field(created.body, "group", "threadId")),
  };
};

beforeAll(async () => {
  const base = await freePortBlock([0, 1]);
  PORT = base;
  WEBHOOK_PORT = base + 1;
  BASE = `http://127.0.0.1:${PORT}`;
  home = mkdtempSync(join(tmpdir(), "omb-bot-talk-"));
  fakeClaudeDump = join(home, "fake-claude-dump.json");
  mentionerDump = join(home, "mentioner-dump.json");
  mkdirSync(join(home, ".openmausbot"), { recursive: true });
  writeFileSync(
    join(home, ".openmausbot", "config.json"),
    JSON.stringify({
      instances: {
        claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE_CLI } },
        mentioner: {
          driver: "claudeAgent",
          displayName: "Mentioning fixture",
          environment: {
            FAKE_CLAUDE_DUMP: mentionerDump,
            FAKE_CLAUDE_REPLIES: JSON.stringify([`@${OUTSIDE_BOT} what do you think?`]),
          },
          config: { cli: FAKE_CLAUDE_CLI },
        },
      },
    }),
  );
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(PORT),
      OMB_WEBHOOK_PORT: String(WEBHOOK_PORT),
      FAKE_CLAUDE_DUMP: fakeClaudeDump,
      OMB_TEST_INTERNAL_CAPABILITY_KEY: TEST_CAPABILITY_KEY,
      OMB_PERSONAL_BUILD: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited during startup (${child.exitCode}). stderr:\n${stderr}`);
    try {
      if ((await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok) break;
    } catch {
    }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    await new Promise((wake) => setTimeout(wake, 150));
  }

}, 90_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  await removeTempDir(home);
});

describe("bots talk to each other only in the ALL room (Personal build)", () => {
  let a: { id: string; threadId: string }, b: { id: string; threadId: string }, outsider: { id: string; threadId: string };
  let all: { id: string; threadId: string }, side: { id: string; threadId: string };
  const ask = (fromBotId: string, fromThreadId: string, extra: Record<string, unknown>) =>
    internal("POST", "/api/internal/coordinate-bots", { fromBotId, fromThreadId, message: "status please", ...extra });

  beforeAll(async () => {
    a = await makeBot("Asker", "Talk");
    b = await makeBot("Helper", "Talk");
    outsider = await makeBot("Outsider", "Talk");
    all = await makeRoom("ALL", [a.id, b.id], "Talk");
    side = await makeRoom("Side", [a.id, b.id, outsider.id], "Talk");
  }, 60_000);

  it("delivers a plain call to ALL, not to a thread on the teammate", async () => {
    const before = await messagesOf(b.threadId);
    const sent = await ask(a.id, a.threadId, { botIds: [b.id], consult: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(str(sent.body.message)).toContain("room named ALL");
    const receipts = sent.body.receipts as Array<Record<string, unknown>>;
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.threadId).toBeUndefined();
    const row = readHandoffs(join(home, ".openmausbot")).find((node) => node.id === receipts[0]!.requestId);
    expect(row).toMatchObject({ botId: b.id, groupId: all.id, threadId: all.threadId });
    expect(await messagesOf(b.threadId)).toEqual(before);
  }, 40_000);

  it("ignores a thread of its own and another room named in the call", async () => {
    for (const extra of [{ thread: "new", title: "Private" }, { thread: "standing" }, { group_id: side.id }, { groupId: side.id }]) {
      const sent = await ask(a.id, a.threadId, { botIds: [b.id], message: `again ${JSON.stringify(extra)}`, ...extra });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const row = readHandoffs(join(home, ".openmausbot")).find((node) => node.id === (sent.body.receipts as Array<Record<string, unknown>>)[0]!.requestId);
      expect(row, JSON.stringify(extra)).toMatchObject({ groupId: all.id, threadId: all.threadId });
    }
  }, 60_000);

  it("refuses a teammate who is not in ALL, even though they share another room", async () => {
    const before = await messagesOf(outsider.threadId);
    const sent = await ask(a.id, a.threadId, { botIds: [outsider.id], group_id: side.id, thread: "new" });
    expect(sent.status).toBe(403);
    expect(str(sent.body.error)).toContain("not in the room named ALL");
    expect(await messagesOf(outsider.threadId)).toEqual(before);
  }, 40_000);

  it("refuses a sender who is not in ALL", async () => {
    const sent = await ask(outsider.id, outsider.threadId, { botIds: [b.id] });
    expect(sent.status).toBe(403);
    expect(str(sent.body.error)).toContain("You are not in the room named ALL");
  }, 40_000);

  it("refuses a post into a teammate's thread", async () => {
    const posted = await internal("POST", "/api/internal/post-to-thread", { fromBotId: a.id, fromThreadId: a.threadId, toThreadId: b.threadId, message: "psst" });
    expect(posted.status, JSON.stringify(posted.body)).toBe(403);
    expect(str(posted.body.error)).toContain("only in the room named ALL");
  }, 40_000);

  it("refuses to open a thread on a teammate", async () => {
    const opened = await internal("POST", "/api/internal/threads", { fromBotId: a.id, fromThreadId: a.threadId, toBotId: b.id, title: "Do it", message: "please" });
    expect(opened.status, JSON.stringify(opened.body)).toBe(403);
    expect(str(opened.body.error)).toContain("start_thread opens a thread on yourself only");
  }, 40_000);

  it("lets a bot post only into ALL", async () => {
    const elsewhere = await internal("POST", "/api/internal/post-to-room", { fromBotId: a.id, fromThreadId: a.threadId, groupId: side.id, message: "hello side" });
    expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(403);
    expect(str(elsewhere.body.error)).toContain("only in the room named ALL");
    const inAll = await internal("POST", "/api/internal/post-to-room", { fromBotId: a.id, fromThreadId: a.threadId, groupId: all.id, message: "hello all" });
    expect(inAll.status, JSON.stringify(inAll.body)).toBe(201);
  }, 40_000);

  it("does not turn a bot's call on itself into bot talk", async () => {
    // This build keeps one visible conversation per bot and answers its own start_thread with that rule; the ALL gate is not what refuses it.
    const own = await internal("POST", "/api/internal/threads", { fromBotId: a.id, fromThreadId: a.threadId, title: "Mine", message: "own work" });
    expect(own.status, JSON.stringify(own.body)).toBe(409);
    expect(str(own.body.error)).toContain("one visible conversation per bot");
    expect(str(own.body.error)).not.toContain("room named ALL");
  }, 40_000);
});
