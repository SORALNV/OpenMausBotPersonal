import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ReadError } from "./himalaya-readonly.mjs";
import { argumentsFor, buildSendCommand, runSend, SendError } from "./himalaya-send.mjs";

const SCRIPT = fileURLToPath(new URL("./himalaya-send.mjs", import.meta.url));
const LOCAL_ID = /^\d{8}T\d{6}-[0-9a-f]{8}$/u;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;
const RECORD_KEYS = ["account", "attempts", "bcc", "body", "body_bytes", "cc", "created_at", "expires_at", "fingerprint", "id", "last_error", "status", "subject", "to"];
const SENT_KEYS = [...RECORD_KEYS, "receipt", "sent_at"];
const DRAFT = ["draft", "--account", "alpha", "--to", "user@example.test", "--subject", "件名", "--body", "本文"];
const HOUR = 3_600_000;
const T0 = Date.parse("2026-10-18T03:00:00Z");
const at = offset => () => T0 + offset;

function fixture(context) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "himalaya-send-fixture-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "config.toml"), stateDir = join(root, "send-state");
  writeFileSync(config, "[accounts.alpha]\n# SYNTHETIC_CONFIG_SECRET\n", { mode: 0o600 });
  const calls = [];
  let responder = async () => ({ accounts: [{ name: "alpha" }, { name: "beta" }] });
  const options = { binary: "/synthetic/himalaya", config, stateDir, execute: async (binary, command, limits) => { calls.push({ binary, command, limits }); return responder(command, limits); } };
  return { root, config, stateDir, calls, options,
    respond: callback => { responder = callback; },
    run: (argv, extra = {}) => runSend(argv, { ...options, ...extra }),
    pendingPath: id => join(stateDir, "pending", `${id}.json`),
    sentPath: id => join(stateDir, "sent", `${id}.json`),
  };
}

test("compose arguments bind every user value with = so data can never become a flag", () => {
  const record = { account: "alpha", to: ["user@example.test"], cc: ["cc@example.test"], bcc: ["bcc@example.test"], subject: "--log-level=trace", body: "--help\r\nline" };
  const command = buildSendCommand("/fixture/config.toml", record);
  assert.deepEqual(command, ["-c", "/fixture/config.toml", "--json", "--log-level", "off", "--account=alpha", "message", "compose", "--to=user@example.test", "--cc=cc@example.test", "--bcc=bcc@example.test", "--subject=--log-level=trace", "--body=--help\r\nline", "--send"]);
  assert.ok(command.includes("--body=--help\r\nline"));
  const minimal = buildSendCommand("/fixture/config.toml", { account: "alpha", to: ["user@example.test"], cc: [], bcc: [], subject: "S", body: "B" });
  assert.ok(!minimal.some(part => part.startsWith("--cc") || part.startsWith("--bcc")));
});

test("arguments parse into bounded, typed values", async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "himalaya-send-args-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const bodyFile = join(root, "body.txt");
  writeFileSync(bodyFile, "file body\r\nline", { mode: 0o600 });
  assert.deepEqual(argumentsFor(["draft", "--account", "alpha", "--to", "user@example.test", "--to", "second@example.test", "--cc", "cc@example.test", "--bcc", "bcc@example.test", "--subject", "  件名 subject  ", "--body", "本文\r\nline\n"]), { operation: "draft", values: { account: "alpha", to: ["user@example.test", "second@example.test"], cc: ["cc@example.test"], bcc: ["bcc@example.test"], subject: "件名 subject", body: "本文\r\nline\n" } });
  assert.deepEqual(argumentsFor(["draft", "--account=alpha", "--to=user@example.test", "--subject=S", `--body-file=${bodyFile}`]), { operation: "draft", values: { account: "alpha", to: ["user@example.test"], cc: [], bcc: [], subject: "S", body: "file body\r\nline" } });
  const ten = Array.from({ length: 10 }, (_, index) => `user${index}@example.test`);
  assert.deepEqual(argumentsFor(["draft", "--account", "alpha", ...ten.flatMap(address => ["--to", address]), "--subject", "S", "--body", "B"]).values.to, ten);
  assert.equal(argumentsFor(["draft", "--account", "alpha", "--to", "user@example.test", "--subject", "x".repeat(500), "--body", "B"]).values.subject.length, 500);
  assert.deepEqual(argumentsFor(["list"]), { operation: "list", values: {} });
  assert.deepEqual(argumentsFor(["sent"]), { operation: "sent", values: {} });
  for (const operation of ["show", "cancel", "approve"]) {
    assert.deepEqual(argumentsFor([operation, "--id", "20260101T000000-0a1b2c3d"]), { operation, values: { id: "20260101T000000-0a1b2c3d" } });
  }
});

