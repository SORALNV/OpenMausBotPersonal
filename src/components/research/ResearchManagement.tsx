import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import {
  ACTIVE_JOB, keepBudget, keepExperiment, keepProvision, keepTask, policyOf, problem, selectionKey, short,
  type ComputeBudget, type Experiment, type ModelPolicy, type ModelSelection, type Provision, type TaskRow,
} from "./model";
import { CostPanel } from "./CostPanel";
import { ExperimentPanel } from "./ExperimentPanel";
import { TaskPanel } from "./TaskPanel";
import { buttonCls, Fact, Heading, Note, Notice } from "./parts";

export interface ResearchManagementProps {
  botId: string;
  binding: { projectId: string; runtimeMode: string; enabled: boolean; modelPolicy?: ModelPolicy };
  projectTitle: string | null;
  connected: boolean | null;
  fallbackModel: ModelSelection | null;
}

interface Data { tasks: TaskRow[]; experiments: Experiment[]; budget: ComputeBudget; provisions: Provision[]; operations: Record<string, string[]> }
const EMPTY: Data = { tasks: [], experiments: [], budget: { policy: null, resources: [] }, provisions: [], operations: {} };

const MODES: Record<string, LocaleKey> = {
  "approval-required": "researchT3.access.approvalRequired",
  "auto-accept-edits": "researchT3.access.autoAcceptEdits",
  auto: "researchT3.access.auto",
  "full-access": "researchT3.access.fullAccess",
};

export function ResearchManagement({ botId, binding, projectTitle, connected, fallbackModel }: ResearchManagementProps) {
  const [data, setData] = useState<Data | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Each source is read on its own, so one that fails leaves the others on screen.
  const load = useCallback(async () => {
    const failed: string[] = [];
    const read = async <T,>(path: string, keep: (answer: T) => Partial<Data>): Promise<Partial<Data>> => {
      try { return keep(await api<T>(path)); } catch (error) { failed.push(problem(error)); return {}; }
    };
    const query = `botId=${encodeURIComponent(botId)}`;
    const parts = await Promise.all([
      read<{ tasks: TaskRow[] }>(`/api/bots/${botId}/research-tasks`, (answer) => ({ tasks: (answer.tasks ?? []).map(keepTask) })),
      read<{ experiments: Experiment[] }>(`/api/research-compute/experiments?${query}`, (answer) => ({ experiments: (answer.experiments ?? []).filter((item) => item.botId === botId).map(keepExperiment) })),
      read<ComputeBudget>(`/api/bots/${botId}/research-compute-policy`, (answer) => ({ budget: keepBudget(answer) })),
      read<{ provisions: Provision[] }>(`/api/research-compute/provisions?${query}`, (answer) => ({ provisions: (answer.provisions ?? []).filter((item) => item.botId === botId).map(keepProvision) })),
      read<{ providers: Array<{ provider: string; operations: string[] }> }>("/api/research-compute/capabilities", (answer) => ({ operations: Object.fromEntries((answer.providers ?? []).map((item) => [item.provider, item.operations])) })),
    ]);
    if (!alive.current) return;
    setData((previous) => Object.assign({}, previous ?? EMPTY, ...parts) as Data);
    setErrors([...new Set(failed)]);
  }, [botId]);
  useEffect(() => { void load(); }, [load]);

  const here = <T extends { projectId: string }>(items: T[]) => items.filter((item) => item.projectId === binding.projectId);
  const tasks = data ? here(data.tasks) : [];
  const experiments = data ? here(data.experiments).sort((a, b) => b.createdAt - a.createdAt) : [];
  const provisions = data ? here(data.provisions) : [];
  const hidden = data ? [...data.tasks, ...data.experiments].filter((item) => item.projectId !== binding.projectId) : [];
  const hiddenActive = hidden.filter((item) => ACTIVE_JOB.has(item.status) || item.status === "waiting-input" || item.status === "accepted").length;

  const policy = policyOf(binding.modelPolicy);
  const model = policy.defaultSelection ?? policy.allowedSelections.find((item) => selectionKey(item) === policy.priority[0]) ?? fallbackModel;
  const waiting = tasks.filter((task) => task.status === "waiting-input").length;

  return (
    <div className="flex min-w-0 flex-col gap-4" data-research-management>
      <section className="flex min-w-0 flex-col gap-1 rounded-xl border border-hairline/40 bg-card p-4" data-research-summary>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <Heading>{t("researchT3.manage.title")}</Heading>
          <button type="button" className={buttonCls} onClick={() => void load()}>{t("researchT3.capabilities.refresh")}</button>
        </div>
        <Fact data-research-fact="summary-project" label={t("researchT3.binding.project")} value={projectTitle ? `${projectTitle} · ${short(binding.projectId)}` : short(binding.projectId)} />
        <Fact data-research-fact="summary-connection" label={t("researchT3.connection.state")} value={t(connected === null ? "researchT3.connection.unknown" : connected ? "researchT3.connection.connected" : "researchT3.manage.disconnected")} />
        <Fact data-research-fact="summary-access" label={t("researchT3.manage.access")} value={MODES[binding.runtimeMode] ? t(MODES[binding.runtimeMode]!) : binding.runtimeMode} />
        <Fact data-research-fact="summary-model" label={t("researchT3.manage.nextModel")} value={model ? `${model.instanceId} · ${model.model}` : t("researchT3.manage.serverChooses")} />
        {!binding.enabled && <Note tone="warning">{t("researchT3.manage.bindingOff")}</Note>}
        {waiting > 0 && <Note tone="warning">{t("researchT3.manage.waitingCount", { count: waiting })}</Note>}
        {hidden.length > 0 && <Note tone={hiddenActive ? "warning" : undefined}>{t("researchT3.manage.otherProjects", { count: hidden.length, active: hiddenActive })}</Note>}
        {errors.map((error) => <Notice key={error} tone="error">{error}</Notice>)}
      </section>
      {data === null ? <p className="text-[13px] text-ink-secondary">{t("researchT3.loading")}</p> : <>
        <TaskPanel tasks={tasks} policy={policy} onChanged={load} />
        <ExperimentPanel experiments={experiments} operations={data.operations} onChanged={load} />
        <CostPanel budget={data.budget} experiments={experiments} provisions={provisions} operations={data.operations} onChanged={load} />
      </>}
    </div>
  );
}
