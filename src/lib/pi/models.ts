"use client";

/**
 * pi models.json access — custom provider/model definitions.
 *
 * pi merges ~/.pi/agent/models.json into its model registry at startup, so
 * adding/removing entries here requires a pi restart to take effect (same
 * write-then-restart flow as settings.json — we piggyback on the settings
 * store's dirtyRestart banner).
 *
 * File shape (confirmed against pi's loader):
 *   {
 *     "providers": {
 *       "<providerId>": {
 *         "baseUrl": "https://…/v1",
 *         "api": "openai-completions" | "openai-responses" | "anthropic-messages" | …,
 *         "apiKey": "sk-…",
 *         "models": [{ "id", "name", "reasoning", "input", "contextWindow", "maxTokens" }]
 *       }
 *     }
 *   }
 */

import { create } from "zustand";
import { getBackendKind, getPort } from "../backend/composition/container";
import { usePiSettings } from "./settings";
import {
  queueAutomaticProviderSync,
  removeAutomaticProviderSyncProviders,
} from "./remote-provider-auto-sync";

import type { ExecutionBinding } from "../backend/ports/execution-target";
import { CHAT_CAPABILITY_KEYS, modelConfigurationKey, modelKey, remoteModelChanges, type ChatCapabilities, type ModelConfigurationChange, type RemoteModelConfigurationPort, type RemoteModelSnapshot } from "../backend/ports/model-configuration";
import { usePiManagement, type ManagementContext } from "./management";
import { piManagementTargetKey } from "../backend/ports/pi-management";
import type { SettingsScope } from "./settings";
import type { ThinkingLevel } from "./protocol";
import { completeProviderThinking, THINKING_FLAGS, type ThinkingCatalog, type ThinkingCompat } from "./thinking-catalog";
import { ensureThinkingDefaults, invalidateRemoteThinkingCheck } from "./auto-thinking";

export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;
export interface ModelCapabilityOverride extends ChatCapabilities {
  [key: string]: unknown;
}

export type ModelKind = "chat" | "image" | "classifier";
export type AuxiliaryOverrides = Record<string, { name?: string; input?: ("text" | "image")[]; output?: ("text" | "image")[] }>;

export interface CustomModelDef {
  type?: ModelKind;
  api?: string;
  label?: string;
  rank?: number;
  output?: ("text" | "image")[];
  samplingParamsByThinkingLevel?: Partial<Record<ThinkingLevel, Record<string, number | boolean>>>;
  id: string;
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  compat?: ThinkingCompat & Record<string, unknown>;
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
  [key: string]: unknown;
}

/**
 * One entry under `providers` in models.json.
 *
 * Every field is optional, matching pi's own `ProviderConfigSchema`. pi only
 * requires that *something* is set — `baseUrl`, `headers`, `compat`,
 * `modelOverrides`, `apiKey`, `oauth` or `authHeader` — so a bare
 * `{ "anthropic": { "apiKey": "sk-…" } }` credential override is valid and must
 * not be read as if `models` were an array. models.json entries are applied on
 * top of pi's built-in catalog, not in place of it.
 */
export interface CustomProvider {
  compat?: ThinkingCompat & Record<string, unknown>;
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  models?: CustomModelDef[];
  modelOverrides?: Record<string, ModelCapabilityOverride>;
  imageModelOverrides?: AuxiliaryOverrides;
  classifierModelOverrides?: AuxiliaryOverrides;
  [key: string]: unknown;
}

export interface ModelsJson {
  providers: Record<string, CustomProvider>;
  [key: string]: unknown;
}

export const API_TYPES = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const;

export interface ProviderConfig {
  baseUrl: string;
  api: string;
  apiKey?: string;
  imageModelOverrides?: AuxiliaryOverrides;
  classifierModelOverrides?: AuxiliaryOverrides;
}

interface PiModelsStore {
  mock: boolean;
  loaded: boolean;
  loading: boolean;
  path: string;
  /** parsed models.json; { providers: {} } when the file doesn't exist */
  data: ModelsJson;
  parseError: string | null;
  lastError: string | null;
  targetKey: string;
  scope: SettingsScope;
  generation: number;
  busy: boolean;
  remotePort: RemoteModelConfigurationPort | null;
  remoteSnapshot: RemoteModelSnapshot | null;
  remoteFreshUntil: number;
  pendingEnabledModels: { scope: SettingsScope; models: string[] | null } | null;
  managementContext: ManagementContext | null;
  setRemoteEnabledModels: (scope: SettingsScope, models: string[] | null) => Promise<void>;