test("invalid operations, flags and values fail closed as typed errors", async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "himalaya-send-reject-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "directory");
  mkdirSync(directory);
  writeFileSync(join(root, "target.txt"), "x", { mode: 0o600 });
  const linked = join(root, "linked.txt");
  symlinkSync(join(root, "target.txt"), linked);
  const draft = (...rest) => ["draft", ...rest];
  const accepted = draft("--account", "alpha", "--to", "user@example.test", "--subject", "S", "--body", "B");
  assert.throws(() => argumentsFor(["send"]), error => error instanceof SendError && error.code === "ARGUMENT");
  for (const argv of [
    ["send"], ["delete"], ["raw"], ["__proto__"], [""], [], [null], "draft", ["draft"], accepted.slice(0, -2),
    draft("--account", "alpha", "--account", "beta", "--to", "user@example.test", "--subject", "S", "--body", "B"),
    [...accepted, "--body-file", "other"], [...accepted, "--id", "20260101T000000-0a1b2c3d"], [...accepted, "--extra", "x"],
    draft("positional", "--account", "alpha", "--to", "user@example.test", "--subject", "S", "--body", "B"),
    draft("--account", "alpha", "--to", "user@example.test", "--subject", "S", "--body", "B\0C"),
    draft("--account", "alpha", "--to", "user@example.test", "--subject", "S", "--body", ""),
    draft("--account", "alpha", "--to", "user@example.test", "--subject", "S", "--body", "B", "--to"),
    draft("--account", "alpha", "--to", "user@example.test", "--subject", "S", "--body"),
    draft("--account", "alpha", "--to", "user@example.test", "--subject", "x".repeat(501), "--body", "B"),
    draft("--account", "alpha", "--to", "user@example.test", "--subject", "   ", "--body", "B"),
    draft("--account", "alpha", "--to", "user at example.test", "--subject", "S", "--body", "B"),
    draft("--account", "alpha", "--to", "user@example.test", "--subject", "S", "--body-file", directory),
    draft("--account", "alpha", "--to", "user@example.test", "--subject", "S", "--body-file", linked),
    ["list", "--to", "user@example.test"], ["sent", "--account", "alpha"],
    draft("--account", "alpha", ...Array.from({ length: 11 }, (_, index) => ["--to", `user${index}@example.test`]).flat(), "--subject", "S", "--body", "B"),
  ]) assert.throws(() => argumentsFor(argv), { code: "ARGUMENT" });
  for (const operation of ["show", "cancel", "approve"]) {
    assert.throws(() => argumentsFor([operation]), { code: "ARGUMENT" });
    assert.throws(() => argumentsFor([operation, "--id", "X"]), { code: "ARGUMENT" });
  }
});

