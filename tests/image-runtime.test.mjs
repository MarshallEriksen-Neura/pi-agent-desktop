import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, unlink, rmdir, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const png = "iVBORw0KGgo=";
const url = "data:image/png;base64," + png;
const source = async name => (await Promise.all(["protocols", "runtime", name].map(part =>
  readFile(new URL(`../src-tauri/src/image_${part}.mjs`, import.meta.url), "utf8")))).join("\n");
const extension = await import("data:text/javascript;base64," + Buffer.from(await source("extension")).toString("base64"));

test("Agent registration preserves existing image APIs and avoids taking over native providers", () => {
  const registered = new Map();
  const original = { generateImages() {} };
  const registry = {
    getModelsOfType: () => ["openai-images", "openai-responses-image", "openrouter-images"].flatMap(api =>
      ["mock", "native"].map(provider => ({ provider, api }))),
    getRegisteredProviderConfig: () => ({ images: { "openai-responses-image": original } }),
    getRegisteredNativeProvider: name => name === "native" ? {} : undefined,
  };
  extension.default({
    on: (event, handler) => { if (event === "session_start") handler({}, { modelRegistry: registry }); },
    registerProvider: (name, options) => registered.set(name, options),
  });
  assert.deepEqual([...registered.keys()], ["mock"]);
  const { images } = registered.get("mock");
  assert.equal(images["openai-responses-image"], original);
  assert.equal(typeof images["openai-images"].generateImages, "function");
  assert.equal(images["openrouter-images"], undefined);
});

