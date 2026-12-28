// Provider login sidecar — drives pi's own auth flows from outside the TUI.
//
// pi implements every OAuth flow (PKCE, callback servers, device codes) and
// owns writing `auth.json`. This script contributes nothing but an
// `AuthInteraction` whose `notify`/`prompt` are forwarded over stdio, so the
// desktop UI can host the same login pi's `/login` hosts. No OAuth protocol
// detail lives here.
//
// Invoked as: node <this> <pi-dist-index.js> <list|login|logout|image-models|thinking-models> [providerId] [oauth|api_key]
//
// stdout is strict JSONL (one message per line):
//   {"kind":"ready"}
//   {"kind":"providers","providers":[...]}
//   {"kind":"notify","event":{...}}          // pi's AuthEvent, forwarded verbatim
//   {"kind":"prompt","requestId":"p1","prompt":{...}}
//   {"kind":"done","ok":true,"credentialType":"oauth"}
//   {"kind":"cancelled"}
//   {"kind":"error","message":"..."}
// stdin is JSONL too:
//   {"kind":"answer","requestId":"p1","value":"..."}
//   {"kind":"cancel"}
//
// The auth-file location is deliberately left to pi's own resolution
// (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`). Passing an explicit path would
// diverge from the pi RPC child that reads it whenever that variable is set.

import { createInterface } from "node:readline";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [distPath, subcommand, providerId, method] = process.argv.slice(2);

/** Write one JSONL message, resolving once it has been flushed to the pipe. */
function emit(message) {
  return new Promise((resolve) => {
    process.stdout.write(`${JSON.stringify(message)}\n`, () => resolve());
  });
}

/** Emit a terminal message, then exit without truncating the pending write. */
async function exitWith(message, code) {
  await emit(message);
  process.exit(code);
}

function describe(error) {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/**
 * Aborts the whole login when the host sends `cancel` or closes stdin.
 * pi treats this as the user cancelling: callback servers shut down and
 * `login()` rejects without writing a credential.
 */
const loginAbort = new AbortController();

/** requestId → resolver pair for the prompt currently awaiting an answer. */
const pending = new Map();
let nextPromptId = 1;

const stdin = createInterface({ input: process.stdin });
stdin.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    // A malformed host line must not kill an in-flight browser login.
    return;
  }
  if (message?.kind === "cancel") {
    loginAbort.abort();
    return;
  }
  if (message?.kind !== "answer") return;
  const entry = pending.get(message.requestId);
  if (!entry) return;
  pending.delete(message.requestId);
  entry.resolve(typeof message.value === "string" ? message.value : "");
});
// Host died or closed the pipe — never leave a callback server running.
stdin.on("close", () => loginAbort.abort());

/**
 * pi's `AuthInteraction`. `notify` is fire-and-forget; `prompt` parks until the
 * host answers, the per-prompt signal fires, or the login is aborted.
 *
 * The per-prompt signal matters: providers with a loopback callback server race
 * a `manual_code` prompt against the browser redirect and abort that prompt when
 * the callback wins. Ignoring `prompt.signal` would hang such a login forever.
 */
const interaction = {
  signal: loginAbort.signal,
  notify(event) {
    void emit({ kind: "notify", event });
  },
  prompt(prompt) {
    const requestId = `p${nextPromptId++}`;
    return new Promise((resolve, reject) => {
      const settle = (reason) => {
        if (!pending.has(requestId)) return;
        pending.delete(requestId);
        reject(new Error(reason));
      };
      if (loginAbort.signal.aborted) return settle("login cancelled");
      if (prompt.signal?.aborted) return settle("prompt superseded");

      pending.set(requestId, { resolve });
      loginAbort.signal.addEventListener("abort", () => settle("login cancelled"), {
        once: true,
      });
      prompt.signal?.addEventListener("abort", () => settle("prompt superseded"), {
        once: true,
      });

      // `signal` is a live AbortSignal — strip it before it reaches JSON.
      const { signal: _signal, ...serializable } = prompt;
      void emit({ kind: "prompt", requestId, prompt: serializable });
    });
  },
};