test("draft verifies the account with the backend and queues a body-free summary", async context => {
  const f = fixture(context);
  const result = await f.run(["draft", "--account", "alpha", "--to", "user@example.test", "--cc", "cc@example.test", "--bcc", "bcc@example.test", "--subject", "件名", "--body", "本文"]);
  assert.equal(result.version, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].binary, "/synthetic/himalaya");
  assert.deepEqual(f.calls[0].command, ["-c", f.config, "--json", "--log-level", "off", "account", "list"]);
  assert.deepEqual(f.calls[0].limits, { timeoutMs: 12_000, maxBytes: 1_048_576, killGraceMs: 250 });
  const draft = result.draft;
  assert.ok(!("body" in draft));
  assert.match(draft.id, LOCAL_ID);
  assert.equal(draft.account, "alpha");
  assert.deepEqual(draft.to, ["user@example.test"]);
  assert.deepEqual(draft.cc, ["cc@example.test"]);
  assert.deepEqual(draft.bcc, ["bcc@example.test"]);
  assert.equal(draft.subject, "件名");
  assert.equal(draft.body_bytes, Buffer.byteLength("本文"));
  assert.equal(draft.attempts, 0);
  assert.equal(draft.last_error, null);
  assert.equal(draft.status, "pending");
  assert.match(draft.created_at, RFC3339);
  assert.equal(new Date(draft.expires_at).getTime() - new Date(draft.created_at).getTime(), 24 * HOUR);
  assert.equal(result.approve_command, `himalaya-send.mjs approve --id ${draft.id}`);
  assert.ok(existsSync(f.pendingPath(draft.id)));
});

test("unreported accounts are never queued", async context => {
  const f = fixture(context);
  f.respond(async () => ({ accounts: [{ name: "beta" }] }));
  await assert.rejects(f.run(DRAFT), { code: "ACCOUNT_MISSING" });
  f.respond(async () => ({ accounts: [] }));
  await assert.rejects(f.run(DRAFT), { code: "ACCOUNT_MISSING" });
  f.respond(async () => ({}));
  await assert.rejects(f.run(DRAFT), { code: "ACCOUNT_MISSING" });
  assert.deepEqual(readdirSync(join(f.stateDir, "pending")), []);
});

test("list summaries hide bodies, show exposes the record and cancel forgets it", async context => {
  const f = fixture(context);
  assert.deepEqual((await f.run(["list"], { now: at(0) })).drafts, []);
  const first = await f.run(DRAFT, { now: at(0) });
  const second = await f.run(["draft", "--account", "alpha", "--to", "other@example.test", "--subject", "第二", "--body", "body two"], { now: at(5 * 60_000) });
  const listed = await f.run(["list"], { now: at(6 * 60_000) });
  assert.equal(listed.version, 1);
  assert.equal(listed.drafts.length, 2);
  assert.deepEqual(listed.drafts.map(entry => entry.id), [first.draft.id, second.draft.id]);
  for (const entry of listed.drafts) assert.ok(!("body" in entry) && entry.body_bytes > 0);
  const shown = await f.run(["show", "--id", first.draft.id], { now: at(6 * 60_000) });
  assert.equal(shown.version, 1);
  assert.equal(shown.draft.body, "本文");
  assert.deepEqual(Object.keys(shown.draft).sort(), [...RECORD_KEYS].sort());
  await assert.rejects(f.run(["show", "--id", "20260101T000000-0a1b2c3d"], { now: at(6 * 60_000) }), { code: "DRAFT_NOT_FOUND" });
  const canceled = await f.run(["cancel", "--id", first.draft.id], { now: at(6 * 60_000) });
  assert.deepEqual(canceled, { version: 1, canceled: first.draft.id });
  assert.equal(existsSync(f.pendingPath(first.draft.id)), false);
  await assert.rejects(f.run(["show", "--id", first.draft.id], { now: at(6 * 60_000) }), { code: "DRAFT_NOT_FOUND" });
  assert.equal((await f.run(["list"], { now: at(6 * 60_000) })).drafts.length, 1);
});

test("approve requires a terminal and explicit confirmation", async context => {
  const f = fixture(context);
  const { draft } = await f.run(DRAFT);
  await assert.rejects(f.run(["approve", "--id", draft.id], { tty: false }), { code: "TTY_REQUIRED" });
  let confirmed = null;
  const declined = await f.run(["approve", "--id", draft.id], { tty: true, confirm: async record => { confirmed = record; return false; } });
  assert.deepEqual(declined, { version: 1, approved: false, id: draft.id });
  assert.equal(confirmed.body, "本文");
  assert.equal(confirmed.subject, "件名");
  assert.equal(f.calls.length, 1);
  const record = await f.run(["show", "--id", draft.id]);
  assert.equal(record.draft.attempts, 0);
  assert.equal(record.draft.status, "pending");
});

