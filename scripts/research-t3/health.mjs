// Read-only health checks: file metadata, the environment id file, one `launchctl print` and one GET of the research
// server's /.well-known/t3/environment. No token is read and nothing is changed.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { DEV_PORT, within } from "./config.mjs";
import { fetchEnvironment } from "./probe.mjs";

const row = (check, status, reason) => ({ check, status, reason });
const octal = (mode) => `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/** Whether the path, with every link resolved, is still inside the research base dir. */
export function staysInside(path, baseDir) {
  return within(realpathSync(path), realpathSync(baseDir));
}

function checkBaseDir(config, uid) {
  let info;
  try {
    info = statSync(config.baseDir);
  } catch (error) {
    return row("base dir", error?.code === "ENOENT" ? "fail" : "unknown", `${config.baseDir}: ${error?.code === "ENOENT" ? "does not exist" : error.message}`);
  }
  if (!info.isDirectory()) return row("base dir", "fail", `${config.baseDir} is not a directory`);
  if ((info.mode & 0o777) !== 0o700) return row("base dir", "fail", `${config.baseDir} has mode ${octal(info.mode)}, expected 0700`);
  if (info.uid !== uid) return row("base dir", "fail", `${config.baseDir} is owned by uid ${info.uid}, not ${uid}`);
  return row("base dir", "ok", `${config.baseDir} is 0700 and separate from ~/.t3`);
}

/** The id T3 wrote on this base dir: a small plain file that does not lead outside it. */
function environmentIdFile(config) {
  try {
    const info = lstatOrNull(config.environmentIdPath);
    if (!info) return { row: row("environment-id file", "fail", `${config.environmentIdPath} is missing`) };
    if (!info.isFile() || info.size > 200 || !staysInside(config.environmentIdPath, config.baseDir)) {
      return { row: row("environment-id file", "fail", `${config.environmentIdPath} is not a plain small file inside the base dir`) };
    }
    const id = readFileSync(config.environmentIdPath, "utf8").trim();
    if (!id) return { row: row("environment-id file", "fail", `${config.environmentIdPath} is empty`) };
    return { id, row: row("environment-id file", "ok", id) };
  } catch (error) {
    return { row: row("environment-id file", "unknown", error.message) };
  }
}

function checkServer(config, environment) {
  const where = `${config.host}:${config.port}`;
  if (!environment.reachable) return row("server", "fail", `not reachable: ${environment.error}`);
  if (environment.error) return row("server", "fail", environment.error);
  if (!environment.environmentId) return row("server", "fail", `${where} answered without an environment id`);
  return row("server", "ok", `${where} answers (version ${environment.serverVersion ?? "unknown"})`);
}

function checkMatch(file, environment) {
  if (!file.id || !environment.environmentId) return row("environment match", "unknown", "needs both the environment-id file and an id from the server");
  if (file.id !== environment.environmentId) return row("environment match", "fail", `file says ${file.id}, server says ${environment.environmentId}`);
  return row("environment match", "ok", "server and base dir agree");
}

function checkJob(config, job, serving) {
  if (job.status === "unknown") return row("launchd job", "unknown", job.detail);
  if (job.status === "absent") {
    return row("launchd job", "warn", serving ? `${config.label} is not loaded, yet something answers on the port` : `${config.label} is not loaded`);
  }
  if (job.state === "running") return row("launchd job", "ok", `running${job.pid ? `, pid ${job.pid}` : ""}`);
  return row("launchd job", job.state ? "warn" : "unknown", `loaded, state ${job.state ?? "not reported"}`);
}

function checkLogSize(config) {
  try {
    const info = lstatOrNull(config.serverLogPath);
    if (!info) return row("server.log size", "unknown", `${config.serverLogPath} does not exist`);
    if (!info.isFile() || !staysInside(config.serverLogPath, config.baseDir)) return row("server.log size", "fail", `${config.serverLogPath} is not a plain file inside the base dir`);
    const over = info.size > config.logWarnMb * 1024 * 1024;
    return row("server.log size", over ? "warn" : "ok", `${megabytes(info.size)} (threshold ${config.logWarnMb} MB)${over ? "; see rotate-logs" : ""}`);
  } catch (error) {
    return row("server.log size", "unknown", error.message);
  }
}

function names(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

function privateFiles(config) {
  const logs = dirname(config.serverLogPath);
  return [
    ...names(logs).filter((name) => /^server\.log(\.\d+)?$/.test(name)).map((name) => join(logs, name)),
    config.stdoutPath,
    config.stderrPath,
    ...names(config.secretsDir).map((name) => join(config.secretsDir, name)),
  ];
}

function checkPrivate(config) {
  try {
    let seen = 0;
    const loose = [];
    for (const path of privateFiles(config)) {
      const info = lstatOrNull(path);
      if (!info || info.isDirectory()) continue;
      seen += 1;
      if (info.isSymbolicLink()) loose.push(`${path} is a link`);
      else if ((info.mode & 0o077) !== 0) loose.push(`${path} is ${octal(info.mode)}`);
    }
    if (loose.length) return row("private files", "fail", `expected 0600: ${loose.join(", ")}`);
    return seen ? row("private files", "ok", `${seen} log/secret file(s) are owner-only`) : row("private files", "unknown", "no log or secret files exist yet");
  } catch (error) {
    return row("private files", "unknown", error.message);
  }
}

export async function healthReport({ config, service, fetchImpl, uid }) {
  const environment = await fetchEnvironment({ fetchImpl, host: config.host, port: config.port });
  const job = await service.job();
  const file = environmentIdFile(config);
  const checks = [
    checkBaseDir(config, uid),
    row("port", config.port === DEV_PORT ? "fail" : "ok", `${config.port} (development T3 is ${DEV_PORT})`),
    file.row,
    checkServer(config, environment),
    checkMatch(file, environment),
    checkJob(config, job, environment.reachable),
    checkLogSize(config),
    checkPrivate(config),
  ];
  return { ok: checks.every((check) => check.status !== "fail"), checks };
}

export function renderTable(checks) {
  const width = Math.max("check".length, ...checks.map((check) => check.check.length));
  const line = (name, status, reason) => `${name.padEnd(width)}  ${status.padEnd(7)}  ${reason}`;
  return [line("check", "status", "reason"), ...checks.map((check) => line(check.check, check.status, check.reason))];
}
