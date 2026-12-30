import { getBackendKind, getPort } from "../backend/composition/container";
import type { ExecutionBinding } from "../backend/ports/execution-target";
import type { ModelConfigurationChange, ModelFields } from "../backend/ports/model-configuration";
import type { CustomModelDef, CustomProvider, ModelsJson, ThinkingLevelMap } from "./models";
import { fillThinking, loadThinkingCatalog, THINKING_FLAGS, type ThinkingCatalog, type ThinkingCompat } from "./thinking-catalog";

// Remember only Pi's contributions. Never persist provider snapshots or credentials.
type Generated = { reasoning?: true; thinkingLevelMap?: ThinkingLevelMap; compat?: ThinkingCompat };
type History = Record<string, Generated | false>;
type Edit = Extract<ModelConfigurationChange, { kind: "model.edit" }>;
const pending = new Map<string, Promise<boolean>>();
// Keep only the last verified target and catalog identity. Pi still loads the
// actual models on every start. External edits get reconciled on the next check.
const REMOTE_CHECK_TTL_MS = 60_000;
let lastCheck: { key: string; catalog: Promise<ThinkingCatalog | null>; expires: number } | undefined;
let editRevision = 0;

export function invalidateRemoteThinkingCheck() {
  ++editRevision;
  lastCheck = undefined;
}

// Bound read latency before launching a session. Never abandon an in-progress write.
async function readBeforeStart<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("thinkingCatalogTimeout")), 8000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function historyKey(binding: ExecutionBinding, scope: string, path: string) {
  const target = binding.kind === "local" ? ["local", path] : ["ssh", binding.profileId, binding.profileRevision,
    scope, scope === "project" ? binding.remoteCwd : ""];
  return "pi-desktop.auto-thinking.v1:" + JSON.stringify(target);
}

function readHistory(key: string): History {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Without history, fill missing values only. */ }
  return {};
}

function writeHistory(key: string, history: History) {
  try {
    const content = JSON.stringify(history);
    if (content !== localStorage.getItem(key)) localStorage.setItem(key, content);
  } catch { /* Existing configuration stays authoritative on the next run. */ }
}

const identity = (providerId: string, provider: CustomProvider, model: CustomModelDef) =>
  JSON.stringify([providerId, model.api ?? provider.api, model.id]);

// Remove only unchanged generated fields before reapplying the current catalog.
function manualFields(model: CustomModelDef, prior?: Generated): CustomModelDef {
  if (!prior) return model;
  const base = { ...model };
  if (prior.reasoning === true && base.reasoning === true) delete base.reasoning;
  if (prior.thinkingLevelMap && model.thinkingLevelMap) {
    const map = { ...model.thinkingLevelMap };
    for (const level of Object.keys(map) as (keyof ThinkingLevelMap)[]) {
      if (map[level] === prior.thinkingLevelMap[level]) delete map[level];
    }
    if (Object.keys(map).length) base.thinkingLevelMap = map;
    else delete base.thinkingLevelMap;
  }
  if (prior.compat && model.compat) {
    const compat = { ...model.compat };
    for (const key of THINKING_FLAGS) if (compat[key] === prior.compat[key]) delete compat[key];
    if (Object.keys(compat).length) base.compat = compat;
    else delete base.compat;
  }
  return base;
}

function contributions(base: CustomModelDef, next: CustomModelDef): Generated {
  const generated: Generated = {};
  if (base.reasoning === undefined && next.reasoning) generated.reasoning = true;
  for (const level of Object.keys(next.thinkingLevelMap ?? {}) as (keyof ThinkingLevelMap)[]) {
    if (base.thinkingLevelMap?.[level] === undefined) (generated.thinkingLevelMap ??= {})[level] = next.thinkingLevelMap?.[level];
  }
  for (const flag of THINKING_FLAGS) {
    const value = next.compat?.[flag];
    if (base.compat?.[flag] === undefined && typeof value === "boolean") (generated.compat ??= {})[flag] = value;
  }
  return generated;
}

function changedFields(before: CustomModelDef, after: CustomModelDef): ModelFields {
  const fields: ModelFields = {};
  if (before.reasoning !== after.reasoning) fields.reasoning = after.reasoning ?? null;
  const levels = new Set([...Object.keys(before.thinkingLevelMap ?? {}), ...Object.keys(after.thinkingLevelMap ?? {})]);
  for (const level of levels as Set<keyof ThinkingLevelMap>) {
    if (before.thinkingLevelMap?.[level] !== after.thinkingLevelMap?.[level]) {
      fields.thinkingLevelMap = after.thinkingLevelMap ?? null;
      break;
    }
  }
  for (const key of THINKING_FLAGS) {
    if (before.compat?.[key] !== after.compat?.[key]) (fields.compat ??= {})[key] = after.compat?.[key] ?? null;
  }
  return fields;
}

// Mutate a private, freshly read snapshot only. The caller commits it with CAS.
export function alignThinking(data: ModelsJson, catalog: ThinkingCatalog, previous: History) {
  const history: History = {};
  const changes: Edit[] = [];
  for (const [providerId, provider] of Object.entries(data.providers)) {
    if (!Array.isArray(provider?.models)) continue;
    const seen = new Set<string>();
    for (const [i, model] of provider.models.entries()) {
      if (!model || (model.type ?? "chat") !== "chat" || typeof model.id !== "string") continue;
      if (seen.has(model.id)) throw new Error("Duplicate chat model");
      seen.add(model.id);
      const key = identity(providerId, provider, model);
      const prior = previous[key];
      const source = catalog(providerId, model.api ?? provider.api, model.id);
      const invalid = [model.compat, model.thinkingLevelMap, provider.compat, provider.modelOverrides, provider.modelOverrides?.[model.id]]
        .some((v) => v !== undefined && (!v || typeof v !== "object" || Array.isArray(v)));
      if (invalid || !source || prior === false || model.reasoning === false || provider.modelOverrides?.[model.id]?.reasoning === false) {
        if (prior !== undefined) history[key] = prior;
        continue;
      }
      const base = manualFields(model, prior);
      const next = fillThinking(base, provider, source);
      const owned = contributions(base, next);
      if (Object.keys(owned).length) history[key] = owned;
      const fields = changedFields(model, next);
      if (!Object.keys(fields).length) continue;
      provider.models[i] = next;
      changes.push({ kind: "model.edit", modelType: "chat", providerId, modelId: model.id, fields });
    }
  }
  return { history, changes };
}

