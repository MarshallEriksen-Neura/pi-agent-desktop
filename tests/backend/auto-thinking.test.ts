import assert from "node:assert/strict";
import test from "node:test";
import { configureBrowserBackend, resetBackendContainerForTests, type BackendPorts } from "../../src/lib/backend/composition/container";
import { createMockPiConfigurationPort } from "../../src/lib/backend/mock/pi-configuration";
import { createDesktopRemoteModelConfiguration } from "../../src/lib/backend/desktop/model-configuration";
import { alignThinking, ensureThinkingDefaults, invalidateRemoteThinkingCheck, rememberThinkingImport } from "../../src/lib/pi/auto-thinking";
import { indexThinkingModels, invalidateThinkingCatalog, loadThinkingCatalog, onThinkingCatalogChange,
  refreshThinkingCatalog, type ThinkingModel } from "../../src/lib/pi/thinking-catalog";
import type { ModelsJson } from "../../src/lib/pi/models";
import type { ExecutionBinding } from "../../src/lib/backend/ports/execution-target";

const local = { kind: "local", targetId: "local" } as const;
const opus: ThinkingModel = {
  provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-8", reasoning: true,
  thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: "max" }, compat: { forceAdaptiveThinking: true },
};
const lookup = indexThinkingModels([opus]);
const data = (): ModelsJson => ({ providers: { gateway: {
  api: opus.api, apiKey: "hidden", models: [{ id: opus.id, compat: { supportsTemperature: false }, maxTokens: 12345 }],
} } });

function installStorage(t: test.TestContext) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const items = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
  } });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else Reflect.deleteProperty(globalThis, "localStorage");
    resetBackendContainerForTests();
  });
  return items;
}

test("model upgrades update and retire only previously generated fields", () => {
  const config = data();
  const model = () => config.providers.gateway.models![0];
  model().thinkingLevelMap = { low: "custom", medium: null };
  const first = alignThinking(config, lookup, {});
  assert.equal(first.changes.length, 1);
  assert.deepEqual(alignThinking(config, lookup, first.history).changes, []);
  model().thinkingLevelMap!.xhigh = null;
  const update = indexThinkingModels([{ ...opus,
    thinkingLevelMap: { xhigh: "new", max: "deep", low: "low", medium: "medium" },
    compat: { supportsMidConvoEffort: true },
  }]);
  const result = alignThinking(config, update, first.history);
  assert.deepEqual(model().thinkingLevelMap, { low: "custom", medium: null, xhigh: null, max: "deep" });
  assert.deepEqual(model().compat, { supportsTemperature: false, supportsMidConvoEffort: true });
  assert.deepEqual(result.changes[0].fields.compat, { forceAdaptiveThinking: null, supportsMidConvoEffort: true });
  assert.equal(model().maxTokens, 12345);
  assert.doesNotMatch(JSON.stringify(result), /hidden|supportsTemperature|maxTokens/);
  assert.deepEqual(alignThinking(config, update, result.history).changes, []);
  assert.deepEqual(alignThinking(config, indexThinkingModels([]), result.history).changes, []);
  model().reasoning = false;
  assert.deepEqual(alignThinking(config, lookup, result.history).changes, []);
});

test("a disabled native capability retires only generated values and prevents gateway fallback", () => {
  const config = data();
  config.providers.gateway.models![0].thinkingLevelMap = { low: "manual" };
  const first = alignThinking(config, lookup, {});
  const disabled = indexThinkingModels([{ ...opus, provider: "other" }, { ...opus, reasoning: false }]);
  const next = alignThinking(config, disabled, first.history);
  assert.equal(next.changes.length, 1);
  assert.deepEqual(config.providers.gateway.models![0], {
    id: opus.id, thinkingLevelMap: { low: "manual" }, compat: { supportsTemperature: false }, maxTokens: 12345,
  });
  assert.deepEqual(alignThinking(config, disabled, next.history).changes, []);
});

test("concurrent starts share one catalog and one CAS write, refresh picks up a new Pi catalog", async (t) => {
  const history = installStorage(t);
  const port = createMockPiConfigurationPort();
  await port.writeSettings("models", JSON.stringify(data()), null);
  let probes = 0;
  let writes = 0;
  port.listThinkingModels = async () => { probes++; return [opus]; };
  const commit = port.compareAndWriteModels!;
  port.compareAndWriteModels = async (expected, content) => { writes++; await commit(expected, content); };
  configureBrowserBackend({ piConfiguration: port } as BackendPorts);
  await Promise.all([ensureThinkingDefaults(), ensureThinkingDefaults()]);
  assert.equal(await ensureThinkingDefaults(), false);
  assert.equal(probes, 1);
  assert.equal(writes, 1);
  assert.doesNotMatch(JSON.stringify([...history]), /hidden|supportsTemperature|maxTokens/);
  port.listThinkingModels = async () => [{ ...opus, thinkingLevelMap: { max: "new" } }];
  invalidateThinkingCatalog(port);
  assert.equal(await ensureThinkingDefaults(), true);
  const saved = JSON.parse((await port.readSettings("models")).content);
  assert.deepEqual(saved.providers.gateway.models[0].thinkingLevelMap, { max: "new" });
  assert.equal(saved.providers.gateway.apiKey, "hidden");
  assert.equal(writes, 2);
});

