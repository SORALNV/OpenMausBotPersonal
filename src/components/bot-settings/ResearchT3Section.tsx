import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Loader2 } from "lucide-react";

import { api, ApiError, type Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { t, intlLocale } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { Select } from "../Select";
import { inputCls } from "./field";

const OAUTH_ACCESS_LEVELS = [
  ["read-only", "researchT3.access.readOnly"],
  ["approval-required", "researchT3.access.approvalRequired"],
  ["auto-accept-edits", "researchT3.access.autoAcceptEdits"],
  ["auto", "researchT3.access.auto"],
  ["full-access", "researchT3.access.fullAccess"],
] as const satisfies ReadonlyArray<readonly [string, LocaleKey]>;
type OAuthAccessLevel = (typeof OAUTH_ACCESS_LEVELS)[number][0];
const RUNTIME_MODES = OAUTH_ACCESS_LEVELS.filter(([id]) => id !== "read-only");
type RuntimeMode = (typeof RUNTIME_MODES)[number][0];

interface Connection {
  baseUrl: string;
  oauthAccess: OAuthAccessLevel;
  environmentId: string | null;
  serverVersion: string | null;
  modelSelection: { instanceId: string; model: string } | null;
  connected: boolean;
  grantedOAuthAccess: string | null;
  credentialExpiresAt: number | null;
  expiringSoon: boolean;
  needsReconnect: boolean;
}
interface Snapshot {
  available: boolean;
  unavailableReason?: string;
  defaults: { baseUrl: string; oauthAccess: OAuthAccessLevel };
  connection: Connection | null;
  tasks: { unknown: number; pendingLaunch: number };
}
interface Binding { projectId: string; workspacePath: string; runtimeMode: RuntimeMode; enabled: boolean; disabledReason?: string; revision: number }
interface Project { id: string; title: string; archived: boolean; boundBotId: string | null }
interface Draft { baseUrl: string; oauthAccess: OAuthAccessLevel; instanceId: string; model: string }
interface OwnerTaskOperation { operationId: string; status: string; retryable: boolean; trackingReleased: boolean; error?: string }
interface OwnerTask { taskId: string; title: string; projectId: string; status: string; t3Status?: string; connectionState?: string; lastSyncAt?: string; hasThread: boolean; retryable: boolean; trackingReleased: boolean; error?: string; operations?: OwnerTaskOperation[] }
/** What the owner is asked to confirm before connect or disconnect goes ahead; each flag is sent back as the server names it. */
interface Confirm { action: "connect" | "disconnect"; environment: boolean }

const ERROR_KEYS: Record<string, LocaleKey> = {
  owner_required: "researchT3.error.ownerRequired",
  not_connected: "researchT3.error.notConnected",
  credentials_expired: "researchT3.error.expired",
  unauthorized: "researchT3.error.expired",
  project_gone: "researchT3.error.projectGone",
  project_taken: "researchT3.error.projectTaken",
  unsupported: "researchT3.error.unsupported",
  conflict: "researchT3.error.conflict",
  workspace_invalid: "researchT3.error.workspaceInvalid",
  invalid_base_url: "researchT3.error.invalidBaseUrl",
  store_unavailable: "researchT3.error.storeUnavailable",
  launch_outstanding: "researchT3.error.launchOutstanding",
  capability_denied: "researchT3.error.capabilityDenied",
  environment_mismatch: "researchT3.error.environmentMismatch",
  unreachable: "researchT3.error.connectionFailed",
  timeout: "researchT3.error.connectionFailed",
  setup_failed: "researchT3.error.connectionFailed",
  t3_error: "researchT3.error.connectionFailed",
  too_large: "researchT3.error.connectionFailed",
};
/** The server's own sentence says why a connection failed; it is already free of secrets. */
const WITH_DETAIL = new Set(["unreachable", "timeout", "setup_failed", "t3_error", "too_large"]);
const DISABLED_REASONS: Record<string, LocaleKey> = {
  unbound: "researchT3.binding.reason.unbound",
  "bot-deleted": "researchT3.binding.reason.botDeleted",
  "project-gone": "researchT3.binding.reason.projectGone",
  "environment-changed": "researchT3.binding.reason.environmentChanged",
};

const codeOf = (error: unknown): string => {
  if (!(error instanceof ApiError)) return "";
  const code = error.body?.code;
  if (typeof code === "string") return code;
  return error.status === 403 ? "owner_required" : error.status === 404 ? "not_found" : "";
};

function problem(error: unknown): string {
  const code = codeOf(error);
  if (code === "not_found") return t("researchT3.error.notOffered");
  const key = ERROR_KEYS[code];
  if (key) return WITH_DETAIL.has(code) && error instanceof Error && error.message ? `${t(key)} ${error.message}` : t(key);
  return error instanceof Error && error.message ? error.message : t("researchT3.error.generic");
}

const accessLabel = (level: string) => {
  const entry = OAUTH_ACCESS_LEVELS.find(([id]) => id === level);
  return entry ? t(entry[1]) : level;
};
const short = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id);
const expiry = (at: number) => new Date(at).toLocaleDateString(intlLocale(), { dateStyle: "medium" });
const post = (path: string, body: Record<string, unknown>, timeoutMs = 30_000) =>
  api<Snapshot>(path, { method: "POST", body: JSON.stringify(body), timeoutMs });

