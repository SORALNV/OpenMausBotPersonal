import { lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";

export type PathRefusal = "invalid_root" | "invalid_path" | "outside_root" | "not_a_directory";

export class PathRefused extends Error {
  readonly code: PathRefusal;
  constructor(code: PathRefusal) {
    super(`research workspace path refused: ${code}`);
    this.name = "PathRefused";
    this.code = code;
  }
}

const isInside = (root: string, path: string): boolean => {
  const rest = relative(root, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
};

/**
 * The bound workspace as it really is. Security invariant: the root may sit under a symlinked ancestor (macOS /var),
 * but must not itself be a symlink, which would move every later write to wherever the link now points.
 */
export function resolveRoot(workspaceRoot: string): string {
  if (!isAbsolute(workspaceRoot) || workspaceRoot.includes("\0")) throw new PathRefused("invalid_root");
  const root = resolve(workspaceRoot);
  try {
    if (lstatSync(root).isDirectory()) return realpathSync(root);
  } catch { /* refused below */ }
  throw new PathRefused("invalid_root");
}

/**
 * The absolute path of `relativePath` inside the workspace, with every existing symlink followed. Throws PathRefused
 * for anything that is not plainly inside it. Parts that do not exist yet are appended as given. The check does not
 * hold against another process changing the tree between this call and the use of its result.
 */
export function resolveInside(workspaceRoot: string, relativePath: string): string {
  const root = resolveRoot(workspaceRoot);
  if (relativePath.includes("\0") || relativePath.includes("\\") || isAbsolute(relativePath) || win32.isAbsolute(relativePath)) throw new PathRefused("invalid_path");
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) throw new PathRefused("invalid_path");
  let current = root;
  for (const [index, segment] of segments.entries()) {
    const next = join(current, segment);
    let info: Stats;
    try {
      info = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return join(next, ...segments.slice(index + 1));
      throw new PathRefused("invalid_path");
    }
    if (info.isSymbolicLink()) {
      try {
        current = realpathSync(next);
      } catch {
        throw new PathRefused("outside_root");
      }
      if (!isInside(root, current)) throw new PathRefused("outside_root");
    } else current = next;
    if (index < segments.length - 1 && !statSync(current).isDirectory()) throw new PathRefused("not_a_directory");
  }
  return current;
}
