import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export const DEV_PORT = 3773;
export const DEV_LABEL = "com.t3tools.t3code.service";
export const RESEARCH_LABEL = "com.sora.t3code.research";
export const RESEARCH_PORT = 3774;
export const HOST = "127.0.0.1";
export const LOG_WARN_MB = 50;
export const LOG_KEEP = 5;
export const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** An operator mistake or a refused configuration; `code` becomes the process exit status. */
export class CliError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

function canonical(path) {
  const absolute = resolve(path);
  let head = absolute;
  const tail = [];
  while (!existsSync(head) && dirname(head) !== head) {
    tail.unshift(basename(head));
    head = dirname(head);
  }
  return join(realpathSync(head), ...tail);
}

// Whole path segments, compared without regard to case: the default macOS volume is case-insensitive, so ~/.T3 is ~/.t3.
export const within = (inner, outer) => {
  const a = inner.toLowerCase();
  const b = outer.toLowerCase();
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
};

function absolutePath(name, value) {
  if (typeof value !== "string" || !isAbsolute(value)) throw new CliError(`${name} must be an absolute path (got ${JSON.stringify(value)})`);
  return resolve(value);
}

function parseWhole(name, value, min, max) {
  const number = /^\d+$/.test(String(value)) ? Number(value) : Number.NaN;
  if (!Number.isInteger(number) || number < min || number > max) throw new CliError(`${name} must be an integer between ${min} and ${max} (got ${JSON.stringify(value)})`);
  return number;
}

function parsePort(value) {
  const port = typeof value === "number" ? value : /^\d+$/.test(String(value ?? "")) ? Number(value) : Number.NaN;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new CliError(`port must be an integer between 1024 and 65535 (got ${JSON.stringify(value)})`);
  if (port === DEV_PORT) throw new CliError(`refusing port ${DEV_PORT}: that is the development T3, the research server must never use or touch it`);
  return port;
}

function parseLabel(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) throw new CliError(`label ${JSON.stringify(value)} is not a plain reverse-DNS label`);
  if (value === DEV_LABEL || value.startsWith("com.t3tools.")) throw new CliError(`refusing label ${value}: it belongs to the development T3 service`);
  return value;
}

/**
 * Settings come from flags, then RESEARCH_T3_* variables, then the defaults. T3CODE_* variables of the caller are never
 * read: the Mac thread environment exports the development T3's own values.
 */
export function resolveConfig({ values = {}, env = process.env, realHomes } = {}) {
  const pick = (flag, variable) => values[flag] ?? env[variable];
  const home = absolutePath("home", pick("home", "RESEARCH_T3_HOME") ?? env.HOME ?? homedir());
  const baseDir = absolutePath("base dir", pick("base-dir", "RESEARCH_T3_BASE_DIR") ?? join(home, ".t3-research"));
  const workspace = absolutePath("workspace", pick("workspace", "RESEARCH_T3_WORKSPACE") ?? join(home, "research-t3-workspace"));
  const label = parseLabel(pick("label", "RESEARCH_T3_LABEL") ?? RESEARCH_LABEL);
  const port = parsePort(pick("port", "RESEARCH_T3_PORT") ?? RESEARCH_PORT);
  const plistDir = absolutePath("plist dir", pick("plist-dir", "RESEARCH_T3_PLIST_DIR") ?? join(home, "Library", "LaunchAgents"));

  const homes = new Set([home, ...(realHomes ?? [homedir(), userInfo().homedir])].map(canonical));
  const devDirs = [...homes].map((h) => join(h, ".t3"));
  const base = canonical(baseDir);
  // The development folder itself may be a link: compare against where it really is as well as where it is named.
  for (const dev of [...devDirs, ...devDirs.map(canonical)]) {
    if (within(base, dev) || within(dev, base)) throw new CliError(`refusing base dir ${baseDir}: it is, or overlaps, the development T3 data directory ${dev}`);
  }
  const space = canonical(workspace);
  for (const dev of [...devDirs, ...devDirs.map(canonical)]) {
    if (within(space, dev)) throw new CliError(`refusing workspace ${workspace}: it lies inside the development T3 data directory ${dev}`);
  }
  if (homes.has(space)) throw new CliError(`refusing workspace ${workspace}: use a dedicated directory, not a home directory`);
  if (space === base) throw new CliError("the workspace must not be the T3 base directory itself");

  const logDir = join(baseDir, "launchd-logs");
  return {
    home,
    baseDir,
    workspace,
    label,
    port,
    host: HOST,
    plistDir,
    plistPath: join(plistDir, `${label}.plist`),
    logDir,
    stdoutPath: join(logDir, "stdout.log"),
    stderrPath: join(logDir, "stderr.log"),
    runtimePath: join(baseDir, "userdata", "server-runtime.json"),
    environmentIdPath: join(baseDir, "userdata", "environment-id"),
    serverLogPath: join(baseDir, "userdata", "logs", "server.log"),
    secretsDir: join(baseDir, "userdata", "secrets"),
    logWarnMb: parseWhole("log warning threshold (MB)", pick("log-warn-mb", "RESEARCH_T3_LOG_WARN_MB") ?? LOG_WARN_MB, 1, 1_000_000),
    keep: parseWhole("--keep", values.keep ?? LOG_KEEP, 1, 100),
    devDirs,
    t3Bin: pick("t3-bin", "RESEARCH_T3_BIN"),
    launchctl: pick("launchctl", "RESEARCH_T3_LAUNCHCTL") ?? "launchctl",
    extraPath: [].concat(values["extra-path"] ?? []).map((dir) => absolutePath("extra path", dir)),
  };
}

export function findOnPath(name, pathValue) {
  for (const dir of String(pathValue ?? "").split(":")) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

/** The executables the plist needs, found now: `t3` (a flag wins), plus the provider CLIs whose directories join PATH. */
export function locateTools(config, env) {
  const t3 = config.t3Bin ? absolutePath("t3 binary", config.t3Bin) : findOnPath("t3", env.PATH);
  if (!t3) throw new CliError("no `t3` found on PATH: pass --t3-bin /absolute/path/to/t3 (or RESEARCH_T3_BIN)");
  try {
    accessSync(t3, constants.X_OK);
  } catch {
    throw new CliError(`${t3} is not an executable file`);
  }
  return { t3, claude: findOnPath("claude", env.PATH), codex: findOnPath("codex", env.PATH) };
}

export function servicePath(tools, extraPath = []) {
  const dirs = [tools.t3, tools.claude, tools.codex].filter(Boolean).map((file) => dirname(file));
  return [...new Set([...dirs, ...extraPath, ...SYSTEM_PATH])].join(":");
}

/** The whole environment of the research server: nothing is inherited from the caller. */
export function serviceEnvironment(config, path) {
  return { HOME: config.home, PATH: path, T3CODE_HOME: config.baseDir };
}

/** T3CODE_* names present in the caller's environment, which the service never receives. */
export function scrubbedNames(env) {
  return Object.keys(env).filter((name) => name.startsWith("T3CODE_")).sort();
}

export function serverArguments(config, tools) {
  return [tools.t3, "serve", "--host", config.host, "--port", String(config.port), "--base-dir", config.baseDir, "--no-browser", config.workspace];
}
