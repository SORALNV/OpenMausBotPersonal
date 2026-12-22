import { useId, useState } from "react";
import { Loader2 } from "lucide-react";

import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ConfirmDialog } from "../ConfirmDialog";
import { inputCls } from "../bot-settings/field";
import type { TaskRow } from "./model";
import { buttonCls, dangerCls, Heading, Note, Notice } from "./parts";

const failure = (error: unknown) => error instanceof Error && error.message ? error.message : t("researchT3.error.generic");
const post = <T,>(taskId: string, action: "message" | "stop", body: Record<string, unknown>) =>
  api<T>(`/api/research-t3/tasks/${taskId}/${action}`, { method: "POST", body: JSON.stringify(body), timeoutMs: 60_000 });

function refusal(task: TaskRow): LocaleKey | null {
  if (task.status === "unknown") return "researchT3.manage.followUp.unknown";
  if (!task.hasThread || task.status === "pending-launch") return "researchT3.manage.followUp.noThread";
  if (task.trackingReleased) return "researchT3.manage.followUp.released";
  if (task.status === "waiting-input") return "researchT3.manage.followUp.waiting";
  return null;
}

/** A 200 answer can still report a delivery that did not happen or is not confirmed. */
interface Sent { operationId?: string; status?: string; outcomeUnknown?: boolean; deduplicated?: boolean }

export function FollowUp({ task, onChanged }: { task: TaskRow; onChanged: () => Promise<void> }) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ error?: string; status?: string; warning?: string }>({});
  const id = useId();
  const refused = refusal(task);
  if (refused) return <div data-research-follow-up><Note>{t(refused)}</Note></div>;

  const send = async () => {
    setBusy(true); setNote({});
    try {
      const answer = await post<Sent>(task.taskId, "message", { message: draft.trim() });
      if (answer.outcomeUnknown || (answer.operationId && answer.status !== "accepted")) setNote({ warning: t("researchT3.manage.followUp.uncertain") });
      else if (answer.deduplicated) setNote({ warning: t("researchT3.manage.followUp.repeat") });
      else { setDraft(""); setNote({ status: t("researchT3.manage.followUp.sent") }); }
      await onChanged();
    } catch (error) { setNote({ error: failure(error) }); }
    finally { setBusy(false); }
  };

  return (
    <form className="flex min-w-0 flex-col gap-2" data-research-follow-up onSubmit={(event) => { event.preventDefault(); if (!busy && draft.trim()) void send(); }}>
      <label htmlFor={id} className="text-[12px] text-ink-secondary">{t("researchT3.manage.followUp.label")}</label>
      <textarea id={id} dir="auto" className={`${inputCls} min-h-20 w-full min-w-0 resize-y`} maxLength={4000} value={draft} disabled={busy} aria-describedby={draft.trim() ? undefined : `${id}-empty`} onChange={(event) => setDraft(event.target.value)} />
      <div><button type="submit" className={`${buttonCls} disabled:opacity-70`} aria-describedby={draft.trim() ? undefined : `${id}-empty`} disabled={busy || !draft.trim()}>{busy && <Loader2 size={13} className="animate-spin" />}{t("researchT3.manage.followUp.send")}</button></div>
      {!draft.trim() && <p id={`${id}-empty`} className="text-[12px] text-ink-secondary">{t("researchT3.manage.followUp.empty")}</p>}
      {note.error && <Notice tone="error">{note.error}</Notice>}
      {note.warning && <Note tone="warning">{note.warning}</Note>}
      {note.status && <Notice tone="status">{note.status}</Notice>}
    </form>
  );
}

export function StopRun({ task, onChanged }: { task: TaskRow; onChanged: () => Promise<void> }) {
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ error?: string; status?: string }>({});
  const stoppable = task.hasThread && !task.trackingReleased && ["accepted", "running", "waiting-input"].includes(task.status);
  if (!stoppable && !note.status && !note.error) return null;

  const stop = async () => {
    setBusy(true); setNote({});
    try {
      await post(task.taskId, "stop", {});
      setNote({ status: t("researchT3.manage.stop.done") });
      await onChanged();
    } catch (error) { setNote({ error: failure(error) }); }
    finally { setBusy(false); setAsked(false); }
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      {stoppable && <div><button type="button" className={`${buttonCls} ${dangerCls}`} data-research-stop disabled={busy} onClick={() => setAsked(true)}>{t("researchT3.manage.stop.button")}</button></div>}
      {note.error && <Notice tone="error">{note.error}</Notice>}
      {note.status && <Notice tone="status">{note.status}</Notice>}
      <ConfirmDialog open={asked} pending={busy} title={t("researchT3.manage.stop.title")} body={t("researchT3.manage.stop.body", { name: task.title })}
        confirmLabel={t("researchT3.manage.stop.button")} onCancel={() => setAsked(false)} onConfirm={() => void stop()} />
    </div>
  );
}

/** The owner read route returns `from` (the T3 speaker) and no item type. */
interface RawItem { position: number; from: string; text: string; truncated?: boolean }
interface Page { items: RawItem[]; nextPosition: number | null; hasMore: boolean }

export function RawOutput({ task }: { task: TaskRow }) {
  const [page, setPage] = useState<Page | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!task.hasThread) return null;

  const load = async (after: number | null) => {
    setBusy(true); setError(null);
    try {
      const answer = await api<Page>(`/api/research-t3/tasks/${task.taskId}/read${after === null ? "" : `?after=${after}`}`, { timeoutMs: 60_000 });
      const items = (answer.items ?? []).map(({ position, from, text, truncated }) => ({ position, from, text, truncated }));
      setPage((current) => ({ items: after === null ? items : [...current?.items ?? [], ...items], nextPosition: answer.nextPosition ?? null, hasMore: answer.hasMore === true }));
    } catch (cause) { setError(failure(cause)); }
    finally { setBusy(false); }
  };
  const next = page?.hasMore ? page.nextPosition : null;

  return (
    <section className="flex min-w-0 flex-col gap-2 border-t border-hairline/40 pt-2" data-research-raw>
      <Heading>{t("researchT3.manage.raw.title")}</Heading>
      <Note>{t("researchT3.manage.raw.note")}</Note>
      {page && (page.items.length === 0 ? <Note>{t("researchT3.manage.raw.empty")}</Note> : <div className="flex min-w-0 flex-col gap-2">
        {page.items.map((item, index) => (
          <div key={index} className="min-w-0" data-research-raw-item={item.position}>
            <p className="break-words text-[12px] text-ink-tertiary">{item.position} · {item.from}{item.truncated && <span className="text-warning" data-research-truncated> · {t("researchT3.manage.raw.truncated")}</span>}</p>
            <pre dir="auto" className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-ink">{item.text}</pre>
          </div>
        ))}
      </div>)}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonCls} disabled={busy} onClick={() => void load(null)}>{busy && <Loader2 size={13} className="animate-spin" />}{t(page ? "researchT3.manage.raw.reload" : "researchT3.manage.raw.load")}</button>
        {next !== null && <button type="button" className={buttonCls} disabled={busy} onClick={() => void load(next)}>{t("researchT3.manage.raw.more")}</button>}
      </div>
      {error && <Notice tone="error">{error}</Notice>}
    </section>
  );
}
