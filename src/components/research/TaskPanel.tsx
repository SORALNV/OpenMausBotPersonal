import { useState } from "react";
import { Loader2 } from "lucide-react";

import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { Select } from "../Select";
import { problem, selectionKey, when, type ModelPolicy, type ModelSelection, type TaskRow } from "./model";
import { FollowUp, RawOutput, StopRun } from "./TaskControls";
import { Evidence } from "./ExperimentPanel";
import { buttonCls, Disclosure, Fact, Heading, Id, Note, Notice } from "./parts";

const STATE_KEYS: Record<string, LocaleKey> = {
  "pending-launch": "researchT3.manage.state.waiting",
  accepted: "researchT3.manage.state.waiting",
  running: "researchT3.manage.state.running",
  "waiting-input": "researchT3.manage.state.approval",
  completed: "researchT3.manage.state.completed",
  failed: "researchT3.manage.state.failed",
  stopped: "researchT3.manage.state.stopped",
  unknown: "researchT3.manage.state.unknown",
};
export const taskState = (status: string) => t(STATE_KEYS[status] ?? "researchT3.manage.state.unknown");

function suggestedTaskSelection(task: TaskRow, policy: ModelPolicy): ModelSelection | undefined {
  const current = task.modelSelection;
  if (task.status === "failed" && task.failureKind && policy.switchConditions.includes(task.failureKind) && current) {
    const fallback = policy.priority.map((key) => policy.allowedSelections.find((candidate) => selectionKey(candidate) === key))
      .find((candidate) => candidate && selectionKey(candidate) !== selectionKey(current));
    if (fallback) return fallback;
  }
  return current && policy.allowedSelections.some((candidate) => selectionKey(candidate) === selectionKey(current))
    ? current : policy.defaultSelection ?? policy.allowedSelections.find((candidate) => selectionKey(candidate) === policy.priority[0]);
}

export const taskModel = (task: TaskRow) => (task.providerInstanceId || task.model || task.modelSelection)
  ? `${task.providerInstanceId ?? task.modelSelection?.instanceId ?? t("researchT3.manage.unknown")} · ${task.model ?? task.modelSelection?.model ?? t("researchT3.manage.unknown")}`
  : t("researchT3.manage.notRecorded");

interface Handoff { markdown: string; json?: unknown }