  load: (binding?: ExecutionBinding, scope?: SettingsScope, options?: { readOnly?: boolean; preferCached?: boolean }) => Promise<void>;
  fillProviderThinking: (providerId: string, catalog: ThinkingCatalog) => Promise<void>;
  /**
   * Add (or replace, same provider+id) a model. If the provider already
   * exists, non-empty cfg fields update it and other models are kept.
   */
  addModel: (
    providerId: string,
    cfg: ProviderConfig,
    model: CustomModelDef
  ) => Promise<void>;
  /**
   * Fetch the provider's model list over HTTP (OpenAI-compatible / Google).
   * In mock (non-Tauri) mode returns a static sample list so the UI is usable.
   */
  fetchModels: (baseUrl: string, api: string, apiKey?: string, providerId?: string) => Promise<string[]>;
  /** Bulk-add many models to a provider in a single save. */
  addModels: (
    providerId: string,
    cfg: ProviderConfig,
    models: CustomModelDef[]
  ) => Promise<void>;
  /**
   * Reconcile a provider against a fetched list: add `add`, delete `remove`,
   * one save. Unlike `removeModel` this keeps a provider that ends up with no
   * models — the baseUrl/apiKey are still worth something, and an upstream that
   * momentarily lists nothing shouldn't cost the user their credentials.
   */
  syncModels: (
    providerId: string,
    cfg: ProviderConfig,
    add: CustomModelDef[],
    remove: string[]
  ) => Promise<void>;
  /** Update a provider's connection settings (baseUrl/api/apiKey); creates the
   * provider with no models if it doesn't exist yet. Models are preserved. */
  updateProvider: (providerId: string, cfg: ProviderConfig) => Promise<void>;
  /** Remove a whole provider (and all its models). */
  removeProvider: (providerId: string) => Promise<void>;
  /** Remove a model; drop only an otherwise-empty provider. */
  removeModel: (providerId: string, modelId: string, modelType?: ModelKind) => Promise<void>;
  /**
   * Edit an existing model. Handles provider/model ID renames atomically:
   * removes from the old location and upserts at the new one in a single save.
   * If baseUrl/apiKey are empty the old provider's values are inherited.
   */
  updateModel: (
    oldProviderId: string,
    oldModelId: string,
    newProviderId: string,
    cfg: ProviderConfig,
    model: CustomModelDef
  ) => Promise<void>;
  updateModelCapabilities: (
    providerId: string,
    modelId: string,
    capabilities: ChatCapabilities
  ) => Promise<void>;
}

const EMPTY: ModelsJson = { providers: {} };
const REMOTE_SNAPSHOT_TTL_MS = 60_000;
const enabledWrites = new Map<string, {
  generation: number;
  pending: NonNullable<PiModelsStore["pendingEnabledModels"]>;
  done: Promise<void>;
}>();

/**
 * Kept byte-faithful past the `providers` key: whatever we hold here is what
 * `save` writes back, so filling in defaults or dropping odd entries would
 * quietly rewrite the user's file. Reads defend themselves instead.
 */
function normalize(data: unknown): ModelsJson {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const d = data as ModelsJson;
    return { ...d, providers: d.providers ?? {} };
  }
  return structuredClone(EMPTY);
}

/**
 * A provider's own model definitions, or `[]`.
 *
 * `models` is absent from a credential-only override, and a hand-edited file
 * can hold something that isn't an array at all. pi would reject the latter,
 * but the UI still has to render rather than throw.
 */
export function providerModels(provider: CustomProvider | undefined): CustomModelDef[] {
  return Array.isArray(provider?.models) ? provider.models : [];
}

/**
 * The connection fields to persist, blanks omitted.
 *
 * pi types `baseUrl`/`api` as `String({ minLength: 1 })` and rejects the
 * *whole* models.json on a schema error, so writing `""` for a field the user
 * left blank would take every other provider down with it. An absent key is
 * the valid way to say "no override".
 */
function endpointFields(cfg: ProviderConfig): CustomProvider {
  return {
    ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    ...(cfg.api ? { api: cfg.api } : {}),
    ...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}),
  };
}

