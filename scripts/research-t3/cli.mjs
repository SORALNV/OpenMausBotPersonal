#!/usr/bin/env node
// Operator CLI for the research T3 server (docs/research/operations.md). It never runs `t3` itself: launchd does, from a
// plist this tool writes. It talks to launchctl and to the research server's loopback port only.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { CliError, DEV_LABEL, DEV_PORT, locateTools, resolveConfig, scrubbedNames, serverArguments, servicePath } from "./config.mjs";
import { healthReport, renderTable } from "./health.mjs";
import { launchd, spawnLaunchctl } from "./launchd.mjs";
import { renderPlist } from "./plist.mjs";
import { fetchEnvironment, portIsFree, readRuntime, redactLine } from "./probe.mjs";
import { newsyslogSnippet, planRotation, rotate } from "./rotate.mjs";

const COMMANDS = ["plist", "install", "uninstall", "start", "stop", "status", "logs", "health", "rotate-logs"];
const OPTIONS = {
  home: { type: "string" },
  "base-dir": { type: "string" },
  port: { type: "string" },
  label: { type: "string" },
  workspace: { type: "string" },
  "t3-bin": { type: "string" },
  "plist-dir": { type: "string" },
  "extra-path": { type: "string", multiple: true },
  launchctl: { type: "string" },
  yes: { type: "boolean" },
  write: { type: "boolean" },
  json: { type: "boolean" },
  lines: { type: "string" },
  stream: { type: "string" },
  raw: { type: "boolean" },
  keep: { type: "string" },
  "log-warn-mb": { type: "string" },
  help: { type: "boolean", short: "h" },
};

const USAGE = `Usage: node scripts/research-t3/cli.mjs <command> [flags]

Commands
  plist       print the launchd plist (--write puts it at <plist-dir>/<label>.plist)
  install     dry run by default; with --yes: create dirs, write the plist, launchctl bootstrap
  uninstall   dry run by default; with --yes: launchctl bootout and remove the plist (data stays)
  start       bootstrap (or kickstart) the installed service after a port check
  stop        launchctl bootout; the plist stays, so the service returns at next login
  status      launchd state, server-runtime.json and /.well-known/t3/environment, compared with the dev T3
  logs        last lines of the service logs (pairing URLs masked unless --raw)
  health      read-only ok/warn/fail/unknown table; exit 1 if anything fails
  rotate-logs dry run by default; with --yes: rotate userdata/logs/server.log while the job is not running

Flags (each also settable as RESEARCH_T3_<NAME>: HOME, BASE_DIR, PORT, LABEL, WORKSPACE, BIN, PLIST_DIR, LAUNCHCTL)
  --home <dir>        default $HOME            --base-dir <dir>   default <home>/.t3-research
  --port <n>          default 3774 (not 3773)  --label <label>    default com.sora.t3code.research
  --workspace <dir>   default <home>/research-t3-workspace (the server's cwd)
  --t3-bin <file>     default: t3 on PATH      --plist-dir <dir>  default <home>/Library/LaunchAgents
  --extra-path <dir>  extra PATH entry (repeatable)
  --yes               confirm install/uninstall/rotate-logs   --json   machine-readable status/health
  --lines <n>  --stream out|err|both  --raw       for logs
  --keep <n>          rotated server.log files to keep, default 5
  --log-warn-mb <n>   health warns above this server.log size, default 50 (RESEARCH_T3_LOG_WARN_MB)
`;

function defaults() {
  return {
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    fetch: globalThis.fetch,
    uid: process.getuid?.() ?? 0,
    user: userInfo().username,
    realHomes: [homedir(), userInfo().homedir],
    run: undefined,
  };
}

function prepare(values, deps) {
  const config = resolveConfig({ values, env: deps.env, realHomes: deps.realHomes });
  const run = deps.run ?? spawnLaunchctl(config.launchctl, config.home);
  return { config, service: launchd({ run, uid: deps.uid, config }) };
}

function generate(config, deps) {
  const tools = locateTools(config, deps.env);
  const path = servicePath(tools, config.extraPath);
  return { tools, path, plist: renderPlist(config, tools, path) };
}

