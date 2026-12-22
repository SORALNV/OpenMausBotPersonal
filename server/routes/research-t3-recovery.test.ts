import { readFileSync, writeFileSync } from "node:fs";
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

async function setup(scopes: readonly string[] = ["admin", "client"], extraAuth: Record<string, unknown> = {}) {
  const f = await researchFixture(); open.push(f);
  await f.connect();
  await f.host.service.bind("bot-a", { projectId: "proj-1" });
  const auth = { kind: "loopback", scopes, ...extraAuth } as unknown as RequestAuth;
  let host = f.host;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    void host.route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }).then((out) => { if (out === PASS) { res.writeHead(404); res.end("{}"); } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { f, api, restart: () => { host = f.reopen(); return host; } };
}

const ROUTES = [["GET", "/api/research-t3/health"], ["GET", "/api/research-t3/backups"], ["POST", "/api/research-t3/backups"], ["POST", "/api/research-t3/restore"]] as const;
const token = (f: ResearchFixture) => JSON.parse(readFileSync(join(f.directory, "research-t3-credentials.json"), "utf8")).credentials.accessToken as string;

describe("the owner's recovery routes", () => {
  it("answer the owner, and never with a token", async () => {
    const { f, api } = await setup();
    const health = await api("GET", "/api/research-t3/health");
    expect(health).toMatchObject({ status: 200, body: { ok: false, checks: expect.any(Array) } });
    const made = await api("POST", "/api/research-t3/backups", {});
    expect(made).toMatchObject({ status: 200, body: { backup: { name: expect.stringMatching(/^backup-/u) } } });
    const list = await api("GET", "/api/research-t3/backups");
    expect(list.body.backups).toEqual([{ name: made.body.backup.name, size: expect.any(Number), createdAt: expect.any(String) }]);
    const plan = await api("POST", "/api/research-t3/restore", { bundle: made.body.backup.name, dryRun: true });
    expect(plan).toMatchObject({ status: 200, body: { dryRun: true, requiresOverwrite: true } });
    const refused = await api("POST", "/api/research-t3/restore", { bundle: made.body.backup.name, dryRun: false });
    expect(refused).toMatchObject({ status: 409, body: { code: "conflict" } });
    const restored = await api("POST", "/api/research-t3/restore", { bundle: made.body.backup.name, dryRun: false, overwrite: true });
    expect(restored.status).toBe(200);
    for (const response of [health, made, list, plan, refused, restored]) expect(JSON.stringify(response.body)).not.toContain(token(f));
  });

  it("refuse a bad body and a bundle name that walks out of the folder", async () => {
    const { api } = await setup();
    expect(await api("POST", "/api/research-t3/backups", { path: "/tmp/x" })).toMatchObject({ status: 400, body: { code: "invalid_request" } });
    for (const body of [{}, { bundle: "x" }, { dryRun: true }, { bundle: "x", dryRun: "yes" }, { bundle: "x", dryRun: true, path: "/tmp" }]) {
      expect((await api("POST", "/api/research-t3/restore", body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const bundle of ["../research-t3.json", "..", "a/b.json", "a\\b.json", "/etc/passwd"]) {
      expect(await api("POST", "/api/research-t3/restore", { bundle, dryRun: true }), bundle).toMatchObject({ status: 400, body: { code: "invalid_request" } });
    }
  });

  it("refuse a non-owner and a paired device on every route", async () => {
    const client = await setup(["client"]);
    const phone = await setup(["admin", "client"], { companionDevice: "phone-1" });
    const marked = await setup();
    for (const [method, path] of ROUTES) {
      const body = method === "GET" ? undefined : {};
      for (const result of [await client.api(method, path, body), await phone.api(method, path, body), await marked.api(method, path, body, { "x-openmausbot-companion": "1" })]) {
        expect(result, `${method} ${path}`).toMatchObject({ status: 403, body: { code: "owner_required" } });
      }
    }
  });

  it("refuse research routes with a clear code while the ledger is damaged, and still report and repair", async () => {
    const { f, api, restart } = await setup();
    const made = (await api("POST", "/api/research-t3/backups", {})).body.backup.name as string;
    writeFileSync(join(f.directory, "research-t3-tasks.json"), "{bad", { mode: 0o600 });
    restart();
    for (const path of ["/api/research-t3/tasks", "/api/bots/bot-a/research-tasks", "/api/bots/bot-a/research-binding", "/api/research-t3/projects", "/api/research-t3/tasks/rt_0000000000000000/read"]) {
      expect(await api("GET", path), path).toMatchObject({ status: 503, body: { code: "store_unavailable" } });
    }
    expect(await api("GET", "/api/research-t3")).toMatchObject({ status: 200, body: { available: false, unavailableReason: expect.any(String) } });
    expect((await api("GET", "/api/research-t3/health")).body.checks.find((one: { id: string }) => one.id === "task_ledger")).toMatchObject({ status: "fail" });
    expect(await api("POST", "/api/research-t3/backups", {})).toMatchObject({ status: 503, body: { code: "store_unavailable" } });
    expect(await api("POST", "/api/research-t3/restore", { bundle: made, dryRun: false, overwrite: true })).toMatchObject({ status: 200, body: { available: true } });
    expect((await api("GET", "/api/research-t3/tasks")).status).toBe(200);
  });

  it("mask secrets in read output and say how many, leaving other text as it was", async () => {
    const { f, api } = await setup();
    const started = await f.host.service.startTask("bot-a", { title: "t", instructions: "go" });
    const thread = [...f.fake.threads.keys()][0]!;
    f.fake.addMessage(thread, "agent", "Line one.\nLine two.");
    f.fake.addMessage(thread, "agent", "use Bearer canaryBEARER0123456789 and ghp_canaryABCDEFGHIJKLMNOPQRS");
    const read = await api("GET", `/api/research-t3/tasks/${started.taskId}/read`);
    const texts = read.body.items.map((item: { text: string }) => item.text);
    expect(texts).toContain("Line one.\nLine two.");
    expect(JSON.stringify(read.body)).not.toContain("canary");
    expect(read.body.redaction).toEqual({ applied: true, count: 2 });
  });
});
