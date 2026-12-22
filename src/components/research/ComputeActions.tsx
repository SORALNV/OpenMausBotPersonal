import { useState } from "react";
import { Loader2 } from "lucide-react";

import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ConfirmDialog } from "../ConfirmDialog";
import { buttonCls, dangerCls, Notice } from "./parts";

export type ComputeAction = "cancel" | "terminate" | "verify" | "untrack";

const COPY: Record<ComputeAction, { label: LocaleKey; title: LocaleKey; body: LocaleKey; done: LocaleKey; tone: "danger" | "neutral" }> = {
  cancel: { label: "researchT3.manage.cancelJob", title: "researchT3.manage.cancelTitle", body: "researchT3.manage.cancelBody", done: "researchT3.manage.cancelDone", tone: "danger" },
  terminate: { label: "researchT3.manage.terminate", title: "researchT3.manage.terminateTitle", body: "researchT3.manage.terminateBody", done: "researchT3.manage.terminateDone", tone: "danger" },
  verify: { label: "researchT3.manage.verify", title: "researchT3.manage.verifyTitle", body: "researchT3.manage.verifyBody", done: "researchT3.manage.verifyDone", tone: "neutral" },
  untrack: { label: "researchT3.manage.untrack", title: "researchT3.manage.untrackTitle", body: "researchT3.manage.untrackBody", done: "researchT3.manage.untrackDone", tone: "neutral" },
};
/** The owner route segment of each action, for a job or for a registered instance. */
const EXPERIMENT_PATH: Record<ComputeAction, string> = { cancel: "cancel", terminate: "terminate-instance", verify: "verify-billing-stopped", untrack: "untrack" };
const RESOURCE_PATH: Partial<Record<ComputeAction, string>> = { terminate: "terminate", verify: "verify-billing-stopped" };

export function ComputeActions({ target, id, name, actions, onChanged }: {
  target: "experiments" | "resources"; id: string; name: string; actions: ComputeAction[]; onChanged: () => Promise<void>;
}) {
  const [asked, setAsked] = useState<ComputeAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ error?: string; status?: string }>({});
  if (actions.length === 0) return null;

  const run = async (action: ComputeAction) => {
    setBusy(true); setNote({});
    try {
      const segment = target === "experiments" ? EXPERIMENT_PATH[action] : RESOURCE_PATH[action];
      const answer = await api<{ verification?: { state: string } }>(`/api/research-compute/${target}/${id}/${segment}`, {
        method: "POST", body: JSON.stringify(action === "terminate" ? { confirm: true } : {}), timeoutMs: 60_000,
      });
      setNote({ status: action === "verify" && answer.verification?.state !== "resource-absent" ? t("researchT3.manage.verifyUnknown") : t(COPY[action].done) });
      await onChanged();
    } catch (error) {
      setNote({ error: error instanceof Error && error.message ? error.message : t("researchT3.error.generic") });
    } finally { setBusy(false); setAsked(null); }
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap gap-2 pt-1">
        {actions.map((action) => (
          <button key={action} type="button" data-research-action={action} disabled={busy}
            className={`${buttonCls}${action === "untrack" ? " ui-button-ghost ms-auto" : ""}${action === "terminate" ? ` ${dangerCls}` : ""}`}
            onClick={() => setAsked(action)}>
            {busy && asked === action && <Loader2 size={13} className="animate-spin" />}{t(COPY[action].label)}
          </button>
        ))}
      </div>
      {note.error && <Notice tone="error">{note.error}</Notice>}
      {note.status && <Notice tone="status">{note.status}</Notice>}
      <ConfirmDialog open={asked !== null} pending={busy} tone={asked ? COPY[asked].tone : "neutral"}
        title={asked ? t(COPY[asked].title) : ""} body={asked ? t(COPY[asked].body, { name }) : ""} confirmLabel={asked ? t(COPY[asked].label) : ""}
        onCancel={() => setAsked(null)} onConfirm={() => { if (asked) void run(asked); }} />
    </div>
  );
}
