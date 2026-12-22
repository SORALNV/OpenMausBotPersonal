import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic.ts";
import type { T3Item, T3Thread } from "./connector.ts";
import { ResearchError } from "./errors.ts";
import type { Binding, ResearchTask } from "./schemas.ts";

const ID = /^rh_[0-9a-f]{16}$/u;
const MAX_PACKAGE_BYTES = 250_000;
const MAX_TRANSCRIPT_ITEMS = 80;
const MAX_TRANSCRIPT_CHARS = 120_000;
const MAX_ACTIVITY_CHARS = 24_000;

export interface HandoffPackage {
  version: 1;
  handoffId: string;
  createdAt: string;
  scope: { botId: string; environmentId: string; projectId: string };
  researchPurpose: string | null;
  source: {
    taskId: string; threadId: string; title: string; status: string; providerInstanceId: string | null; model: string | null;
    latestRunId: string | null; branch: string | null; worktreePath: string | null; commit: string | null;
  };
  currentTask: { title: string; userInstructions: string | null; latestResult: string | null };
  context: {
    transcript: Array<{ position: number; speaker: "user" | "assistant"; text: string; runId: string | null }>;
    activity: Array<{ position: number; type: "command_execution" | "file_change" | "file_search" | "web_search" | "checkpoint" | "error"; title: string | null; text: string | null }>;
    hypotheses: null;
    decisions: null;
    executedActions: string[];
    errors: string[];
    artifacts: string[];
    unresolvedQuestions: null;
    nextWork: string;
    historyTruncated: boolean;
  };
  references: { taskId: string; threadId: string; runId: string | null; history: "Research T3 user-visible messages and filtered activity" };
}