/**
 * Provider inventory with login affordances.
 *
 * `storedCredentialType` is read straight from auth.json and is the only status
 * reported here, because it is exactly what login/logout mutate.
 *
 * Two rejected alternatives: `checkAuth()` refreshes expired OAuth tokens and
 * can execute `!command` API keys, so it is not safe for a plain listing; and
 * `hasConfiguredAuth()` reads a snapshot that only `runAvailabilityRefresh`
 * populates, so under `refreshOnCreate: false` it returns false for every
 * provider. Neither can answer "is this logged in" without side effects.
 *
 * Consequence the UI must respect: a provider usable through an ambient
 * `ANTHROPIC_API_KEY` still reports no stored credential. Status copy therefore
 * describes saved credentials, not overall reachability.
 */
async function runList(pi, runtime) {
  const providers = runtime.getProviders().flatMap((provider) => {
    const oauth = provider.auth?.oauth;
    const apiKey = provider.auth?.apiKey;
    // Ambient-only providers omit `login`; they have nothing to offer here.
    const canOAuth = typeof oauth?.login === "function";
    const canApiKey = typeof apiKey?.login === "function";
    if (!canOAuth && !canApiKey) return [];

    let stored;
    try {
      stored = pi.readStoredCredential(provider.id)?.type;
    } catch {
      stored = undefined;
    }
    return [
      {
        id: provider.id,
        name: provider.name,
        oauth: canOAuth
          ? {
              name: oauth.name,
              isSubscription: oauth.isSubscription === true,
              loginLabel: oauth.loginLabel ?? null,
            }
          : null,
        apiKey: canApiKey ? { name: apiKey.name } : null,
        storedCredentialType: stored ?? null,
      },
    ];
  });
  providers.sort((a, b) => a.name.localeCompare(b.name));
  await exitWith({ kind: "providers", providers }, 0);
}

async function runLogin(runtime) {
  if (method !== "oauth" && method !== "api_key") {
    await exitWith({ kind: "error", message: `unknown login method: ${method}` }, 1);
  }
  const credential = await runtime.login(providerId, method, interaction);
  await exitWith(
    { kind: "done", ok: true, credentialType: credential?.type ?? method },
    0,
  );
}

// This one-shot helper never loads models.json, auth.json, or user extensions.
// Pi owns version selection, ETag revalidation, freshness and the built-in overlay.
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const flags = ["forceAdaptiveThinking", "supportsMidConvoEffort"];
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const validName = (value) => typeof value === "string" && value.length > 0 && value.length <= 512 &&
  value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);

function projectThinking(entries, providerId, bundledReasoning) {
  if (!Array.isArray(entries) || entries.length > 16384) throw new Error("Invalid model catalog");
  const models = [];
  for (const entry of entries) {
    if (entry?.type && entry.type !== "chat") continue;
    if (!entry || !validName(entry.id) || !validName(entry.api) || !validName(entry.provider) ||
        (providerId && entry.provider !== providerId)) throw new Error("Invalid catalog identity");
    const { provider, api, id, thinkingLevelMap, compat } = entry;
    if (entry.reasoning !== true) {
      // A newer catalog can also disable thinking on a previously bundled model.
      if (entry.reasoning === false && (providerId || bundledReasoning?.has(JSON.stringify([provider, api, id])))) {
        models.push({ provider, api, id, reasoning: false });
      }
      continue;
    }
    const model = { provider, api, id, reasoning: true };
    for (const object of [thinkingLevelMap, compat]) {
      if (object !== undefined && (!object || typeof object !== "object" || Array.isArray(object))) {
        throw new Error("Invalid catalog capabilities");
      }
    }
    for (const key of levels) {
      const value = thinkingLevelMap?.[key];
      if (value === undefined) continue;
      if (value !== null && !validName(value)) throw new Error("Invalid thinking level");
      (model.thinkingLevelMap ??= {})[key] = value;
    }
    for (const key of flags) {
      const value = compat?.[key];
      if (value === undefined) continue;
      if (typeof value !== "boolean") throw new Error("Invalid thinking flag");
      (model.compat ??= {})[key] = value;
    }
    models.push(model);
    if (models.length > 8192) throw new Error("Thinking catalog too large");
  }
  return models;
}

