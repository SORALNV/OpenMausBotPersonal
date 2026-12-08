import { createInterface } from "node:readline";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkDirectories, executeRead, privateStat, ReadError } from "./himalaya-readonly.mjs";

const DEFAULT_BINARY = join(homedir(), ".local/libexec/himalaya-openmausbot/himalaya");
const DEFAULT_CONFIG = join(homedir(), ".config/himalaya-security-test/config.toml");
const MIB = 1_048_576;
const MAX_PENDING = 20;
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const MAX_RECIPIENTS = 10;
const MAX_ADDRESS_BYTES = 254;
const MAX_SUBJECT_BYTES = 500;
const MAX_BODY_BYTES = 200_000;
const MAX_RECORD_BYTES = 400_000;
const ARCHIVE_KEEP = 50;
const SEND_CODES = new Set(["ARGUMENT", "CONFIG", "ACCOUNT_MISSING", "UNSUPPORTED_BACKEND", "TIMEOUT", "OUTPUT_LIMIT", "PROCESS_EXIT", "INVALID_JSON"]);
const CLI_CODES = new Set([...SEND_CODES, "SEND_UNCERTAIN", "TTY_REQUIRED", "STATE_INVALID", "STATE_LOCKED", "DRAFT_NOT_FOUND", "QUEUE_FULL", "CONFLICT", "CANCELED"]);
const OPERATIONS = new Set(["draft", "list", "show", "cancel", "approve", "sent"]);
const FLAGS = new Set(["account", "to", "cc", "bcc", "subject", "body", "body-file", "id"]);
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/u;
const LOCAL_ID = /^\d{8}T\d{6}-[0-9a-f]{8}$/u;
const RECORD_FILE = /^\d{8}T\d{6}-[0-9a-f]{8}\.json$/u;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const CODE = /^[A-Z][A-Z0-9_]{1,31}$/u;
const RECORD_KEYS = ["account", "attempts", "bcc", "body", "body_bytes", "cc", "created_at", "expires_at", "fingerprint", "id", "last_error", "status", "subject", "to"];
const SENT_KEYS = [...RECORD_KEYS, "receipt", "sent_at"];

export class SendError extends Error {
  constructor(code, metrics = {}) {
    super(CLI_CODES.has(code) ? code : "PROCESS_EXIT");
    this.code = this.message;
    this.metrics = {};
    for (const key of ["duration_ms", "stdout_bytes", "stderr_bytes", "exit_code"]) {
      if (metrics[key] === null || Number.isSafeInteger(metrics[key])) this.metrics[key] = metrics[key];
    }
    if (metrics.signal === null || /^SIG[A-Z0-9]{1,12}$/u.test(metrics.signal ?? "")) this.metrics.signal = metrics.signal;
  }
}
function fail(code) { throw new SendError(code); }
function safe(error) {
  return error instanceof SendError || error instanceof ReadError ? error.code : "PROCESS_EXIT";
}
function boundedText(value, maximum, { multiline = false } = {}) {
  if (typeof value !== "string" || !value || Buffer.byteLength(value) > maximum) fail("ARGUMENT");
  for (const character of value) {
    const point = character.codePointAt(0);
    if (point === 127 || (point < 32 && !(multiline && (point === 9 || point === 10 || point === 13)))) fail("ARGUMENT");
  }
  return value;
}
const accountName = value => boundedText(value, 64);
const subjectText = value => { const trimmed = boundedText(value, MAX_SUBJECT_BYTES).trim(); return trimmed ? trimmed : fail("ARGUMENT"); };
const bodyText = value => boundedText(value, MAX_BODY_BYTES, { multiline: true });
function addressText(value) {
  if (typeof value !== "string" || !ADDRESS.test(value) || Buffer.byteLength(value) > MAX_ADDRESS_BYTES) fail("ARGUMENT");
  return value;
}
const identifier = value => typeof value === "string" && LOCAL_ID.test(value) ? value : fail("ARGUMENT");
const instant = value => typeof value === "string" && RFC3339.test(value) && Number.isFinite(Date.parse(value)) ? value : fail("STATE_INVALID");

