import { t } from "@/lib/i18n";
import { costSummary, usd, type ComputeBudget, type Experiment, type Provision } from "./model";
import { ComputeActions, type ComputeAction } from "./ComputeActions";
import { BILLING, PROVIDERS } from "./ExperimentPanel";
import { Fact, Heading, Note } from "./parts";

export function CostPanel({ budget, experiments, provisions, operations, onChanged }: {
  budget: ComputeBudget; experiments: Experiment[]; provisions: Provision[]; operations: Record<string, string[]>; onChanged: () => Promise<void>;
}) {
  const policy = budget.policy;
  const cost = costSummary(experiments, provisions, policy?.periodDays, Date.now());
  const missing = t("researchT3.manage.notRecorded");
  const instances = budget.resources.filter((resource) => resource.billingStop !== "not-applicable" && !experiments.some((item) => item.resourceId === resource.id));
  const cloud = budget.resources.some((resource) => resource.provider === "vast-ai" || resource.provider === "runpod") || experiments.some((item) => item.provider === "vast-ai" || item.provider === "runpod");
  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-xl border border-hairline/40 bg-card p-4" data-research-cost>
      <Heading>{t("researchT3.manage.cost")}</Heading>
      <Fact data-research-fact="limit" label={t("researchT3.manage.limit")} value={!policy || policy.periodBudgetUsd === null ? t("researchT3.manage.noLimit") : t("researchT3.manage.limitValue", { amount: usd(policy.periodBudgetUsd), days: policy.periodDays })} />
      <Fact data-research-fact="estimated" label={t("researchT3.manage.estimated")} value={cost.estimated === null ? missing : t("researchT3.manage.estimatedValue", { amount: usd(cost.estimated), count: cost.estimatedJobs, total: cost.jobs })} />
      <Fact data-research-fact="measured" label={t("researchT3.manage.measured")} value={cost.measured === null ? missing : t("researchT3.manage.measuredValue", { amount: usd(cost.measured), count: cost.measuredJobs, total: cost.jobs })} />
      <Fact data-research-fact="unknown-cost" label={t("researchT3.manage.unknownCost")} value={t("researchT3.manage.unknownCostValue", { none: cost.unestimatedJobs, estimated: cost.unsettledJobs - cost.unestimatedJobs })} />
      {cost.reserved !== null && <Fact data-research-fact="reserved" label={t("researchT3.manage.reserved")} value={usd(cost.reserved)} />}
      <Note>{t("researchT3.manage.lag")}</Note>
      {cloud && <Note>{t("researchT3.manage.extraCharges")}</Note>}
      {instances.map((resource) => (
        <div key={resource.id} className="flex min-w-0 flex-col gap-1 border-t border-hairline/40 pt-2" data-research-instance={resource.id}>
          <p className="truncate text-[13px] font-medium text-ink" title={resource.name}>{resource.name}</p>
          <Fact label={t("researchT3.manage.providerLabel")} value={PROVIDERS[resource.provider] ? t(PROVIDERS[resource.provider]!) : resource.provider} />
          <Fact label={t("researchT3.manage.instance")} value={resource.instanceState} />
          <Fact label={t("researchT3.manage.billingLabel")} value={t(BILLING[resource.billingStop] ?? "researchT3.manage.billing.unknown")} />
          <ComputeActions target="resources" id={resource.id} name={resource.name} onChanged={onChanged}
            actions={(["terminate", "verify"] as ComputeAction[]).filter((action) => (operations[resource.provider] ?? []).includes(action === "terminate" ? "terminate_instance" : "verify_billing_stopped") && (action !== "terminate" || resource.instanceState !== "terminated"))} />
        </div>
      ))}
    </section>
  );
}