test("refresh stays off the startup path, coalesces and keeps user overrides", async (t) => {
  installStorage(t);
  const port = createMockPiConfigurationPort();
  const config = data();
  config.providers.gateway.models![0].thinkingLevelMap = { low: null };
  await port.writeSettings("models", JSON.stringify(config), null);
  port.listThinkingModels = async () => [opus];
  let release!: (rows: ThinkingModel[]) => void;
  const network = new Promise<ThinkingModel[]>((resolve) => { release = resolve; });
  port.refreshThinkingModels = () => network;
  configureBrowserBackend({ piConfiguration: port } as BackendPorts);
  const events: string[] = [];
  const stop = onThinkingCatalogChange((read) => events.push(read("gateway", opus.api, opus.id)?.thinkingLevelMap?.max ?? ""));
  t.after(stop);
  const refreshing = refreshThinkingCatalog(port);
  assert.equal(refreshing, refreshThinkingCatalog(port));
  assert.equal(await ensureThinkingDefaults(), true);
  const saved = async () => JSON.parse((await port.readSettings("models")).content).providers.gateway.models[0];
  assert.equal((await saved()).thinkingLevelMap.max, "max");
  release([{ ...opus, thinkingLevelMap: { low: "low", max: "new" } }]);
  assert.equal(await refreshing, true);
  assert.deepEqual(events, ["new"]);
  assert.equal(await ensureThinkingDefaults(), true);
  assert.deepEqual((await saved()).thinkingLevelMap, { low: null, max: "new" });
  port.refreshThinkingModels = async () => { throw new Error("offline"); };
  assert.equal(await refreshThinkingCatalog(port), false);
  port.refreshThinkingModels = async () => null;
  assert.equal(await refreshThinkingCatalog(port), false);
  assert.equal(await ensureThinkingDefaults(), false);
  assert.deepEqual(events, ["new"]);
});

test("late offline reads and obsolete CLI refreshes never replace a newer catalog", async () => {
  const port = createMockPiConfigurationPort();
  let release!: (rows: ThinkingModel[]) => void;
  const delayed = new Promise<ThinkingModel[]>((resolve) => { release = resolve; });
  port.listThinkingModels = () => delayed;
  const read = loadThinkingCatalog(port);
  port.refreshThinkingModels = async () => [opus];
  await refreshThinkingCatalog(port);
  release([]);
  assert.equal((await read)?.("gateway", opus.api, opus.id)?.id, opus.id);
  port.refreshThinkingModels = async () => [opus];
  const old = refreshThinkingCatalog(port);
  invalidateThinkingCatalog(port);
  assert.equal(await old, false);
  assert.equal(await loadThinkingCatalog(port), null);
});

test("CAS conflicts, failed catalog reads and broken JSON do not block startup or claim ownership", async (t) => {
  const history = installStorage(t);
  const port = createMockPiConfigurationPort();
  configureBrowserBackend({ piConfiguration: port } as BackendPorts);
  await port.writeSettings("models", "{", null);
  assert.equal(await ensureThinkingDefaults(), false);
  assert.equal((await port.readSettings("models")).content, "{");
  await port.writeSettings("models", JSON.stringify(data()), null);
  port.listThinkingModels = async () => { throw new Error("offline"); };
  assert.equal(await ensureThinkingDefaults(), false);
  port.listThinkingModels = async () => [opus];
  const commit = port.compareAndWriteModels!;
  port.compareAndWriteModels = async (old, content) => {
    await port.writeSettings("models", "{}", null);
    await commit(old, content);
  };
  assert.equal(await ensureThinkingDefaults(), false);
  assert.equal((await port.readSettings("models")).content, "{}");
  assert.equal(history.size, 0);
});

test("declining catalog import keeps the model manual across subsequent launches", async (t) => {
  installStorage(t);
  const port = createMockPiConfigurationPort();
  const config = data();
  await port.writeSettings("models", JSON.stringify(config), null);
  const file = await port.readSettings("models");
  configureBrowserBackend({ piConfiguration: port } as BackendPorts);
  rememberThinkingImport(local, "global", file.path, "gateway", config.providers.gateway, [opus.id], null);
  assert.equal(await ensureThinkingDefaults(), false);
  assert.equal((await port.readSettings("models")).content, file.content);
});