function cacheEntry(value, id) {
  if (!Number.isSafeInteger(value?.lastModified) || value.lastModified < 0 ||
      !Number.isSafeInteger(value.checkedAt) || value.checkedAt <= 0 || value.checkedAt > Date.now() + 60_000) return;
  if (value.lastModified === 0 && Array.isArray(value.models) && value.models.length === 0) {
    return { checkedAt: value.checkedAt, lastModified: 0, models: [] };
  }
  const models = projectThinking(value.models, id);
  if (!models.length) return;
  return { models, lastModified: value.lastModified, checkedAt: value.checkedAt,
    ...(validName(value.etag) ? { etag: value.etag } : {}) };
}

async function readCache(file) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > MAX_CATALOG_BYTES) return {};
    const cache = JSON.parse(await readFile(file, "utf8"));
    return cache && typeof cache === "object" && !Array.isArray(cache) ? cache : {};
  } catch { return {}; }
}

async function saveCache(dir, file, cache) {
  const body = JSON.stringify(cache);
  if (Buffer.byteLength(body) > MAX_CATALOG_BYTES) throw new Error("Cache too large");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid cache directory");
  const temp = file + "." + process.pid + ".tmp";
  const handle = await open(temp, "wx", 0o600);
  try {
    try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, file);
  } finally { await unlink(temp).catch(() => {}); }
}

// Only Pi's public, versioned provider endpoints are allowed in this isolated process.
// Rebuild the headers so neither ambient authorization nor provider credentials can escape.
function catalogFetch(fetchImpl, allowed, signal) {
  return async (input, init) => {
    const url = new URL(input);
    if (url.origin !== "https://pi.dev" || !allowed.has(url.pathname) || url.username || url.password ||
        [...url.searchParams.keys()].some((key) => key !== "types")) throw new Error("Unexpected catalog endpoint");
    const headers = new Headers({ Accept: "application/json" });
    for (const key of ["user-agent", "if-none-match"]) {
      const value = new Headers(init?.headers).get(key);
      if (value) headers.set(key, value);
    }
    const response = await fetchImpl(url, { headers, redirect: "error", credentials: "omit",
      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return response;
    }
    if (!response.body) return response;
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_CATALOG_BYTES) throw new Error("Provider catalog too large");
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return new Response(Buffer.concat(chunks), { headers: response.headers });
  };
}

