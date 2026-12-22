// Rotation of the research server's server.log. It runs only while the launchd job is not running, because a server
// that holds the file open would keep writing into the renamed file.
import { chmodSync, lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { staysInside } from "./health.mjs";
import { portIsFree } from "./probe.mjs";

function refusalFor(job) {
  if (job.status === "absent" || (job.status === "loaded" && job.state === "not running")) return undefined;
  if (job.status === "unknown") return `the launchd job state is unknown (${job.detail}); not rotating`;
  return `the launchd job is loaded with state ${job.state ?? "not reported"}: run \`stop\` first`;
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/** What rotating would do now: `refusal` when it must not run, otherwise the ordered file operations. */
export async function planRotation({ config, service }) {
  let refusal = refusalFor(await service.job());
  if (!refusal && !(await portIsFree({ host: config.host, port: config.port }))) {
    refusal = `something is listening on ${config.host}:${config.port}; not rotating under a running server`;
  }
  if (refusal) return { refusal, steps: [] };

  const log = config.serverLogPath;
  const info = lstatOrNull(log);
  if (!info) return { steps: [] };
  if (!info.isFile() || !staysInside(log, config.baseDir)) return { refusal: `${log} is not a plain file inside the research base dir`, steps: [] };
  if (info.size === 0) return { steps: [] };

  const dir = dirname(log);
  const numbers = readdirSync(dir)
    .map((name) => /^server\.log\.([1-9]\d*)$/.exec(name)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => b - a);
  const rotated = (number) => `${log}.${number}`;
  for (const number of numbers) {
    if (!lstatSync(join(dir, `server.log.${number}`)).isFile()) return { refusal: `${rotated(number)} is not a plain file`, steps: [] };
  }
  const steps = numbers.map((number) =>
    number >= config.keep
      ? { kind: "remove", from: rotated(number), text: `remove ${rotated(number)}` }
      : { kind: "move", from: rotated(number), to: rotated(number + 1), text: `rename ${rotated(number)} -> ${rotated(number + 1)}` },
  );
  steps.push({ kind: "move", from: log, to: rotated(1), text: `rename ${log} -> ${rotated(1)} (0600)` });
  steps.push({ kind: "create", to: log, text: `create empty ${log} (0600)` });
  return { steps };
}

export function rotate(plan) {
  for (const step of plan.steps) {
    if (step.kind === "remove") rmSync(step.from);
    else if (step.kind === "move") {
      renameSync(step.from, step.to);
      chmodSync(step.to, 0o600);
    } else {
      writeFileSync(step.to, "", { flag: "wx", mode: 0o600 });
      chmodSync(step.to, 0o600);
    }
  }
}

/** Printed for the owner to install; this tool never writes under /etc. */
export function newsyslogSnippet(config, user) {
  const paths = [config.serverLogPath, config.stdoutPath, config.stderrPath];
  if (paths.some((path) => /\s/.test(path))) return ["no newsyslog.conf snippet: newsyslog.conf cannot express a path containing whitespace"];
  return [
    `# Optional, install it yourself as /etc/newsyslog.d/${config.label}.conf (this tool never writes /etc).`,
    "# newsyslog cannot tell whether the job is running: a running server keeps writing to the renamed file until it restarts.",
    "# logfilename  [owner:group]  mode  count  size(KB)  when  flags",
    ...paths.map((path) => `${path}  ${user}:staff  600  ${config.keep}  ${config.logWarnMb * 1024}  *  N`),
  ];
}
