import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ACTIVE_JOB, anomalies, usd, when, type Experiment } from "./model";
import { ComputeActions, type ComputeAction } from "./ComputeActions";
import { MetricsPanel } from "./MetricsPanel";
import { Disclosure, Fact, Heading, Id, Note } from "./parts";

export const PROVIDERS: Record<string, LocaleKey> = {
  ssh: "researchT3.manage.provider.ssh",
  "vast-ai": "researchT3.manage.provider.vast",
  runpod: "researchT3.manage.provider.runpod",
  colab: "researchT3.manage.provider.colab",
};
const STATES: Record<string, LocaleKey> = {
  reserved: "researchT3.manage.state.waiting",
  submitting: "researchT3.manage.state.waiting",
  running: "researchT3.manage.state.running",
  completed: "researchT3.manage.state.completed",
  failed: "researchT3.manage.state.failed",
  cancelled: "researchT3.manage.state.cancelled",
  stalled: "researchT3.manage.state.stalled",
  unknown: "researchT3.manage.state.unknown",
};
export const BASIS: Record<string, LocaleKey> = {
  "launch-response": "researchT3.manage.basis.launch",
  "thread-read": "researchT3.manage.basis.thread",
  "project-thread-list": "researchT3.manage.basis.list",
  "send-response": "researchT3.manage.basis.send",
  "submit-response": "researchT3.manage.basis.submit",
  "provider-status": "researchT3.manage.basis.status",
  "transport-error": "researchT3.manage.basis.error",
};
export const BILLING: Record<string, LocaleKey> = {
  "not-checked": "researchT3.manage.billing.notChecked",
  "resource-absent": "researchT3.manage.billing.absent",
  unknown: "researchT3.manage.billing.unknown",
};
const FLAGS: Record<string, LocaleKey> = {
  marker: "researchT3.manage.flag.marker",
  stalled: "researchT3.manage.flag.stalled",
  connection: "researchT3.manage.flag.connection",
};

/** The plain phrase for how a state was last read; the recorded code stays in the tooltip. */
export const Evidence = ({ code }: { code: string | undefined }) =>
  <span title={code}>{BASIS[code ?? ""] ? t(BASIS[code!]!) : t("researchT3.manage.unknown")}</span>;

/** Only what the provider's adapter declares is offered. */
export function experimentActions(item: Experiment, operations: string[]): ComputeAction[] {
  const actions: ComputeAction[] = [];
  if (ACTIVE_JOB.has(item.status) && operations.includes("cancel_job")) actions.push("cancel");
  if (operations.includes("terminate_instance") && item.instanceTermination !== "confirmed") actions.push("terminate");
  if (operations.includes("verify_billing_stopped")) actions.push("verify");
  if (item.trackingReleasedAt === undefined) actions.push("untrack");
  return actions;
}

export function ExperimentPanel({ experiments, operations, onChanged }: { experiments: Experiment[]; operations: Record<string, string[]>; onChanged: () => Promise<void> }) {
  const time = (at: number | undefined) => at === undefined ? t("researchT3.manage.notRecorded") : when(at);
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4" data-research-experiments>
      <Heading>{t("researchT3.manage.experiments")}</Heading>
      {experiments.length === 0 ? <p className="text-[13px] text-ink-secondary">{t("researchT3.manage.noExperiments")}</p> : experiments.map((item) => {
        const provider = PROVIDERS[item.provider] ? t(PROVIDERS[item.provider]!) : item.provider;
        const flags = anomalies(item);
        const supported = operations[item.provider] ?? [];
        return (
          <article key={item.id} className="flex min-w-0 flex-col gap-1 border-t border-hairline/40 pt-2" data-research-experiment={item.id}>
            <p className="break-words text-[13px] font-medium text-ink" title={item.title} dir="auto">{item.title}</p>
            <Fact data-research-fact="experiment-state" label={t("researchT3.manage.state")} value={t(STATES[item.status] ?? "researchT3.manage.state.unknown")} />
            <Fact label={t("researchT3.manage.providerLabel")} value={provider} />
            <Fact data-research-fact="checked" label={t("researchT3.manage.checked")} value={item.lastSyncAt === undefined ? t("researchT3.manage.neverChecked")
              : <>{when(item.lastSyncAt)} · <Evidence code={item.syncEvidence} /></>} />
            {flags.map((flag) => <p key={flag} className="text-[12px] text-warning" data-research-flag={flag}>{t(FLAGS[flag]!)}</p>)}
            {item.error && <Note>{item.error}</Note>}
            {item.trackingReleasedAt !== undefined && <Note tone="warning">{t("researchT3.manage.untracked")}</Note>}
            <Disclosure label={t("researchT3.manage.details")}>{() => <>
              <Fact label={t("researchT3.manage.jobId")} value={<span title={item.remoteJobId}>{item.remoteJobId}</span>} />
              <Fact label={t("researchT3.manage.experimentId")} value={<Id full kind="experiment" id={item.id} />} />
              <Fact data-research-fact="started" label={t("researchT3.manage.started")} value={time(item.startedAt)} />
              <Fact data-research-fact="ended" label={t("researchT3.manage.ended")} value={time(item.finishedAt)} />
              <Fact data-research-fact="job-estimate" label={t("researchT3.manage.estimated")} value={item.estimatedCostUsd === null ? t("researchT3.manage.notRecorded") : usd(item.estimatedCostUsd)} />
              <Fact data-research-fact="job-measured" label={t("researchT3.manage.measured")} value={item.actualCostUsd === null ? t("researchT3.manage.notRecorded") : usd(item.actualCostUsd)} />
              {item.costNote && <Note>{item.costNote}</Note>}
              {supported.includes("verify_billing_stopped")
                ? <Fact data-research-fact="billing" label={t("researchT3.manage.billingLabel")} value={t(BILLING[item.billingStop] ?? "researchT3.manage.billing.unknown")} />
                : <Note>{t("researchT3.manage.noBillingApi")}</Note>}
              <MetricsPanel experiment={item} />
            </>}</Disclosure>
            <ComputeActions target="experiments" id={item.id} name={item.title} actions={experimentActions(item, supported)} onChanged={onChanged} />
          </article>
        );
      })}
    </section>
  );
}
