import { ResearchError } from "./errors.ts";
import type { CapabilitiesSnapshot, ModelPolicy, ModelSelection, ProviderCapabilities, ProviderFailureKind } from "./schemas.ts";

const sortedOptions = (selection: ModelSelection) => Object.fromEntries(Object.entries(selection.options ?? {}).sort(([a], [b]) => a.localeCompare(b)));
export const modelSelectionKey = (selection: ModelSelection): string => `${selection.instanceId}/${selection.model}/${JSON.stringify(sortedOptions(selection))}`;
export const sameModelSelection = (left: ModelSelection, right: ModelSelection): boolean => modelSelectionKey(left) === modelSelectionKey(right);

export function policyDefaults(policy?: ModelPolicy): Required<Pick<ModelPolicy, "allowedSelections" | "priority" | "allowBotSwitch" | "autoSwitch" | "switchConditions">> & Pick<ModelPolicy, "defaultSelection"> {
  const allowedSelections = policy?.allowedSelections ?? [];
  return {
    ...(policy?.defaultSelection ? { defaultSelection: policy.defaultSelection } : {}),
    allowedSelections,
    priority: policy?.priority?.length ? policy.priority : allowedSelections.map(modelSelectionKey),
    allowBotSwitch: policy?.allowBotSwitch ?? false,
    autoSwitch: policy?.autoSwitch ?? false,
    switchConditions: policy?.switchConditions ?? [],
  };
}

export function validatePolicy(policy: ModelPolicy): ModelPolicy {
  const normalized = policyDefaults(policy);
  const allowed = new Set(normalized.allowedSelections.map(modelSelectionKey));
  if (new Set(allowed).size !== normalized.allowedSelections.length) throw new ResearchError("invalid_request", "A model candidate is listed more than once.");
  if (normalized.defaultSelection && !allowed.has(modelSelectionKey(normalized.defaultSelection))) throw new ResearchError("invalid_request", "The Bot's default model must be in its allowed candidate list.");
  if (normalized.priority.some((key) => !allowed.has(key)) || new Set(normalized.priority).size !== normalized.priority.length) throw new ResearchError("invalid_request", "Model priority must list allowed candidates once each.");
  return normalized;
}

export function capabilityProvider(snapshot: CapabilitiesSnapshot, instanceId: string): ProviderCapabilities | undefined {
  return snapshot.providers.find((provider) => provider.providerInstanceId === instanceId);
}

export function validateSelection(snapshot: CapabilitiesSnapshot, selection: ModelSelection): ModelSelection {
  const provider = capabilityProvider(snapshot, selection.instanceId);
  if (!provider) throw new ResearchError("capability_denied", `T3 did not return provider "${selection.instanceId}". Search the model name or refresh capabilities before selecting it.`);
  if (provider.availability !== "available") {
    const reason = provider.constraints[0] ?? "T3 did not confirm that this provider can run a task.";
    throw new ResearchError("capability_denied", `Provider "${selection.instanceId}" is not available: ${reason}`);
  }
  const model = provider.models.find((candidate) => candidate.id === selection.model);
  if (!model) {
    const certainty = provider.omittedModels && provider.omittedModels > 0 ? "The capability response omitted models, so this model is not confirmed." : "T3 did not list this model.";
    throw new ResearchError("capability_denied", `${certainty} Search for it in the Research T3 settings before selecting it.`);
  }
  const definitions = new Map((model.options ?? []).map((option) => [option.id, option]));
  for (const [key, value] of Object.entries(selection.options ?? {})) {
    const definition = definitions.get(key);
    if (!definition || !definition.values.some((allowed) => allowed === value)) throw new ResearchError("capability_denied", `T3 does not list option "${key}" with that value for ${selection.instanceId}/${selection.model}.`);
  }
  return selection;
}

export function failureKind(message: string, code?: string): ProviderFailureKind {
  const value = `${code ?? ""} ${message}`.toLowerCase();
  if (/rate.?limit|too many requests|\b429\b|throttl/u.test(value)) return "rate-limited";
  if (/quota|usage limit|credit (?:is )?(?:exhausted|depleted)|budget exhausted/u.test(value)) return "quota-exhausted";
  if (/model (?:is )?(?:not available|unavailable|unknown|unsupported|not listed)|unsupported model|unknown model|did not list this model|model is not confirmed|provider instance is disabled|provider is disabled|provider is not configured/u.test(value)) return "model-unavailable";
  if (/unauth|not signed in|sign in|authentication|credential|forbidden|access token|oauth/u.test(value)) return "authentication";
  return "unknown";
}

export function switchConditionFor(kind: ProviderFailureKind): Exclude<ProviderFailureKind, "unknown"> | undefined {
  return kind === "unknown" ? undefined : kind;
}