test("a confirmed approve sends exactly once and archives a body-free record", async context => {
  const f = fixture(context);
  const { draft } = await f.run(DRAFT, { now: at(0) });
  const before = await f.run(["show", "--id", draft.id], { now: at(0) });
  f.respond(async () => ({ delivered: true }));
  const approved = await f.run(["approve", "--id", draft.id], { now: at(HOUR), tty: true, confirm: async () => true });
  assert.deepEqual(Object.keys(approved).sort(), ["approved", "id", "receipt", "version"]);
  assert.equal(approved.approved, true);
  assert.equal(approved.id, draft.id);
  assert.deepEqual(approved.receipt, { delivered: true });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].binary, "/synthetic/himalaya");
  assert.deepEqual(f.calls[1].command, buildSendCommand(f.config, before.draft));
  assert.deepEqual(f.calls[1].limits, { timeoutMs: 30_000, maxBytes: 1_048_576, killGraceMs: 500 });
  assert.equal(existsSync(f.pendingPath(draft.id)), false);
  const archived = JSON.parse(readFileSync(f.sentPath(draft.id), "utf8"));
  assert.equal(archived.body, "");
  assert.equal(archived.status, "sent");
  assert.equal(archived.attempts, 1);
  assert.equal(archived.last_error, null);
  assert.deepEqual(archived.receipt, { delivered: true });
  assert.ok(archived.sent_at >= archived.created_at);
  const history = await f.run(["sent"], { now: at(2 * HOUR) });
  assert.equal(history.version, 1);
  assert.equal(history.sent.length, 1);
  assert.ok(!("body" in history.sent[0]));
  assert.equal(history.sent[0].id, draft.id);
  assert.deepEqual(history.sent[0].receipt, { delivered: true });
});

test("send failures consume the attempt budget and then lock the draft", async context => {
  const f = fixture(context);
  const { draft } = await f.run(DRAFT);
  f.respond(async () => { throw new ReadError("PROCESS_EXIT"); });
  for (const attempts of [1, 2]) {
    await assert.rejects(f.run(["approve", "--id", draft.id], { tty: true, confirm: async () => true }), { code: "PROCESS_EXIT" });
    const record = await f.run(["show", "--id", draft.id]);
    assert.equal(record.draft.attempts, attempts);
    assert.equal(record.draft.status, "pending");
    assert.equal(record.draft.last_error, "PROCESS_EXIT");
  }
  await assert.rejects(f.run(["approve", "--id", draft.id], { tty: true, confirm: async () => true }), { code: "PROCESS_EXIT" });
  const failed = await f.run(["show", "--id", draft.id]);
  assert.equal(failed.draft.status, "failed");
  assert.equal(failed.draft.attempts, 3);
  assert.equal(failed.draft.last_error, "PROCESS_EXIT");
  await assert.rejects(f.run(["approve", "--id", draft.id], { tty: true, confirm: async () => true }), { code: "CONFLICT" });
  assert.equal((await f.run(["show", "--id", draft.id])).draft.attempts, 3);
});

test("drafts expire twenty-four hours after creation", async context => {
  const f = fixture(context);
  const { draft } = await f.run(DRAFT, { now: at(0) });
  assert.equal(draft.created_at, "2026-10-18T03:00:00Z");
  assert.equal(draft.expires_at, "2026-10-19T03:00:00Z");
  await assert.rejects(f.run(["approve", "--id", draft.id], { now: at(25 * HOUR), tty: true, confirm: async () => true }), { code: "DRAFT_NOT_FOUND" });
  assert.deepEqual(readdirSync(join(f.stateDir, "pending")), []);
  assert.equal((await f.run(["list"], { now: at(25 * HOUR) })).drafts.length, 0);
  assert.equal(existsSync(f.sentPath(draft.id)), false);
});

