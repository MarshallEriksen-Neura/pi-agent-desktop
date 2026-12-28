import type { CustomModelDef, CustomProvider, ThinkingLevelMap } from "./models";
import type { PiConfigurationPort } from "../backend/ports/pi-configuration";

export const THINKING_FLAGS = ["forceAdaptiveThinking", "supportsMidConvoEffort"] as const;
export type ThinkingFlag = typeof THINKING_FLAGS[number];
export type ThinkingCompat = Partial<Record<ThinkingFlag, boolean>>;
export interface ThinkingModel {
  provider: string;
  api: string;
  id: string;
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  compat?: ThinkingCompat;
}

// Multiple Pi providers can expose the same ID with incompatible mappings.
// Prefer the actual provider, then the native provider for this protocol.
const nativeProviders = new Map([
  ["anthropic-messages", "anthropic"], ["openai-responses", "openai"],
  ["openai-completions", "openai"], ["openai-codex-responses", "openai-codex"],
  ["google-generative-ai", "google"], ["bedrock-converse-stream", "amazon-bedrock"],
]);

export function indexThinkingModels(models: ThinkingModel[]) {
  const byId = new Map<string, ThinkingModel[]>();
  for (const model of models) {
    const entries = byId.get(model.id);
    if (entries) entries.push(model);
    else byId.set(model.id, [model]);
  }
  return (provider: string, api: string | undefined, id: string) => {
    const entries = byId.get(id);
    if (!entries) return undefined;
    const own = entries.find((m) => m.provider === provider && (!api || m.api === api));
    if (own || !api) return own;
    const compatible = entries.filter((m) => m.api === api);
    return compatible.find((m) => m.provider === nativeProviders.get(api)) ??
      (compatible.length === 1 ? compatible[0] : undefined);
  };
}
export type ThinkingCatalog = ReturnType<typeof indexThinkingModels>;

// Coalesce launches, but also discover CLI upgrades installed outside the desktop app.
const CATALOG_TTL_MS = 5 * 60_000;
const catalogs = new WeakMap<PiConfigurationPort, { expires: number; lookup: Promise<ThinkingCatalog | null> }>();
const refreshes = new WeakMap<PiConfigurationPort, Promise<boolean>>();
const listeners = new Set<(catalog: ThinkingCatalog) => void>();

export function onThinkingCatalogChange(listener: (catalog: ThinkingCatalog) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function invalidateThinkingCatalog(port: PiConfigurationPort) {
  catalogs.delete(port);
  refreshes.delete(port);
}

/** A network operation never replaces the offline lookup until a complete catalog is ready. */
export function refreshThinkingCatalog(port: PiConfigurationPort): Promise<boolean> {
  const running = refreshes.get(port);
  if (running) return running;
  const request = Promise.resolve().then(() => port.refreshThinkingModels?.()).then((rows) => {
    if (!rows?.length || refreshes.get(port) !== request) return false;
    const catalog = indexThinkingModels(rows);
    catalogs.set(port, { lookup: Promise.resolve(catalog), expires: Date.now() + CATALOG_TTL_MS });
    for (const listener of listeners) listener(catalog);
    return true;
  }).catch(() => false).finally(() => {
    if (refreshes.get(port) === request) refreshes.delete(port);
  });
  refreshes.set(port, request);
  return request;
}

export function loadThinkingCatalog(port: PiConfigurationPort): Promise<ThinkingCatalog | null> {
  const cached = catalogs.get(port);
  if (cached && cached.expires > Date.now()) return cached.lookup;
  const lookup: Promise<ThinkingCatalog | null> = Promise.resolve().then(() => port.listThinkingModels?.())
    .then((rows) => rows?.length ? indexThinkingModels(rows) : null)
    .catch(() => null)
    .then((result) => {
      const current = catalogs.get(port);
      return current && current.lookup !== lookup ? current.lookup : result;
    });
  catalogs.set(port, { lookup, expires: Date.now() + CATALOG_TTL_MS });
  void lookup.then((result) => {
    if (!result && catalogs.get(port)?.lookup === lookup) catalogs.delete(port);
  });
  return lookup;
}

// Only fill missing fields. A disabled model, a hidden level (null), or an explicit
// false flag belongs to the user. Never copy endpoints, auth or context limits.
export function fillThinking(model: CustomModelDef, provider: CustomProvider, source?: ThinkingModel): CustomModelDef {
  if (!source?.reasoning || (model.type ?? "chat") !== "chat" || model.id !== source.id) return model;
  const override = provider.modelOverrides?.[model.id];
  if (model.reasoning === false || override?.reasoning === false) return model;
  const patch: Partial<CustomModelDef> = {};
  if (model.reasoning === undefined && override?.reasoning === undefined) patch.reasoning = true;
  const effective = { ...provider.compat, ...model.compat, ...override?.compat };
  // A gateway opting out of adaptive thinking cannot implement higher effort
  // through Pi's legacy token budgets. Don't advertise those levels automatically.
  const budgetOnly = source.api === "anthropic-messages" && effective.forceAdaptiveThinking === false;
  for (const key of THINKING_FLAGS) {
    const value = source.compat?.[key];
    if (!budgetOnly && typeof value === "boolean" && effective[key] === undefined) {
      patch.compat ??= { ...model.compat };
      patch.compat[key] = value;
    }
  }
  for (const [key, value] of Object.entries(source.thinkingLevelMap ?? {})) {
    const level = key as keyof ThinkingLevelMap;
    if (budgetOnly && (level === "max" || level === "xhigh")) continue;
    if (override?.thinkingLevelMap?.[level] !== undefined || model.thinkingLevelMap?.[level] !== undefined) continue;
    patch.thinkingLevelMap ??= { ...model.thinkingLevelMap };
    patch.thinkingLevelMap[level] = value;
  }
  return Object.keys(patch).length ? { ...model, ...patch } : model;
}

export function completeProviderThinking(providerId: string, provider: CustomProvider, catalog: ThinkingCatalog) {
  let count = 0;
  const models = (Array.isArray(provider.models) ? provider.models : []).map((model) => {
    const next = fillThinking(model, provider, catalog(providerId, model.api ?? provider.api, model.id));
    if (next !== model) count++;
    return next;
  });
  return { count, models };
}