function notes(config, generated, deps) {
  const lines = [];
  if (!generated.tools.claude) lines.push("warning: no `claude` found on PATH at generation time; Claude threads in the research T3 will not start");
  if (!generated.tools.codex) lines.push("warning: no `codex` found on PATH at generation time; Codex threads in the research T3 will not start");
  const scrubbed = scrubbedNames(deps.env);
  if (scrubbed.length) lines.push(`scrubbed from the service environment: ${scrubbed.join(", ")} (the service receives only HOME, PATH and T3CODE_HOME=${config.baseDir})`);
  return lines;
}

function writePlist(config, plist) {
  mkdirSync(config.plistDir, { recursive: true });
  const temporary = `${config.plistPath}.tmp-${process.pid}`;
  writeFileSync(temporary, plist, { mode: 0o644 });
  renameSync(temporary, config.plistPath);
}

function createDirs(config) {
  for (const dir of [config.baseDir, config.logDir, config.workspace]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const path of [config.stdoutPath, config.stderrPath]) {
    writeFileSync(path, "", { flag: "a", mode: 0o600 });
    chmodSync(path, 0o600);
  }
}

async function portReport(config, deps) {
  if (await portIsFree({ host: config.host, port: config.port })) return { free: true };
  return { free: false, environment: await fetchEnvironment({ fetchImpl: deps.fetch, host: config.host, port: config.port }) };
}

function describeBusy(config, report) {
  const who = report.environment?.environmentId ? `a T3 server (environment ${report.environment.environmentId})` : "another process";
  return `port ${config.host}:${config.port} is already in use by ${who}; nothing was started. Free the port or choose another with --port. The development T3 is never used as a fallback.`;
}

function failed(action, result) {
  return new CliError(`launchctl ${action} failed (${result.code}): ${(result.stderr.trim() || result.stdout.trim()) || "no output"}`);
}

async function cmdPlist({ values }, deps) {
  const { config } = prepare(values, deps);
  const generated = generate(config, deps);
  if (values.write) {
    writePlist(config, generated.plist);
    deps.out(`wrote ${config.plistPath}`);
  } else {
    deps.out(generated.plist.trimEnd());
  }
  for (const line of notes(config, generated, deps)) deps.err(line);
  return 0;
}

async function cmdInstall({ values }, deps) {
  const { config, service } = prepare(values, deps);
  const generated = generate(config, deps);
  if (!values.yes) {
    const steps = [
      `create ${config.baseDir} (0700), ${config.logDir} (0700) and the workspace ${config.workspace} (0700)`,
      `create ${config.stdoutPath} and ${config.stderrPath} with mode 0600 (the log holds a one-time pairing URL)`,
      `write ${config.plistPath}`,
      `launchctl bootout ${service.target} (only if already loaded)`,
      `launchctl bootstrap ${service.domain} ${config.plistPath}`,
    ];
    deps.out("DRY RUN: nothing was changed. Run again with --yes to do the following.");
    for (const [index, step] of steps.entries()) deps.out(`  ${index + 1}. ${step}`);
    deps.out(`server command: ${serverArguments(config, generated.tools).join(" ")}`);
    const report = await portReport(config, deps);
    deps.out(report.free ? `port ${config.host}:${config.port} is free now` : `warning: ${describeBusy(config, report)}`);
    for (const line of notes(config, generated, deps)) deps.out(line);
    deps.out("--- plist ---");
    deps.out(generated.plist.trimEnd());
    return 0;
  }

  const loaded = await service.isLoaded();
  if (!loaded.loaded) {
    const report = await portReport(config, deps);
    if (!report.free) throw new CliError(describeBusy(config, report), 3);
  }
  createDirs(config);
  if (loaded.loaded) {
    const result = await service.bootout();
    if (result.code !== 0) throw failed("bootout", result);
    const report = await portReport(config, deps);
    if (!report.free) throw new CliError(describeBusy(config, report), 3);
  }
  writePlist(config, generated.plist);
  deps.out(`wrote ${config.plistPath}`);
  const result = await service.bootstrap();
  if (result.code !== 0) throw failed("bootstrap", result);
  deps.out(`loaded ${service.target}; the server starts now (RunAtLoad).`);
  for (const line of notes(config, generated, deps)) deps.out(line);
  deps.out("Next: `status` to confirm the environment id, then `logs --raw` in your own terminal for the one-time pairing URL.");
  return 0;
}