/** Record imports only after the user's save succeeds. A declined import stays manual. */
export function rememberThinkingImport(binding: ExecutionBinding, scope: string, path: string,
  providerId: string, provider: CustomProvider, ids: string[], catalog: ThinkingCatalog | null) {
  const key = historyKey(binding, scope, path);
  const history = readHistory(key);
  const selected = new Set(ids);
  for (const model of provider.models ?? []) {
    if ((model.type ?? "chat") !== "chat" || !selected.has(model.id)) continue;
    const id = identity(providerId, provider, model);
    if (!catalog) { history[id] = false; continue; }
    delete history[id];
    const source = catalog(providerId, model.api ?? provider.api, model.id);
    if (!source) continue;
    const minimal = { id: model.id };
    const generated = contributions(minimal, fillThinking(minimal, provider, source));
    const owned = contributions(manualFields(model, generated), model);
    if (Object.keys(owned).length) history[id] = owned;
  }
  writeHistory(key, history);
}

async function sync(binding: ExecutionBinding, targetKey: string): Promise<boolean> {
  const config = getPort("piConfiguration");
  if (!config.listThinkingModels) return false;
  if (binding.kind === "local") {
    if (!config.compareAndWriteModels) return false;
    const file = await readBeforeStart(config.readSettings("models"));
    if (!file.exists || !file.content.trim()) return false;
    const data: ModelsJson = JSON.parse(file.content, (_key, value) => {
      if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        throw new Error("Unsafe numeric model setting");
      }
      return value;
    });
    if (!data?.providers || !Object.values(data.providers).some((p) => Array.isArray(p?.models) && p.models.length)) return false;
    const catalog = await readBeforeStart(loadThinkingCatalog(config));
    if (!catalog) return false;
    const key = historyKey(binding, "global", file.path);
    const { history, changes } = alignThinking(data, catalog, readHistory(key));
    if (changes.length) await config.compareAndWriteModels(file.content, JSON.stringify(data, null, 2) + "\n");
    writeHistory(key, history);
    return changes.length > 0;
  }
  const lookup = loadThinkingCatalog(config);
  if (lastCheck?.key === targetKey && lastCheck.catalog === lookup && lastCheck.expires > Date.now()) return false;
  const revision = editRevision;
  const target = getPort("createModelConfiguration")(binding);
  if (target.kind !== "ssh" || !target.port.readActiveThinking || !target.port.writeActiveThinking) return false;
  const [catalog, snapshot] = await readBeforeStart(Promise.all([lookup, target.port.readActiveThinking()]));
  if (!catalog) return false;
  const key = historyKey(binding, snapshot.scope, "");
  const previous = readHistory(key);
  const { history, changes } = alignThinking(structuredClone(snapshot.data), catalog, previous);
  let current = snapshot;
  // Stay below the launcher's 64 KiB management request limit, including the envelope.
  const encoder = new TextEncoder();
  let batch: Edit[] = [];
  let bytes = 0;
  for (const change of changes) {
    const size = encoder.encode(JSON.stringify(change)).length + 1;
    if (batch.length && bytes + size > 48 * 1024) {
      current = await target.port.writeActiveThinking(snapshot.scope, current.stateToken, batch);
      // A conflict on a later batch must not turn prior successful writes into manual overrides.
      for (const edit of batch) {
        const provider = snapshot.data.providers[edit.providerId];
        const model = provider.models?.find((m) => m.id === edit.modelId && (m.type ?? "chat") === "chat");
        if (!model) continue;
        const id = identity(edit.providerId, provider, model);
        if (history[id]) previous[id] = history[id];
        else delete previous[id];
      }
      writeHistory(key, previous);
      bytes = 0;
      batch = [];
    }
    batch.push(change);
    bytes += size;
  }
  if (batch.length) await target.port.writeActiveThinking(snapshot.scope, current.stateToken, batch);
  writeHistory(key, history);
  if (revision === editRevision) {
    lastCheck = { key: targetKey, catalog: lookup, expires: Date.now() + REMOTE_CHECK_TTL_MS };
  }
  return changes.length > 0;
}

/** An unavailable catalog, old launcher, or concurrent edit must never prevent chat startup. */
export function ensureThinkingDefaults(binding: ExecutionBinding = { kind: "local", targetId: "local" }): Promise<boolean> {
  if (getBackendKind() === "unconfigured") return Promise.resolve(false);
  const key = binding.kind === "local" ? "local" : JSON.stringify([binding.profileId, binding.profileRevision,
    binding.hostAlias, binding.launcherProtocolVersion, binding.remoteCwd, binding.expectedServerId]);
  const running = pending.get(key);
  if (running) return running;
  const operation = sync(binding, key).catch(() => {
    console.warn("Pi thinking defaults were not applied. Will retry on the next start.");
    return false;
  }).finally(() => { pending.delete(key); });
  pending.set(key, operation);
  return operation;
}