export const usePiModels = create<PiModelsStore>((set, get) => ({
  mock: false,
  loaded: false,
  loading: false,
  path: "",
  data: structuredClone(EMPTY),
  parseError: null,
  lastError: null,
  targetKey: "local",
  scope: "global",
  generation: 0,
  busy: false,
  remotePort: null,
  remoteSnapshot: null,
  remoteFreshUntil: 0,
  pendingEnabledModels: null,
  managementContext: null,

  load: async (binding, scope = "global", options) => {
    const previous = get();
    const generation = previous.generation + 1;
    const remote = binding?.kind === "ssh";
    const targetKey = modelConfigurationKey(binding);
    const sameTarget = previous.targetKey === targetKey;
    const sameScope = sameTarget && previous.scope === scope;
    if (sameScope && (previous.loading || previous.pendingEnabledModels || previous.busy)) return;
    // Reuse only the current in-memory snapshot. Explicit reload bypasses the TTL.
    const retain = remote && sameScope && options?.preferCached && previous.loaded && !!previous.remoteSnapshot;
    if (retain && !previous.lastError && previous.remoteFreshUntil > Date.now()) return;
    const pendingWrite = enabledWrites.get(targetKey)?.done;
    if (retain) {
      set({ generation, loading: true });
    } else {
      set({ generation, targetKey, scope, loaded: false, loading: true, busy: false, data: structuredClone(EMPTY),
        path: "", parseError: null, lastError: null, remotePort: null,
        remoteSnapshot: sameTarget ? previous.remoteSnapshot : null, remoteFreshUntil: 0,
        pendingEnabledModels: null, managementContext: null });
    }
    // A background read must never replace a more recent edit or its error.
    const canPublish = () => {
      const current = get();
      return current.generation === generation && (!retain || (!current.busy && !current.pendingEnabledModels &&
        current.remoteSnapshot === previous.remoteSnapshot && current.lastError === previous.lastError));
    };
    try {
      if (remote) {
        if (pendingWrite) await pendingWrite;
        if (get().generation !== generation) return;
        const target = getPort("createModelConfiguration")(binding);
        if (target.kind !== "ssh") throw new Error("remote-model-configuration-target-mismatch");
        const managementContext: ManagementContext = { binding, projectRoot: null, targetKey: piManagementTargetKey(binding, null),
          port: getPort("createPiManagement")(binding, null) };
        // The automatic check has a distinct CAS token. Overlap the two reads,
        // then obtain a new editable token only if alignment changed the file.
        const [initial, changed] = await Promise.all([
          target.port.read(scope),
          options?.readOnly ? false : ensureThinkingDefaults(binding),
        ]);
        if (!canPublish()) return;
        const snapshot = changed ? await target.port.read(scope) : initial;
        if (!canPublish()) return;
        set({ loaded: true, mock: false, data: snapshot.data, remoteSnapshot: snapshot,
          remoteFreshUntil: Date.now() + REMOTE_SNAPSHOT_TTL_MS, lastError: null,
          remotePort: target.port, managementContext });
        return;
      }
      if (!options?.readOnly) await ensureThinkingDefaults(binding);
      if (get().generation !== generation) return;
      const raw = await getPort("piConfiguration").readSettings("models");
      if (get().generation !== generation) return;
      const data = !raw.exists || !raw.content.trim() ? structuredClone(EMPTY) : normalize(JSON.parse(raw.content));
      set({ loaded: true, mock: getBackendKind() === "browser-preview", path: raw.path, data });
    } catch (error) {
      if (!canPublish()) return;
      if (retain) set({ lastError: String(error), remoteFreshUntil: 0 });
      else set({ loaded: false, parseError: String(error), lastError: String(error) });
    } finally {
      if (get().generation === generation) set({ loading: false });
    }
  },

  setRemoteEnabledModels: async (scope, models) => {
    const state = get();
    const { remotePort, remoteSnapshot, managementContext, generation, targetKey } = state;
    if (!state.loaded || state.busy || !remotePort || !remoteSnapshot || !managementContext) return;
    const existing = enabledWrites.get(targetKey);
    if (state.pendingEnabledModels && state.pendingEnabledModels.scope !== scope) {
      await existing?.done;
      if (get().generation === generation) await get().setRemoteEnabledModels(scope, models);
      return;
    }
    const pending = { scope, models };
    if (existing?.generation === generation) {
      existing.pending = pending;
      set({ pendingEnabledModels: pending, lastError: null });
      return existing.done;
    }

    const write = { generation, pending, done: Promise.resolve() };
    const flush = async () => {
      try {
        let snapshot = scope === state.scope ? remoteSnapshot : await remotePort.read(scope);
        let sent: typeof pending;
        do {
          sent = write.pending;
          snapshot = await remotePort.setEnabled(scope, snapshot.stateToken, sent.models);
          usePiManagement.getState().markDirty(scope, managementContext);
          if (get().generation === generation && scope === state.scope) {
            set({ remoteSnapshot: snapshot, remoteFreshUntil: Date.now() + REMOTE_SNAPSHOT_TTL_MS });
          }
        } while (write.pending !== sent);
        if (scope !== state.scope && get().generation === generation) {
          snapshot = await remotePort.read(state.scope);
          if (get().generation === generation) set({ data: snapshot.data, remoteSnapshot: snapshot,
            remoteFreshUntil: Date.now() + REMOTE_SNAPSHOT_TTL_MS });
        }
      } catch (error) {
        if (get().generation === generation) set({ lastError: String(error) });
      } finally {
        if (enabledWrites.get(targetKey) === write) enabledWrites.delete(targetKey);
        if (get().generation === generation) set({ pendingEnabledModels: null });
      }
    };
    enabledWrites.set(targetKey, write);
    write.done = Promise.resolve().then(flush);
    set({ pendingEnabledModels: pending, lastError: null });
    return write.done;
  },

  fillProviderThinking: async (providerId, catalog) => {
    const { data, parseError } = get();
    const provider = data.providers[providerId];
    if (parseError || !provider) return;
    const { count, models } = completeProviderThinking(providerId, provider, catalog);
    if (count) await save({ ...data, providers: { ...data.providers, [providerId]: { ...provider, models } } }, set, get);
  },

  addModel: async (providerId, cfg, model) => {
    const st = get();
    if (st.parseError) return; // never overwrite a file we couldn't parse
    // pi rejects the whole models.json if any entry has an empty id — refuse
    // to write one here so a single blank model can't blank the model list.
    if (!model.id || !model.id.trim()) return;
    const data = structuredClone(st.data);
    const existing = data.providers[providerId];
    const provider: CustomProvider = {
      ...(existing ?? {}),
      ...endpointFields(cfg),
      models: [...providerModels(existing)],
    };
    const models = provider.models!;
    const idx = models.findIndex((m) => modelKey(m) === modelKey(model));
    if (idx >= 0) models[idx] = model;
    else models.push(model);
    data.providers[providerId] = provider;
    await save(data, set, get);
  },

  fetchModels: async (baseUrl, api, apiKey, providerId) => {
    const state = get();
    if (state.targetKey !== "local") {
      if (!state.loaded || !state.remotePort || !providerId) throw new Error("remote-model-configuration-unavailable");
      return state.remotePort.fetchModels(state.scope, providerId);
    }
    return getPort("piConfiguration").fetchModels({ baseUrl, api, apiKey });
  },

  addModels: async (providerId, cfg, models) => {
    const st = get();
    if (st.parseError) return; // never overwrite a file we couldn't parse
    const clean = models.filter((m) => m.id && m.id.trim());
    if (clean.length === 0) return;
    const data = structuredClone(st.data);
    const existing = data.providers[providerId];
    const provider: CustomProvider = {
      ...(existing ?? {}),
      ...endpointFields(cfg),
      models: [...providerModels(existing)],
    };
    const next = provider.models!;
    const seen = new Set(next.map(modelKey));
    for (const m of clean) {
      if (seen.has(modelKey(m))) continue;
      seen.add(modelKey(m));
      next.push(m);
    }
    data.providers[providerId] = provider;
    await save(data, set, get);
  },

  syncModels: async (providerId, cfg, add, remove) => {
    const st = get();
    if (st.parseError) return; // never overwrite a file we couldn't parse
    const clean = add.filter((m) => m.id && m.id.trim());
    const drop = new Set(remove);
    if (clean.length === 0 && drop.size === 0) return;

    const data = structuredClone(st.data);
    const existing = data.providers[providerId];
    if (!existing) return; // sync only reconciles a provider that already exists
    const provider: CustomProvider = {
      ...existing,
      ...endpointFields(cfg),
      models: providerModels(existing).filter((m) => (m.type ?? "chat") !== "chat" || !drop.has(m.id)),
    };
    const models = provider.models!;
    const seen = new Set(models.map(modelKey));
    for (const m of clean) {
      if (seen.has(modelKey(m))) continue;
      seen.add(modelKey(m));
      models.push(m);
    }
    data.providers[providerId] = provider;
    await save(data, set, get);
  },

  updateProvider: async (providerId, cfg) => {
    const st = get();
    if (st.parseError) return;
    const data = structuredClone(st.data);
    const existing = data.providers[providerId];
    const remote = st.targetKey !== "local";
    const provider: CustomProvider = { ...(existing ?? {}), ...endpointFields(remote ? { baseUrl: cfg.baseUrl, api: cfg.api } : cfg) };
    // Unlike the other writers, this one is the provider editor: blanking a
    // field there means "clear the override", not "leave it alone".
    if (!cfg.baseUrl) delete provider.baseUrl;
    if (!cfg.api) delete provider.api;
    for (const group of ["imageModelOverrides", "classifierModelOverrides"] as const) {
      if (!Object.hasOwn(cfg, group)) continue;
      if (cfg[group] && Object.keys(cfg[group]).length) provider[group] = cfg[group];
      else delete provider[group];
    }
    data.providers[providerId] = provider;
    await save(data, set, get, remote && cfg.apiKey?.trim()
      ? [{ kind: "provider.apiKey", providerId, apiKey: cfg.apiKey.trim() }]
      : []);
  },

  removeProvider: async (providerId) => {
    const st = get();
    if (st.parseError) return;
    const data = structuredClone(st.data);
    delete data.providers[providerId];
    await save(data, set, get);
  },

  removeModel: async (providerId, modelId, modelType = "chat") => {
    const st = get();
    if (st.parseError) return;
    const data = structuredClone(st.data);
    const provider = data.providers[providerId];
    if (!provider) return;
    provider.models = providerModels(provider).filter((m) => m.id !== modelId || (m.type ?? "chat") !== modelType);
    if (provider.models.length === 0) delete provider.models;
    if (Object.keys(provider).length === 0) delete data.providers[providerId];
    await save(data, set, get);
  },

  updateModel: async (oldProviderId, oldModelId, newProviderId, cfg, model) => {
    const st = get();
    if (st.parseError) return;
    if (!model.id || !model.id.trim()) return;
    const data = structuredClone(st.data);

    // Snapshot the old provider before we potentially delete it, so we can fall
    // back to its baseUrl/api/apiKey when the user left those fields empty.
    const oldSnap = data.providers[oldProviderId]
      ? { ...data.providers[oldProviderId] }
      : undefined;

    // Remove old entry; drop the provider if it becomes empty
    const oldProvider = data.providers[oldProviderId];
    if (oldProvider) {
      oldProvider.models = providerModels(oldProvider).filter((m) => m.id !== oldModelId || (m.type ?? "chat") !== (model.type ?? "chat"));
      if (oldProvider.models.length === 0) delete oldProvider.models;
      if (Object.keys(oldProvider).length === 0) delete data.providers[oldProviderId];
    }

    // Upsert into the (possibly renamed) provider
    const existing = data.providers[newProviderId];
    const provider: CustomProvider = {
      ...(existing ?? {}),
      // A provider that doesn't exist yet inherits the old snapshot's
      // connection fields, so an unchanged baseUrl/api/apiKey isn't lost. An
      // existing one keeps its own — the snapshot belongs to a different entry.
      ...endpointFields(
        existing
          ? cfg
          : {
              baseUrl: cfg.baseUrl || oldSnap?.baseUrl || "",
              // A model needs *some* api; pi errors out without one.
              api: cfg.api || oldSnap?.api || "openai-completions",
              apiKey: cfg.apiKey || oldSnap?.apiKey,
            }
      ),
      models: [...providerModels(existing)],
    };
    const models = provider.models!;
    const idx = models.findIndex((m) => modelKey(m) === modelKey(model));
    if (idx >= 0) models[idx] = model;
    else models.push(model);
    data.providers[newProviderId] = provider;

    await save(data, set, get);
  },

  updateModelCapabilities: async (providerId, modelId, capabilities) => {
    const st = get();
    if (st.parseError || !providerId.trim() || !modelId.trim()) return;
    const data = structuredClone(st.data);
    const existingProvider = data.providers[providerId];
    const localIndex = providerModels(existingProvider).findIndex((model) => model.id === modelId && (model.type ?? "chat") === "chat");

    // Pi applies an existing modelOverrides entry after the model definition.
    const apply = (target: ModelCapabilityOverride) => {
      for (const key of CHAT_CAPABILITY_KEYS) {
        if (!Object.hasOwn(capabilities, key)) continue;
        if (key === "compat") {
          // The editor owns only these flags. Other provider options stay private.
          const next = { ...target.compat };
          for (const flag of THINKING_FLAGS) {
            const value = capabilities.compat?.[flag];
            if (value === undefined) delete next[flag];
            else next[flag] = value;
          }
          if (Object.keys(next).length) target.compat = next;
          else delete target.compat;
          continue;
        }
        if (capabilities[key] === undefined) delete target[key];
        else Object.assign(target, { [key]: capabilities[key] });
      }
    };
    if (existingProvider && localIndex >= 0 && !existingProvider.modelOverrides?.[modelId]) {
      apply(providerModels(existingProvider)[localIndex]);
    } else {
      const provider: CustomProvider = { ...(existingProvider ?? {}) };
      const sourceOverrides =
        provider.modelOverrides && typeof provider.modelOverrides === "object"
          ? provider.modelOverrides
          : {};
      const overrides = { ...sourceOverrides };
      const override = { ...(overrides[modelId] ?? {}) };
      apply(override);

      if (Object.keys(override).length > 0) overrides[modelId] = override;
      else delete overrides[modelId];
      if (Object.keys(overrides).length > 0) provider.modelOverrides = overrides;
      else delete provider.modelOverrides;

      if (Object.keys(provider).length > 0) data.providers[providerId] = provider;
      else delete data.providers[providerId];
    }

    await save(data, set, get);
  },
}));