test("automatic chat vision respects explicit inputs, native metadata, blocks and scoped provider rejections", async t => {
  const dir = await mkdtemp(join(tmpdir(), "desktop-vision-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, "models.json");
  const baseUrl = "https://example.invalid/v1";
  const models = [{ id: "custom" }, { id: "manual", input: ["text"] }, { id: "overridden" },
    { id: "plain" }, { id: "custom", type: "image" }, { id: "other", type: "classifier" }];
  const config = { providers: { proxy: { baseUrl, models, modelOverrides: { overridden: { input: ["text"] } } } } };
  const save = () => writeFile(file, JSON.stringify(config));
  await save();
  const api = "openai-responses";
  const events = {};
  const notes = [];
  let blocked = false;
  const model = id => ({ provider: "proxy", api, baseUrl, id, input: ["text"] });
  const ctx = { model: model("custom"), ui: { notify: text => notes.push(text) }, modelRegistry: {
    find: (provider, id) => provider === "openai" && id === "plain" ? { api, input: ["text"] } : undefined,
  } };
  extension.default({
    on: (name, fn) => { events[name] = fn; },
    getSettings: () => ({ images: { blockImages: blocked } }),
  });
  const run = (name, event = {}) => events[name](event, ctx);
  run("session_start");
  assert.deepEqual(ctx.model.input, ["text", "image"]);
  for (const id of ["plain", "manual", "other", "overridden", "builtin"]) {
    const selected = model(id);
    run("model_select", { model: selected });
    assert.deepEqual(selected.input, ["text"], id);
  }
  blocked = true;
  assert.deepEqual(run("input", { images: [{}] }), { action: "handled" });
  assert.equal(notes.pop(), "pi-desktop:vision-blocked");
  blocked = false;
  const fail = (errorMessage, image = true) => {
    run("message_end", { message: { role: "user", content: [{ type: image ? "image" : "text" }] } });
    run("message_end", { message: { role: "assistant", provider: "proxy", model: "custom",
      stopReason: "error", errorMessage } });
  };
  const unsupported = "This model does not support image inputs.";
  fail(unsupported, false);
  fail("This model does not support image format webp");
  fail("429 rate limited");
  assert.deepEqual(notes, []);
  fail(unsupported);
  assert.equal(notes.pop(), "pi-desktop:vision-rejected");
  assert.equal(await readFile(file, "utf8"), JSON.stringify(config));
  ctx.model = model("custom");
  run("session_start");
  assert.deepEqual(ctx.model.input, ["text"]);
  assert.deepEqual(run("input", { images: [{}] }), { action: "handled" });
  assert.equal(notes.pop(), "pi-desktop:vision-unavailable");
  assert.equal(run("input", { text: "hello" }), undefined);
  models[0].input = ["text", "image"];
  await save();
  ctx.model.input = ["text", "image"];
  run("session_start");
  assert.equal(run("input", { images: [{}] }), undefined);
  assert.deepEqual(ctx.model.input, ["text", "image"]);
});

// Optional integration with the same installed Pi entry point the Tauri host resolves.
const dist = process.env.PI_IMAGE_TEST_DIST;
test("installed Pi resolves scoped credentials and routes direct and Agent images to loopback", { skip: !dist, timeout: 100000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "desktop-images-"));
  const server = createServer();
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await unlink(join(dir, "image-apis", "custom-studio.json")).catch(() => {});
    await rmdir(join(dir, "image-apis")).catch(() => {});
    for (const file of await readdir(dir, { withFileTypes: true })) {
      if (file.isFile()) await unlink(join(dir, file.name));
    }
    await rmdir(dir);
  });
  const calls = [];
  server.on("request", async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
    res.setHeader("content-type", "application/json");
    const result = {
      "/v1/studio/create": { pictures: [{ pixels: png }] },
      "/v1/studio/edit": { edited: { pixels: png } },
      "/v1/responses": { output: [{ type: "image_generation_call", result: png }] },
      "/v1/image": { output: [{ type: "image", data: png, mimeType: "image/png" }] },
      "/v1/chat/completions": { choices: [{ message: { images: [{ image_url: { url } }] } }] },
      "/v1/models/gemini-3-pro-image:generateContent": {
        candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png } }] } }],
      },
    };
    res.end(JSON.stringify(result[req.url] ?? { data: [{ b64_json: png, media_type: "image/png" }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1";
  const id = "gpt-image-2";
  const config = { providers: { fixture: { baseUrl, api: "openai-responses", apiKey: "fake-key",
    headers: { "X-Test-Provider": "p" }, models: [{ id }, { id: "main" },
      { id, type: "image", api: "openai-images", input: ["text", "image"], headers: { "X-Test-Model": "m" } },
      { id: "art", type: "image", api: "openai-responses-image" },
      { id: "router", type: "image", api: "openrouter-images" },
      { id: "router-chat", type: "image", api: "openrouter-chat-images" },
      { id: "pi-art", type: "image", api: "pi-image" },
      { id: "gemini-3-pro-image", type: "image", api: "google-generative-ai-image" },
      { id: "grok-imagine-image", type: "image", api: "xai-images" },
      { id: "studio", type: "image", api: "custom-studio", input: ["text", "image"] },
    ] } } };
  await writeFile(join(dir, "models.json"), JSON.stringify(config));
  const helper = join(dir, "request.mjs");
  await writeFile(helper, await source("sidecar"));
  const run = (extra = {}) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [helper, dist], {
      cwd: dir, timeout: 15000, windowsHide: true, env: { ...process.env, PI_CODING_AGENT_DIR: dir, NODE_OPTIONS: "" },
    }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify(extra.operation ? extra : { provider: "fixture", model: id, images: [], prompt: "fixture", ...extra }));
  });
  assert.deepEqual(await run(), { images: [url] });
  assert.deepEqual(await run({ images: [url] }), { images: [url] });
  assert.deepEqual(await run({ model: "art", mainModel: "main" }), { images: [url] });
  assert.deepEqual(await run({ model: "router" }), { images: [url] });
  for (const model of ["router-chat", "pi-art", "gemini-3-pro-image", "grok-imagine-image"]) {
    assert.deepEqual(await run({ model }), { images: [url] }, model);
  }
  assert.deepEqual(await run({ api: "xai-images" }), { error: "missingModel" });
  assert.deepEqual(calls.map(c => c.path), ["/v1/images/generations", "/v1/images/edits", "/v1/responses", "/v1/images",
    "/v1/chat/completions", "/v1/image", "/v1/models/gemini-3-pro-image:generateContent", "/v1/images/generations"]);
  assert.equal(calls[6].headers["x-goog-api-key"], "fake-key");
  assert.equal(calls[0].headers.authorization, "Bearer fake-key");
  assert.equal(calls[0].headers["x-test-provider"], "p");
  assert.equal(calls[0].headers["x-test-model"], "m");
  assert.match(calls[1].headers["content-type"], /^multipart\/form-data; boundary=/);
  assert.equal(JSON.parse(calls[2].body).model, "main");
  const protocol = { id: "custom-studio", label: "Studio", path: "studio/create", editPath: "studio/edit",
    body: { model: "$model", request: { text: "$prompt", ratio: "$aspectRatio" } },
    editBody: { text: "$prompt", input: "$image" }, resultPath: "pictures.*.pixels", editResultPath: "edited.pixels" };
  const saved = await run({ operation: "saveProtocol", expectedRevision: null, protocol });
  assert.equal(saved.catalog.protocols[0].id, "custom-studio");
  assert.equal(saved.catalog.models.find(m => m.provider === "fixture" && m.id === "studio").edit, true);
  assert.deepEqual(await run({ model: "studio", aspectRatio: "3:4" }), { images: [url] });
  assert.deepEqual(JSON.parse(calls.at(-1).body), { model: "studio", request: { text: "fixture", ratio: "3:4" } });
  assert.deepEqual(await run({ model: "studio", images: [url] }), { images: [url] });
  assert.equal(calls.at(-1).path, "/v1/studio/edit");
  assert.deepEqual(JSON.parse(calls.at(-1).body), { text: "fixture", input: url });

  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
  });
  const pi = await import(pathToFileURL(dist).href);
  const runtime = await pi.ModelRuntime.create({ modelsPath: join(dir, "models.json"), authPath: join(dir, "auth.json"),
    refreshOnCreate: false });
  try {
    const registry = new pi.ModelRegistry(runtime);
    extension.default({
      on: (event, handler) => {
        if (event === "session_start") handler({}, { modelRegistry: registry, model: runtime.getModel("fixture", "main") });
      },
      registerProvider: (name, config) => registry.registerProvider(name, config),
    });
    const result = await registry.generateImages(registry.getModelOfType("image", "fixture", id),
      { input: [{ type: "text", text: "test" }] });
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.equal(result.output[0].data, png);
    assert.equal(calls.at(-1).path, "/v1/images/generations");
    const custom = await registry.generateImages(registry.getModelOfType("image", "fixture", "studio"),
      { input: [{ type: "text", text: "agent" }] });
    assert.equal(custom.stopReason, "stop", custom.errorMessage);
    assert.equal(custom.output[0].data, png);
    assert.equal(calls.at(-1).path, "/v1/studio/create");
    assert.equal(calls.length, 12);
  } finally { await runtime.dispose(); }
});