const buttonCls = "ui-button ui-button-sm";
const primaryCls = "ui-button ui-button-sm ui-button-primary";

/** Whether this window may manage Research T3: the Personal build, signed in as the owner or an admin. */
export function useShowsResearchT3(): boolean {
  const owner = useOwnerOrAdmin();
  return import.meta.env.VITE_OMB_PERSONAL === "1" && owner === true;
}

export function ResearchT3Section({ bot }: { bot: Pick<Bot, "id"> }) {
  const shown = useShowsResearchT3();
  return shown ? <ResearchT3 key={bot.id} botId={bot.id} /> : null;
}

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="text-[13px] font-medium text-ink">{children}</h3>;
}

function Fact({ label, value, ...rest }: { label: string; value: ReactNode; "data-research-fact"?: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 text-[13px]" {...rest}>
      <span className="shrink-0 text-ink-secondary">{label}</span>
      <span className="min-w-0 truncate text-right text-ink">{value}</span>
    </div>
  );
}

function Notice({ tone, children }: { tone: "error" | "status"; children: ReactNode }) {
  return tone === "error"
    ? <p role="alert" className="text-[12px] leading-relaxed text-danger">{children}</p>
    : <p role="status" className="flex items-center gap-1 text-[12px] text-success"><Check size={13} />{children}</p>;
}