async function save(
  next: ModelsJson,
  set: (partial: Partial<PiModelsStore>) => void,
  get: () => PiModelsStore,
  credentialChanges: ModelConfigurationChange[] = []
) {
  const state = get();
  if (!state.loaded || state.busy || state.parseError) return;
  const prev = state.data;
  if (state.targetKey !== "local") {
    const { remotePort, managementContext } = state;
    if (!remotePort || !managementContext) return;
    const pendingWrite = enabledWrites.get(state.targetKey)?.done;
    set({ busy: true, lastError: null });
    try {
      if (pendingWrite) await pendingWrite;
      const current = get();
      if (current.generation !== state.generation || !current.remoteSnapshot) return;
      const snapshot = await remotePort.mutate(state.scope, current.remoteSnapshot.stateToken,
        [...remoteModelChanges(prev, next), ...credentialChanges]);
      invalidateRemoteThinkingCheck();
      usePiManagement.getState().markDirty(state.scope, managementContext);
      if (get().generation === state.generation) set({ data: snapshot.data, remoteSnapshot: snapshot,
        remoteFreshUntil: Date.now() + REMOTE_SNAPSHOT_TTL_MS });
    } catch (error) {
      if (get().generation === state.generation) set({ lastError: String(error) });
    } finally {
      if (get().generation === state.generation) set({ busy: false });
    }
    return;
  }
  set({ data: next, busy: true });
  try {
    await getPort("piConfiguration").writeSettings("models", JSON.stringify(next, null, 2) + "\n", null);
    usePiSettings.setState({ dirtyRestart: true });
    const changedProviderIds = Object.keys(next.providers).filter(
      (id) => JSON.stringify(prev.providers[id]) !== JSON.stringify(next.providers[id]),
    );
    const deletedProviderIds = Object.keys(prev.providers).filter((id) => !(id in next.providers));
    removeAutomaticProviderSyncProviders(deletedProviderIds);
    queueAutomaticProviderSync(changedProviderIds);
    if (get().generation === state.generation) set({ lastError: null });
  } catch (error) {
    if (get().generation === state.generation) set({ data: prev, lastError: String(error) });
  } finally {
    if (get().generation === state.generation) set({ busy: false });
  }
}
