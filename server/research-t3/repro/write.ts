import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { redactRecordText } from "../../../shared/redact.ts";
import { PathRefused, resolveInside, type PathRefusal } from "../records/paths.ts";
import type { Manifest } from "./manifest.ts";
import { renderMarkdown } from "./markdown.ts";

const EXPERIMENT_ID = /^exp_[0-9a-f]{16}$/u;

export type WriteManifestResult =
  | { ok: true; written: string[]; redactedCount: number }
  | { ok: false; code: "invalid_experiment_id" | "manifest_exists" }
  | { ok: false; code: "unsafe_path"; reason: PathRefusal }
  | { ok: false; code: "write_failed"; written: string[] };

/**
 * Masks every string and key. A value is also masked when the shared redaction only recognises it next to what names
 * it: its object key (api_key → value) or the argument before it (--token, value).
 */
export function redactManifest(manifest: Manifest): { manifest: Manifest; redactedCount: number } {
  let redactedCount = 0;
  const text = (value: string, label?: { name: string; joiner: string }): string => {
    let clean = redactRecordText(value).text;
    if (clean.includes("PRIVATE KEY-----")) clean = "[redacted private key]";
    if (clean === value && label && redactRecordText(`${label.name}${label.joiner}${value}`).text !== `${redactRecordText(label.name).text}${label.joiner}${value}`) clean = "[redacted]";
    if (clean !== value) redactedCount += 1;
    return clean;
  };
  const walk = (value: unknown, label?: { name: string; joiner: string }): unknown => {
    if (typeof value === "string") return text(value, label);
    if (Array.isArray(value)) return value.map((item, index) => walk(item, typeof value[index - 1] === "string" ? { name: value[index - 1] as string, joiner: " " } : undefined));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), walk(item, { name: key, joiner: "=" })]));
  };
  return { manifest: walk(manifest) as Manifest, redactedCount };
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * Writes reproducibility.json and reproducibility.md under experiments/<id>/. An existing file is never replaced and
 * nothing is ever deleted, so a failure between the two files leaves the first in place.
 */
export function writeManifest(workspaceRoot: string, manifest: Manifest): WriteManifestResult {
  const id = manifest.experimentId;
  if (!EXPERIMENT_ID.test(id)) return { ok: false, code: "invalid_experiment_id" };
  const { manifest: clean, redactedCount } = redactManifest(manifest);
  const directory = `experiments/${id}`;
  const files = [
    { path: `${directory}/reproducibility.json`, content: `${JSON.stringify(clean, null, 2)}\n` },
    { path: `${directory}/reproducibility.md`, content: renderMarkdown(clean) },
  ];
  const written: string[] = [];
  try {
    const targets = files.map((file) => ({ ...file, target: resolveInside(workspaceRoot, file.path) }));
    if (targets.some((file) => exists(file.target))) return { ok: false, code: "manifest_exists" };
    for (const part of ["experiments", directory]) {
      const target = resolveInside(workspaceRoot, part);
      if (exists(target)) continue;
      mkdirSync(target, { mode: 0o755 });
      chmodSync(target, 0o755);
    }
    for (const file of targets) {
      writeFileSync(resolveInside(workspaceRoot, file.path), file.content, { flag: "wx" });
      written.push(file.path);
    }
  } catch (error) {
    if (error instanceof PathRefused) return { ok: false, code: "unsafe_path", reason: error.code };
    if ((error as NodeJS.ErrnoException).code === "EEXIST" && written.length === 0) return { ok: false, code: "manifest_exists" };
    return { ok: false, code: "write_failed", written };
  }
  return { ok: true, written, redactedCount };
}