function readBodyFile(path) {
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid() || before.size > MAX_BODY_BYTES) fail("ARGUMENT");
    const after = statSync(path);
    if (after.ino !== before.ino || after.dev !== before.dev) fail("ARGUMENT");
    return bodyText(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof SendError) throw error;
    fail("ARGUMENT");
  }
}
export function argumentsFor(argv) {
  if (!Array.isArray(argv) || argv.length > 96 || argv.some(arg => typeof arg !== "string") || Buffer.byteLength(argv.join("\0")) > 220_000) fail("ARGUMENT");
  const [operation, ...rest] = argv;
  if (!OPERATIONS.has(operation)) fail("ARGUMENT");
  const singles = new Map(), repeats = { to: [], cc: [], bcc: [] };
  for (let index = 0; index < rest.length; index++) {
    let flag = rest[index], value;
    if (!flag.startsWith("--") || flag.length === 2) fail("ARGUMENT");
    flag = flag.slice(2);
    const equals = flag.indexOf("=");
    if (equals !== -1) { value = flag.slice(equals + 1); flag = flag.slice(0, equals); }
    else {
      if (index + 1 >= rest.length) fail("ARGUMENT");
      value = rest[++index];
    }
    if (!FLAGS.has(flag)) fail("ARGUMENT");
    if (flag in repeats) repeats[flag].push(value);
    else {
      if (singles.has(flag)) fail("ARGUMENT");
      singles.set(flag, value);
    }
  }
  if (operation === "draft") {
    const body = singles.get("body"), file = singles.get("body-file");
    if (singles.get("account") === undefined || singles.get("subject") === undefined || !repeats.to.length) fail("ARGUMENT");
    if ((body === undefined) === (file === undefined)) fail("ARGUMENT");
    if (repeats.to.length + repeats.cc.length + repeats.bcc.length > MAX_RECIPIENTS) fail("ARGUMENT");
    if (singles.get("id") !== undefined) fail("ARGUMENT");
    return { operation, values: {
      account: accountName(singles.get("account")),
      to: repeats.to.map(addressText),
      cc: repeats.cc.map(addressText),
      bcc: repeats.bcc.map(addressText),
      subject: subjectText(singles.get("subject")),
      body: body === undefined ? readBodyFile(file) : bodyText(body),
    } };
  }
  if (Object.values(repeats).some(entries => entries.length)) fail("ARGUMENT");
  for (const [flag, value] of singles) if (flag !== "id" && value !== undefined) fail("ARGUMENT");
  if (operation === "list" || operation === "sent") return { operation, values: {} };
  return { operation, values: { id: identifier(singles.get("id")) } };
}
function fingerprintOf(record) {
  const canonical = { account: record.account, to: record.to, cc: record.cc, bcc: record.bcc, subject: record.subject, body: record.body };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}