const SECRET_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, "[redacted private key]"],
  // A block cut off by a length limit has no END line.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/gu, "[redacted private key]"],
  [/\bBearer\s+[^\s"'<>]+/giu, "Bearer [redacted]"],
  [/\b(OPENAI_API_KEY|ANTHROPIC_API_KEY|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|CLIENT_SECRET|PASSWORD|PASSWD|PASSPHRASE|TOKEN|SECRET)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, "$1=[redacted]"],
  [/\b([A-Z_][A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, "$1=[redacted]"],
  [/(--?(?:api[-_]?key|access[-_]?token|auth[-_]?token|client[-_]?secret|password|passwd|passphrase|secret|token)(?:=\s*|\s+))[^\s]+/giu, "$1[redacted]"],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[A-Z0-9]{16})\b/gu, "[redacted secret]"],
  [/\beyJ[\w-]{10,}\.[\w.-]{10,}\b/gu, "[redacted token]"],
  [/([?&](?:token|key|secret|code|client_secret)=)[^&\s]+/giu, "$1[redacted]"],
];

/** Masks credential-shaped text and counts what it masked. Text with nothing to mask is returned unchanged. */
export function redactSecrets(value: string): { text: string; redactions: number } {
  let text = value, redactions = 0;
  for (const [pattern, replacement] of SECRET_RULES) {
    text = text.replace(pattern, (...found: unknown[]) => {
      const match = String(found[0]), out = replacement.replace("$1", () => String(found[1]));
      if (out !== match) redactions += 1;
      return out;
    });
  }
  return { text, redactions };
}

const safeText = (value: string | null | undefined, max = 12_000): string | null => {
  if (!value) return null;
  let clean = redactSecrets(value).text
    .replace(/\p{Cc}/gu, " ")
    .trim();
  if (clean.length > max) clean = `${clean.slice(0, max - 1)}…`;
  return clean || null;
};

export function buildHandoffPackage(input: {
  handoffId: string; createdAt: number; binding: Binding; task: ResearchTask; thread: T3Thread; items: T3Item[]; activityItems?: T3Item[]; historyTruncated: boolean;
}): HandoffPackage {
  if (!input.task.t3ThreadId || input.thread.projectId !== input.binding.projectId || input.task.projectId !== input.binding.projectId || input.task.environmentId !== input.binding.environmentId) {
    throw new ResearchError("task_not_found", "The source Thread is outside this Bot's bound Project and cannot be handed off.");
  }
  const transcript: HandoffPackage["context"]["transcript"] = [];
  let budget = MAX_TRANSCRIPT_CHARS;
  for (const item of input.items.slice(-MAX_TRANSCRIPT_ITEMS)) {
    const user = item.type === "user_message" || item.type === "message" && item.role === "user";
    const assistant = item.type === "assistant_message" || item.type === "message" && (item.role === "assistant" || item.role === "agent");
    if (!user && !assistant || budget <= 0) continue;
    const text = safeText(item.text, Math.min(12_000, budget));
    if (!text) continue;
    budget -= text.length;
    transcript.push({ position: item.position, speaker: user ? "user" : "assistant", text, runId: item.runId ?? null });
  }
  const userInstructions = safeText(input.task.sourceInstructions ?? transcript.find((item) => item.speaker === "user")?.text, 20_000);
  const latestResult = safeText(input.task.resultText ?? [...transcript].reverse().find((item) => item.speaker === "assistant")?.text, 4_000);
  const currentTask = { title: input.task.title, userInstructions, latestResult };
  const activity: HandoffPackage["context"]["activity"] = [];
  const executedActions: string[] = [];
  const errors: string[] = input.task.failureKind && input.task.failureKind !== "unknown" ? [input.task.failureKind] : input.task.error ? [safeText(input.task.error, 600)!] : [];
  const artifacts: string[] = [];
  let activityTruncated = false;
  let activityBudget = MAX_ACTIVITY_CHARS;
  for (const item of (input.activityItems ?? []).slice(-MAX_TRANSCRIPT_ITEMS)) {
    // Activity also contains reasoning and arbitrary tool I/O. Only these explicit types are copied.
    if (item.type !== "command_execution" && item.type !== "file_change" && item.type !== "file_search" && item.type !== "web_search" && item.type !== "checkpoint" && item.type !== "error") continue;
    if (activityBudget <= 0) { activityTruncated = true; break; }
    const title = safeText(item.title, 500);
    let text: string | null = null;
    if (item.type === "command_execution") {
      // T3 flattens the command and its output into one string. Keep only the first line so output data is not copied.
      text = safeText(item.text.split("\n", 1)[0], Math.min(3_000, activityBudget));
      if (text) executedActions.push(`Command at position ${item.position}: ${text}`);
    } else if (item.type === "file_change") {
      // T3 0.1.16 flattens this item as filename, change counts and diff. Keep path/counts, never copy the diff.
      const [fileName, counts] = item.text.split("\n", 2);
      const path = safeText(fileName, 1_000);
      const changeCounts = /^\+\d+ -\d+$/u.test(counts ?? "") ? counts : null;
      text = path ? `${path}${changeCounts ? ` (${changeCounts})` : ""}` : null;
      if (text) artifacts.push(text);
      executedActions.push(`File change recorded at position ${item.position}${text ? `: ${text}` : ""}`);
    } else if (item.type === "checkpoint") {
      text = title ?? `Checkpoint recorded at position ${item.position}`;
      artifacts.push(text);
    } else if (item.type === "error") {
      text = safeText(item.text, Math.min(2_000, activityBudget));
      if (text) errors.push(text);
    } else {
      text = safeText(item.text, Math.min(3_000, activityBudget));
      if (text) executedActions.push(`${item.type} at position ${item.position}: ${text}`);
    }
    if (text) activityBudget -= text.length;
    activity.push({ position: item.position, type: item.type, title, text });
    activityTruncated ||= item.truncated;
  }
  const payload: HandoffPackage = {
    version: 1,
    handoffId: input.handoffId,
    createdAt: new Date(input.createdAt).toISOString(),
    scope: { botId: input.binding.botId, environmentId: input.binding.environmentId, projectId: input.binding.projectId },
    researchPurpose: safeText(input.binding.purpose, 2000),
    source: {
      taskId: input.task.id, threadId: input.thread.threadId, title: input.thread.title, status: input.task.status,
      providerInstanceId: input.thread.providerInstanceId ?? input.task.threadProviderInstanceId ?? null,
      model: input.thread.model ?? input.task.threadModel ?? null,
      latestRunId: input.thread.latestRunId ?? input.task.lastRunId ?? null,
      branch: safeText(input.thread.branch, 300), worktreePath: safeText(input.thread.worktreePath, 4096), commit: null,
    },
    currentTask,
    context: {
      transcript,
      activity,
      hypotheses: null,
      decisions: null,
      executedActions,
      errors: [...new Set(errors)],
      artifacts: [...new Set(artifacts)],
      unresolvedQuestions: null,
      nextWork: userInstructions ? `Continue the requested work: ${userInstructions}` : `Inspect source Thread ${input.thread.threadId} and continue task "${input.task.title}".`,
      historyTruncated: input.historyTruncated || activityTruncated,
    },
    references: { taskId: input.task.id, threadId: input.thread.threadId, runId: input.thread.latestRunId ?? input.task.lastRunId ?? null, history: "Research T3 user-visible messages and filtered activity" },
  };
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  if (bytes > MAX_PACKAGE_BYTES) throw new ResearchError("too_large", "The visible Thread history is too large to save as one handoff. Read a smaller range and retry.");
  return payload;
}

export function renderHandoffMarkdown(value: HandoffPackage): string {
  const list = (items: string[] | null) => items?.length ? items.map((item) => `- ${item}`).join("\n") : "- Not available as structured T3 data.";
  const transcript = value.context.transcript.length
    ? value.context.transcript.map((item) => `### ${item.speaker} · position ${item.position}${item.runId ? ` · run ${item.runId}` : ""}\n\n${item.text}`).join("\n\n")
    : "No user-visible messages were available.";
  return [
    `# Research handoff ${value.handoffId}`,
    `Created: ${value.createdAt}`,
    "",
    "## Scope and source",
    `- Bot: ${value.scope.botId}`,
    `- Environment: ${value.scope.environmentId}`,
    `- Project: ${value.scope.projectId}`,
    `- Source task: ${value.source.taskId}`,
    `- Source Thread: ${value.source.threadId}`,
    `- Source harness/model: ${value.source.providerInstanceId ?? "unknown"} / ${value.source.model ?? "unknown"}`,
    `- Source run: ${value.source.latestRunId ?? "unknown"}`,
    `- Branch/worktree: ${value.source.branch ?? "unknown"} / ${value.source.worktreePath ?? "unknown"}`,
    `- Commit: ${value.source.commit ?? "not available from T3 response"}`,
    `- Research purpose: ${value.researchPurpose ?? "not set"}`,
    "",
    "## Current task",
    `Title: ${value.currentTask.title}`,
    "",
    "### User instructions (redacted copy)",
    value.currentTask.userInstructions ?? "Not available.",
    "",
    "### Latest visible result (redacted copy)",
    value.currentTask.latestResult ?? "Not available.",
    "",
    "## Structured context",
    "- Hypotheses: not separately represented in the T3 response.",
    "- Decisions: not separately represented in the T3 response.",
    `- Executed actions / commands:\n${list(value.context.executedActions)}`,
    `- Errors:\n${list(value.context.errors)}`,
    `- Artifacts:\n${list(value.context.artifacts)}`,
    `- Filtered activity items: ${value.context.activity.length}`,
    "- Unresolved questions: not separately represented in the T3 response.",
    `- Next work: ${value.context.nextWork}`,
    `- Transcript history truncated: ${value.context.historyTruncated ? "yes" : "no"}`,
    "",
    "## User-visible transcript",
    transcript,
    "",
    "Internal reasoning, arbitrary tool I/O and attachments are not included. Only allowlisted activity appears in the JSON. Read the source T3 Thread for the original record.",
  ].join("\n");
}

export class HandoffStore {
  private readonly directory: string;
  constructor(privateRoot: string) {
    this.directory = join(privateRoot, "research-t3-handoffs");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const canonicalDirectory = () => join(realpathSync(dirname(this.directory)), basename(this.directory));
    let info = lstatSync(this.directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || realpathSync(this.directory) !== canonicalDirectory()) {
      throw new Error("research handoff storage is not owner-private");
    }
    // mkdir's mode is ignored when a fixture or an earlier process already made the directory. Repair permissions
    // only after proving it is the current owner's real directory; allow a symlink in an ancestor such as macOS /var,
    // but refuse a symlink at the private storage directory itself and foreign-owned paths.
    if ((info.mode & 0o077) !== 0) chmodSync(this.directory, 0o700);
    info = lstatSync(this.directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || realpathSync(this.directory) !== canonicalDirectory()) {
      throw new Error("research handoff storage is not owner-private");
    }
  }

  create(value: HandoffPackage): void {
    if (!ID.test(value.handoffId)) throw new ResearchError("invalid_request", "The handoff id is not valid.");
    const jsonPath = join(this.directory, `${value.handoffId}.json`), markdownPath = join(this.directory, `${value.handoffId}.md`);
    if (existsSync(jsonPath) || existsSync(markdownPath)) throw new ResearchError("conflict", "This handoff already exists.");
    const json = JSON.stringify(value, null, 2), markdown = renderHandoffMarkdown(value);
    if (Buffer.byteLength(json) > MAX_PACKAGE_BYTES || Buffer.byteLength(markdown) > MAX_PACKAGE_BYTES) throw new ResearchError("too_large", "The handoff exceeds its size limit.");
    try {
      writeFileAtomic(jsonPath, json, { mode: 0o600 });
      writeFileAtomic(markdownPath, markdown, { mode: 0o600 });
    } catch {
      try { unlinkSync(jsonPath); } catch { /* no partial JSON package */ }
      try { unlinkSync(markdownPath); } catch { /* no partial Markdown package */ }
      throw new ResearchError("store_unavailable", "The handoff could not be saved to owner-private storage.");
    }
  }

  read(handoffId: string): { json: HandoffPackage; markdown: string } {
    if (!ID.test(handoffId)) throw new ResearchError("invalid_request", "The handoff id is not valid.");
    const jsonPath = join(this.directory, `${handoffId}.json`), markdownPath = join(this.directory, `${handoffId}.md`);
    const readPrivate = (path: string): string => {
      const info = lstatSync(path);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > MAX_PACKAGE_BYTES) throw new ResearchError("store_unavailable", "The saved handoff is not an owner-private file.");
      return readFileSync(path, "utf8");
    };
    try {
      const json = JSON.parse(readPrivate(jsonPath)) as HandoffPackage;
      const markdown = readPrivate(markdownPath);
      if (json.handoffId !== handoffId || json.version !== 1) throw new Error("wrong package");
      return { json, markdown };
    } catch (error) {
      if (error instanceof ResearchError) throw error;
      throw new ResearchError("task_not_found", "No saved handoff was found.");
    }
  }

  delete(handoffId: string): void {
    if (!ID.test(handoffId)) return;
    for (const extension of ["json", "md"]) {
      try { unlinkSync(join(this.directory, `${handoffId}.${extension}`)); } catch { /* cleanup is best effort */ }
    }
  }
}

export const createHandoffId = () => `rh_${randomBytes(8).toString("hex")}`;
