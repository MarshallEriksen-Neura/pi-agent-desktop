import { pathToFileURL } from "node:url";
import { readFileSync, lstatSync, mkdirSync, opendirSync, renameSync, rmdirSync,
  unlinkSync, writeFileSync } from "node:fs";
import { dirname as catalogDirname, join as catalogJoin } from "node:path";
import { randomUUID as catalogId, createHash as catalogHash } from "node:crypto";
import { hostname as catalogHostname } from "node:os";

function catalogName(value) {
  return typeof value === "string" && value.trim() && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
}

function imageCatalog(runtime) {
  const { protocols, issues } = readImageProtocols();
  const custom = new Map(protocols.map(protocol => [protocol.id, protocol]));
  const models = [];
  if (!runtime.getModelsOfType) issues.push("unsupportedApi");
  if (runtime.getError?.()) issues.push("unavailable");
  // No getAvailableOfType or getAuth here. Listing the menu must not refresh
  // OAuth, run configured credential commands or contact a model provider.
  for (const model of runtime.getModelsOfType?.("image") ?? []) {
    const { provider, id, api } = model;
    if (![provider, id, api].every(catalogName)) continue;
    const input = model.input?.includes("image") === true;
    const edit = input && (!api.startsWith("custom-") || !!custom.get(api)?.editPath);
    const generate = model.input?.includes("text") !== false;
    models.push({ provider, id, api, input, generate, edit, known: true });
  }
  return { models, protocols, issues: [...new Set(issues)] };
}

function imageModalities(value) {
  return Array.isArray(value) ? value.filter(v => typeof v === "string").map(v => v.toLowerCase()) : [];
}