test("the pending queue is bounded at twenty drafts", async context => {
  const f = fixture(context);
  for (let index = 0; index < 20; index += 1) {
    await f.run(["draft", "--account", "alpha", "--to", "user@example.test", "--subject", `queue ${index}`, "--body", "B"], { now: at(index * 60_000) });
  }
  assert.equal((await f.run(["list"], { now: at(20 * 60_000) })).drafts.length, 20);
  await assert.rejects(f.run(["draft", "--account", "alpha", "--to", "user@example.test", "--subject", "queue full", "--body", "B"], { now: at(21 * 60_000) }), { code: "QUEUE_FULL" });
  assert.equal(readdirSync(join(f.stateDir, "pending")).length, 20);
});

test("sent history is newest first and shares no body content", async context => {
  const f = fixture(context);
  assert.deepEqual((await f.run(["sent"], { now: at(0) })).sent, []);
  const first = await f.run(["draft", "--account", "alpha", "--to", "user@example.test", "--subject", "first", "--body", "one"], { now: at(0) });
  const second = await f.run(["draft", "--account", "alpha", "--to", "user@example.test", "--subject", "second", "--body", "two"], { now: at(5 * 60_000) });
  f.respond(async command => command.includes("--subject=first") ? { delivered: true, seq: 1 } : { delivered: true, seq: 2 });
  await f.run(["approve", "--id", first.draft.id], { now: at(HOUR), tty: true, confirm: async () => true });
  await f.run(["approve", "--id", second.draft.id], { now: at(6 * 60_000), tty: true, confirm: async () => true });
  const history = await f.run(["sent"], { now: at(2 * HOUR) });
  assert.equal(history.version, 1);
  assert.deepEqual(history.sent.map(entry => entry.id), [second.draft.id, first.draft.id]);
  for (const entry of history.sent) {
    assert.deepEqual(Object.keys(entry).sort(), ["account", "bcc", "cc", "id", "receipt", "sent_at", "subject", "to"]);
    assert.ok(!("body" in entry) && !("body_bytes" in entry));
  }
  assert.equal(history.sent[0].subject, "second");
  assert.deepEqual(history.sent[0].receipt, { delivered: true, seq: 2 });
  assert.deepEqual(history.sent[1].receipt, { delivered: true, seq: 1 });
});

test("stored state is private, exact and fingerprinted", async context => {
  const f = fixture(context);
  const { draft } = await f.run(DRAFT, { now: at(0) });
  assert.equal(lstatSync(f.stateDir).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(f.stateDir, "pending")).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(f.stateDir, "sent")).mode & 0o777, 0o700);
  const path = f.pendingPath(draft.id);
  const stat = lstatSync(path);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(stat.nlink, 1);
  const persisted = readFileSync(path, "utf8");
  assert.ok(!persisted.includes("SYNTHETIC_CONFIG_SECRET"));
  const record = JSON.parse(persisted);
  assert.deepEqual(Object.keys(record).sort(), [...RECORD_KEYS].sort());
  assert.equal(record.id, draft.id);
  assert.match(record.id, LOCAL_ID);
  assert.match(record.fingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(record.fingerprint, createHash("sha256").update(JSON.stringify({ account: record.account, to: record.to, cc: record.cc, bcc: record.bcc, subject: record.subject, body: record.body })).digest("hex"));
  assert.equal(record.body_bytes, Buffer.byteLength(record.body));
  f.respond(async () => ({ delivered: true }));
  await f.run(["approve", "--id", draft.id], { now: at(HOUR), tty: true, confirm: async () => true });
  assert.deepEqual(readdirSync(f.stateDir).sort(), ["pending", "sent"]);
  const sent = lstatSync(f.sentPath(draft.id));
  assert.equal(sent.mode & 0o777, 0o600);
  assert.equal(sent.nlink, 1);
  const archived = JSON.parse(readFileSync(f.sentPath(draft.id), "utf8"));
  assert.deepEqual(Object.keys(archived).sort(), [...SENT_KEYS].sort());
});

