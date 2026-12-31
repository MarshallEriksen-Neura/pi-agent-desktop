import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_TASK_ID } from "../../src/lib/backend/ports/pi-process";
import { MockPiProcessPort } from "../../src/lib/backend/mock/pi-process";
import { createBrowserBackendPorts } from "../../src/lib/backend/composition/browser";
import { configureBrowserBackend, resetBackendContainerForTests } from "../../src/lib/backend/composition/container";
import type { RemoteModelSnapshot } from "../../src/lib/backend/ports/model-configuration";
import { usePiModels } from "../../src/lib/pi/models";
import { usePiManagement } from "../../src/lib/pi/management";
import type {
  PiProcessExit,
  PiProcessPort,
  PiProcessStartOptions,
} from "../../src/lib/backend/ports/pi-process";
import { configurePiClientForTests, resetPiClientForTests } from "../../src/lib/pi/client";
import { getPiStore, resetPiStoreForTests } from "../../src/lib/pi/store";
import type { PiCommand, PiModel, ThinkingLevel } from "../../src/lib/pi/protocol";

const TASK = DEFAULT_TASK_ID;
const MODELS: PiModel[] = [
  { provider: "test", id: "reasoning", name: "Reasoning", reasoning: true },
  { provider: "test", id: "plain", name: "Plain", reasoning: false },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferredSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

class ThinkingProcess implements PiProcessPort {
  readonly taskId = TASK;
  currentModel = MODELS[0];
  thinkingLevel: ThinkingLevel = "medium";
  activeControlWrites = 0;
  maxConcurrentControlWrites = 0;
  readonly controlLog: string[] = [];
  nextLevelsDelayMs = 0;
  holdNextLevels: { started: () => void; release: Promise<void> } | null = null;
  holdCommands: Promise<void> | null = null;
  failNextLevels = false;
  ignoreNextModelWrite = false;
  private line: ((line: string) => void) | null = null;

  async start(_options?: PiProcessStartOptions): Promise<void> {}
  async stop(): Promise<void> {}

  onLine(handler: (line: string) => void): () => void {
    this.line = handler;
    return () => {
      this.line = null;
    };
  }

  onStderr(): () => void {
    return () => undefined;
  }

  onExit(_handler: (exit: PiProcessExit) => void): () => void {
    return () => undefined;
  }

  private levels(): ThinkingLevel[] {
    return this.currentModel.id === "plain" ? ["off"] : ["off", "low", "medium", "high"];
  }

  changeLevel(level: ThinkingLevel) {
    this.thinkingLevel = level;
    this.line?.(JSON.stringify({ type: "thinking_level_changed", level }));
  }

  private respond(command: PiCommand & { id?: string }, data?: unknown): void {
    this.line?.(
      JSON.stringify({
        type: "response",
        command: command.type,
        success: true,
        id: command.id,
        data,
      })
    );
  }

  async send(raw: PiCommand): Promise<void> {
    const command = raw as PiCommand & { id?: string };
    if (command.type === "get_commands" && this.holdCommands) await this.holdCommands;
    if (command.type === "set_model" || command.type === "set_thinking_level") {
      this.activeControlWrites++;
      this.maxConcurrentControlWrites = Math.max(
        this.maxConcurrentControlWrites,
        this.activeControlWrites
      );
      this.controlLog.push(
        command.type === "set_model"
          ? `model:${command.modelId}`
          : `thinking:${command.level}`
      );

      if (command.type === "set_model") {
        await sleep(command.modelId === "reasoning" ? 20 : 1);
        if (this.ignoreNextModelWrite) {
          this.ignoreNextModelWrite = false;
        } else {
          this.currentModel = MODELS.find((model) => model.id === command.modelId)!;
          if (!this.levels().includes(this.thinkingLevel)) {
            this.thinkingLevel = this.levels().at(-1)!;
          }
        }
      } else {
        await sleep(command.level === "low" ? 20 : 1);
        const supported = this.levels();
        this.thinkingLevel = supported.includes(command.level)
          ? command.level
          : supported.at(-1)!;
      }

      this.activeControlWrites--;
      this.respond(command);
      return;
    }

    if (command.type === "get_available_thinking_levels" && this.holdNextLevels) {
      const gate = this.holdNextLevels;
      const levels = this.levels();
      this.holdNextLevels = null;
      gate.started();
      void gate.release.then(() => this.respond(command, { levels }));
      return;
    }

    if (command.type === "get_available_thinking_levels" && (this.nextLevelsDelayMs > 0 || this.failNextLevels)) {
      const levels = this.levels();
      const delay = this.nextLevelsDelayMs;
      const fail = this.failNextLevels;
      this.nextLevelsDelayMs = 0;
      this.failNextLevels = false;
      setTimeout(() => {
        if (fail) {
          this.line?.(
            JSON.stringify({
              type: "response",
              command: command.type,
              success: false,
              id: command.id,
              error: "capability lookup failed",
            })
          );
        } else {
          this.respond(command, { levels });
        }
      }, delay);
      return;
    }

    queueMicrotask(() => {
      if (command.type === "get_available_models") {
        this.respond(command, { models: MODELS });
      } else if (command.type === "get_state") {
        this.respond(command, {
          model: this.currentModel,
          thinkingLevel: this.thinkingLevel,
        });
      } else if (command.type === "get_available_thinking_levels") {
        this.respond(command, { levels: this.levels() });
      } else if (command.type === "get_commands") {
        this.respond(command, { commands: [] });
      } else {
        this.respond(command);
      }
    });
  }
}

function installMemoryStorage(): { values: Map<string, string>; restore: () => void } {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  return {
    values,
    restore: () => {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
    },
  };
}

test("attached SSH shows live models during alignment and the editor obtains a fresh token after a patch", { timeout: 3000 }, async () => {
  const binding = { kind: "ssh", profileId: "slow", profileRevision: 1, remoteCwd: "/app",
    hostAlias: "example", launcherProtocolVersion: 1 } as const;
  const gate = deferredSignal();
  const storage = installMemoryStorage();
  const previous = usePiModels.getState();
  const management = usePiManagement.getState();
  const requests: string[] = [];
  let token = "before";
  const snapshot = (): RemoteModelSnapshot => ({
    scope: "global", stateToken: token, enabledModels: { global: null, project: null },
    data: { providers: { test: { remoteManaged: true, api: "openai-responses", models: [{ id: "reasoning" }] } } },
  });
  const ports = createBrowserBackendPorts();
  ports.piConfiguration.listThinkingModels = async () => [
    { provider: "test", id: "reasoning", api: "openai-responses", reasoning: true },
  ];
  ports.createModelConfiguration = () => ({ kind: "ssh", port: {
    read: async () => { requests.push("read:" + token); return snapshot(); },
    readActiveThinking: async () => {
      requests.push("automatic");
      await gate.promise;
      return { ...snapshot(), stateToken: "automatic-token" };
    },
    writeActiveThinking: async (_scope, expected) => {
      requests.push("patch:" + expected);
      token = "after";
      return { ...snapshot(), stateToken: "new-automatic-token" };
    },
    mutate: async () => assert.fail("unexpected model mutation"),
    setEnabled: async () => assert.fail("unexpected filter mutation"),
    fetchModels: async () => [],
  } });
  configureBrowserBackend(ports);
  configurePiClientForTests(new ThinkingProcess());
  try {
    const store = getPiStore(TASK);
    await store.getState().connect({ executionBinding: binding });
    assert.deepEqual(store.getState().models, MODELS);
    assert.deepEqual(requests, ["automatic"]);
    const loading = previous.load(binding, "global", { preferCached: true });
    assert.deepEqual(requests, ["automatic", "read:before"]);
    gate.resolve();
    await loading;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(requests, ["automatic", "read:before", "patch:automatic-token", "read:after"]);
    assert.equal(usePiModels.getState().remoteSnapshot?.stateToken, "after");
    assert.equal(usePiManagement.getState().dirtyTasks[TASK], true);
  } finally {
    gate.resolve();
    usePiModels.setState(previous, true);
    usePiManagement.setState(management, true);
    resetPiStoreForTests();
    resetPiClientForTests();
    resetBackendContainerForTests();
    storage.restore();
  }
});

test("a resumed session shows its model before slow commands and thinking levels", { timeout: 3000 }, async () => {
  const process = new ThinkingProcess();
  const started = deferredSignal();
  const levels = deferredSignal();
  const commands = deferredSignal();
  process.holdNextLevels = { started: started.resolve, release: levels.promise };
  process.holdCommands = commands.promise;
  configurePiClientForTests(process);
  const store = getPiStore(TASK);
  let connected = false;
  const connecting = store.getState().connect({ resumePath: "saved.jsonl" }).then(() => { connected = true; });
  try {
    await started.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(store.getState().currentModel, MODELS[0]);
    assert.deepEqual(store.getState().models, MODELS);
    assert.equal(connected, true, "session recovery need not wait on optional RPCs");
    levels.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(store.getState().thinkingLevelsStatus, "ready");
    await store.getState().setModel(MODELS[1]);
  } finally {
    levels.resolve();
    commands.resolve();
    await connecting;
    resetPiStoreForTests();
    resetPiClientForTests();
  }
  assert.deepEqual(store.getState().currentModel, MODELS[1]);
});

test("thinking controls serialize writes and adopt Pi's effective model capabilities", { timeout: 3000 }, async () => {
  const storage = installMemoryStorage();
  storage.values.set("pi-desktop.thinkingLevel", "max");
  const process = new ThinkingProcess();
  configurePiClientForTests(process);

  try {
    const store = getPiStore(TASK);
    await store.getState().connect();

    assert.deepEqual(process.controlLog, [], "a legacy preference must not overwrite Pi's session default");
    assert.equal(store.getState().thinkingLevel, "medium");

    assert.deepEqual(store.getState().availableThinkingLevels, ["off", "low", "medium", "high"]);
    assert.equal(store.getState().thinkingLevelsModelKey, "test/reasoning");

    process.failNextLevels = true;
    await store.getState().refresh();
    assert.deepEqual(
      store.getState().availableThinkingLevels,
      ["off", "low", "medium", "high"],
      "a failed capability query preserves the last successful list"
    );
    assert.equal(store.getState().thinkingLevelsStatus, "error");
    await store.getState().refresh();

    process.ignoreNextModelWrite = true;
    await store.getState().setModel(MODELS[1]);
    assert.equal(
      store.getState().currentModel?.id,
      "reasoning",
      "a model mismatch is reconciled from Pi instead of leaving optimistic state"
    );
    assert.equal(store.getState().thinkingLevelsStatus, "ready");
    assert.deepEqual(store.getState().availableThinkingLevels, ["off", "low", "medium", "high"]);

    process.nextLevelsDelayMs = 30;
    const staleRefresh = store.getState().refresh();
    await sleep(1);
    await store.getState().setModel(MODELS[1]);
    await staleRefresh;
    assert.equal(store.getState().currentModel?.id, "plain");
    assert.deepEqual(
      store.getState().availableThinkingLevels,
      ["off"],
      "a delayed snapshot from the previous model is discarded"
    );
    assert.equal(store.getState().thinkingLevelsModelKey, "test/plain");

    const levelsStarted = deferredSignal();
    const levelsRelease = deferredSignal();
    process.holdNextLevels = { started: levelsStarted.resolve, release: levelsRelease.promise };
    const slowerSwitch = store.getState().setModel(MODELS[0]);
    try {
      await levelsStarted.promise;
      await store.getState().setModel(MODELS[1]);
      assert.equal(process.currentModel.id, "plain", "the next write need not wait for the previous capability read");
    } finally {
      levelsRelease.resolve();
    }
    await slowerSwitch;
    assert.equal(store.getState().thinkingLevelsModelKey, "test/plain");

    const first = store.getState().setModel(MODELS[0]);
    const second = store.getState().setModel(MODELS[1]);
    await Promise.all([first, second]);

    assert.equal(process.maxConcurrentControlWrites, 1, "Pi never receives overlapping control writes");
    assert.equal(process.currentModel.id, "plain", "the latest model intent wins inside Pi");
    assert.equal(store.getState().currentModel?.id, "plain");
    assert.deepEqual(store.getState().availableThinkingLevels, ["off"]);
    assert.equal(store.getState().thinkingLevelsModelKey, "test/plain");

    await store.getState().setThinking("max");
    assert.equal(store.getState().thinkingLevel, "off", "the store adopts Pi's clamped level");
    assert.equal(storage.values.get("pi-desktop.thinkingLevel"), "max");

    await store.getState().setModel(MODELS[0]);
    const low = store.getState().setThinking("low");
    const max = store.getState().setThinking("max");
    await Promise.all([low, max]);

    assert.equal(process.maxConcurrentControlWrites, 1);
    assert.equal(process.thinkingLevel, "high", "the latest unsupported intent is clamped by Pi");
    assert.equal(store.getState().thinkingLevel, "high");
    assert.equal(storage.values.get("pi-desktop.thinkingLevel"), "max");
    assert.deepEqual(process.controlLog.slice(-2), ["thinking:low", "thinking:max"]);
  } finally {
    resetPiStoreForTests();
    resetPiClientForTests();
    storage.restore();
  }
});

test("live Pi changes and session switches survive delayed thinking reads", { timeout: 3000 }, async () => {
  const process = new ThinkingProcess();
  const client = configurePiClientForTests(process);
  const store = getPiStore(TASK);
  const holdLevels = () => {
    const start = deferredSignal();
    const release = deferredSignal();
    process.holdNextLevels = { started: start.resolve, release: release.promise };
    return { started: start.promise, release: release.resolve };
  };
  try {
    await store.getState().connect({ resumePath: "saved.jsonl" });
    const delayed = holdLevels();
    const refresh = store.getState().refresh();
    await delayed.started;
    process.changeLevel("low");
    delayed.release();
    await refresh;
    assert.equal(store.getState().thinkingLevel, "low", "new events win over a previous get_state");

    const readback = holdLevels();
    const write = store.getState().setThinking("high");
    await readback.started;
    await store.getState().refresh();
    readback.release();
    await write;
    assert.equal(store.getState().thinkingLevel, "high", "background refresh cannot cancel the write readback");

    const oldSession = holdLevels();
    const pending = store.getState().setThinking("medium");
    await oldSession.started;
    process.currentModel = MODELS[1];
    process.thinkingLevel = "off";
    const newSession = holdLevels();
    await client.request({ type: "switch_session", sessionPath: "other.jsonl" });
    await newSession.started;
    assert.deepEqual(store.getState().availableThinkingLevels, []);
    newSession.release();
    oldSession.release();
    await pending;
    assert.equal(store.getState().thinkingLevelsModelKey, "test/plain");
    assert.deepEqual(store.getState().availableThinkingLevels, ["off"]);
    assert.equal(store.getState().thinkingLevel, "off");
    assert.deepEqual(process.controlLog, ["thinking:high", "thinking:medium"]);
  } finally {
    resetPiStoreForTests();
    resetPiClientForTests();
  }
});

test("browser Pi exposes model-specific levels and keeps effective xhigh and max", async () => {
  const client = configurePiClientForTests(new MockPiProcessPort(TASK));
  try {
    const store = getPiStore(TASK);
    await store.getState().connect();
    await store.getState().refresh();
    assert.equal(store.getState().currentModel?.id, "claude-opus-4-8");
    assert.deepEqual(store.getState().availableThinkingLevels.slice(-2), ["xhigh", "max"]);
    await store.getState().setThinking("xhigh");
    assert.equal(store.getState().thinkingLevel, "xhigh");
    await client.request({ type: "cycle_thinking_level" });
    assert.equal(store.getState().thinkingLevel, "max");
    await store.getState().refresh();
    assert.equal(store.getState().thinkingLevel, "max");
    await store.getState().setModel(store.getState().models.find((model) => model.id === "gpt-5.2")!);
    assert.equal(store.getState().availableThinkingLevels.at(-1), "xhigh");
    await store.getState().setThinking("max");
    assert.equal(store.getState().thinkingLevel, "xhigh");
  } finally {
    resetPiStoreForTests();
    resetPiClientForTests();
  }
});
