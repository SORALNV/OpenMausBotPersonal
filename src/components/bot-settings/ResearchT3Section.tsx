import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { api, type Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { t, intlLocale } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { Select } from "../Select";
import { inputCls } from "./field";
import { codeOf, policyOf, problem, selectionKey, short, type ModelOptionValue, type ModelPolicy, type ModelSelection } from "../research/model";
import { buttonCls, Fact, Heading, Notice, fieldFocusCls, CopyId, Id } from "../research/parts";
import { ResearchManagement } from "../research/ResearchManagement";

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
  modelSelection: ModelSelection | null;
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
interface CapabilityOption { id: string; values: ModelOptionValue[]; default?: ModelOptionValue | null }
interface CapabilityModel { id: string; label?: string; options?: CapabilityOption[] }
interface CapabilityProvider { providerInstanceId: string; displayName?: string | null; driverKind: string; constraints: string[]; models: CapabilityModel[]; omittedModels?: number; available: boolean; availability: "available" | "unavailable" | "unknown" }
interface Capabilities { environmentId: string; fetchedAt: number; providers: CapabilityProvider[]; search?: string; complete: boolean }
interface Binding { projectId: string; workspacePath: string; runtimeMode: RuntimeMode; purpose?: string; modelPolicy?: ModelPolicy; enabled: boolean; disabledReason?: string; revision: number }
interface Project { id: string; title: string; archived: boolean; boundBotId: string | null }
interface Draft { baseUrl: string; oauthAccess: OAuthAccessLevel; instanceId: string; model: string }
interface ComputeResourceSummary { id: string; name: string; provider: string; enabled: boolean; instanceState: string; billingStop: string; hourlyRateUsd: number | null; ancillaryReserveUsd: number; maxJobUsd: number | null; credentialConfigured: boolean }
interface ComputePolicy { botId: string; environmentId: string; projectId: string; allowedResourceIds: string[]; allowBotSubmit: boolean; allowPaidProvisioning: boolean; autoStopOnBudget: boolean; stallAfterMinutes: number; periodDays: number; periodBudgetUsd: number | null; maxJobUsd: number | null; maxRuntimeSeconds: number; maxConcurrentJobs: number; maxInstances: number }
/** What the owner is asked to confirm before connect or disconnect goes ahead; each flag is sent back as the server names it. */
interface Confirm { action: "connect" | "disconnect"; environment: boolean }

const DISABLED_REASONS: Record<string, LocaleKey> = {
  unbound: "researchT3.binding.reason.unbound",
  "bot-deleted": "researchT3.binding.reason.botDeleted",
  "project-gone": "researchT3.binding.reason.projectGone",
  "environment-changed": "researchT3.binding.reason.environmentChanged",
};

const accessLabel = (level: string) => {
  const entry = OAUTH_ACCESS_LEVELS.find(([id]) => id === level);
  return entry ? t(entry[1]) : level;
};
const expiry = (at: number) => new Date(at).toLocaleDateString(intlLocale(), { dateStyle: "medium" });
const post = (path: string, body: Record<string, unknown>, timeoutMs = 30_000) =>
  api<Snapshot>(path, { method: "POST", body: JSON.stringify(body), timeoutMs });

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

function ResearchT3({ botId }: { botId: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [binding, setBinding] = useState<Binding | null | undefined>(undefined);
  const [purposeDraft, setPurposeDraft] = useState<string | null>(null);
  const [modelPolicyDraft, setModelPolicyDraft] = useState<ModelPolicy | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  const [capabilityBusy, setCapabilityBusy] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [modelProvider, setModelProvider] = useState("");
  const [modelName, setModelName] = useState("");
  const [modelOptions, setModelOptions] = useState<Record<string, ModelOptionValue>>({});
  const [runtimeModeDraft, setRuntimeModeDraft] = useState<RuntimeMode | null>(null);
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
      if (alive.current) {
        setBinding(bound.binding ?? null); setRuntimeModeDraft(null);
        setPurposeDraft(bound.binding?.purpose ?? ""); setModelPolicyDraft(policyOf(bound.binding?.modelPolicy));
      }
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

  const loadCapabilities = useCallback(async (search = "", refresh = false) => {
    if (!connected) return;
    setCapabilityBusy(true); setCapabilityError(null);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set("search", search.trim());
      if (refresh) params.set("refresh", "1");
      const query = params.toString();
      const suffix = query ? `?${query}` : "";
      const next = await api<Capabilities>(`/api/research-t3/capabilities${suffix}`);
      if (alive.current) setCapabilities(next);
    } catch (error) {
      if (alive.current) { setCapabilities(null); setCapabilityError(problem(error)); }
    } finally { if (alive.current) setCapabilityBusy(false); }
  }, [connected]);
  useEffect(() => { if (connected) void loadCapabilities(); else setCapabilities(null); }, [connected, snapshot?.connection?.environmentId, loadCapabilities]);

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
  const purpose = purposeDraft ?? binding?.purpose ?? "";
  const policy = modelPolicyDraft ?? policyOf(binding?.modelPolicy);
  const policyPayload: ModelPolicy | null = policy.allowedSelections.length || policy.defaultSelection || policy.allowBotSwitch || policy.autoSwitch || policy.switchConditions.length
    ? policy : null;
  const savedPolicy = binding?.modelPolicy ? policyOf(binding.modelPolicy) : null;
  const policyChanged = JSON.stringify(policyPayload) !== JSON.stringify(savedPolicy);
  const purposeChanged = purpose !== (binding?.purpose ?? "");
  const provider = capabilities?.providers.find((item) => item.providerInstanceId === modelProvider);
  const model = provider?.models.find((item) => item.id === modelName);
  const reload = async () => {
    await load();
    if (alive.current) { setPicked(undefined); void loadProjects(); }
  };
  const saveBinding = () => guarded("bind", "binding", async () => {
    const answer = await api<{ binding: Binding }>(`/api/bots/${botId}/research-binding`, {
      method: "PUT",
      body: JSON.stringify({ projectId: selected, expectedRevision: binding?.revision ?? 0, runtimeMode, purpose: purpose.trim() || null, modelPolicy: policyPayload }),
    });
    if (alive.current) { setBinding(answer.binding); setPurposeDraft(answer.binding.purpose ?? ""); setModelPolicyDraft(policyOf(answer.binding.modelPolicy)); setRuntimeModeDraft(null); setPicked(undefined); void loadProjects(); }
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

  const capabilitiesRequest = (search = modelSearch, refresh = true) => void loadCapabilities(search, refresh);
  const updatePolicy = (update: Partial<ModelPolicy>) => setModelPolicyDraft({ ...policy, ...update });
  const makeSelection = (): ModelSelection => ({ instanceId: modelProvider, model: modelName, ...(Object.keys(modelOptions).length ? { options: modelOptions } : {}) });
  const chooseProvider = (id: string) => {
    const next = capabilities?.providers.find((item) => item.providerInstanceId === id);
    const first = next?.models[0];
    setModelProvider(id); setModelName(first?.id ?? "");
    setModelOptions(Object.fromEntries((first?.options ?? []).flatMap((option) => option.default === null || option.default === undefined ? [] : [[option.id, option.default]])));
  };
  const chooseModel = (id: string) => {
    const next = provider?.models.find((item) => item.id === id);
    setModelName(id);
    setModelOptions(Object.fromEntries((next?.options ?? []).flatMap((option) => option.default === null || option.default === undefined ? [] : [[option.id, option.default]])));
  };
  const addCandidate = () => {
    if (!provider?.available || !model) return;
    const selection = makeSelection(), key = selectionKey(selection);
    if (policy.allowedSelections.some((item) => selectionKey(item) === key)) return;
    updatePolicy({ allowedSelections: [...policy.allowedSelections, selection], priority: [...policy.priority, key] });
  };
  const removeCandidate = (key: string) => {
    const allowedSelections = policy.allowedSelections.filter((item) => selectionKey(item) !== key);
    updatePolicy({ allowedSelections, priority: policy.priority.filter((item) => item !== key), defaultSelection: policy.defaultSelection && selectionKey(policy.defaultSelection) === key ? null : policy.defaultSelection });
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
  const canBind = connected && selected !== null && (current === null || !current.enabled || current.projectId !== selected || current.runtimeMode !== runtimeMode || policyChanged || purposeChanged);
  const spin = (name: string) => busy === name && <Loader2 size={13} className="animate-spin" />;

  return (
    <div className={cn("flex flex-col gap-4", fieldFocusCls)} data-research-t3>
      <p className="text-[13px] leading-relaxed text-ink-secondary">{t("researchT3.intro")}</p>

      {current && <ResearchManagement key={current.projectId} botId={botId} binding={current} projectTitle={projects?.find((project) => project.id === current.projectId)?.title ?? null}
        connected={link ? link.connected : null} fallbackModel={link?.modelSelection ?? null} />}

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

      {connected && <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4" data-research-capabilities>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Heading>{t("researchT3.capabilities.title")}</Heading>
          <button type="button" className={buttonCls} disabled={capabilityBusy} onClick={() => capabilitiesRequest("", true)}>
            {capabilityBusy ? <Loader2 size={13} className="animate-spin" /> : null}{t(capabilityBusy ? "researchT3.capabilities.refreshing" : "researchT3.capabilities.refresh")}
          </button>
        </div>
        <p className="text-[12px] leading-relaxed text-ink-secondary">{t("researchT3.capabilities.hint")}</p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input className={inputCls + " min-w-0 flex-1"} aria-label={t("researchT3.capabilities.search")} value={modelSearch} onChange={(event) => setModelSearch(event.target.value)} />
          <button type="button" className={buttonCls} disabled={capabilityBusy} onClick={() => capabilitiesRequest(modelSearch, true)}>{t("researchT3.capabilities.searchButton")}</button>
        </div>
        {capabilityError && <Notice tone="error">{capabilityError}</Notice>}
        {!capabilities && !capabilityError && <p className="text-[12px] text-ink-secondary">{t("researchT3.loading")}</p>}
        {capabilities && <div className="flex min-w-0 flex-col gap-2" data-research-provider-list>
          {capabilities.providers.map((item) => <div key={item.providerInstanceId} className="flex min-w-0 flex-col gap-1 rounded-md bg-muted/30 p-2" data-research-provider={item.providerInstanceId} data-availability={item.availability}>
            <Fact label={item.displayName || item.providerInstanceId} value={t(`researchT3.capabilities.${item.availability}` as LocaleKey)} />
            <p className="break-words text-[11px] text-ink-secondary">{item.models.length ? item.models.map((candidate) => candidate.label || candidate.id).join(" · ") : t("researchT3.capabilities.noModels")}{item.omittedModels ? ` · ${t("researchT3.capabilities.omitted", { count: item.omittedModels })}` : ""}</p>
            {item.constraints.length > 0 && <p className="break-words text-[11px] text-warning">{item.constraints.join(" · ")}</p>}
          </div>)}
          {capabilities.providers.length === 0 && <p className="text-[12px] text-ink-secondary">{t("researchT3.capabilities.empty")}</p>}
        </div>}
      </section>}

      <section className="flex flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4" data-research-binding>
        <Heading>{t("researchT3.binding.title")}</Heading>
        {binding === undefined ? <p className="text-[13px] text-ink-secondary">{t("researchT3.loading")}</p> : current === null ? (
          <p className="text-[13px] text-ink-secondary" data-research-fact="binding">{t("researchT3.binding.none")}</p>
        ) : (
          <div className="flex flex-col gap-1">
            <Fact data-research-fact="project" label={t("researchT3.binding.project")} value={<>{currentTitle !== short(current.projectId) && `${currentTitle} · `}<Id kind="project" id={current.projectId} /></>} />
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
                <div key={project.id} className="flex min-w-0 items-start gap-1">
                <label data-research-project={project.id} data-unavailable={unavailable ? "" : undefined} className={cn("flex min-w-0 flex-1 items-start gap-2 text-[13px]", unavailable ? "cursor-not-allowed text-ink-secondary" : "cursor-pointer text-ink")}>
                  <input type="radio" name={`research-project-${botId}`} className="mt-0.5" value={project.id} checked={selected === project.id} disabled={!idle || unavailable} onChange={() => { setPicked(project.id); setBindingNote({}); }} />
                  <span className="min-w-0">
                    <span className="block truncate" title={project.title}>{project.title}</span>
                    <span className="block truncate text-[12px] text-ink-secondary" title={project.id}>
                      {short(project.id)}{elsewhere ? ` · ${t("researchT3.binding.takenElsewhere")}` : project.archived ? ` · ${t("researchT3.binding.archived")}` : ""}
                    </span>
                  </span>
                </label>
                <CopyId kind="project" id={project.id} />
                </div>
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
        <label className="block">
          <div className="mb-1.5 text-[13px] text-ink-secondary">{t("researchT3.binding.purpose")}</div>
          <textarea className={cn(inputCls, "min-h-20 resize-y")} maxLength={2000} value={purpose} disabled={!idle || !connected} onChange={(event) => setPurposeDraft(event.target.value)} />
        </label>
        <div className="flex min-w-0 flex-col gap-3 border-t border-hairline/40 pt-3" data-research-model-policy>
          <Heading>{t("researchT3.policy.title")}</Heading>
          <p className="text-[12px] leading-relaxed text-ink-secondary">{t("researchT3.policy.hint")}</p>
          <label className="block">
            <div className="mb-1.5 text-[13px] text-ink-secondary">{t("researchT3.capabilities.provider")}</div>
            <Select className="w-full" aria-label={t("researchT3.capabilities.provider")} value={modelProvider} disabled={!idle || !connected || !capabilities} onChange={(event) => chooseProvider(event.target.value)}>
              <option value="">{t("researchT3.capabilities.chooseProvider")}</option>
              {(capabilities?.providers ?? []).map((item) => <option key={item.providerInstanceId} value={item.providerInstanceId} disabled={!item.available}>{item.displayName || item.providerInstanceId} · {t(`researchT3.capabilities.${item.availability}` as LocaleKey)}</option>)}
            </Select>
          </label>
          <label className="block">
            <div className="mb-1.5 text-[13px] text-ink-secondary">{t("researchT3.capabilities.model")}</div>
            <Select className="w-full" aria-label={t("researchT3.capabilities.model")} value={modelName} disabled={!idle || !provider?.available} onChange={(event) => chooseModel(event.target.value)}>
              <option value="">{t("researchT3.capabilities.chooseModel")}</option>
              {(provider?.models ?? []).map((item) => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}
            </Select>
          </label>
          {(model?.options ?? []).map((option) => {
            const currentValue = modelOptions[option.id] ?? option.default;
            return <label key={option.id} className="block">
              <div className="mb-1.5 text-[12px] text-ink-secondary">{option.id}</div>
              <Select className="w-full" aria-label={option.id} disabled={!idle} value={currentValue === undefined || currentValue === null ? "" : JSON.stringify(currentValue)} onChange={(event) => {
                if (!event.target.value) { const next = { ...modelOptions }; delete next[option.id]; setModelOptions(next); return; }
                try { setModelOptions({ ...modelOptions, [option.id]: JSON.parse(event.target.value) as ModelOptionValue }); } catch { /* values are rendered from T3's catalog */ }
              }}>
                <option value="">{t("researchT3.capabilities.providerDefault")}</option>
                {option.values.map((value) => <option key={JSON.stringify(value)} value={JSON.stringify(value)}>{String(value)}</option>)}
              </Select>
            </label>;
          })}
          <div><button type="button" className={buttonCls} disabled={!idle || !provider?.available || !model || policy.allowedSelections.length >= 20} onClick={addCandidate}>{t("researchT3.policy.addCandidate")}</button></div>
          <label className="block">
            <div className="mb-1.5 text-[13px] text-ink-secondary">{t("researchT3.policy.defaultModel")}</div>
            <Select className="w-full" aria-label={t("researchT3.policy.defaultModel")} disabled={!idle || policy.allowedSelections.length === 0} value={policy.defaultSelection ? selectionKey(policy.defaultSelection) : ""} onChange={(event) => updatePolicy({ defaultSelection: policy.allowedSelections.find((item) => selectionKey(item) === event.target.value) ?? null })}>
              <option value="">{t("researchT3.policy.firstInPriority")}</option>
              {policy.allowedSelections.map((item) => <option key={selectionKey(item)} value={selectionKey(item)}>{item.instanceId} · {item.model}</option>)}
            </Select>
          </label>
          <div className="flex min-w-0 flex-col gap-1" data-research-candidates>
            <div className="text-[13px] text-ink-secondary">{t("researchT3.policy.priority")}</div>
            {policy.priority.length === 0 && <p className="text-[12px] text-ink-secondary">{t("researchT3.policy.noCandidates")}</p>}
            {policy.priority.map((key, index) => {
              const candidate = policy.allowedSelections.find((item) => selectionKey(item) === key);
              if (!candidate) return null;
              return <div key={key} className="flex min-w-0 flex-wrap items-center gap-1.5 rounded-md bg-muted/30 p-2" data-research-candidate={key}>
                <span className="min-w-0 flex-1 break-all text-[12px] text-ink">{candidate.instanceId} · {candidate.model}{candidate.options && Object.keys(candidate.options).length ? ` · ${JSON.stringify(candidate.options)}` : ""}</span>
                <button type="button" className={buttonCls} aria-label={t("researchT3.policy.moveUp")} disabled={!idle || index === 0} onClick={() => { const priority = [...policy.priority]; [priority[index - 1], priority[index]] = [priority[index]!, priority[index - 1]!]; updatePolicy({ priority }); }}>↑</button>
                <button type="button" className={buttonCls} aria-label={t("researchT3.policy.moveDown")} disabled={!idle || index === policy.priority.length - 1} onClick={() => { const priority = [...policy.priority]; [priority[index], priority[index + 1]] = [priority[index + 1]!, priority[index]!]; updatePolicy({ priority }); }}>↓</button>
                <button type="button" className={buttonCls} disabled={!idle} onClick={() => removeCandidate(key)}>{t("researchT3.policy.removeCandidate")}</button>
              </div>;
            })}
          </div>
          <label className="flex items-start gap-2 text-[13px] text-ink">
            <input type="checkbox" className="mt-0.5" checked={policy.allowBotSwitch} disabled={!idle || policy.allowedSelections.length < 2} onChange={(event) => updatePolicy({ allowBotSwitch: event.target.checked })} />
            <span>{t("researchT3.policy.allowBotSwitch")}</span>
          </label>
          <label className="flex items-start gap-2 text-[13px] text-ink">
            <input type="checkbox" className="mt-0.5" checked={policy.autoSwitch} disabled={!idle || policy.allowedSelections.length < 2} onChange={(event) => updatePolicy({ autoSwitch: event.target.checked })} />
            <span>{t("researchT3.policy.autoSwitch")}</span>
          </label>
          <fieldset className="flex flex-col gap-1.5" disabled={!idle || !policy.autoSwitch}>
            <legend className="text-[12px] text-ink-secondary">{t("researchT3.policy.conditions")}</legend>
            {(["rate-limited", "quota-exhausted", "model-unavailable", "authentication"] as const).map((condition) => <label key={condition} className="flex items-start gap-2 text-[12px] text-ink">
              <input type="checkbox" className="mt-0.5" checked={policy.switchConditions.includes(condition)} onChange={(event) => updatePolicy({ switchConditions: event.target.checked ? [...policy.switchConditions, condition] : policy.switchConditions.filter((item) => item !== condition) })} />
              <span>{t(`researchT3.policy.condition.${condition}` as LocaleKey)}</span>
            </label>)}
          </fieldset>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryCls} disabled={!idle || !canBind} onClick={() => void saveBinding()}>{spin("bind")}{t(busy === "bind" ? "researchT3.binding.saving" : "researchT3.binding.save")}</button>
          <button type="button" className={buttonCls} disabled={!idle || !current?.enabled} onClick={() => void unbind()}>{spin("unbind")}{t("researchT3.binding.unbind")}</button>
        </div>
        {bindingNote.error && <Notice tone="error">{bindingNote.error}</Notice>}
        {bindingNote.status && <Notice tone="status">{bindingNote.status}</Notice>}
      </section>

      {current === null && <section className="flex flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4" data-research-tasks>
        <Heading>{t("researchT3.tasks.title")}</Heading>
        <p className="text-[13px] text-ink-secondary">{t("researchT3.tasks.empty")}</p>
      </section>}
      {current?.enabled && link?.environmentId && <ComputeSettingsPanel botId={botId} environmentId={link.environmentId} projectId={current.projectId} />}
    </div>
  );
}

function ComputeSettingsPanel({ botId, environmentId, projectId }: { botId: string; environmentId: string; projectId: string }) {
  const [resources, setResources] = useState<ComputeResourceSummary[]>([]);
  const [policy, setPolicy] = useState<ComputePolicy | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    void api<{ policy: ComputePolicy | null; resources: ComputeResourceSummary[] }>(`/api/bots/${botId}/research-compute-policy`).then((answer) => {
      if (!alive.current) return;
      const current = answer.policy;
      setResources(answer.resources);
      setPolicy(current ?? { botId, environmentId, projectId, allowedResourceIds: [], allowBotSubmit: false, allowPaidProvisioning: false, autoStopOnBudget: false,
        stallAfterMinutes: 120, periodDays: 30, periodBudgetUsd: null, maxJobUsd: null, maxRuntimeSeconds: 86_400, maxConcurrentJobs: 1, maxInstances: 0 });
    }).catch((cause: unknown) => { if (alive.current) setError(cause instanceof Error ? cause.message : t("researchT3.compute.genericError")); })
      .finally(() => { if (alive.current) setLoading(false); });
    return () => { alive.current = false; };
  }, [botId, environmentId, projectId]);
  const update = (patch: Partial<ComputePolicy>) => setPolicy((value) => value ? { ...value, ...patch } : value);
  const save = async () => {
    if (!policy) return;
    setBusy(true); setError(null); setStatus(null);
    try {
      const answer = await api<{ policy: ComputePolicy }>(`/api/bots/${botId}/research-compute-policy`, { method: "PUT", body: JSON.stringify(policy) });
      if (alive.current) { setPolicy(answer.policy); setStatus(t("researchT3.compute.saved")); }
    } catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : t("researchT3.compute.genericError")); }
    finally { if (alive.current) setBusy(false); }
  };
  return <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4" data-research-compute>
    <Heading>{t("researchT3.compute.title")}</Heading>
    <p className="text-[12px] leading-relaxed text-ink-secondary">{t("researchT3.compute.hint")}</p>
    {loading ? <p className="text-[13px] text-ink-secondary">{t("researchT3.loading")}</p> : policy ? <>
      {resources.length === 0 ? <p className="text-[13px] text-ink-secondary">{t("researchT3.compute.emptyResources")}</p> : <div className="flex min-w-0 flex-col gap-2">
        {resources.map((resource) => <label key={resource.id} className="flex min-w-0 items-start gap-2 rounded-md bg-muted/30 p-2 text-[12px]" data-research-compute-resource={resource.id}>
          <input type="checkbox" className="mt-0.5 shrink-0" checked={policy.allowedResourceIds.includes(resource.id)} disabled={busy || !resource.enabled}
            onChange={(event) => update({ allowedResourceIds: event.target.checked ? [...policy.allowedResourceIds, resource.id] : policy.allowedResourceIds.filter((id) => id !== resource.id) })} />
          <span className="min-w-0 flex-1 break-all text-ink">{resource.name} · {resource.provider} · {resource.instanceState} · {resource.credentialConfigured ? t("researchT3.compute.credentialReady") : t("researchT3.compute.credentialMissing")}</span>
        </label>)}
      </div>}
      <label className="flex items-start gap-2 text-[13px] text-ink"><input type="checkbox" className="mt-0.5" checked={policy.allowBotSubmit} disabled={busy || policy.allowedResourceIds.length === 0} onChange={(event) => update({ allowBotSubmit: event.target.checked })} /><span>{t("researchT3.compute.allowBotSubmit")}</span></label>
      <label className="flex items-start gap-2 text-[13px] text-ink"><input type="checkbox" className="mt-0.5" checked={policy.allowPaidProvisioning} disabled={busy} onChange={(event) => update({ allowPaidProvisioning: event.target.checked })} /><span>{t("researchT3.compute.allowPaidProvisioning")}</span></label>
      <label className="flex items-start gap-2 text-[13px] text-ink"><input type="checkbox" className="mt-0.5" checked={policy.autoStopOnBudget} disabled={busy} onChange={(event) => update({ autoStopOnBudget: event.target.checked })} /><span>{t("researchT3.compute.autoStopOnBudget")}</span></label>
      <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
        {([
          ["periodBudgetUsd", 0, 10_000_000, "0.01"], ["maxJobUsd", 0, 10_000_000, "0.01"], ["maxRuntimeSeconds", 1, 31_536_000, "1"],
          ["maxConcurrentJobs", 1, 100, "1"], ["maxInstances", 0, 100, "1"], ["periodDays", 1, 365, "1"], ["stallAfterMinutes", 1, 10080, "1"],
        ] as const).map(([key, min, max, step]) => <label key={key} className="block min-w-0">
          <span className="mb-1 block text-[12px] text-ink-secondary">{t(`researchT3.compute.${key}` as LocaleKey)}</span>
          <input className={cn(inputCls, "w-full min-w-0")} type="number" min={min} max={max} step={step} value={policy[key] ?? ""} disabled={busy}
            onChange={(event) => update({ [key]: event.target.value === "" && (key === "periodBudgetUsd" || key === "maxJobUsd") ? null : Number(event.target.value) } as Partial<ComputePolicy>)} />
        </label>)}
      </div>
      <p className="text-[11px] leading-relaxed text-ink-secondary">{t("researchT3.compute.ownerApiHint")}</p>
      <div><button type="button" className={primaryCls} disabled={busy} onClick={() => void save()}>{busy && <Loader2 size={13} className="animate-spin" />}{t("researchT3.compute.save")}</button></div>
    </> : null}
    {error && <Notice tone="error">{error}</Notice>}
    {status && <Notice tone="status">{status}</Notice>}
  </section>;
}