async function cmdUninstall({ values }, deps) {
  const { config, service } = prepare(values, deps);
  deps.out(values.yes ? `Removing ${service.target}` : "DRY RUN: nothing was changed. Run again with --yes to do the following.");
  deps.out(`  launchctl bootout ${service.target} (only if loaded)`);
  deps.out(`  remove ${config.plistPath}`);
  deps.out(`  keep ${config.baseDir}, ${config.workspace} and the logs: delete them yourself if you want the research data gone`);
  if (!values.yes) return 0;
  if ((await service.isLoaded()).loaded) {
    const result = await service.bootout();
    if (result.code !== 0) throw failed("bootout", result);
  }
  rmSync(config.plistPath, { force: true });
  deps.out("uninstalled");
  return 0;
}

async function cmdStart({ values }, deps) {
  const { config, service } = prepare(values, deps);
  if ((await service.isLoaded()).loaded) {
    const result = await service.kickstart();
    if (result.code !== 0) throw failed("kickstart", result);
    deps.out(`${service.target} was already loaded; kickstart sent (a running server is left alone)`);
    return 0;
  }
  if (!existsSync(config.plistPath)) throw new CliError(`${config.plistPath} does not exist: run \`install --yes\` first`);
  const report = await portReport(config, deps);
  if (!report.free) throw new CliError(describeBusy(config, report), 3);
  const result = await service.bootstrap();
  if (result.code !== 0) throw failed("bootstrap", result);
  deps.out(`started ${service.target}`);
  return 0;
}

async function cmdStop({ values }, deps) {
  const { config, service } = prepare(values, deps);
  if (!(await service.isLoaded()).loaded) {
    deps.out(`${service.target} is not loaded; nothing to stop`);
    return 0;
  }
  const result = await service.bootout();
  if (result.code !== 0) throw failed("bootout", result);
  deps.out(`stopped ${service.target}. ${config.plistPath} is still installed: the service loads again at next login unless you run \`uninstall --yes\`.`);
  return 0;
}

async function cmdStatus({ values }, deps) {
  const { config, service } = prepare(values, deps);
  const warnings = [];
  let launchState = { loaded: false, unknown: true };
  try {
    launchState = await service.isLoaded();
  } catch (error) {
    warnings.push(error instanceof CliError ? error.message : String(error));
  }
  const runtime = readRuntime(config.runtimePath);
  if (runtime.error) warnings.push(runtime.error);
  const environment = await fetchEnvironment({ fetchImpl: deps.fetch, host: config.host, port: config.port });
  if (!environment.reachable) warnings.push(`research server not reachable: ${environment.error}`);
  else if (environment.error) warnings.push(environment.error);
  else if (!environment.environmentId) warnings.push("the environment endpoint answered without an environment id");
  const runtimePort = runtime.fields?.port;
  const portMismatch = typeof runtimePort === "number" && runtimePort !== config.port;
  if (portMismatch) warnings.push(`server-runtime.json says port ${runtimePort}, configured port is ${config.port}`);

  const isolation = {
    baseDirDiffers: config.devDirs.every((dir) => dir !== config.baseDir),
    portDiffers: config.port !== DEV_PORT,
    labelDiffers: config.label !== DEV_LABEL,
    dev: { baseDirs: config.devDirs, port: DEV_PORT, label: DEV_LABEL },
  };
  const report = {
    label: config.label,
    baseDir: config.baseDir,
    host: config.host,
    port: config.port,
    plistInstalled: existsSync(config.plistPath),
    launchd: launchState,
    runtime,
    environment,
    isolation,
    warnings,
    ok: Boolean(environment.reachable && environment.environmentId && !environment.error && !portMismatch),
  };
  if (values.json) {
    deps.out(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }
  const yes = (value) => (value ? "yes" : "NO");
  const loadedText = launchState.unknown ? "unknown" : yes(launchState.loaded);
  deps.out(`research T3 ${report.ok ? "is up" : "is NOT healthy"}`);
  deps.out(`  label:          ${config.label} (loaded: ${loadedText}${launchState.state ? `, state ${launchState.state}` : ""}${launchState.pid ? `, pid ${launchState.pid}` : ""})`);
  deps.out(`  plist:          ${config.plistPath} (${report.plistInstalled ? "present" : "missing"})`);
  deps.out(`  base dir:       ${config.baseDir}`);
  deps.out(`  listen:         ${config.host}:${config.port}`);
  deps.out(`  environmentId:  ${environment.environmentId ?? "(none)"}`);
  deps.out(`  serverVersion:  ${environment.serverVersion ?? "(none)"}`);
  deps.out(`  runtime file:   ${runtime.present ? JSON.stringify(runtime.fields) : "absent"}`);
  deps.out(`  differs from the dev T3: base dir ${yes(isolation.baseDirDiffers)}, port ${yes(isolation.portDiffers)} (dev ${DEV_PORT}), label ${yes(isolation.labelDiffers)} (dev ${DEV_LABEL})`);
  deps.out("  the dev T3 was not contacted");
  for (const warning of warnings) deps.out(`  warning: ${warning}`);
  return report.ok ? 0 : 1;
}

function tail(path, count) {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-count);
}