function ResearchT3({ botId }: { botId: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [binding, setBinding] = useState<Binding | null | undefined>(undefined);
  const [runtimeModeDraft, setRuntimeModeDraft] = useState<RuntimeMode | null>(null);
  const [ownerTasks, setOwnerTasks] = useState<OwnerTask[]>([]);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [taskBusy, setTaskBusy] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [connection, setConnection] = useState<{ error?: string; status?: string }>({});
  const [bindingNote, setBindingNote] = useState<{ error?: string; status?: string }>({});
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const next = await api<Snapshot>("/api/research-t3");
      if (!alive.current) return;
      setSnapshot(next);
      if (!next.available) return;
      const bound = await api<{ binding: Binding | null }>(`/api/bots/${botId}/research-binding`);
      const taskState = await api<{ tasks: OwnerTask[] }>(`/api/bots/${botId}/research-tasks`);
      if (alive.current) { setBinding(bound.binding ?? null); setRuntimeModeDraft(null); setOwnerTasks(taskState.tasks); }
    } catch (error) {
      if (alive.current) setLoadError(problem(error));
    }
  }, [botId]);
  useEffect(() => { void load(); }, [load]);

  const connected = snapshot?.connection?.connected === true;
  const loadProjects = useCallback(async () => {
    setProjectsError(null);
    try {
      const answer = await api<{ projects: Project[] }>("/api/research-t3/projects");
      if (alive.current) setProjects(Array.isArray(answer.projects) ? answer.projects : []);
    } catch (error) {
      if (alive.current) { setProjects(null); setProjectsError(problem(error)); }
    }
  }, []);
  useEffect(() => {
    if (connected) void loadProjects();
    else setProjects(null);
  }, [connected, snapshot?.connection?.environmentId, loadProjects]);

  const stored: Draft = {
    baseUrl: snapshot?.connection?.baseUrl ?? snapshot?.defaults.baseUrl ?? "",
    oauthAccess: snapshot?.connection?.oauthAccess ?? snapshot?.defaults.oauthAccess ?? "approval-required",
    instanceId: snapshot?.connection?.modelSelection?.instanceId ?? "",
    model: snapshot?.connection?.modelSelection?.model ?? "",
  };
  const form = draft ?? stored;
  const edit = (patch: Partial<Draft>) => { setDraft({ ...form, ...patch }); setConnection({}); };
  const dirty = draft !== null && (Object.keys(draft) as Array<keyof Draft>).some((key) => draft[key] !== stored[key]);
  const modelHalf = (form.instanceId.trim() === "") !== (form.model.trim() === "");

  const guarded = async (name: string, scope: "connection" | "binding", work: () => Promise<string | undefined>, onError?: (error: unknown) => boolean) => {
    const note = scope === "connection" ? setConnection : setBindingNote;
    setBusy(name);
    note({});
    try {
      const status = await work();
      if (alive.current) note(status ? { status } : {});
    } catch (error) {
      if (alive.current && !onError?.(error)) note({ error: problem(error) });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const saveSettings = () => guarded("settings", "connection", async () => {
    const next = await api<Snapshot>("/api/research-t3", {
      method: "PUT",
      body: JSON.stringify({
        baseUrl: form.baseUrl.trim(),
        oauthAccess: form.oauthAccess,
        modelSelection: form.instanceId.trim() ? { instanceId: form.instanceId.trim(), model: form.model.trim() } : null,
      }),
    });
    if (alive.current) { setSnapshot(next); setDraft(null); }
    return t("researchT3.settings.saved");
  });

  const flagsOf = (current: Confirm | null) => current?.environment ? { confirmEnvironmentChange: true } : {};
  const run = (action: "connect" | "disconnect", current: Confirm | null = null) => guarded(action, "connection", async () => {
    const next = await post(`/api/research-t3/${action}`, flagsOf(current), action === "connect" ? 90_000 : 30_000);
    if (alive.current) { setSnapshot(next); setConfirm(null); }
    return t(action === "connect" ? "researchT3.connection.connectedNow" : "researchT3.connection.disconnected");
  }, (error) => {
    const code = codeOf(error);
    if (code !== "environment_mismatch") { setConfirm(null); return false; }
    setConfirm({ ...(current ?? { action, environment: false }), action, environment: true });
    return true;
  });

  const recheck = () => guarded("check", "connection", async () => {
    const result = await api<{ environmentId: string; serverVersion?: string }>("/api/research-t3/check", { method: "POST", body: "{}", timeoutMs: 30_000 });
    return result.serverVersion
      ? t("researchT3.connection.checked", { environment: short(result.environmentId), version: result.serverVersion })
      : t("researchT3.connection.checkedNoVersion", { environment: short(result.environmentId) });
  });

  const selected = picked !== undefined ? picked : binding?.enabled ? binding.projectId : null;
  const runtimeMode: RuntimeMode = runtimeModeDraft ?? binding?.runtimeMode ?? "approval-required";
  const reload = async () => {
    await load();
    if (alive.current) { setPicked(undefined); void loadProjects(); }
  };
  const saveBinding = () => guarded("bind", "binding", async () => {
    const answer = await api<{ binding: Binding }>(`/api/bots/${botId}/research-binding`, {
      method: "PUT",
      body: JSON.stringify({ projectId: selected, expectedRevision: binding?.revision ?? 0, runtimeMode }),
    });
    if (alive.current) { setBinding(answer.binding); setRuntimeModeDraft(null); setPicked(undefined); void loadProjects(); }
    return t("researchT3.binding.saved");
  }, (error) => {
    const code = codeOf(error);
    if (code === "project_taken" || code === "project_gone") void loadProjects();
    if (code === "conflict") void reload();
    setBindingNote({ error: problem(error) });
    return true;
  });
  const unbind = () => guarded("unbind", "binding", async () => {
    const answer = await api<{ binding: Binding }>(`/api/bots/${botId}/research-binding`, { method: "DELETE" });
    if (alive.current) { setBinding(answer.binding); setPicked(undefined); void loadProjects(); }
    return t("researchT3.binding.unbound");
  });

  const taskAction = async (taskId: string, action: "reconcile" | "retry" | "release-tracking") => {
    const key = `${taskId}:${action}`;
    if (action === "retry" && !window.confirm(t("researchT3.tasks.confirmRetry"))) return;
    if (action === "release-tracking" && !window.confirm(t("researchT3.tasks.confirmRelease"))) return;
    setTaskBusy(key);
    setTaskError(null);
    try {
      await api(`/api/research-t3/tasks/${taskId}/${action}`, { method: "POST", body: "{}", timeoutMs: 30_000 });
      const next = await api<{ tasks: OwnerTask[] }>(`/api/bots/${botId}/research-tasks`);
      if (alive.current) setOwnerTasks(next.tasks);
    } catch (error) {
      if (alive.current) setTaskError(problem(error));
    } finally {
      if (alive.current) setTaskBusy(null);
    }
  };

  const operationAction = async (taskId: string, operationId: string, action: "reconcile" | "retry" | "release-tracking") => {
    const key = `${taskId}:${operationId}:${action}`;
    if (action === "retry" && !window.confirm(t("researchT3.tasks.confirmOperationRetry"))) return;
    if (action === "release-tracking" && !window.confirm(t("researchT3.tasks.confirmOperationRelease"))) return;
    setTaskBusy(key);
    setTaskError(null);
    try {
      await api(`/api/research-t3/tasks/${taskId}/operations/${operationId}/${action}`, { method: "POST", body: "{}", timeoutMs: 30_000 });
      const next = await api<{ tasks: OwnerTask[] }>(`/api/bots/${botId}/research-tasks`);
      if (alive.current) setOwnerTasks(next.tasks);
    } catch (error) {
      if (alive.current) setTaskError(problem(error));
    } finally {
      if (alive.current) setTaskBusy(null);
    }
  };

  if (loadError && !snapshot) {
    return (
      <div className="flex flex-col gap-2 rounded-xl border border-hairline/40 bg-card p-4" data-research-t3>
        <Notice tone="error">{loadError}</Notice>
        <div><button type="button" className={buttonCls} onClick={() => void load()}>{t("researchT3.retry")}</button></div>
      </div>
    );
  }
  if (!snapshot) return <div className="rounded-xl border border-hairline/40 bg-card p-4 text-[13px] text-ink-secondary" data-research-t3>{t("researchT3.loading")}</div>;
  if (!snapshot.available) {
    return (
      <div className="rounded-xl border border-hairline/40 bg-card p-4" data-research-t3>
        <Notice tone="error">{snapshot.unavailableReason ? t("researchT3.unavailable", { reason: snapshot.unavailableReason }) : t("researchT3.unavailableNoReason")}</Notice>
      </div>
    );
  }

  const link = snapshot.connection;
  const idle = busy === null;
  const current = binding ?? null;
  const currentTitle = current ? projects?.find((project) => project.id === current.projectId)?.title ?? short(current.projectId) : null;
  const canBind = connected && selected !== null && (current === null || !current.enabled || current.projectId !== selected || current.runtimeMode !== runtimeMode);
  const spin = (name: string) => busy === name && <Loader2 size={13} className="animate-spin" />;

  return (
    <div className="flex flex-col gap-4" data-research-t3>
      <p className="text-[13px] leading-relaxed text-ink-secondary">{t("researchT3.intro")}</p>

      <section className="flex flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4" data-research-connection>
        <Heading>{t("researchT3.connection.title")}</Heading>
        <div className="flex flex-col gap-1">
          <Fact data-research-fact="state" label={t("researchT3.connection.state")} value={connected ? t("researchT3.connection.connected") : t("researchT3.connection.notConnected")} />
          {link?.environmentId && <Fact data-research-fact="environment" label={t("researchT3.connection.environment")} value={<span title={link.environmentId}>{short(link.environmentId)}</span>} />}
          {connected && <Fact data-research-fact="version" label={t("researchT3.connection.version")} value={link?.serverVersion ?? t("researchT3.connection.unknown")} />}
          {connected && link?.grantedOAuthAccess && <Fact data-research-fact="granted" label={t("researchT3.connection.granted")} value={accessLabel(link.grantedOAuthAccess)} />}
          {connected && link?.credentialExpiresAt != null && <Fact data-research-fact="expires" label={t("researchT3.connection.expires")} value={expiry(link.credentialExpiresAt)} />}
        </div>
        {connected && link?.expiringSoon && <p className="text-[12px] text-warning" data-research-expiring>{t("researchT3.connection.expiringSoon")}</p>}
        {link?.needsReconnect && <p className="text-[12px] text-warning" data-research-reconnect>{t("researchT3.connection.needsReconnect")}</p>}

        {confirm && (
          <div role="alertdialog" aria-label={t("researchT3.confirm.title")} className="flex flex-col gap-2 rounded-lg border border-warning/25 bg-warning/5 px-3 py-2 text-[12px] leading-relaxed text-ink-secondary" data-research-confirm>
            {confirm.environment && <p data-research-confirm-environment>{t("researchT3.confirm.environment")}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={buttonCls} disabled={!idle} onClick={() => void run(confirm.action, confirm)}>
                {t(confirm.action === "connect" ? "researchT3.confirm.connect" : "researchT3.confirm.disconnect")}
              </button>
              <button type="button" className={buttonCls} disabled={!idle} onClick={() => setConfirm(null)}>{t("researchT3.confirm.cancel")}</button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryCls} disabled={!idle || link === null || dirty} onClick={() => void run("connect")}>
            {spin("connect")}{t(busy === "connect" ? "researchT3.connection.connecting" : connected ? "researchT3.connection.reconnect" : "researchT3.connection.connect")}
          </button>
          <button type="button" className={buttonCls} disabled={!idle || !connected} onClick={() => void recheck()}>
            {spin("check")}{t(busy === "check" ? "researchT3.connection.checking" : "researchT3.connection.recheck")}
          </button>
          <button type="button" className={buttonCls} disabled={!idle || !connected} onClick={() => void run("disconnect")}>
            {spin("disconnect")}{t("researchT3.connection.disconnect")}
          </button>
        </div>
        {link === null && <p className="text-[12px] text-ink-secondary">{t("researchT3.settings.saveFirst")}</p>}
        {connection.error && <Notice tone="error">{connection.error}</Notice>}
        {connection.status && <Notice tone="status">{connection.status}</Notice>}

        <form className="flex flex-col gap-3 border-t border-hairline/40 pt-3" onSubmit={(event) => { event.preventDefault(); if (dirty && !modelHalf) void saveSettings(); }}>
          <Heading>{t("researchT3.settings.title")}</Heading>
          <label className="block">
            <div className="mb-1.5 text-[13px] text-ink-secondary">{t("researchT3.settings.baseUrl")}</div>
            <input className={inputCls} value={form.baseUrl} disabled={!idle} spellCheck={false} inputMode="url" onChange={(event) => edit({ baseUrl: event.target.value })} />
            <div className="mt-1 text-[12px] text-ink-secondary">{t("researchT3.settings.baseUrlHint")}</div>
          </label>
          <label className="block">
            <div className="mb-1.5 text-[13px] text-ink-secondary">{t("researchT3.settings.oauthAccess")}</div>
            <Select className="w-full" aria-label={t("researchT3.settings.oauthAccess")} value={form.oauthAccess} disabled={!idle} onChange={(event) => edit({ oauthAccess: event.target.value as OAuthAccessLevel })}>
              {OAUTH_ACCESS_LEVELS.map(([id, key]) => <option key={id} value={id}>{t(key)}</option>)}
            </Select>
            <div className="mt-1 text-[12px] text-ink-secondary">{t("researchT3.settings.oauthAccessHint")}</div>
          </label>
          <fieldset className="flex flex-col gap-2" disabled={!idle}>
            <legend className="mb-1.5 text-[13px] text-ink-secondary">{t("researchT3.settings.model")}</legend>
            <input className={inputCls} aria-label={t("researchT3.settings.modelInstance")} placeholder={t("researchT3.settings.modelInstance")} value={form.instanceId} spellCheck={false} onChange={(event) => edit({ instanceId: event.target.value })} />
            <input className={inputCls} aria-label={t("researchT3.settings.modelName")} placeholder={t("researchT3.settings.modelName")} value={form.model} spellCheck={false} onChange={(event) => edit({ model: event.target.value })} />
            <div className="text-[12px] text-ink-secondary">{t(modelHalf ? "researchT3.settings.modelIncomplete" : "researchT3.settings.modelHint")}</div>
          </fieldset>
          <div>
            <button type="submit" className={primaryCls} disabled={!idle || !dirty || modelHalf}>{spin("settings")}{t(busy === "settings" ? "researchT3.settings.saving" : "researchT3.settings.save")}</button>
          </div>
        </form>
      </section>

      <section className="flex flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4" data-research-binding>
        <Heading>{t("researchT3.binding.title")}</Heading>
        {binding === undefined ? <p className="text-[13px] text-ink-secondary">{t("researchT3.loading")}</p> : current === null ? (
          <p className="text-[13px] text-ink-secondary" data-research-fact="binding">{t("researchT3.binding.none")}</p>
        ) : (
          <div className="flex flex-col gap-1">
            <Fact data-research-fact="project" label={t("researchT3.binding.project")} value={<span title={current.projectId}>{currentTitle === short(current.projectId) ? currentTitle : `${currentTitle} · ${short(current.projectId)}`}</span>} />
            <Fact data-research-fact="folder" label={t("researchT3.binding.folder")} value={<span title={current.workspacePath}>{current.workspacePath}</span>} />
            <Fact data-research-fact="binding" label={t("researchT3.binding.state")} value={current.enabled ? t("researchT3.binding.enabled") : t("researchT3.binding.disabled")} />
            {!current.enabled && (
              <p className="text-[12px] text-warning" data-research-disabled-reason>
                {DISABLED_REASONS[current.disabledReason ?? ""] ? t(DISABLED_REASONS[current.disabledReason ?? ""]!) : t("researchT3.binding.reason.unknown")}
              </p>
            )}
          </div>
        )}

        {!connected && <p className="text-[12px] text-ink-secondary" data-research-connect-first>{t("researchT3.binding.connectFirst")}</p>}
        {connected && projectsError && (
          <div className="flex flex-col gap-2"><Notice tone="error">{projectsError}</Notice><div><button type="button" className={buttonCls} onClick={() => void loadProjects()}>{t("researchT3.retry")}</button></div></div>
        )}
        {connected && !projectsError && projects === null && <p className="text-[13px] text-ink-secondary">{t("researchT3.loading")}</p>}
        {connected && projects?.length === 0 && <p className="text-[13px] text-ink-secondary">{t("researchT3.binding.noProjects")}</p>}
        {connected && projects && projects.length > 0 && (
          <div role="radiogroup" aria-label={t("researchT3.binding.pick")} className="flex flex-col gap-1.5" data-research-projects>
            {projects.map((project) => {
              const elsewhere = project.boundBotId !== null && project.boundBotId !== botId;
              const unavailable = elsewhere || (project.archived && current?.projectId !== project.id);
              return (
                <label key={project.id} data-research-project={project.id} data-unavailable={unavailable ? "" : undefined} className={cn("flex items-start gap-2 text-[13px]", unavailable ? "cursor-not-allowed text-ink-secondary" : "cursor-pointer text-ink")}>
                  <input type="radio" name={`research-project-${botId}`} className="mt-0.5" value={project.id} checked={selected === project.id} disabled={!idle || unavailable} onChange={() => { setPicked(project.id); setBindingNote({}); }} />
                  <span className="min-w-0">
                    <span className="block truncate">{project.title}</span>
                    <span className="block truncate text-[12px] text-ink-secondary">
                      {short(project.id)}{elsewhere ? ` · ${t("researchT3.binding.takenElsewhere")}` : project.archived ? ` · ${t("researchT3.binding.archived")}` : ""}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        )}

        <label className="block">
          <div className="mb-1.5 text-[13px] text-ink-secondary">{t("researchT3.binding.runtimeMode")}</div>
          <Select className="w-full" aria-label={t("researchT3.binding.runtimeMode")} value={runtimeMode} disabled={!idle || !connected} onChange={(event) => setRuntimeModeDraft(event.target.value as RuntimeMode)}>
            {RUNTIME_MODES.map(([id, key]) => <option key={id} value={id}>{t(key)}</option>)}
          </Select>
          <div className="mt-1 text-[12px] text-ink-secondary">{t("researchT3.binding.runtimeModeHint")}</div>
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryCls} disabled={!idle || !canBind} onClick={() => void saveBinding()}>{spin("bind")}{t(busy === "bind" ? "researchT3.binding.saving" : "researchT3.binding.save")}</button>
          <button type="button" className={buttonCls} disabled={!idle || !current?.enabled} onClick={() => void unbind()}>{spin("unbind")}{t("researchT3.binding.unbind")}</button>
        </div>
        {bindingNote.error && <Notice tone="error">{bindingNote.error}</Notice>}
        {bindingNote.status && <Notice tone="status">{bindingNote.status}</Notice>}
      </section>

      <section className="flex flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4" data-research-tasks>
        <Heading>{t("researchT3.tasks.title")}</Heading>
        {ownerTasks.length === 0 ? <p className="text-[13px] text-ink-secondary">{t("researchT3.tasks.empty")}</p> : (
          <div className="flex flex-col gap-3">
            {ownerTasks.slice(0, 12).map((task) => (
              <article key={task.taskId} className="flex flex-col gap-1 border-t border-hairline/40 pt-2" data-research-task={task.taskId}>
                <Fact label={t("researchT3.tasks.state")} value={`${task.title} · ${task.status}${task.t3Status ? ` (${task.t3Status})` : ""}`} />
                {task.lastSyncAt && <Fact label={t("researchT3.tasks.syncState")} value={`${task.connectionState ?? "unknown"} · ${new Date(task.lastSyncAt).toLocaleString(intlLocale(), { dateStyle: "short", timeStyle: "short" })}`} />}
                {task.error && <p className="text-[12px] leading-relaxed text-ink-secondary">{task.error}</p>}
                {task.trackingReleased && <p className="text-[12px] text-warning">{t("researchT3.tasks.released")}</p>}
                {(task.status === "unknown" || task.status === "pending-launch") && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button type="button" className={buttonCls} disabled={taskBusy !== null} onClick={() => void taskAction(task.taskId, "reconcile")}>
                      {taskBusy === `${task.taskId}:reconcile` && <Loader2 size={13} className="animate-spin" />}{t("researchT3.tasks.reconcile")}
                    </button>
                    {task.retryable && !task.trackingReleased && <button type="button" className={buttonCls} disabled={taskBusy !== null} onClick={() => void taskAction(task.taskId, "retry")}>
                      {taskBusy === `${task.taskId}:retry` && <Loader2 size={13} className="animate-spin" />}{t("researchT3.tasks.retry")}
                    </button>}
                    {!task.trackingReleased && <button type="button" className={buttonCls} disabled={taskBusy !== null} onClick={() => void taskAction(task.taskId, "release-tracking")}>
                      {taskBusy === `${task.taskId}:release-tracking` && <Loader2 size={13} className="animate-spin" />}{t("researchT3.tasks.release")}
                    </button>}
                  </div>
                )}
                {(task.operations ?? []).map((operation) => (
                  <div key={operation.operationId} className="flex min-w-0 flex-col gap-1 rounded-md bg-muted/30 p-2" data-research-operation={operation.operationId}>
                    <Fact label={t("researchT3.tasks.operation")} value={`${operation.operationId.slice(0, 11)}… · ${operation.status}`} />
                    {operation.error && <p className="text-[12px] leading-relaxed text-ink-secondary">{operation.error}</p>}
                    {(operation.status === "unknown" || operation.status === "pending-send") && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        <button type="button" className={buttonCls} disabled={taskBusy !== null} onClick={() => void operationAction(task.taskId, operation.operationId, "reconcile")}>
                          {taskBusy === `${task.taskId}:${operation.operationId}:reconcile` && <Loader2 size={13} className="animate-spin" />}{t("researchT3.tasks.operationReconcile")}
                        </button>
                        {operation.retryable && !operation.trackingReleased && <button type="button" className={buttonCls} disabled={taskBusy !== null} onClick={() => void operationAction(task.taskId, operation.operationId, "retry")}>
                          {taskBusy === `${task.taskId}:${operation.operationId}:retry` && <Loader2 size={13} className="animate-spin" />}{t("researchT3.tasks.operationRetry")}
                        </button>}
                        {!operation.trackingReleased && <button type="button" className={buttonCls} disabled={taskBusy !== null} onClick={() => void operationAction(task.taskId, operation.operationId, "release-tracking")}>
                          {taskBusy === `${task.taskId}:${operation.operationId}:release-tracking` && <Loader2 size={13} className="animate-spin" />}{t("researchT3.tasks.operationRelease")}
                        </button>}
                      </div>
                    )}
                    {operation.trackingReleased && <p className="text-[12px] text-warning">{t("researchT3.tasks.operationReleased")}</p>}
                  </div>
                ))}
              </article>
            ))}
          </div>
        )}
        {taskError && <Notice tone="error">{taskError}</Notice>}
      </section>
    </div>
  );
}
