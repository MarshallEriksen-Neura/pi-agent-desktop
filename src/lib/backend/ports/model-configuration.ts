import type { ExecutionBinding } from "./execution-target";
import type { PiConfigurationPort } from "./pi-configuration";
import type { CustomModelDef, CustomProvider, ModelKind, ModelsJson } from "../../pi/models";
import type { SettingsScope } from "../../pi/settings";
import { THINKING_FLAGS, type ThinkingFlag } from "../../pi/thinking-catalog";

/** Sessions may share a model catalog only within one pinned server and project. */
export function modelConfigurationKey(binding?: ExecutionBinding): string {
  return binding?.kind === "ssh" ? JSON.stringify([binding.profileId, binding.profileRevision,
    binding.hostAlias, binding.launcherProtocolVersion, binding.remoteCwd, binding.expectedServerId]) : "local";
}

/** A provider can use the same ID for different model catalogs. */
export function modelKey(model: Pick<CustomModelDef, "type" | "id">): string {
  return (model.type ?? "chat") + ":" + model.id;
}

export type EditableModel = Pick<CustomModelDef,
  "id" | "type" | "api" | "output" | "samplingParamsByThinkingLevel" | "name" | "reasoning" | "thinkingLevelMap" | "input" | "contextWindow" | "maxTokens">;
export type ModelFields = { [K in Exclude<keyof EditableModel, "id">]?: EditableModel[K] | null } & {
  compat?: Partial<Record<ThinkingFlag, boolean | null>>;
};
export const CHAT_CAPABILITY_KEYS = ["reasoning", "thinkingLevelMap", "contextWindow", "maxTokens", "compat", "input"] as const;
export type ChatCapabilities = Pick<CustomModelDef, typeof CHAT_CAPABILITY_KEYS[number]>;
export type ModelConfigurationChange =
  | { kind: "provider.remove"; providerId: string }
  | { kind: "provider.edit"; providerId: string; baseUrl: string | null; api: string | null }
  /** Explicit, write-only credential update; never produced by snapshot diffing. */
  | { kind: "provider.apiKey"; providerId: string; apiKey: string }
  | { kind: "model.remove"; modelType: ModelKind; providerId: string; modelId: string }
  | { kind: "model.edit"; modelType: ModelKind; providerId: string; modelId: string; fields: ModelFields }
  | { kind: "model.override"; providerId: string; modelId: string; group: "imageModelOverrides" | "classifierModelOverrides";
      fields: Pick<ModelFields, "name" | "input" | "output"> }
  | { kind: "model.capabilities"; providerId: string; modelId: string;
      fields: Pick<ModelFields, keyof ChatCapabilities> };

/** Never includes apiKey, OAuth, headers, commands, environment or raw config. */
export interface RemoteModelSnapshot {
  scope: SettingsScope;
  stateToken: string;
  data: { providers: Record<string, Pick<CustomProvider, "baseUrl" | "api" | "compat" | "models" | "modelOverrides" | "imageModelOverrides" | "classifierModelOverrides"> & {
    /** Keeps hidden remote fields alive when the last visible model is removed. */
    remoteManaged: true;
  }> };
  enabledModels: { global: string[] | null; project: string[] | null };
  /** Present when Pi starts with the isolated project agent directory. */
  projectAgent?: { enabledModels: string[] | null } | null;
}

export function remoteEnabledModels(
  snapshot: RemoteModelSnapshot,
  pending?: { scope: SettingsScope; models: string[] | null } | null,
): string[] | null {
  const enabled = snapshot.enabledModels;
  const project = pending?.scope === "project" ? pending.models : enabled.project;
  const global = pending?.scope === "global" ? pending.models : enabled.global;
  return project ?? (snapshot.projectAgent ? snapshot.projectAgent.enabledModels : global);
}
export interface RemoteModelConfigurationPort {
  readActiveThinking?(): Promise<RemoteModelSnapshot>;
  writeActiveThinking?(scope: SettingsScope, expectedState: string, changes: ModelConfigurationChange[]): Promise<RemoteModelSnapshot>;
  read(scope: SettingsScope): Promise<RemoteModelSnapshot>;
  mutate(scope: SettingsScope, expectedState: string, changes: ModelConfigurationChange[]): Promise<RemoteModelSnapshot>;
  setEnabled(scope: SettingsScope, expectedState: string, enabledModels: string[] | null): Promise<RemoteModelSnapshot>;
  fetchModels(scope: SettingsScope, providerId: string): Promise<string[]>;
}
export type ModelConfigurationTarget =
  | { kind: "local"; port: PiConfigurationPort }
  | { kind: "ssh"; port: RemoteModelConfigurationPort };
