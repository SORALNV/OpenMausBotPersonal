import { execFile } from "node:child_process";

import { CliError, SYSTEM_PATH } from "./config.mjs";

/** The only process this tool spawns: launchctl, with a minimal environment of its own. */
export function spawnLaunchctl(command, home) {
  return (args) =>
    new Promise((resolveRun, reject) => {
      if (process.platform !== "darwin") {
        reject(new CliError("launchd is macOS only: install/start/stop/uninstall need Darwin (use `plist` to inspect the plist)"));
        return;
      }
      execFile(command, args, { env: { HOME: home, PATH: SYSTEM_PATH.join(":") }, encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(new CliError(`could not run ${command}: ${error.message}`));
        else resolveRun({ code: error ? error.code : 0, stdout, stderr });
      });
    });
}

export function launchd({ run, uid, config }) {
  const domain = `gui/${uid}`;
  const target = `${domain}/${config.label}`;
  const loadedState = (output) => ({
    state: /^\s*state = (.+?)\s*$/m.exec(output)?.[1],
    pid: Number(/^\s*pid = (\d+)/m.exec(output)?.[1]) || undefined,
  });
  return {
    domain,
    target,
    async isLoaded() {
      const result = await run(["print", target]);
      return result.code === 0 ? { loaded: true, ...loadedState(result.stdout) } : { loaded: false };
    },
    /** Read-only. Only "Could not find service" means absent: any other failure is unknown, never "not running". */
    async job() {
      let result;
      try {
        result = await run(["print", target]);
      } catch (error) {
        return { status: "unknown", detail: error instanceof Error ? error.message : String(error) };
      }
      if (result.code === 0) return { status: "loaded", ...loadedState(result.stdout) };
      if (result.code === 113 || /could not find service/i.test(result.stderr)) return { status: "absent" };
      return { status: "unknown", detail: `launchctl print failed (${result.code}): ${result.stderr.trim() || result.stdout.trim() || "no output"}` };
    },
    bootstrap: () => run(["bootstrap", domain, config.plistPath]),
    bootout: () => run(["bootout", target]),
    kickstart: () => run(["kickstart", target]),
  };
}