async function cmdLogs({ values }, deps) {
  const { config } = prepare(values, deps);
  const count = values.lines === undefined ? 50 : Number(values.lines);
  if (!Number.isInteger(count) || count < 1 || count > 5000) throw new CliError("--lines must be an integer between 1 and 5000", 2);
  const stream = values.stream ?? "both";
  if (!["out", "err", "both"].includes(stream)) throw new CliError("--stream must be out, err or both", 2);
  const files = [...(stream !== "err" ? [["stdout", config.stdoutPath]] : []), ...(stream !== "out" ? [["stderr", config.stderrPath]] : [])];
  deps.err(`The service log contains a one-time pairing URL: treat it as a secret.${values.raw ? "" : " Pairing URLs are masked here; use --raw in your own terminal."}`);
  for (const [name, path] of files) {
    if (existsSync(path) && (statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
    deps.out(`==> ${name}: ${path} <==`);
    for (const line of tail(path, count)) deps.out(values.raw ? line : redactLine(line));
  }
  return 0;
}

async function cmdHealth({ values }, deps) {
  const { config, service } = prepare(values, deps);
  const report = await healthReport({ config, service, fetchImpl: deps.fetch, uid: deps.uid });
  if (values.json) deps.out(JSON.stringify(report, null, 2));
  else {
    for (const line of renderTable(report.checks)) deps.out(line);
    deps.out(report.ok ? "no check failed (warn and unknown are not ok: read them)" : "health check FAILED");
  }
  return report.ok ? 0 : 1;
}

async function cmdRotateLogs({ values }, deps) {
  const { config, service } = prepare(values, deps);
  const plan = await planRotation({ config, service });
  if (!values.yes) deps.out("DRY RUN: nothing was changed. Run again with --yes to rotate.");
  if (plan.refusal) {
    if (values.yes) throw new CliError(plan.refusal);
    deps.out(`would be refused now: ${plan.refusal}`);
  } else if (!plan.steps.length) {
    deps.out(`nothing to rotate: ${config.serverLogPath} is absent or empty`);
  } else {
    if (values.yes) rotate(plan);
    for (const step of plan.steps) deps.out(`  ${step.text}`);
    if (values.yes) deps.out(`rotated ${config.serverLogPath}; keeping ${config.keep}`);
  }
  deps.out("");
  for (const line of newsyslogSnippet(config, deps.user)) deps.out(line);
  return 0;
}

const HANDLERS = { plist: cmdPlist, install: cmdInstall, uninstall: cmdUninstall, start: cmdStart, stop: cmdStop, status: cmdStatus, logs: cmdLogs, health: cmdHealth, "rotate-logs": cmdRotateLogs };

/** Runs one command and returns the process exit status. `overrides` injects launchctl (`run`), fetch, env and the output sinks in tests. */
export async function main(argv, overrides = {}) {
  const deps = { ...defaults(), ...overrides };
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    } catch (error) {
      throw new CliError(`${error.message}\n\n${USAGE}`, 2);
    }
    const [command, ...rest] = parsed.positionals;
    if (parsed.values.help || !command) {
      deps.out(USAGE);
      return parsed.values.help ? 0 : 2;
    }
    if (!COMMANDS.includes(command) || rest.length) throw new CliError(`unknown command or unexpected argument: ${[command, ...rest].join(" ")}\n\n${USAGE}`, 2);
    return await HANDLERS[command](parsed, deps);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    deps.err(`research-t3: ${error.message}`);
    return error.code;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