export type ModelConfigurationPortFactory = (binding: ExecutionBinding) => ModelConfigurationTarget;

const MODEL_FIELDS = ["name", "reasoning", "thinkingLevelMap", "input", "contextWindow", "maxTokens"] as const;
function modelFields(model: Partial<EditableModel>, previous?: Partial<EditableModel>): ModelFields {
  const optional = (["type", "api", "output", "samplingParamsByThinkingLevel"] as const)
    .filter((key) => model[key] !== undefined || previous?.[key] !== undefined);
  return Object.fromEntries([...MODEL_FIELDS, ...optional].map((key) => [key, model[key] ?? null])) as ModelFields;
}

function thinkingChanges(before?: ChatCapabilities, after?: ChatCapabilities): ModelFields["compat"] {
  const changes: ModelFields["compat"] = {};
  for (const key of THINKING_FLAGS) {
    const next = after?.compat?.[key];
    if (next !== before?.compat?.[key] && (typeof next === "boolean" || next === undefined)) changes[key] = next ?? null;
  }
  return Object.keys(changes).length ? changes : undefined;
}

/** Diff only editable fields; the remote host merges these into its own config. */
export function remoteModelChanges(before: ModelsJson, after: ModelsJson): ModelConfigurationChange[] {
  const changes: ModelConfigurationChange[] = [];
  for (const id of Object.keys(before.providers)) {
    if (!Object.hasOwn(after.providers, id)) changes.push({ kind: "provider.remove", providerId: id });
  }
  for (const [providerId, provider] of Object.entries(after.providers)) {
    const old = before.providers[providerId];
    if (!old || old.baseUrl !== provider.baseUrl || old.api !== provider.api) {
      changes.push({ kind: "provider.edit", providerId, baseUrl: provider.baseUrl || null, api: provider.api || null });
    }
    const oldModels = new Map((old?.models ?? []).map((model) => [modelKey(model), model]));
    const nextModels = new Map((provider.models ?? []).map((model) => [modelKey(model), model]));
    for (const [key, model] of oldModels) {
      if (!nextModels.has(key)) changes.push({ kind: "model.remove", providerId, modelId: model.id, modelType: model.type ?? "chat" });
    }
    for (const [key, model] of nextModels) {
      const previous = oldModels.get(key);
      const fields = modelFields(model, previous);
      const compat = (model.type ?? "chat") === "chat" && thinkingChanges(previous, model);
      if (compat) fields.compat = compat;
      if (!previous || JSON.stringify(fields) !== JSON.stringify(modelFields(previous, model))) {
        changes.push({ kind: "model.edit", providerId, modelId: model.id, modelType: model.type ?? "chat", fields });
      }
    }
    for (const group of ["imageModelOverrides", "classifierModelOverrides"] as const) {
      const current = provider[group] ?? {};
      const previous = old?.[group] ?? {};
      for (const modelId of new Set([...Object.keys(current), ...Object.keys(previous)])) {
        const item = current[modelId];
        if (JSON.stringify(item) === JSON.stringify(previous[modelId])) continue;
        changes.push({ kind: "model.override", providerId, modelId, group, fields: {
          name: item?.name ?? null, input: item?.input ?? null,
          ...(group === "imageModelOverrides" ? { output: item?.output ?? null } : {}),
        } });
      }
    }
    const overrides = provider.modelOverrides ?? {};
    const oldOverrides = old?.modelOverrides ?? {};
    for (const modelId of new Set([...Object.keys(overrides), ...Object.keys(oldOverrides)])) {
      const changed = CHAT_CAPABILITY_KEYS.filter((key) => key !== "compat" &&
        JSON.stringify(overrides[modelId]?.[key]) !== JSON.stringify(oldOverrides[modelId]?.[key]));
      const compat = thinkingChanges(oldOverrides[modelId], overrides[modelId]);
      if (changed.length || compat) {
        const fields: ModelFields = Object.fromEntries(changed.map((key) => [key, overrides[modelId]?.[key] ?? null]));
        if (compat) fields.compat = compat;
        changes.push({ kind: "model.capabilities", providerId, modelId, fields });
      }
    }
  }
  return changes;
}