function discoveredModel(provider, record, google, vision) {
  const raw = typeof record === "string" ? record : record?.id ?? record?.name;
  if (!catalogName(raw)) return;
  const id = raw.trim().replace(/^models\//, "");
  if (!id) return;
  const inputTypes = imageModalities(record.input_modalities ?? record.inputModalities ??
    record.architecture?.input_modalities ?? record.architecture?.inputModalities ?? record.modalities?.input ?? record.input);
  const outputs = imageModalities(record.output_modalities ?? record.outputModalities ??
    record.architecture?.output_modalities ?? record.modalities?.output ?? record.output);
  const endpoints = imageModalities(record.supported_endpoints ?? record.supportedEndpoints ?? record.endpoints);
  const paths = endpoints.map(path => path.replace(/^\/?(?:v1\/)?/, "").replace(/\/$/, ""));
  const imageEndpoint = paths.includes("images/generations");
  const editEndpoint = paths.includes("images/edits");
  const capabilities = record.capabilities;
  // Generation/edit routes and output modalities are not evidence of chat
  // vision. An ID-only response must leave automatic detection undecided.
  if (!vision.has(id) || vision.get(id) === undefined) {
    const accepts = typeof capabilities?.vision === "boolean" ? capabilities.vision
      : inputTypes.includes("image") ? true : inputTypes.includes("text") ? false : undefined;
    if (accepts !== undefined) vision.set(id, accepts);
  }
  const explicitGeneration = capabilities?.image_generation ?? capabilities?.imageGeneration;
  const explicitEdit = capabilities?.image_edit ?? capabilities?.imageEditing;
  const edit = explicitEdit === true || editEndpoint;
  const input = inputTypes.includes("image") || edit || capabilities?.vision === true;
  const generate = imageEndpoint || paths.includes("images") || explicitGeneration === true ||
    record.type === "image" || outputs.includes("image");
  const known = generate || edit || outputs.length > 0 || input || typeof explicitGeneration === "boolean";
  // Trust only recognized routes. A listing cannot provide an arbitrary API,
  // service URL, headers or a protocol template to the desktop.
  let api = "";
  if (imageEndpoint || editEndpoint) api = "openai-images";
  else if (paths.includes("images")) api = "openrouter-images";
  else if (generate && paths.includes("chat/completions")) api = "openrouter-chat-images";
  else if (generate && google) api = "google-generative-ai-image";
  return { provider, id, api, input, generate, edit, known };
}

async function discoverImages(runtime, provider, signal) {
  if (!catalogName(provider)) throw Error("invalidRequest");
  const configured = runtime.getProvider(provider);
  if (!configured?.baseUrl) throw Error("missingModel");
  let url;
  try {
    url = new URL(configured.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw Error();
  } catch { throw Error("invalidRequest"); }
  // A provider may have no models yet. Only use provider scope for this
  // request; using a particular model could leak its override headers.
  const file = catalogJoin(catalogDirname(imageProtocolDirectory()), "models.json");
  let config;
  try {
    const root = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (Object.hasOwn(root.providers, provider)) config = root.providers[provider];
  } catch (error) {
    if (error.code !== "ENOENT") throw Error("unavailable");
  }
  if (config?.baseUrl && config.baseUrl !== configured.baseUrl) throw Error("conflict");
  const google = config?.api === "google-generative-ai" || url.hostname === "generativelanguage.googleapis.com";
  const base = url.pathname.replace(/\/+$/, "") || (google ? "/v1beta" : "");
  url.pathname = base + "/models";
  const resolution = await runtime.getAuth(provider, { signal }).catch(() => { throw Error("credentials"); });
  const auth = resolution?.auth;
  if (!auth && (config?.apiKey || config?.headers || runtime.getProviderAuthStatus?.(provider)?.configured)) {
    throw Error("credentials");
  }
  const headers = new Headers(auth?.headers);
  if (auth?.apiKey && !headers.has("authorization") && !headers.has("x-goog-api-key")) {
    if (google) headers.set("x-goog-api-key", auth.apiKey);
    else headers.set("authorization", "Bearer " + auth.apiKey);
  }
  const models = new Map();
  const vision = new Map();
  const pages = new Set();
  let remaining = 8 * 1024 * 1024;
  do {
    const response = await fetch(url, { headers, signal, redirect: "error", credentials: "omit" })
      .catch(() => { throw Error("network"); });
    if (!response.ok || Number(response.headers.get("content-length")) > remaining) {
      await response.body?.cancel().catch(() => {});
      throw Error(response.ok ? "tooLarge" : "http:" + response.status);
    }
    const chunks = [];
    for await (const chunk of response.body ?? []) {
      remaining -= chunk.length;
      if (remaining < 0) throw Error("tooLarge");
      chunks.push(chunk);
    }
    let json;
    try { json = JSON.parse(Buffer.concat(chunks)); } catch { throw Error("invalidResponse"); }
    const records = json?.data ?? json?.models;
    if (!Array.isArray(records)) throw Error("invalidResponse");
    for (const record of records) {
      const model = discoveredModel(provider, record, google, vision);
      if (model && !models.has(model.id)) models.set(model.id, model);
      if (models.size > 8192) throw Error("tooLarge");
    }
    if (!google || !json.nextPageToken) break;
    const token = json.nextPageToken;
    if (typeof token !== "string" || token.length > 4096 || pages.has(token)) throw Error("invalidResponse");
    if (pages.size >= 15) throw Error("tooLarge");
    pages.add(token);
    url.searchParams.set("pageToken", token);
  } while (true);
  if (!models.size) throw Error("noModels");
  return { catalog: { models: [...models.values()], ...readImageProtocols() }, vision, baseUrl: configured.baseUrl };
}

// A crashed sidecar must not permanently disable profile edits. Never reclaim
// another host's lock or a paused writer. The unique owner file makes competing
// orphan cleanup attempts fail before touching a successor's lock.
function acquireImageWriteLock(directory) {
  const lock = catalogJoin(directory, ".write.lock");
  const host = catalogHash("sha256").update(catalogHostname()).digest("hex");
  const owner = catalogJoin(lock, host + "." + process.pid + "." + catalogId());
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    try {
      const stat = lstatSync(lock);
      if (!stat.isDirectory() || Date.now() - stat.mtimeMs < 60000) throw Error("conflict");
      const dir = opendirSync(lock);
      let entry;
      try {
        entry = dir.readSync();
        if (entry && dir.readSync()) throw Error("conflict");
      } finally { dir.closeSync(); }
      if (entry) {
        const match = /^([0-9a-f]{64})\.([1-9]\d{0,9})\.([0-9a-f-]{36})$/.exec(entry.name);
        if (!entry.isFile() || !match || match[1] !== host || Number(match[2]) > 2147483647) throw Error("conflict");
        try { process.kill(Number(match[2]), 0); throw Error("conflict"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
        unlinkSync(catalogJoin(lock, entry.name));
      }
      rmdirSync(lock);
      mkdirSync(lock, { mode: 0o700 });
    } catch { throw Error("conflict"); }
  }
  writeFileSync(owner, "", { flag: "wx", mode: 0o600 });
  return () => {
    unlinkSync(owner);
    rmdirSync(lock);
  };
}

function updateImageProtocol(runtime, request) {
  const save = request.operation === "saveProtocol";
  const protocol = save ? validateImageProtocol(request.protocol) : undefined;
  const id = save ? protocol.id : request.id;
  const revision = request.expectedRevision;
  if (typeof id !== "string" || !/^custom-[a-z0-9][a-z0-9-]{0,47}$/.test(id) ||
    (!(save && revision === null) && !(typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision)))) {
    throw Error("invalidProtocol");
  }
  const directory = imageProtocolDirectory();
  const parent = catalogDirname(directory);
  const file = catalogJoin(directory, id + ".json");
  if (!lstatSync(parent).isDirectory()) throw Error("unavailable");
  if (save && !lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { mode: 0o700 });
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw Error("unavailable");
  // Serialize desktop writers across local processes or multiple SSH clients.
  const release = acquireImageWriteLock(directory);
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    const { protocols, issues } = readImageProtocols();
    if (issues.includes("tooLarge")) throw Error("tooLarge");
    if (issues.includes("unavailable")) throw Error("unavailable");
    const stored = protocols.find(item => item.id === id);
    if (stat && (!stat.isFile() || !stored || stat.nlink !== 1)) throw Error("invalidProtocol");
    if ((stored?.revision ?? null) !== revision) throw Error("conflict");
    if (!save) {
      if (runtime.getError?.() || !runtime.getModelsOfType) throw Error("unavailable");
      if (runtime.getModelsOfType("image").some(model => model.api === id)) throw Error("inUse");
      unlinkSync(file);
    } else {
      if (!stat && protocols.length >= 48) throw Error("tooLarge");
      const tmp = catalogJoin(directory, "." + catalogId() + ".tmp");
      writeFileSync(tmp, JSON.stringify(protocol), { flag: "wx", mode: 0o600 });
      try {
        renameSync(tmp, file);
      } finally {
        try { unlinkSync(tmp); } catch { /* moved or cleanup failed */ }
      }
    }
  } finally {
    release();
  }
}

async function handleImageCatalog(runtime, request) {
  const signal = AbortSignal.timeout(20000);
  try {
    let catalog;
    let discovery;
    switch (request.operation) {
      case "discover":
        discovery = await discoverImages(runtime, request.provider, signal);
        catalog = discovery.catalog;
        break;
      case "saveProtocol":
      case "removeProtocol":
        updateImageProtocol(runtime, request);
        catalog = imageCatalog(runtime);
        break;
      case "catalog":
        catalog = imageCatalog(runtime);
        break;
      default: throw Error("invalidRequest");
    }
    if (Buffer.byteLength(JSON.stringify(catalog)) > 2 * 1024 * 1024 - 32) throw Error("tooLarge");
    if (discovery) writeChatVision("catalog", request.provider, discovery.baseUrl, discovery.vision);
    return { catalog };
  } catch (error) {
    if (signal.aborted) throw Error("timeout");
    if (error.code === "EEXIST") throw Error("conflict");
    if (error.code) throw Error("unavailable");
    throw error;
  }
}

async function runDesktopImageHelper() {
  const signal = AbortSignal.timeout(295000);
  let runtime;
  try {
    const request = JSON.parse(readFileSync(0, "utf8"));
    const pi = await import(pathToFileURL(process.argv[2]).href);
    runtime = await pi.ModelRuntime.create({ refreshOnCreate: false });
    if (Object.hasOwn(request, "operation")) return await handleImageCatalog(runtime, request);
    const images = await runImageRequest(runtime, request, signal);
    return { images };
  } catch (error) {
    // Pi and network errors may contain provider secrets. Only forward known codes.
    const safe = /^(?:http:\d{3}|unsupportedOptions|noImages|invalidImage|invalidResponse|missingMainModel|unsupportedApi|network|tooLarge|missingModel|credentials|unsupportedInput|invalidRequest|cancelled|invalidProtocol|conflict|inUse|noModels|unavailable|timeout)$/;
    return { error: signal.aborted ? "timeout" : safe.test(error?.message) ? error.message : "failed" };
  } finally {
    await runtime?.dispose?.();
  }
}
runDesktopImageHelper().catch(() => ({ error: "failed" })).then(result => {
  process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(0));
});