async function thinkingModels(pi, dir, mode) {
  const refresh = mode === "refresh";
  const reply = (models) => exitWith({ kind: "thinking-models", models }, 0);
  const file = dir && /^[0-9A-Za-z.-]+$/.test(pi.VERSION ?? "!") && join(dir, "thinking-v1-" + pi.VERSION + ".json");
  if (refresh && (!file || process.env.PI_OFFLINE !== undefined)) return reply(null);
  const readOnly = async () => { throw new Error("Read-only catalog"); };
  const runtime = await pi.ModelRuntime.create({
    modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    credentials: { read: async () => undefined, list: async () => [], modify: readOnly, delete: readOnly },
  });
  const snapshot = (bundledReasoning) => {
    const rows = projectThinking(runtime.getModels(), undefined, bundledReasoning);
    if (Buffer.byteLength(JSON.stringify(rows)) > MAX_CATALOG_BYTES - 128) throw new Error("Snapshot too large");
    return rows;
  };
  const bundled = snapshot();
  if (!file || typeof runtime.getProviders !== "function") return reply(refresh ? null : bundled);
  const bundledReasoning = new Set(bundled.map((m) => JSON.stringify([m.provider, m.api, m.id])));
  const saved = await readCache(file);
  const cache = Object.create(null);
  const providers = runtime.getProviders().filter((p) => p.refreshModelsAuth === "configured" && p.refreshModels && p.getModels().length);
  const priority = new Set(["anthropic", "openai", "openai-codex", "google"]);
  providers.sort((a, b) => Number(priority.has(b.id)) - Number(priority.has(a.id)));
  const signal = AbortSignal.timeout(15_000);
  let dirty = false;
  const refreshProvider = async (provider, allowNetwork) => {
    const id = provider.id;
    const stored = cache[id];
    let candidate;
    await provider.refreshModels({ stored, allowNetwork, signal, publish: async ({ persist, update }) => {
      if (signal.aborted) return false;
      if (persist) {
        const entry = cacheEntry(persist, id);
        if (!entry || (stored && entry.lastModified < stored.lastModified)) return false;
        candidate = entry;
      }
      update?.();
      return true;
    } });
    // Pi may publish a freshness marker before throwing on a transient error.
    if (candidate) { cache[id] = candidate; dirty = true; }
  };
  for (const provider of providers) {
    try {
      const entry = cacheEntry(saved[provider.id], provider.id);
      if (!entry) continue;
      cache[provider.id] = entry;
      await refreshProvider(provider, false);
    } catch { delete cache[provider.id]; }
  }
  let baseline;
  try { baseline = snapshot(bundledReasoning); }
  catch {
    // Individually valid shards may still overflow the combined IPC response.
    if (!refresh) return reply(bundled);
    for (const provider of providers) {
      delete cache[provider.id];
      await refreshProvider(provider, false);
    }
    baseline = bundled;
  }
  if (!refresh) return reply(baseline);
  const allowed = new Set(providers.map((p) => "/api/models/providers/" + encodeURIComponent(p.id)));
  const original = globalThis.fetch;
  globalThis.fetch = catalogFetch(original, allowed, signal);
  try {
    const queue = providers.values();
    const worker = async () => {
      for (const provider of queue) {
        if (signal.aborted) return;
        try { await refreshProvider(provider, true); } catch { /* Keep the last good entry for this provider. */ }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  } finally { globalThis.fetch = original; }
  if (!dirty) return reply(null);
  const models = snapshot(bundledReasoning);
  await saveCache(dir, file, cache);
  return reply(JSON.stringify(models) === JSON.stringify(baseline) ? null : models);
}

async function main() {
  if (!distPath || !subcommand) {
    await exitWith({ kind: "error", message: "usage: <dist> <list|login|logout> …" }, 1);
  }
  const pi = await import(pathToFileURL(distPath).href);
  if (subcommand === "thinking-models") return thinkingModels(pi, providerId, method);
  // `refreshOnCreate: false` keeps startup offline and fast; login needs the
  // provider's auth methods, not a fresh model catalog.
  const runtime = await pi.ModelRuntime.create({ refreshOnCreate: false });
  await emit({ kind: "ready" });

  switch (subcommand) {
    case "image-models": {
      // Static catalog only. Availability checks may run credential commands or refresh OAuth.
      const models = runtime.getModelsOfType?.("image") ?? [];
      const refs = models.slice(0, 2048).flatMap(({ provider, id }) =>
        typeof provider === "string" && typeof id === "string" && provider.length + id.length <= 512
          ? [provider + "/" + id] : []);
      return exitWith({ kind: "image-models", refs }, 0);
    }
    case "list":
      return runList(pi, runtime);
    case "login":
      return runLogin(runtime);
    case "logout":
      await runtime.logout(providerId);
      return exitWith({ kind: "done", ok: true, credentialType: null }, 0);
    default:
      return exitWith({ kind: "error", message: `unknown subcommand: ${subcommand}` }, 1);
  }
}

try {
  await main();
} catch (error) {
  // A user-initiated cancel surfaces as pi's AbortError. Reporting that as a
  // failure would make the UI show "This operation was aborted" every time
  // someone closes the dialog, so it gets its own terminal kind.
  if (loginAbort.signal.aborted) {
    await exitWith({ kind: "cancelled" }, 0);
  }
  await exitWith({ kind: "error", message: describe(error) }, 1);
}
