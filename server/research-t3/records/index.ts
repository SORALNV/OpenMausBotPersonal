import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { relative, sep } from "node:path";
import { redactSecrets } from "../handoff.ts";
import { PROJECT_LAYOUT, type LayoutEntry } from "./layout.ts";
import { PathRefused, resolveInside, resolveRoot, type PathRefusal } from "./paths.ts";

export const MAX_SELECTION_BYTES = 1_000_000;
export const MAX_SOURCE_FILE_BYTES = 2_000_000;
/** A PRIVATE KEY BEGIN line with no END line anywhere after it. */
const UNTERMINATED_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?![\s\S]*-----END [A-Z ]*PRIVATE KEY-----)/u;
export const MAX_SELECTION_PATHS = 100;

export interface IndexEntry {
  path: string;
  kind: LayoutEntry["kind"];
  size: number;
  mtime: string;
}
export type ReadRefusal =
  | PathRefusal | "not_in_layout" | "hidden" | "not_found" | "not_a_file" | "hard_linked" | "unreadable"
  | "file_too_large" | "binary" | "incomplete_private_key" | "byte_cap" | "too_many_paths";
export interface SelectedFile {
  path: string;
  content: string;
  bytes: number;
  truncated: boolean;
  redacted: boolean;
}
export interface Selection {
  files: SelectedFile[];
  refused: Array<{ path: string; reason: ReadRefusal }>;
  totalBytes: number;
}

/** The standard files and directories that exist, without any contents. One that leads outside the root is left out. */
export function buildIndex(workspaceRoot: string): IndexEntry[] {
  const root = resolveRoot(workspaceRoot);
  return PROJECT_LAYOUT.flatMap((entry): IndexEntry[] => {
    let target: string;
    try {
      target = resolveInside(root, entry.path);
    } catch (error) {
      if (error instanceof PathRefused) return [];
      throw error;
    }
    const info = statSync(target, { throwIfNoEntry: false });
    if (!info || (entry.kind === "file" ? !info.isFile() : !info.isDirectory())) return [];
    return [{ path: entry.path, kind: entry.kind, size: info.size, mtime: info.mtime.toISOString() }];
  });
}

const inLayout = (path: string): boolean => {
  const [first, ...rest] = path.split("/");
  return PROJECT_LAYOUT.some((entry) => entry.path === first && (entry.kind === "file" ? rest.length === 0 : rest.length > 0));
};
const isHidden = (path: string): boolean => path.split("/").some((segment) => segment.startsWith("."));

/** Checks the path as asked for and as it resolves, so a link cannot lead to a file the caller could not name. */
function readRedacted(root: string, path: string): { text: string; redacted: boolean } | ReadRefusal {
  let target: string;
  try {
    target = resolveInside(root, path);
  } catch (error) {
    if (error instanceof PathRefused) return error.code;
    throw error;
  }
  for (const candidate of [path, relative(root, target).split(sep).join("/")]) {
    if (isHidden(candidate)) return "hidden";
    if (!inLayout(candidate)) return "not_in_layout";
  }
  let fd: number;
  try {
    // O_NONBLOCK keeps a planted FIFO from hanging the open.
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "not_found" : "unreadable";
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return "not_a_file";
    // A second hard link can name a file outside the workspace, which no path check can see.
    if (info.nlink !== 1) return "hard_linked";
    if (info.size > MAX_SOURCE_FILE_BYTES) return "file_too_large";
    const source = readFileSync(fd, "utf8");
    if (source.includes("\0")) return "binary";
    // A BEGIN line with no later END line is refused on the original text: redactSecrets masks such a tail,
    // so checking after masking would let a half-written key through as "redacted".
    if (UNTERMINATED_PRIVATE_KEY.test(source)) return "incomplete_private_key";
    // The whole file is masked before any cut, so a cut cannot split a secret out of its pattern.
    const text = redactSecrets(source).text;
    return { text, redacted: text !== source };
  } finally {
    closeSync(fd);
  }
}

function cut(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  let end = Math.min(bytes.length, maxBytes);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

/**
 * The redacted contents of the named files only. A path must be AGENTS.md, RESEARCH.md or a file under a standard
 * directory, with no hidden segment. `maxBytes` caps the returned contents in total (at most MAX_SELECTION_BYTES).
 */
export function readSelection(workspaceRoot: string, request: { paths: readonly string[]; maxBytes: number }): Selection {
  const root = resolveRoot(workspaceRoot);
  const limit = Number.isFinite(request.maxBytes) ? Math.max(0, Math.min(MAX_SELECTION_BYTES, Math.floor(request.maxBytes))) : 0;
  const selection: Selection = { files: [], refused: [], totalBytes: 0 };
  for (const [index, path] of [...new Set(request.paths)].entries()) {
    const result = index >= MAX_SELECTION_PATHS ? "too_many_paths" : selection.totalBytes >= limit ? "byte_cap" : readRedacted(root, path);
    if (typeof result === "string") {
      selection.refused.push({ path, reason: result });
      continue;
    }
    const content = cut(result.text, limit - selection.totalBytes);
    const bytes = Buffer.byteLength(content);
    const truncated = content.length < result.text.length;
    if (truncated && bytes === 0) {
      selection.refused.push({ path, reason: "byte_cap" });
      continue;
    }
    selection.files.push({ path, content, bytes, truncated, redacted: result.redacted });
    selection.totalBytes += bytes;
  }
  return selection;
}
