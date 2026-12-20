import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ResearchError } from "./errors.ts";

/** The path with symlinks resolved as far as it exists, so a link or a different spelling cannot hide where it points. */
export function canonicalPath(path: string): string {
  let head = resolve(path);
  const tail: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) { tail.unshift(basename(head)); head = dirname(head); }
  return join(realpathSync(head), ...tail);
}

/** Whether `inner` is `outer` or lies inside it. Compared case-insensitively (the default macOS volume is) and by whole path segments. */
export function isInsideOrSame(inner: string, outer: string): boolean {
  const rel = relative(outer.toLowerCase(), inner.toLowerCase());
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The research base folder, validated: absolute, and neither the development T3's folder (~/.t3) nor inside it nor holding it. */
export function validResearchBaseDir(raw: string, home: string): string {
  if (!isAbsolute(raw)) throw new ResearchError("invalid_request", "The research T3 base folder must be an absolute path.");
  const dir = canonicalPath(raw), dev = canonicalPath(join(home, ".t3"));
  if (isInsideOrSame(dir, dev) || isInsideOrSame(dev, dir)) {
    throw new ResearchError("invalid_request", "That folder is, is inside, or contains the development T3 Code's folder (~/.t3). The research T3 needs its own base folder.");
  }
  return resolve(raw);
}

/**
 * The environment id the T3 started on `baseDir` wrote at `<baseDir>/userdata/environment-id`. Read-only, and only that
 * one file, only if it is a plain file whose real path stays inside the real base folder. Null when it cannot be read that way.
 */
export function environmentIdOnDisk(baseDir: string): string | null {
  try {
    const file = join(baseDir, "userdata", "environment-id"), info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 200) return null;
    if (!isInsideOrSame(realpathSync(file), realpathSync(baseDir))) return null;
    const value = readFileSync(file, "utf8").trim();
    return value && value.length <= 200 ? value : null;
  } catch { return null; }
}
