import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { experimentSchema, type Experiment } from "../research-t3/compute/schemas.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createResearchRecordsRoutes } from "./research-t3-records.ts";
import { PASS } from "./table.ts";

const CANARY = "sk-canary0123456789abcdefXYZ";
const BOT = "bot-a";
const EXPERIMENT = "exp_0123456789abcdef";
let base: string, workspace: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omb-records-routes-")));
  workspace = join(base, "ws");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "AGENTS.md"), "read me\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const experiment = (patch: Partial<Experiment> = {}): Experiment => experimentSchema.parse({
  id: EXPERIMENT, botId: BOT, environmentId: "env", projectId: "project", resourceId: "cr_0123456789abcdef", provider: "ssh",
  clientRequestId: "req", requestHash: "a".repeat(64), title: "Baseline", executable: "python3", status: "running", remoteJobId: "omb-req",
  createdAt: 1_000, updatedAt: 2_000, expiresAt: 9_000, ttlSeconds: 60, costState: "estimated", estimatedCostUsd: 1.5, actualCostUsd: null,
  reservedCostUsd: 1.5, ...patch,
});

function records(opts: { workspace?: string | null; experiments?: Experiment[]; scopes?: string[]; companion?: boolean } = {}) {
  const route = createResearchRecordsRoutes({
    workspaceFor: (botId) => (botId === BOT ? (opts.workspace === undefined ? workspace : opts.workspace) : null),
    experiment: (id) => (opts.experiments ?? []).find((item) => item.id === id) ?? null,
  });
  return async (method: string, path: string, body?: unknown) => {
    const req = { headers: {}, body } as unknown as Parameters<typeof route>[0]["req"];
    const res = { setHeader() {} } as unknown as Parameters<typeof route>[0]["res"];
    const auth = { kind: "loopback", scopes: opts.scopes ?? ["admin"], ...(opts.companion ? { companionDevice: "phone" } : {}) } as unknown as RequestAuth;
    let sent: { status: number; body: any } | undefined;
    const json = ((_res: unknown, status: number, payload: unknown) => { sent = { status, body: payload }; return undefined; }) as unknown as Parameters<typeof route>[0]["json"];
    const readBody = (async (r: { body?: unknown }) => r.body ?? null) as unknown as Parameters<typeof route>[0]["readBody"];
    const out = await route({ req, res, url: new URL(path, "http://x"), path, method, auth, json, readBody });
    return out === PASS ? { passed: true as const } : { status: sent!.status, body: sent!.body };
  };
}