function addresses(value, count) {
  if (!Array.isArray(value) || value.length > count || value.some(entry => typeof entry !== "string" || !ADDRESS.test(entry))) fail("STATE_INVALID");
  return value;
}
function validatePending(data, id) {
  if (!exactKeys(data, RECORD_KEYS)) fail("STATE_INVALID");
  if (data.id !== id || !["pending", "failed", "uncertain"].includes(data.status)) fail("STATE_INVALID");
  accountName(data.account);
  const total = data.to.length + data.cc.length + data.bcc.length;
  if (!total || total > MAX_RECIPIENTS) fail("STATE_INVALID");
  addresses(data.to, MAX_RECIPIENTS); addresses(data.cc, MAX_RECIPIENTS); addresses(data.bcc, MAX_RECIPIENTS);
  subjectText(data.subject); bodyText(data.body);
  if (!Number.isSafeInteger(data.body_bytes) || data.body_bytes !== Buffer.byteLength(data.body)) fail("STATE_INVALID");
  instant(data.created_at);
  if (instant(data.expires_at) !== new Date(new Date(data.created_at).getTime() + DRAFT_TTL_MS).toISOString().replace(/\.\d{3}Z$/u, "Z")) fail("STATE_INVALID");
  if (!Number.isSafeInteger(data.attempts) || data.attempts < 0 || data.attempts > MAX_ATTEMPTS) fail("STATE_INVALID");
  if (data.last_error !== null && (!CODE.test(data.last_error) || !CLI_CODES.has(data.last_error))) fail("STATE_INVALID");
  if (data.status === "pending" && data.attempts > 0 && data.last_error === null) fail("STATE_INVALID");
  if (data.status === "failed" && (data.attempts !== MAX_ATTEMPTS || data.last_error === null)) fail("STATE_INVALID");
  if (data.fingerprint !== fingerprintOf(data)) fail("STATE_INVALID");
  return data;
}
function validateSent(data, id) {
  if (!exactKeys(data, SENT_KEYS)) fail("STATE_INVALID");
  if (data.id !== id || data.status !== "sent" || data.attempts < 1 || data.body !== "" || data.body_bytes > MAX_BODY_BYTES) fail("STATE_INVALID");
  accountName(data.account);
  instant(data.created_at);
  if (instant(data.expires_at) !== new Date(new Date(data.created_at).getTime() + DRAFT_TTL_MS).toISOString().replace(/\.\d{3}Z$/u, "Z")) fail("STATE_INVALID");
  if (instant(data.sent_at) < data.created_at) fail("STATE_INVALID");
  if (data.last_error !== null) fail("STATE_INVALID");
  if (typeof data.receipt !== "object" || data.receipt === null || Array.isArray(data.receipt)) fail("STATE_INVALID");
  if (!/^[a-f0-9]{64}$/u.test(data.fingerprint)) fail("STATE_INVALID");
  return data;
}
function newId(now = new Date()) {
  const pad = (value, size = 2) => String(value).padStart(size, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}T${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}
function writeRecord(directory, data) {
  const serialized = JSON.stringify(data);
  if (Buffer.byteLength(serialized) > MAX_RECORD_BYTES) fail("STATE_INVALID");
  let fd, temporary;
  try {
    temporary = join(directory, `.${data.id}.${randomBytes(4).toString("hex")}.tmp`);
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, serialized); fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temporary, join(directory, `${data.id}.json`)); temporary = undefined;
    const dirFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch (error) {
    if (error instanceof SendError) throw error;
    fail("STATE_INVALID");
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (temporary !== undefined) { try { unlinkSync(temporary); } catch { /* A failed temporary is never used as a record. */ } }
  }
}
function readRecord(directory, id, validator) {
  let fd;
  const path = join(directory, `${id}.json`);
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = privateStat(fstatSync(fd), false, "STATE_INVALID");
    if (stat.size > MAX_RECORD_BYTES) fail("STATE_INVALID");
    return validator(JSON.parse(readFileSync(fd, "utf8")), id);
  } catch (error) {
    if (error instanceof SendError) throw error;
    if (error.code === "ENOENT") fail("DRAFT_NOT_FOUND");
    fail("STATE_INVALID");
  } finally { if (fd !== undefined) closeSync(fd); }
}
function storePaths(stateDir) {
  const root = resolve(stateDir);
  return { root, pending: join(root, "pending"), sent: join(root, "sent"), lock: join(root, "send.lock") };
}
function openStore(stateDir) {
  const paths = storePaths(stateDir);
  let lockFd;
  try {
    checkDirectories(dirname(paths.root), false);
    try { mkdirSync(paths.root, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
    checkDirectories(paths.root);
    for (const directory of [paths.pending, paths.sent]) {
      try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
      checkDirectories(directory);
    }
    // The exclusive lock serializes queue accounting and the approve transition.
    lockFd = openSync(paths.lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    privateStat(fstatSync(lockFd), false, "STATE_INVALID");
  } catch (error) {
    if (lockFd !== undefined) closeSync(lockFd);
    fail(error.code === "EEXIST" ? "STATE_LOCKED" : "STATE_INVALID");
  }
  const check = () => {
    checkDirectories(paths.root);
    for (const directory of [paths.pending, paths.sent]) checkDirectories(directory);
  };
  const names = directory => readdirSync(directory).filter(name => RECORD_FILE.test(name)).sort();
  const prune = now => {
    for (const name of names(paths.pending)) {
      const id = name.slice(0, -5);
      let record;
      try { record = readRecord(paths.pending, id, validatePending); }
      catch (error) { if (error.code !== "DRAFT_NOT_FOUND") throw error; continue; }
      if (Date.parse(record.expires_at) <= now) unlinkSync(join(paths.pending, name));
    }
    const archived = names(paths.sent);
    for (const name of archived.slice(0, Math.max(0, archived.length - ARCHIVE_KEEP))) unlinkSync(join(paths.sent, name));
  };
  return {
    paths,
    prune,
    pendingCount: () => names(paths.pending).length,
    pendingList: () => names(paths.pending).map(name => readRecord(paths.pending, name.slice(0, -5), validatePending)),
    sentList: () => names(paths.sent).map(name => readRecord(paths.sent, name.slice(0, -5), validateSent)).reverse(),
    readPending: id => readRecord(paths.pending, id, validatePending),
    writePending: record => { check(); writeRecord(paths.pending, record); },
    removePending: id => { check(); try { unlinkSync(join(paths.pending, `${id}.json`)); } catch (error) { if (error.code !== "ENOENT") fail("STATE_INVALID"); } },
    archiveSent: record => { check(); writeRecord(paths.sent, record); },
    close() {
      try {
        check();
        if (fstatSync(lockFd).ino !== lstatSync(paths.lock).ino) fail("STATE_INVALID");
        unlinkSync(paths.lock);
      } catch { fail("STATE_INVALID"); }
      finally { closeSync(lockFd); }
    },
  };
}
export function buildSendCommand(config, record) {
  const command = ["-c", config, "--json", "--log-level", "off", `--account=${record.account}`, "message", "compose"];
  // clap treats a value joined by "=" as data, so a body starting with "--" cannot become a flag.
  for (const entry of record.to) command.push(`--to=${entry}`);
  for (const entry of record.cc) command.push(`--cc=${entry}`);
  for (const entry of record.bcc) command.push(`--bcc=${entry}`);
  command.push(`--subject=${record.subject}`, `--body=${record.body}`, "--send");
  return command;
}
function summary(record) {
  const { body, ...rest } = record;
  return { ...rest, body_bytes: Buffer.byteLength(body) };
}
async function sendOnce(binary, config, record, execute) {
  const command = buildSendCommand(config, record);
  let receipt;
  try {
    receipt = await execute(binary, command, { timeoutMs: 30_000, maxBytes: MIB, killGraceMs: 500 });
  } catch (error) {
    if (error instanceof ReadError) fail(SEND_CODES.has(error.code) ? error.code : "PROCESS_EXIT");
    fail("PROCESS_EXIT");
  }
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) || receipt.error) fail("INVALID_JSON");
  return receipt;
}
async function confirmOnTerminal(record) {
  const lines = [
    "----- 送信内容 -----",
    `アカウント: ${record.account}`,
    `宛先: ${record.to.join(", ")}`,
    record.cc.length ? `Cc: ${record.cc.join(", ")}` : null,
    record.bcc.length ? `Bcc: ${record.bcc.join(", ")}` : null,
    `件名: ${record.subject}`,
    `作成: ${record.created_at}  有効期限: ${record.expires_at}`,
    `試行: ${record.attempts}/${MAX_ATTEMPTS}`,
    "----- 本文 -----",
    record.body,
    "-------------------",
  ].filter(Boolean);
  for (const line of lines) process.stdout.write(`${line}\n`);
  const answer = await new Promise(resolve => {
    const interface_ = createInterface({ input: process.stdin, output: process.stdout });
    interface_.once("close", () => resolve(""));
    interface_.question("この内容で送信しますか？ [y/N] ", reply => {
      resolve(reply.trim().toLowerCase());
      interface_.close();
    });
  });
  return answer === "y" || answer === "yes";
}
export async function runSend(argv, { binary = DEFAULT_BINARY, config = DEFAULT_CONFIG, execute = executeRead, stateDir = join(dirname(config), "send-state"), now = Date.now, confirm = confirmOnTerminal, tty = process.stdin.isTTY && process.stdout.isTTY } = {}) {
  const { operation, values } = argumentsFor(argv);
  // The approval gate precedes every state effect so automation can never reach a send path.
  if (operation === "approve" && !tty) fail("TTY_REQUIRED");
  const store = openStore(stateDir);
  try {
    store.prune(now());
    if (operation === "draft") {
      const accounts = await execute(binary, ["-c", config, "--json", "--log-level", "off", "account", "list"], { timeoutMs: 12_000, maxBytes: MIB, killGraceMs: 250 }).catch(error => {
        if (error instanceof ReadError) fail(SEND_CODES.has(error.code) ? error.code : "PROCESS_EXIT");
        fail("PROCESS_EXIT");
      });
      if (!Array.isArray(accounts?.accounts) || !accounts.accounts.some(entry => entry?.name === values.account)) fail("ACCOUNT_MISSING");
      if (store.pendingCount() >= MAX_PENDING) fail("QUEUE_FULL");
      const created = new Date(now());
      const record = {
        id: newId(created), account: values.account, to: values.to, cc: values.cc, bcc: values.bcc,
        subject: values.subject, body: values.body, body_bytes: Buffer.byteLength(values.body),
        created_at: created.toISOString().replace(/\.\d{3}Z$/u, "Z"),
        expires_at: new Date(created.getTime() + DRAFT_TTL_MS).toISOString().replace(/\.\d{3}Z$/u, "Z"),
        attempts: 0, last_error: null, status: "pending",
        fingerprint: "",
      };
      record.fingerprint = fingerprintOf(record);
      store.writePending(record);
      return { version: 1, draft: summary(record), approve_command: `himalaya-send.mjs approve --id ${record.id}` };
    }
    if (operation === "list") return { version: 1, drafts: store.pendingList().map(summary) };
    if (operation === "sent") return { version: 1, sent: store.sentList().map(record => ({ id: record.id, account: record.account, to: record.to, cc: record.cc, bcc: record.bcc, subject: record.subject, sent_at: record.sent_at, receipt: record.receipt })) };
    if (operation === "show") return { version: 1, draft: store.readPending(values.id) };
    if (operation === "cancel") {
      store.readPending(values.id);
      store.removePending(values.id);
      return { version: 1, canceled: values.id };
    }
    const record = store.readPending(values.id);
    if (record.status === "uncertain" || record.attempts > 0) fail("SEND_UNCERTAIN");
    if (Date.parse(record.expires_at) <= now()) { store.removePending(values.id); fail("DRAFT_NOT_FOUND"); }
    if (!(await confirm(record))) return { version: 1, approved: false, id: values.id };
    if (Date.parse(record.expires_at) <= now()) fail("DRAFT_NOT_FOUND");
    // Persist a no-retry marker before dispatch: even a crash may follow server acceptance.
    const attempted = { ...record, attempts: 1, last_error: "SEND_UNCERTAIN", status: "uncertain" };
    store.writePending(attempted);
    let receipt;
    try {
      receipt = await sendOnce(binary, config, record, execute);
      store.archiveSent({ ...attempted, body: "", status: "sent", receipt, sent_at: new Date(now()).toISOString().replace(/\.\d{3}Z$/u, "Z"), last_error: null });
    } catch {
      fail("SEND_UNCERTAIN");
    }
    store.removePending(values.id);
    return { version: 1, approved: true, id: values.id, receipt };
  } finally {
    try { store.close(); } catch { /* The outcome is already decided. */ }
  }
}

if (process.argv[1] && (import.meta.url === pathToFileURL(resolve(process.argv[1])).href || import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href)) {
  try {
    process.stdout.write(JSON.stringify(await runSend(process.argv.slice(2))) + "\n");
  } catch (error) {
    const code = safe(error);
    process.stdout.write(JSON.stringify({ version: 1, error: { code } }) + "\n");
    process.stderr.write(code === "SEND_UNCERTAIN"
      ? "送信結果を確認できません。同じ下書きは再送できません。送信済みフォルダーまたは宛先側で確認してください。\n"
      : `失敗しました。コード: ${code}\n`);
    process.exitCode = 1;
  }
}
