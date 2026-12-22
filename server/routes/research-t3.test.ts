import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { researchFixture, type ResearchFixture } from "../research-t3/testing/harness.ts";
import { PASS } from "./table.ts";

const open: ResearchFixture[] = [];
const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } for (const f of open.splice(0)) await f.close(); });

async function setup(scopes: readonly string[] = ["admin", "client"]) {
  const f = await researchFixture(); open.push(f);
  const auth = { kind: "loopback", scopes } as unknown as RequestAuth;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    void f.host.route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }).then((out) => { if (out === PASS) { res.writeHead(404); res.end("{}"); } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any, text: "" };
  };
  return { f, api };
}

describe("the owner's research T3 routes", () => {
  it("refuse everything without the admin scope, a Bot-side capability included", async () => {
    const { api } = await setup(["client"]);
    for (const [method, path] of [["GET", "/api/research-t3"], ["PUT", "/api/research-t3"], ["POST", "/api/research-t3/connect"], ["POST", "/api/research-t3/disconnect"], ["GET", "/api/research-t3/projects"],
      ["POST", "/api/research-t3/check"], ["GET", "/api/research-t3/tasks"], ["POST", "/api/research-t3/tasks/prune"], ["POST", "/api/research-t3/tasks/rt_0000000000000000/reconcile"], ["POST", "/api/research-t3/tasks/rt_0000000000000000/retry"], ["POST", "/api/research-t3/tasks/rt_0000000000000000/release-tracking"],
      ["POST", "/api/research-t3/tasks/rt_0000000000000000/operations/op_00000000000000000000000000000000/reconcile"], ["POST", "/api/research-t3/tasks/rt_0000000000000000/operations/op_00000000000000000000000000000000/retry"], ["POST", "/api/research-t3/tasks/rt_0000000000000000/operations/op_00000000000000000000000000000000/release-tracking"],
      ["GET", "/api/bots/bot-a/research-binding"], ["PUT", "/api/bots/bot-a/research-binding"], ["DELETE", "/api/bots/bot-a/research-binding"], ["GET", "/api/bots/bot-a/research-tasks"]] as const) {
      const result = await api(method, path, method === "GET" || method === "DELETE" ? undefined : {});
      expect(result.status, `${method} ${path}`).toBe(403);
    }
  });

  it("passes on every other path", async () => {
    const { api } = await setup();
    expect((await api("GET", "/api/native-connect")).status).toBe(404);
    expect((await api("GET", "/api/bots/bot-a/profile")).status).toBe(404);
  });

  it("walks settings, connect, projects, bind, status, unbind and disconnect without ever returning a secret", async () => {
    const { f, api } = await setup();
    const initial = await api("GET", "/api/research-t3");
    expect(initial.body).toMatchObject({ available: true, connection: null, defaults: { baseUrl: "http://127.0.0.1:3774", oauthAccess: "approval-required" }, bindings: [] });
    const saved = await api("PUT", "/api/research-t3", { baseUrl: f.fake.url, baseDir: f.baseDir, oauthAccess: "auto-accept-edits", modelSelection: { instanceId: "codex", model: "gpt-x" } });
    expect(saved.body.connection).toMatchObject({ baseUrl: f.fake.url, oauthAccess: "auto-accept-edits", connected: false, environmentId: null, modelSelection: { instanceId: "codex", model: "gpt-x" } });
    expect((await api("GET", "/api/research-t3/projects")).status).toBe(409);
    expect((await api("POST", "/api/research-t3/connect", {})).body.connection).toMatchObject({ connected: true, environmentId: f.fake.environmentId, grantedOAuthAccess: "auto-accept-edits", needsReconnect: false });
    expect((await api("GET", "/api/research-t3/projects")).body.projects.map((p: { id: string }) => p.id)).toEqual(["proj-1", "proj-2"]);
    expect((await api("POST", "/api/research-t3/check")).body).toMatchObject({ ok: true, environmentId: f.fake.environmentId });

    expect((await api("GET", "/api/bots/bot-a/research-binding")).body).toEqual({ binding: null });
    const bound = await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-1", runtimeMode: "auto" });
    expect(bound.body.binding).toMatchObject({ botId: "bot-a", projectId: "proj-1", runtimeMode: "auto", enabled: true, revision: 1, workspacePath: f.workspace("one") });
    expect((await api("GET", "/api/bots/bot-a/research-tasks")).body.tasks).toEqual([]);
    expect((await api("PUT", "/api/bots/bot-b/research-binding", { projectId: "proj-1" }))).toMatchObject({ status: 409, body: { code: "project_taken" } });
    expect((await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-1", expectedRevision: 9 }))).toMatchObject({ status: 409, body: { code: "conflict" } });
    expect((await api("PUT", "/api/bots/ghost/research-binding", { projectId: "proj-2" })).status).toBe(404);
    expect((await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "mcp:none" }))).toMatchObject({ status: 404, body: { code: "project_gone" } });
    expect((await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-2", extra: 1 })).status).toBe(400);
    expect((await api("GET", "/api/research-t3")).body.bindings).toEqual([expect.objectContaining({ botId: "bot-a", enabled: true })]);

    const unbound = await api("DELETE", "/api/bots/bot-a/research-binding");
    expect(unbound.body.binding).toMatchObject({ enabled: false, disabledReason: "unbound" });
    expect((await api("DELETE", "/api/bots/bot-b/research-binding")).status).toBe(404);

    expect((await api("POST", "/api/research-t3/disconnect", {})).body.connection).toMatchObject({ connected: false, environmentId: f.fake.environmentId });
    const token = JSON.parse(readFileSync(join(f.directory, "research-t3-credentials.json"), "utf8")).credentials;
    expect(token).toBeNull();
    expect((await api("GET", "/api/research-t3/projects")).status).toBe(409);
  });

  it("never returns the token or the approver session in any response, nor in an error", async () => {
    const { f, api } = await setup();
    await api("PUT", "/api/research-t3", { baseUrl: f.fake.url, baseDir: f.baseDir });
    const responses = [await api("POST", "/api/research-t3/connect", {})];
    const token = JSON.parse(readFileSync(join(f.directory, "research-t3-credentials.json"), "utf8")).credentials.accessToken as string;
    responses.push(await api("GET", "/api/research-t3"), await api("GET", "/api/research-t3/projects"), await api("POST", "/api/research-t3/check"), await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-1" }));
    f.fake.restart();
    f.fake.environmentId = "other";
    responses.push(await api("POST", "/api/research-t3/check"));
    for (const response of responses) {
      const text = JSON.stringify(response.body);
      expect(text).not.toContain(token);
      expect(text).not.toContain(f.fake.approverToken);
      expect(text).not.toMatch(/accessToken|access_token/u);
    }
    expect(responses.at(-1)).toMatchObject({ status: 409, body: { code: "environment_mismatch" } });
  });

  it("answers a bad settings body or address with 400 and a code", async () => {
    const { api } = await setup();
    expect(await api("PUT", "/api/research-t3", { baseUrl: "http://127.0.0.1:3773" })).toMatchObject({ status: 400, body: { code: "invalid_base_url" } });
    expect(await api("PUT", "/api/research-t3", { baseUrl: "http://example.com:3774" })).toMatchObject({ status: 400, body: { code: "invalid_base_url" } });
    expect(await api("PUT", "/api/research-t3", { nonsense: true })).toMatchObject({ status: 400, body: { code: "invalid_request" } });
    expect(await api("PUT", "/api/research-t3", { oauthAccess: "root" })).toMatchObject({ status: 400, body: { code: "invalid_request" } });
    expect(await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-1", runtimeMode: "read-only" })).toMatchObject({ status: 400, body: { code: "invalid_request" } });
    expect(await api("POST", "/api/research-t3/connect", {})).toMatchObject({ status: 400, body: { code: "invalid_request" } });
  });

  it("reports an unavailable store and a disabled binding after a project disappears", async () => {
    const { f, api } = await setup();
    await api("PUT", "/api/research-t3", { baseUrl: f.fake.url, baseDir: f.baseDir });
    await api("POST", "/api/research-t3/connect", {});
    await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-1" });
    f.fake.removeProject("proj-1");
    const listed = await api("GET", "/api/research-t3/projects");
    expect(listed.body).toMatchObject({ truncated: false });
    expect((await api("GET", "/api/bots/bot-a/research-binding")).body.binding).toMatchObject({ enabled: true });
    expect((await api("POST", "/api/research-t3/check", {})).body).toMatchObject({ ok: true, disabledBindings: ["bot-a"] });
    expect((await api("GET", "/api/bots/bot-a/research-binding")).body.binding).toMatchObject({ enabled: false, disabledReason: "project-gone" });
  });

  it("lists, reconciles, retries and releases an unknown launch through owner-only routes", async () => {
    const { f, api } = await setup();
    await api("PUT", "/api/research-t3", { baseUrl: f.fake.url, baseDir: f.baseDir });
    await api("POST", "/api/research-t3/connect", {});
    await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-1" });
    f.fake.hook("t3_thread_launch", { dropBefore: true });
    const lost = await f.host.service.startTask("bot-a", { title: "Lost", instructions: "secret instructions" });
    const listed = await api("GET", "/api/research-t3/tasks");
    expect(listed.status).toBe(200);
    expect(listed.body.tasks.map((task: { title: string; status: string }) => [task.title, task.status])).toEqual([["Lost", "unknown"]]);
    expect(JSON.stringify(listed.body)).not.toContain("secret instructions");
    expect(listed.body.tasks.find((task: { title: string }) => task.title === "Lost")).toMatchObject({ retryable: true, hasThread: false });
    expect((await api("GET", "/api/bots/bot-a/research-tasks")).body.tasks).toHaveLength(1);

    expect((await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-2" })).body).toMatchObject({ code: "launch_outstanding" });
    expect((await api("POST", `/api/research-t3/tasks/${lost.taskId}/reconcile`, { extra: 1 })).status).toBe(400);
    expect((await api("POST", `/api/research-t3/tasks/${lost.taskId}/reconcile`, {})).body).toMatchObject({ status: "unknown" });
    expect(f.fake.launches()).toHaveLength(1);
    f.fake.hook("t3_thread_launch", { failWith: { code: "capability_denied", message: "refused" } });
    expect((await api("POST", `/api/research-t3/tasks/${lost.taskId}/retry`, {})).body).toMatchObject({ status: "unknown" });
    expect((await api("POST", `/api/research-t3/tasks/${lost.taskId}/release-tracking`, { extra: 1 })).status).toBe(400);
    expect((await api("POST", `/api/research-t3/tasks/${lost.taskId}/release-tracking`, {})).body).toMatchObject({ status: "unknown", trackingReleased: true, t3Stopped: false });
    expect((await api("POST", `/api/research-t3/tasks/${lost.taskId}/retry`, {})).body).toMatchObject({ code: "launch_outstanding" });
    expect((await api("POST", "/api/research-t3/tasks/rt_ffffffffffffffff/reconcile", {})).body).toMatchObject({ code: "task_not_found" });
    expect((await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-2" })).status).toBe(200);
    await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-1" });
    f.fake.hook("t3_thread_launch", { failWith: { code: "invalid_request", message: "refused" } });
    await f.host.service.startTask("bot-a", { title: "Refused", instructions: "more secret instructions" });

    expect((await api("POST", "/api/research-t3/tasks/prune", { olderThanDays: -1 })).status).toBe(400);
    expect((await api("POST", "/api/research-t3/tasks/prune", { nonsense: true })).status).toBe(400);
    expect((await api("POST", "/api/research-t3/tasks/prune", {})).body).toEqual({ removed: 1, remaining: 1 });
    expect((await api("GET", "/api/research-t3/tasks")).body.tasks).toMatchObject([expect.objectContaining({ taskId: lost.taskId, status: "unknown", trackingReleased: true })]);
  });

  it("lets only owner routes reconcile, retry with the same ID, or release follow-up tracking", async () => {
    const { f, api } = await setup();
    await api("PUT", "/api/research-t3", { baseUrl: f.fake.url, baseDir: f.baseDir });
    await api("POST", "/api/research-t3/connect", {});
    await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-1" });
    const started = await f.host.service.startTask("bot-a", { title: "Follow-up control", instructions: "Start safely." });
    f.fake.hook("t3_thread_send", { dropBefore: true });
    const uncertain = await f.host.service.sendMessage("bot-a", started.taskId, "Check one more measurement.");
    const operationId = String(uncertain.operationId);
    expect(uncertain).toMatchObject({ status: "unknown" });
    const checked = await api("POST", `/api/research-t3/tasks/${started.taskId}/operations/${operationId}/reconcile`, {});
    expect(checked.body).toMatchObject({ status: "unknown", checked: true });
    const retried = await api("POST", `/api/research-t3/tasks/${started.taskId}/operations/${operationId}/retry`, {});
    expect(retried.body).toMatchObject({ status: "accepted", resent: true });

    f.fake.hook("t3_thread_send", { dropBefore: true });
    const second = await f.host.service.sendMessage("bot-a", started.taskId, "Add a note to the experiment log.");
    const released = await api("POST", `/api/research-t3/tasks/${started.taskId}/operations/${String(second.operationId)}/release-tracking`, {});
    expect(released.body).toMatchObject({ status: "unknown", trackingReleased: true, t3Stopped: false });
    expect((await api("GET", `/api/bots/bot-a/research-tasks`)).body.tasks[0].operations).toHaveLength(2);
  });

  it("gives the owner each task's thread reference, never its instructions", async () => {
    const { f, api } = await setup();
    await api("PUT", "/api/research-t3", { baseUrl: f.fake.url, baseDir: f.baseDir });
    await api("POST", "/api/research-t3/connect", {});
    await api("PUT", "/api/bots/bot-a/research-binding", { projectId: "proj-1" });
    const started = await f.host.service.startTask("bot-a", { title: "Referenced", instructions: "secret instructions" });
    const listed = (await api("GET", "/api/bots/bot-a/research-tasks")).body;
    expect(listed.tasks[0]).toMatchObject({ taskId: started.taskId, threadId: expect.any(String) });
    expect(JSON.stringify(listed)).not.toContain("secret instructions");
  });
});