test("tampered or locked state fails closed", async context => {
  for (const mutation of ["subject", "mode", "hardlink"]) {
    const f = fixture(context);
    const { draft } = await f.run(DRAFT);
    const path = f.pendingPath(draft.id);
    if (mutation === "subject") writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), subject: "tampered" }));
    if (mutation === "mode") chmodSync(path, 0o644);
    if (mutation === "hardlink") linkSync(path, join(f.root, "extra-link"));
    await assert.rejects(f.run(["show", "--id", draft.id]), { code: "STATE_INVALID" });
  }
  const f = fixture(context);
  mkdirSync(f.stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(f.stateDir, "send.lock"), "", { mode: 0o600 });
  for (const argv of [DRAFT, ["list"], ["sent"], ["show", "--id", "20260101T000000-0a1b2c3d"]]) {
    await assert.rejects(f.run(argv), { code: "STATE_LOCKED" });
  }
  assert.equal(f.calls.length, 0);
  assert.ok(existsSync(join(f.stateDir, "send.lock")));
});

test("child diagnostics never surface in typed errors", async context => {
  const f = fixture(context);
  const { draft } = await f.run(DRAFT);
  f.respond(async () => { throw new Error("FAKE_SECRET_DIAGNOSTIC"); });
  await assert.rejects(f.run(["approve", "--id", draft.id], { tty: true, confirm: async () => true }), error => error instanceof SendError && error.code === "PROCESS_EXIT" && !error.message.includes("FAKE_SECRET_DIAGNOSTIC") && !JSON.stringify(error).includes("FAKE_SECRET_DIAGNOSTIC"));
  const record = await f.run(["show", "--id", draft.id]);
  assert.equal(record.draft.attempts, 1);
  assert.equal(record.draft.last_error, "PROCESS_EXIT");
  assert.equal(record.draft.status, "pending");
});

test("the CLI reports typed JSON errors without touching HOME", async context => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "himalaya-send-cli-")));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const run = async argv => {
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT, ...argv], { env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "pipe"], timeout: 15_000 });
      return { payload: JSON.parse(stdout), exit: 0 };
    } catch (error) {
      return { payload: JSON.parse(error.stdout), exit: error.code };
    }
  };
  const approve = await run(["approve", "--id", "20260101T000000-0a1b2c3d"]);
  assert.equal(approve.exit, 1);
  assert.deepEqual(approve.payload, { version: 1, error: { code: "TTY_REQUIRED" } });
  const empty = await run([]);
  assert.equal(empty.exit, 1);
  assert.deepEqual(empty.payload, { version: 1, error: { code: "ARGUMENT" } });
  assert.deepEqual(readdirSync(home), []);
});

test("the real binary can draft against a synthetic maildir", async context => {
  const binary = process.env.HIMALAYA_BIN;
  if (!binary || !existsSync(binary)) return context.skip("point HIMALAYA_BIN at a built himalaya to run this test");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "himalaya-send-maildir-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "config.toml");
  for (const folder of ["cur", "new", "tmp"]) mkdirSync(join(root, "alpha", "inbox", folder), { recursive: true });
  writeFileSync(join(root, "alpha/inbox/new/fixture"), "From: fixture@example.test\r\nSubject: fixture\r\nDate: Fri, 16 Oct 2026 00:00:00 +0000\r\nContent-Type: text/plain\r\n\r\nSynthetic mail only\r\n");
  writeFileSync(config, `[accounts.alpha]\nmaildir.root = ${JSON.stringify(join(root, "alpha"))}\n`, { mode: 0o600 });
  const result = await runSend(["draft", "--account", "alpha", "--to", "user@example.test", "--subject", "fixture subject", "--body", "Synthetic mail only"], { binary, config, stateDir: join(root, "send-state") });
  assert.equal(result.version, 1);
  assert.match(result.draft.id, LOCAL_ID);
  assert.equal(result.draft.account, "alpha");
  assert.equal(result.draft.status, "pending");
  assert.ok(existsSync(join(root, "send-state", "pending", `${result.draft.id}.json`)));
});
