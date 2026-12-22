import { realpathSync, statSync } from "node:fs";
import { sharedProjectFolder, validateBotCwd } from "../bot-cwd.ts";
import { ResearchError } from "./errors.ts";

/**
 * The research T3 project's root as this Mac really has it. It is the T3 project's folder, kept on the binding so the
 * owner can see where research work lands. It is not a Bot working folder: it is never written to `bot.cwd`, never
 * given to a conversation as its folder, and a Bot's own folder (server/bot-cwd.ts) is never changed by binding. The
 * same two checks bot-cwd.ts makes for a shared folder apply: it must exist as a folder, and it must lie outside
 * OpenMausBot's own data (a Bot's private workspace), by its path and by where it really resolves.
 */
export function resolveWorkspacePath(root: string, dataDir: string): string {
  const checked = validateBotCwd(root);
  if (!checked.ok || !checked.cwd) throw new ResearchError("workspace_invalid", "The research project's folder does not exist as a folder on this Mac.");
  let real: string;
  try {
    real = realpathSync(checked.cwd);
    if (!statSync(real).isDirectory()) throw new Error("not a folder");
  } catch { throw new ResearchError("workspace_invalid", "The research project's folder does not exist as a folder on this Mac."); }
  if (sharedProjectFolder(real, dataDir) === undefined) throw new ResearchError("workspace_invalid", "The research project's folder lies inside OpenMausBot's own data folder.");
  return real;
}