describe("owner research records routes", () => {
  it("answer only the research records paths", async () => {
    expect(await records()("GET", "/api/bots/bot-a/research-tasks")).toEqual({ passed: true });
  });

  it("refuse a non-owner and a paired device", async () => {
    expect(await records({ scopes: ["client"] })("GET", `/api/bots/${BOT}/research-records`)).toMatchObject({ status: 403, body: { code: "owner_required" } });
    expect(await records({ companion: true })("GET", `/api/bots/${BOT}/research-records`)).toMatchObject({ status: 403, body: { code: "owner_required" } });
  });

  it("report no_binding for a Bot without a bound research project", async () => {
    expect(await records()("GET", "/api/bots/bot-b/research-records")).toMatchObject({ status: 404, body: { code: "no_binding" } });
  });

  it("refuse a workspace that is not a usable folder", async () => {
    expect(await records({ workspace: join(base, "missing") })("GET", `/api/bots/${BOT}/research-records`)).toMatchObject({ status: 400, body: { code: "workspace_invalid" } });
  });

  it("lists the index and a dry-run plan without any contents and without creating folders", async () => {
    const out = await records()("GET", `/api/bots/${BOT}/research-records`);
    expect(out).toMatchObject({ status: 200 });
    expect(JSON.stringify(out)).not.toContain("read me");
    expect((out as { body: { init: { items: unknown[] } } }).body.init.items.length).toBeGreaterThan(0);
    expect(existsSync(join(workspace, "memory"))).toBe(false);
  });

  it("dry-run init writes nothing", async () => {
    const out = await records()("POST", `/api/bots/${BOT}/research-records/init`, { dryRun: true });
    expect(out).toMatchObject({ status: 200, body: { plan: { items: expect.any(Array) } } });
    expect(existsSync(join(workspace, "memory"))).toBe(false);
  });

  it("init creates only missing items and never overwrites a file the owner wrote", async () => {
    const call = records();
    mkdirSync(join(workspace, "memory"));
    writeFileSync(join(workspace, "memory", "keep.md"), "owner notes\n");
    const first = await call("POST", `/api/bots/${BOT}/research-records/init`, { dryRun: false });
    expect(first).toMatchObject({ status: 200, body: { result: { ok: true } } });
    expect(readFileSync(join(workspace, "memory", "keep.md"), "utf8")).toBe("owner notes\n");
    const second = await call("POST", `/api/bots/${BOT}/research-records/init`, { dryRun: false });
    expect(second).toMatchObject({ status: 200, body: { result: { ok: true, created: [] } } });
  });

  it("reads only the named files, redacted, and refuses paths outside the layout", async () => {
    mkdirSync(join(workspace, "memory"));
    writeFileSync(join(workspace, "memory", "a.md"), `note ${CANARY}\n`);
    const out = await records()("POST", `/api/bots/${BOT}/research-records/read`, { paths: ["memory/a.md", "../escape.md"], maxBytes: 10_000 });
    expect(out).toMatchObject({ status: 200, body: { files: [{ path: "memory/a.md", redacted: true }], refused: [{ path: "../escape.md" }] } });
    expect(JSON.stringify(out)).not.toContain(CANARY);
  });

  it("refuses a symlink that leads out of the workspace", async () => {
    const outside = join(base, "outside.md");
    writeFileSync(outside, `secret ${CANARY}\n`);
    mkdirSync(join(workspace, "memory"));
    symlinkSync(outside, join(workspace, "memory", "link.md"));
    const out = await records()("POST", `/api/bots/${BOT}/research-records/read`, { paths: ["memory/link.md"], maxBytes: 10_000 });
    expect(out).toMatchObject({ status: 200, body: { files: [], refused: [{ path: "memory/link.md" }] } });
    expect(JSON.stringify(out)).not.toContain(CANARY);
  });

  it("rejects a read request that is out of bounds", async () => {
    const call = records();
    expect(await call("POST", `/api/bots/${BOT}/research-records/read`, { paths: Array.from({ length: 101 }, (_, i) => `memory/${i}.md`), maxBytes: 10 }))
      .toMatchObject({ status: 400, body: { code: "invalid_request" } });
    expect(await call("POST", `/api/bots/${BOT}/research-records/read`, { paths: ["AGENTS.md"], maxBytes: -1 }))
      .toMatchObject({ status: 400, body: { code: "invalid_request" } });
  });

  it("writes a manifest once for the bound Bot's experiment, masks it, and never overwrites", async () => {
    const call = records({ experiments: [experiment({ title: `Run ${CANARY}` })] });
    const first = await call("POST", `/api/bots/${BOT}/research-records/manifest`, { experimentId: EXPERIMENT });
    expect(first).toMatchObject({ status: 200, body: { written: expect.arrayContaining([`experiments/${EXPERIMENT}/reproducibility.json`]) } });
    const onDisk = readFileSync(join(workspace, "experiments", EXPERIMENT, "reproducibility.json"), "utf8");
    expect(onDisk).not.toContain(CANARY);
    expect(await call("POST", `/api/bots/${BOT}/research-records/manifest`, { experimentId: EXPERIMENT }))
      .toMatchObject({ status: 409, body: { code: "manifest_exists" } });
  });

  it("does not write a manifest for another Bot's experiment or an unknown one", async () => {
    expect(await records({ experiments: [experiment({ botId: "bot-other" })] })("POST", `/api/bots/${BOT}/research-records/manifest`, { experimentId: EXPERIMENT }))
      .toMatchObject({ status: 404, body: { code: "experiment_not_found" } });
    expect(await records()("POST", `/api/bots/${BOT}/research-records/manifest`, { experimentId: EXPERIMENT }))
      .toMatchObject({ status: 404, body: { code: "experiment_not_found" } });
    expect(existsSync(join(workspace, "experiments"))).toBe(false);
  });

  it("rejects a malformed experiment ID", async () => {
    expect(await records()("POST", `/api/bots/${BOT}/research-records/manifest`, { experimentId: "../../etc" }))
      .toMatchObject({ status: 400, body: { code: "invalid_request" } });
  });
});
