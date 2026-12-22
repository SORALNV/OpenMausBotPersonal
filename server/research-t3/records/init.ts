import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { PROJECT_LAYOUT, type LayoutEntry } from "./layout.ts";
import { PathRefused, resolveInside, resolveRoot, type PathRefusal } from "./paths.ts";

export interface InitItem {
  path: string;
  kind: LayoutEntry["kind"];
  action: "create" | "keep";
}
export interface InitConflict {
  path: string;
  reason: "file_where_directory_required" | "directory_where_file_required" | "not_a_regular_file" | PathRefusal;
}
export interface InitPlan {
  items: InitItem[];
  conflicts: InitConflict[];
}
export type InitResult =
  | { ok: true; created: string[]; kept: string[] }
  | { ok: false; code: "init_conflict"; conflicts: InitConflict[] };

function inspect(root: string, entry: LayoutEntry): InitItem | InitConflict {
  let target: string;
  try {
    target = resolveInside(root, entry.path);
  } catch (error) {
    if (error instanceof PathRefused) return { path: entry.path, reason: error.code };
    throw error;
  }
  const info = statSync(target, { throwIfNoEntry: false });
  if (!info) return { path: entry.path, kind: entry.kind, action: "create" };
  if (entry.kind === "directory") {
    return info.isDirectory() ? { path: entry.path, kind: entry.kind, action: "keep" } : { path: entry.path, reason: "file_where_directory_required" };
  }
  if (info.isFile()) return { path: entry.path, kind: entry.kind, action: "keep" };
  return { path: entry.path, reason: info.isDirectory() ? "directory_where_file_required" : "not_a_regular_file" };
}

/** A dry run: reads the workspace and writes nothing. */
export function planInit(workspaceRoot: string): InitPlan {
  const root = resolveRoot(workspaceRoot);
  const plan: InitPlan = { items: [], conflicts: [] };
  for (const entry of PROJECT_LAYOUT) {
    const found = inspect(root, entry);
    if ("reason" in found) plan.conflicts.push(found);
    else plan.items.push(found);
  }
  return plan;
}

const header = (entry: LayoutEntry) => `<!-- ${entry.path}: ${entry.description} -->\n`;

/**
 * Creates the missing items the plan names. It never overwrites, deletes or edits. The workspace is inspected again
 * first, so a conflict that appeared after the plan was made still blocks everything.
 */
export function applyInit(workspaceRoot: string, plan: InitPlan): InitResult {
  const current = planInit(workspaceRoot);
  const conflicts = current.conflicts.length ? current.conflicts : plan.conflicts;
  if (conflicts.length) return { ok: false, code: "init_conflict", conflicts };
  const approved = new Set(plan.items.filter((item) => item.action === "create").map((item) => item.path));
  const created: string[] = [], kept: string[] = [];
  for (const entry of PROJECT_LAYOUT) {
    const item = current.items.find((candidate) => candidate.path === entry.path)!;
    if (item.action === "keep") {
      kept.push(entry.path);
      continue;
    }
    if (!approved.has(entry.path)) continue;
    const target = resolveInside(workspaceRoot, entry.path);
    if (entry.kind === "directory") {
      mkdirSync(target, { mode: 0o755 });
      // mkdir's mode is narrowed by the process umask.
      chmodSync(target, 0o755);
    } else writeFileSync(target, header(entry), { flag: "wx" });
    created.push(entry.path);
  }
  return { ok: true, created, kept };
}