test("newly imported models follow future Pi updates without overriding edited values", async (t) => {
  installStorage(t);
  const port = createMockPiConfigurationPort();
  const config = data();
  const model = config.providers.gateway.models![0];
  model.reasoning = true;
  model.thinkingLevelMap = { ...opus.thinkingLevelMap, max: "custom-max" };
  await port.writeSettings("models", JSON.stringify(config), null);
  const file = await port.readSettings("models");
  rememberThinkingImport(local, "global", file.path, "gateway", config.providers.gateway, [opus.id], lookup);
  port.listThinkingModels = async () => [{ ...opus, thinkingLevelMap: { xhigh: "new", max: "updated" } }];
  configureBrowserBackend({ piConfiguration: port } as BackendPorts);
  assert.equal(await ensureThinkingDefaults(), true);
  const saved = JSON.parse((await port.readSettings("models")).content).providers.gateway.models[0];
  assert.deepEqual(saved.thinkingLevelMap, { xhigh: "new", max: "custom-max" });
  assert.deepEqual(saved.compat, { supportsTemperature: false, forceAdaptiveThinking: true });
});

test("SSH auto alignment pins the server, uses the effective scope and patches only thinking fields", async (t) => {
  installStorage(t);
  const binding: Extract<ExecutionBinding, { kind: "ssh" }> = {
    kind: "ssh", profileId: "p", profileRevision: 1, remoteCwd: "/repo", hostAlias: "example",
    launcherProtocolVersion: 1, expectedServerId: "553b5d41-28f6-498f-aeb3-3d90f67bbd06",
  };
  const requests: Record<string, unknown>[] = [];
  const remote = createDesktopRemoteModelConfiguration(binding, {
    async invoke<T>(_name: string, args?: Record<string, unknown>) {
      requests.push(args!.request as Record<string, unknown>);
      return { ok: true, result: { scope: "project", stateToken: "token", data: data() } } as T;
    },
  });
  const port = createMockPiConfigurationPort();
  port.listThinkingModels = async () => [opus];
  configureBrowserBackend({ piConfiguration: port, createModelConfiguration: () => ({ kind: "ssh", port: remote }) } as unknown as BackendPorts);
  assert.equal(await ensureThinkingDefaults(binding), true);
  assert.equal(requests.length, 2);
  assert.ok(requests.every((r) => r.automaticThinking && r.expectedServerId === binding.expectedServerId));
  assert.equal(requests[0].scope, "global");
  assert.equal(requests[1].scope, "project");
  assert.equal(requests[1].expectedState, "token");
  assert.deepEqual(requests[1].changes, [{ kind: "model.edit", providerId: "gateway", modelType: "chat", modelId: opus.id,
    fields: { reasoning: true, thinkingLevelMap: opus.thinkingLevelMap, compat: opus.compat } }]);
  assert.equal(await ensureThinkingDefaults({ ...binding, remoteTaskId: "next" }), false);
  assert.equal(requests.length, 2, "a new task on the same target skips the repeated SSH check");
  invalidateThinkingCatalog(port);
  await ensureThinkingDefaults(binding);
  assert.equal(requests.length, 4, "a different catalog requires realignment");
  await ensureThinkingDefaults({ ...binding, remoteCwd: "/elsewhere" });
  assert.equal(requests.length, 6, "a different project has its own configuration");
});

test("SSH checks expire, retry failures and honor model edits", async (t) => {
  installStorage(t);
  const binding = { kind: "ssh", profileId: "p", profileRevision: 1, remoteCwd: "/repo",
    hostAlias: "example", launcherProtocolVersion: 1 } as const;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let reads = 0;
  const port = createMockPiConfigurationPort();
  port.listThinkingModels = async () => [opus];
  const remote = {
    readActiveThinking: async () => {
      if (++reads === 1) throw new Error("offline");
      return { scope: "global", data: { providers: {} } };
    },
    writeActiveThinking: async () => assert.fail("nothing needs editing"),
  };
  configureBrowserBackend({ piConfiguration: port, createModelConfiguration: () => ({ kind: "ssh", port: remote }) } as unknown as BackendPorts);
  await ensureThinkingDefaults(binding);
  await ensureThinkingDefaults(binding);
  await ensureThinkingDefaults(binding);
  assert.equal(reads, 2);
  invalidateRemoteThinkingCheck();
  await ensureThinkingDefaults(binding);
  assert.equal(reads, 3);
  now += 60_001;
  await ensureThinkingDefaults(binding);
  assert.equal(reads, 4);
  await ensureThinkingDefaults({ ...binding, expectedServerId: "other" });
  assert.equal(reads, 5);
});