export function TaskPanel({ tasks, policy, onChanged }: { tasks: TaskRow[]; policy: ModelPolicy; onChanged: () => Promise<void> }) {
  const [switches, setSwitches] = useState<Record<string, { key: string; strategy: "same-thread" | "handoff" }>>({});
  const [handoffs, setHandoffs] = useState<Record<string, Handoff>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key); setError(null);
    try { await work(); } catch (cause) { setError(problem(cause)); }
    finally { setBusy(null); }
  };
  const spin = (key: string) => busy === key && <Loader2 size={13} className="animate-spin" />;

  const switchTask = (task: TaskRow) => {
    const defaultModel = suggestedTaskSelection(task, policy);
    const currentInstance = task.providerInstanceId ?? task.modelSelection?.instanceId;
    const defaultStrategy = defaultModel && currentInstance && currentInstance !== defaultModel.instanceId ? "handoff" as const : "same-thread" as const;
    const choice = switches[task.taskId] ?? (defaultModel ? { key: selectionKey(defaultModel), strategy: defaultStrategy } : undefined);
    const selected = choice && policy.allowedSelections.find((item) => selectionKey(item) === choice.key);
    if (!choice || !selected) return;
    const strategy = !currentInstance || currentInstance !== selected.instanceId ? "handoff" : choice.strategy;
    if (strategy === "handoff" && !window.confirm(t("researchT3.tasks.confirmHandoff"))) return;
    void run(`${task.taskId}:switch`, async () => {
      await api(`/api/research-t3/tasks/${task.taskId}/switch`, { method: "POST", body: JSON.stringify({ modelSelection: selected, strategy }), timeoutMs: 60_000 });
      await onChanged();
    });
  };
  const loadHandoff = (taskId: string) => void run(`${taskId}:handoff`, async () => {
    const value = await api<Handoff>(`/api/research-t3/tasks/${taskId}/handoff`);
    setHandoffs((current) => ({ ...current, [taskId]: { markdown: value.markdown, json: value.json } }));
  });
  const taskAction = (taskId: string, action: "reconcile" | "retry" | "release-tracking") => {
    if (action === "retry" && !window.confirm(t("researchT3.tasks.confirmRetry"))) return;
    if (action === "release-tracking" && !window.confirm(t("researchT3.tasks.confirmRelease"))) return;
    void run(`${taskId}:${action}`, async () => {
      await api(`/api/research-t3/tasks/${taskId}/${action}`, { method: "POST", body: "{}", timeoutMs: 30_000 });
      await onChanged();
    });
  };
  const operationAction = (taskId: string, operationId: string, action: "reconcile" | "retry" | "release-tracking") => {
    if (action === "retry" && !window.confirm(t("researchT3.tasks.confirmOperationRetry"))) return;
    if (action === "release-tracking" && !window.confirm(t("researchT3.tasks.confirmOperationRelease"))) return;
    void run(`${taskId}:${operationId}:${action}`, async () => {
      await api(`/api/research-t3/tasks/${taskId}/operations/${operationId}/${action}`, { method: "POST", body: "{}", timeoutMs: 30_000 });
      await onChanged();
    });
  };
  const thread = (taskId: string) => {
    const id = tasks.find((item) => item.taskId === taskId)?.threadId;
    return id ? <Id kind="thread" id={id} /> : t("researchT3.manage.threadUnknown");
  };
  const route = (from: string, to: string) => <>{thread(from)} → {thread(to)}</>;

  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4" data-research-tasks>
      <Heading>{t("researchT3.tasks.title")}</Heading>
      {tasks.length === 0 ? <p className="text-[13px] text-ink-secondary">{t("researchT3.tasks.empty")}</p> : tasks.map((task) => (
        <article key={task.taskId} className="flex min-w-0 flex-col gap-1 border-t border-hairline/40 pt-2" data-research-task={task.taskId}>
          <p className="truncate text-[13px] font-medium text-ink" title={task.title} dir="auto">{task.title}</p>
          <Fact data-research-fact="task-state" label={t("researchT3.tasks.state")} value={<span className={task.status === "failed" ? "text-danger" : task.status === "waiting-input" || task.status === "unknown" ? "text-warning" : undefined}>{taskState(task.status)}</span>} />
          <Fact label={t("researchT3.tasks.model")} value={taskModel(task)} />
          {task.createdAt && <Fact label={t("researchT3.manage.created")} value={when(task.createdAt)} />}
          {task.updatedAt && <Fact label={t("researchT3.manage.updated")} value={when(task.updatedAt)} />}
          <Fact data-research-fact="sync" label={t("researchT3.tasks.syncState")} value={task.lastSyncAt ? <>{task.connectionState ?? t("researchT3.manage.unknown")} · {when(task.lastSyncAt)}{task.syncEvidence && <> · <Evidence code={task.syncEvidence} /></>}</> : t("researchT3.manage.notRecorded")} />
          {task.status === "waiting-input" && <p role="status" className="text-[12px] leading-relaxed text-warning" data-research-approval>{t("researchT3.manage.approval")}</p>}
          {task.error && <Note>{task.error}</Note>}
          {task.failureKind && task.failureKind !== "unknown" && <Note tone="warning">{t("researchT3.tasks.failure", { kind: task.failureKind })}</Note>}
          {task.handoffFromTaskId && <p className="break-words text-[12px] text-ink-secondary" data-research-lineage>{t("researchT3.tasks.handoffFrom", { taskId: task.handoffFromTaskId })} · {route(task.handoffFromTaskId, task.taskId)}</p>}
          {task.handoffToTaskIds?.map((target) => <p key={target} className="break-words text-[12px] text-ink-secondary" data-research-lineage>{t("researchT3.tasks.handoffTo", { taskId: target })} · {route(task.taskId, target)}</p>)}
          {task.trackingReleased && <Note tone="warning">{t("researchT3.tasks.released")}</Note>}
          {task.hasThread && ["completed", "failed", "stopped"].includes(task.status) && policy.allowedSelections.length > 0 && !task.trackingReleased && (() => {
            const choice = switches[task.taskId];
            const defaultModel = suggestedTaskSelection(task, policy);
            const value = choice?.key ?? (defaultModel ? selectionKey(defaultModel) : "");
            const currentInstance = task.providerInstanceId ?? task.modelSelection?.instanceId;
            const candidate = policy.allowedSelections.find((item) => selectionKey(item) === value);
            const requiresHandoff = !currentInstance || !!candidate && currentInstance !== candidate.instanceId;
            const strategy = requiresHandoff ? "handoff" : choice?.strategy ?? "same-thread";
            return <div className="flex min-w-0 flex-col gap-2 rounded-md bg-muted/30 p-2" data-research-task-switch>
              <label className="block">
                <div className="mb-1 text-[12px] text-ink-secondary">{t("researchT3.tasks.switchModel")}</div>
                <Select wrap className="w-full" aria-label={t("researchT3.tasks.switchModel")} title={candidate ? `${candidate.instanceId} · ${candidate.model}` : undefined} disabled={busy !== null} value={value} onChange={(event) => {
                  const next = policy.allowedSelections.find((item) => selectionKey(item) === event.target.value);
                  const nextStrategy = !currentInstance || !next || currentInstance !== next.instanceId ? "handoff" as const : strategy;
                  setSwitches((current) => ({ ...current, [task.taskId]: { key: event.target.value, strategy: nextStrategy } }));
                }}>
                  {policy.allowedSelections.map((item) => <option key={selectionKey(item)} value={selectionKey(item)}>{item.instanceId} · {item.model}</option>)}
                </Select>
              </label>
              <label className="block">
                <div className="mb-1 text-[12px] text-ink-secondary">{t("researchT3.tasks.strategy")}</div>
                <Select wrap className="w-full" aria-label={t("researchT3.tasks.strategy")} title={t(strategy === "handoff" ? "researchT3.tasks.handoff" : "researchT3.tasks.sameThread")} disabled={busy !== null} value={strategy} onChange={(event) => setSwitches((current) => ({ ...current, [task.taskId]: { key: value, strategy: event.target.value as "same-thread" | "handoff" } }))}>
                  <option value="same-thread" disabled={requiresHandoff}>{t("researchT3.tasks.sameThread")}</option>
                  <option value="handoff">{t("researchT3.tasks.handoff")}</option>
                </Select>
              </label>
              <div><button type="button" className={buttonCls} disabled={busy !== null || !value} onClick={() => switchTask(task)}>{spin(`${task.taskId}:switch`)}{t("researchT3.tasks.applySwitch")}</button></div>
            </div>;
          })()}
          {(task.status === "unknown" || task.status === "pending-launch") && (
            <div className="flex flex-wrap gap-2 pt-1">
              <button type="button" className={buttonCls} disabled={busy !== null} onClick={() => taskAction(task.taskId, "reconcile")}>{spin(`${task.taskId}:reconcile`)}{t("researchT3.tasks.reconcile")}</button>
              {task.retryable && !task.trackingReleased && <button type="button" className={buttonCls} disabled={busy !== null} onClick={() => taskAction(task.taskId, "retry")}>{spin(`${task.taskId}:retry`)}{t("researchT3.tasks.retry")}</button>}
              {!task.trackingReleased && <button type="button" className={`${buttonCls} ui-button-ghost`} disabled={busy !== null} onClick={() => taskAction(task.taskId, "release-tracking")}>{spin(`${task.taskId}:release-tracking`)}{t("researchT3.tasks.release")}</button>}
            </div>
          )}
          {task.operations.map((operation) => (
            <div key={operation.operationId} className="flex min-w-0 flex-col gap-1 rounded-md bg-muted/30 p-2" data-research-operation={operation.operationId}>
              <Fact label={t("researchT3.tasks.operation")} value={`${operation.operationId.slice(0, 11)}… · ${operation.status}`} />
              {operation.error && <Note>{operation.error}</Note>}
              {(operation.status === "unknown" || operation.status === "pending-send") && (
                <div className="flex flex-wrap gap-2 pt-1">
                  <button type="button" className={buttonCls} disabled={busy !== null} onClick={() => operationAction(task.taskId, operation.operationId, "reconcile")}>{spin(`${task.taskId}:${operation.operationId}:reconcile`)}{t("researchT3.tasks.operationReconcile")}</button>
                  {operation.retryable && !operation.trackingReleased && <button type="button" className={buttonCls} disabled={busy !== null} onClick={() => operationAction(task.taskId, operation.operationId, "retry")}>{spin(`${task.taskId}:${operation.operationId}:retry`)}{t("researchT3.tasks.operationRetry")}</button>}
                  {!operation.trackingReleased && <button type="button" className={`${buttonCls} ui-button-ghost`} disabled={busy !== null} onClick={() => operationAction(task.taskId, operation.operationId, "release-tracking")}>{spin(`${task.taskId}:${operation.operationId}:release-tracking`)}{t("researchT3.tasks.operationRelease")}</button>}
                </div>
              )}
              {operation.trackingReleased && <Note tone="warning">{t("researchT3.tasks.operationReleased")}</Note>}
            </div>
          ))}
          <Disclosure label={t("researchT3.manage.details")}>{() => <div className="flex min-w-0 flex-col gap-1" data-research-task-detail>
            <Fact data-research-fact="task-id" label={t("researchT3.manage.taskId")} value={<Id full kind="task" id={task.taskId} />} />
            <Fact data-research-fact="thread" label={t("researchT3.manage.thread")} value={task.threadId ? <Id full kind="thread" id={task.threadId} /> : t("researchT3.manage.threadUnknown")} />
            {task.t3Status && <Fact label={t("researchT3.manage.serverStatus")} value={task.t3Status} />}
            {task.effectiveRuntimeMode && <Fact label={t("researchT3.manage.access")} value={task.t3RuntimeMode ?? task.effectiveRuntimeMode} />}
            <FollowUp task={task} onChanged={onChanged} />
            <StopRun task={task} onChanged={onChanged} />
            {task.handoffId && <div className="flex min-w-0 flex-col gap-2">
              <div><button type="button" className={buttonCls} disabled={busy !== null} onClick={() => loadHandoff(task.taskId)}>{spin(`${task.taskId}:handoff`)}{t("researchT3.tasks.viewHandoff")}</button></div>
              {handoffs[task.taskId] && <div className="flex min-w-0 flex-col gap-2" data-research-handoff>
                <Note>{t("researchT3.manage.handoffNote")}</Note>
                {([[t("researchT3.tasks.handoffPackage"), handoffs[task.taskId]!.markdown], [t("researchT3.manage.handoffJson"), handoffs[task.taskId]!.json === undefined ? "" : JSON.stringify(handoffs[task.taskId]!.json, null, 2)]] as const).map(([label, text]) => text && (
                  <details key={label} className="min-w-0 rounded-md bg-muted/30 p-2">
                    <summary className="cursor-pointer text-[12px] text-ink-secondary">{label}</summary>
                    <pre tabIndex={0} dir="auto" className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words text-[12px] leading-relaxed text-ink">{text}</pre>
                  </details>
                ))}
              </div>}
            </div>}
            <RawOutput task={task} />
          </div>}</Disclosure>
        </article>
      ))}
      {error && <Notice tone="error">{error}</Notice>}
    </section>
  );
}
