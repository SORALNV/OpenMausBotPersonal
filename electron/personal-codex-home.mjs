import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

const CONFIG = 'cli_auth_credentials_store = "file"\n[features]\ndaemon_auto_start = false\nmemories = false\n';
const DETACHED = "Personal Codex sign-in is detached from the shared login; no credentials were replaced";
const inspect = path => {
  try { return lstatSync(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
};
const privateFile = stat => !stat.isFile() || stat.nlink !== 1 ||
  (process.platform !== "win32" && (stat.mode & 0o077)) ||
  (process.getuid && stat.uid !== process.getuid());
const chatgptAccount = raw => {
  let json;
  try { json = JSON.parse(raw); } catch { return null; }
  if (typeof json !== "object" || !json || Array.isArray(json)) return null;
  const tokens = json.tokens;
  if (typeof tokens !== "object" || !tokens || Array.isArray(tokens)) return null;
  if (json.auth_mode !== "chatgpt") return null;
  if (typeof tokens.account_id !== "string" || !tokens.account_id) return null;
  if (typeof json.last_refresh !== "string" || !Number.isFinite(Date.parse(json.last_refresh))) return null;
  return json;
};
const loginOwner = json => typeof json.tokens.login_owner_id === "string" && json.tokens.login_owner_id || null;

/** Keep native threads out of the user's Codex home; only its file-based sign-in is shared.
 * Codex 0.160's file credential writer follows this link. Never replace a detached credential file. */
export function preparePersonalCodexHome({ directory, loginHome }) {
  if (!isAbsolute(directory) || !isAbsolute(loginHome)) throw new Error("Codex directories must be absolute");
  const source = realpathSync(loginHome);
  const target = resolve(directory);
  if (target === source || target.startsWith(source + sep)) throw new Error("Personal Codex history must have its own directory");
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const stat = lstatSync(target);
  if (!stat.isDirectory() || realpathSync(target) !== target || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Personal Codex directory must be an owned directory without symbolic links");
  }
  chmodSync(target, 0o700);
  const config = join(target, "config.toml");
  const existing = inspect(config);
  if (existing) {
    if (!existing.isFile() || existing.nlink !== 1 || readFileSync(config, "utf8") !== CONFIG) {
      throw new Error("Personal Codex configuration differs from its isolated configuration");
    }
  } else writeFileSync(config, CONFIG, { mode: 0o600, flag: "wx" });
  chmodSync(config, 0o600);
  const auth = join(source, "auth.json");
  const credentials = inspect(auth);
  // Windows has no mode bits (any file reports 0666); its sign-in file is private through the profile's ACLs.
  if (credentials && privateFile(credentials)) {
    throw new Error("The shared Codex sign-in must be an owned private regular file");
  }
  const link = join(target, "auth.json");
  const linked = inspect(link);
  if (!linked) symlinkSync(auth, link);
  else if (linked.isSymbolicLink()) {
    if (resolve(dirname(link), readlinkSync(link)) !== auth) throw new Error(DETACHED);
  } else if (privateFile(linked) || !credentials) throw new Error(DETACHED);
  else {
    // Codex's OAuth token refresh renames a fresh auth.json over CODEX_HOME, replacing
    // the symlink with the same ChatGPT account's newer credentials.
    const linkJson = chatgptAccount(readFileSync(link, "utf8"));
    const authJson = chatgptAccount(readFileSync(auth, "utf8"));
    if (!linkJson || !authJson || linkJson.tokens.account_id !== authJson.tokens.account_id ||
      (loginOwner(linkJson) && loginOwner(authJson) && loginOwner(linkJson) !== loginOwner(authJson))) {
      throw new Error(DETACHED);
    }
    if (Date.parse(linkJson.last_refresh) > Date.parse(authJson.last_refresh)) {
      const tmp = join(source, `.auth.json.${randomUUID()}.tmp`);
      try {
        writeFileSync(tmp, readFileSync(link), { mode: 0o600, flag: "wx" });
        chmodSync(tmp, 0o600);
        renameSync(tmp, auth);
      } catch (error) { rmSync(tmp, { force: true }); throw error; }
    }
    const tmpLink = join(target, `.auth.json.${randomUUID()}.tmp`);
    try {
      symlinkSync(auth, tmpLink);
      renameSync(tmpLink, link);
    } catch (error) { rmSync(tmpLink, { force: true }); throw error; }
  }
  return { CODEX_HOME: target, CODEX_SQLITE_HOME: target };
}
