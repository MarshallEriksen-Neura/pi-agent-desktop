import assert from "node:assert/strict";
import test from "node:test";
import { generateDirectImages, generateTemplateImages, validateImageProtocol } from "../src-tauri/src/image_protocols.mjs";

const png = "iVBORw0KGgo=";
const ref = "data:image/png;base64," + png;
const jpeg = "/9j/";
const apiResult = { data: [{ b64_json: png }] };
const defaults = {
  api: "openai-images", baseUrl: "https://provider.invalid/proxy/v1/", apiKey: "fake-secret",
  prompt: "New image", model: "gpt-image-2",
};
async function capture(options, result = apiResult) {
  const calls = [];
  const images = await generateDirectImages({ ...defaults, ...options, fetch: async (url, init) => {
    calls.push({ url, ...init });
    return Response.json(result);
  } });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.method, "POST");
  assert.equal(call.redirect, "error");
  assert.equal(call.credentials, "omit");
  return { ...call, images, payload: typeof call.body === "string" ? JSON.parse(call.body) : call.body };
}

test("OpenAI generations sends model and pixel dimensions without OpenRouter fields", async () => {
  const call = await capture({ size: "2K", aspectRatio: "16:9", headers: { "x-team": "example" } },
    { data: [{ b64_json: png }, { b64_json: jpeg }] });
  assert.equal(call.url.pathname, "/proxy/v1/images/generations");
  assert.equal(call.headers.get("authorization"), "Bearer fake-secret");
  assert.equal(call.headers.get("x-team"), "example");
  assert.deepEqual(call.payload, { model: defaults.model, prompt: defaults.prompt, size: "2048x1152" });
  assert.deepEqual(call.images, [ref, "data:image/jpeg;base64," + jpeg]);
  assert.equal((await capture({ size: "1536x864" })).payload.size, "1536x864");
  assert.equal((await capture({})).payload.size, undefined);
});

test("OpenAI edits uses multipart reference files and resets any JSON content type", async () => {
  const call = await capture({ images: [ref], headers: { "Content-Type": "application/json" }, size: "1K" });
  assert.equal(call.url.pathname, "/proxy/v1/images/edits");
  assert.equal(call.headers.has("Content-Type"), false);
  assert.ok(call.payload instanceof FormData);
  assert.equal(call.payload.get("size"), "1024x1024");
  assert.equal(call.payload.get("model"), defaults.model);
  assert.equal(call.payload.get("prompt"), defaults.prompt);
  const image = call.payload.get("image");
  assert.equal(image.type, "image/png");
  assert.equal(Buffer.from(await image.arrayBuffer()).toString("base64"), png);
  const multi = await capture({ images: [ref, ref] });
  assert.equal(multi.payload.getAll("image[]").length, 2);
});

test("Responses forces image generation with an independent main model, only returning image tool results", async () => {
  const call = await capture({ api: "openai-responses-image", mainModel: "gpt-5", images: [ref], aspectRatio: "9:16", size: "4K" },
    { output: [{ type: "message", result: jpeg }, { type: "image_generation_call", result: png }] });
  assert.equal(call.url.pathname, "/proxy/v1/responses");
  assert.equal(call.payload.model, "gpt-5");
  assert.equal(call.payload.store, false);
  assert.deepEqual(call.payload.tools, [{ type: "image_generation", model: defaults.model, size: "2160x3840" }]);
  assert.deepEqual(call.payload.tool_choice, { type: "image_generation" });
  assert.deepEqual(call.payload.input[0].content, [
    { type: "input_text", text: defaults.prompt }, { type: "input_image", image_url: ref },
  ]);
  assert.deepEqual(call.images, [ref]);
});

test("Gemini handles inline references and ignores intermediate drafts", async () => {
  const call = await capture({ api: "google-generative-ai-image", baseUrl: "https://generativelanguage.googleapis.com",
    model: "models/gemini-3-pro-image", images: [ref], size: "2K", aspectRatio: "4:3" },
  { candidates: [{ content: { parts: [{ thought: true, inlineData: { data: jpeg } },
    { text: "description" }, { inlineData: { mimeType: "image/png", data: png } }] } }] });
  assert.equal(call.url.pathname, "/v1beta/models/gemini-3-pro-image:generateContent");
  assert.equal(call.headers.get("x-goog-api-key"), defaults.apiKey);
  assert.equal(call.headers.has("authorization"), false);
  assert.deepEqual(call.payload.generationConfig.imageConfig, { aspectRatio: "4:3", imageSize: "2K" });
  assert.deepEqual(call.payload.contents[0].parts[1], { inlineData: { mimeType: "image/png", data: png } });
  assert.deepEqual(call.images, [ref]);
});

test("xAI generates and edits using JSON, with explicit inline output and singular or plural inputs", async () => {
  const opts = { api: "xai-images", model: "grok-imagine-image", size: "2K" };
  const generated = await capture({ ...opts, aspectRatio: "16:9" });
  assert.equal(generated.url.pathname, "/proxy/v1/images/generations");
  assert.deepEqual(generated.payload, { model: opts.model, prompt: defaults.prompt,
    response_format: "b64_json", aspect_ratio: "16:9", resolution: "2k" });
  const edit = await capture({ ...opts, images: [ref] });
  assert.equal(edit.url.pathname, "/proxy/v1/images/edits");
  assert.deepEqual(edit.payload.image, { type: "image_url", url: ref });
  assert.equal(edit.payload.images, undefined);
  const multi = await capture({ ...opts, images: [ref, ref], aspectRatio: "1:1" });
  assert.deepEqual(multi.payload.images, [edit.payload.image, edit.payload.image]);
  assert.equal(multi.payload.image, undefined);
});

test("reject unsupported options, malformed references and cancellation before billing", async () => {
  let count = 0;
  for (const [opts, message] of [
    [{ api: "openai-responses-image" }, "missingMainModel"],
    [{ api: "xai-images", size: "4K" }, "unsupportedOptions"],
    [{ api: "xai-images", images: [ref], aspectRatio: "1:1" }, "unsupportedOptions"],
    [{ model: "gpt-image-1", size: "2K" }, "unsupportedOptions"],
    [{ size: "4K", aspectRatio: "1:1" }, "unsupportedOptions"],
    [{ size: "1024x1024", aspectRatio: "16:9" }, "unsupportedOptions"],
    [{ api: "google-generative-ai-image", model: "gemini-2.5-flash-image", size: "2K" }, "unsupportedOptions"],
    [{ api: "anything" }, "unsupportedApi"],
    [{ images: ["https://private.invalid/"] }, "invalidImage"],
    [{ images: ["data:image/png;base64," + jpeg] }, "invalidImage"],
    [{ images: Array(9).fill(ref) }, "tooLarge"],
    [{ signal: AbortSignal.abort() }, "cancelled"],
    [{ baseUrl: "file:///secret" }, "invalidRequest"],
  ]) {
    await assert.rejects(generateDirectImages({ ...defaults, ...opts, fetch: async () => { count++; } }), { message });
  }
  assert.equal(count, 0);
});

test("never retries, follows URLs, exposes raw provider errors or accepts oversized responses", async () => {
  for (const [reply, message] of [
    [() => Response.json({ data: [{ url: "https://private.invalid/image.png" }] }), "noImages"],
    [() => Response.json({ data: [{ b64_json: "PHN2Zy8+" }] }), "invalidImage"],
    [() => new Response("fake-secret", { status: 429 }), "http:429"],
    [() => new Response("fake-secret"), "invalidResponse"],
    [() => { throw new Error("fake-secret"); }, "network"],
    [() => new Response("", { headers: { "content-length": "99000000" } }), "tooLarge"],
    [() => new Response(new ReadableStream({ start(controller) {
      const chunk = new Uint8Array(1024 * 1024);
      for (let i = 0; i < 34; i++) controller.enqueue(chunk);
      controller.close();
    } })), "tooLarge"],
  ]) {
    let count = 0;
    await assert.rejects(generateDirectImages({ ...defaults, fetch: async () => { count++; return reply(); } }), { message });
    assert.equal(count, 1);
  }
});

const imageProtocol = {
  id: "custom-painter", label: "  Painter  ", path: "/art/generate", resultPath: "data.*.images.0.content",
  body: { engine: "$model", inputs: [{ text: "$prompt" }], params: {
    steps: 12, transparent: false, seed: null, size: "$size", ratio: "$aspectRatio",
  } },
  editPath: "art/edit", editResultPath: "result.0",
  editBody: { text: "$prompt", refs: "$images", first: "$image", raw: "$imageBase64" },
};

test("custom templates keep the provider prefix, headers and literal JSON while substituting exact tokens", async () => {
  const normalized = validateImageProtocol(imageProtocol);
  assert.equal(normalized.label, "Painter");
  assert.equal(normalized.path, "art/generate");
  assert.deepEqual(validateImageProtocol(normalized), normalized);
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, ...init, payload: JSON.parse(init.body) });
    return Response.json({ data: [{ images: [{ content: ref }] }, { images: [{ content: jpeg }] }] });
  };
  const images = await generateTemplateImages(imageProtocol, { ...defaults, fetch, headers: { "X-Team": "demo" },
    prompt: '$size "is text"!', aspectRatio: " 3:4 " });
  assert.deepEqual(images, [ref, "data:image/jpeg;base64," + jpeg]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.href, defaults.baseUrl + "art/generate");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[0].credentials, "omit");
  assert.equal(calls[0].headers.get("authorization"), "Bearer fake-secret");
  assert.equal(calls[0].headers.get("x-team"), "demo");
  assert.equal(calls[0].headers.get("content-type"), "application/json");
  assert.deepEqual(calls[0].payload, { engine: defaults.model, inputs: [{ text: '$size "is text"!' }],
    params: { steps: 12, transparent: false, seed: null, ratio: "3:4" } });
});

test("custom edit templates support shared or separate request shapes and result selectors", async () => {
  const options = { ...defaults, images: [ref, ref], size: "1536x864" };
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ path: url.pathname, payload: JSON.parse(init.body) });
    return Response.json({ result: [png] });
  };
  assert.deepEqual(await generateTemplateImages(imageProtocol, { ...options, fetch }), [ref]);
  assert.deepEqual(calls[0], { path: "/proxy/v1/art/edit", payload: {
    text: defaults.prompt, refs: options.images, first: ref, raw: png,
  } });
  const shared = { ...imageProtocol, body: { text: "$prompt", images: "$images", size: "$size" }, resultPath: "result.0" };
  delete shared.editBody;
  delete shared.editResultPath;
  assert.deepEqual(await generateTemplateImages(shared, { ...options, fetch }), [ref]);
  assert.deepEqual(calls[1].payload, { text: defaults.prompt, images: options.images, size: "1536x864" });
  assert.equal(calls.length, 2);
});

test("invalid custom descriptors and unsupported edits never reach the network", async () => {
  const calls = [];
  const fetch = async () => calls.push("unexpected call");
  const proto = JSON.parse('{"__proto__":"x","text":"$prompt"}');
  const depth = Array(12).fill(0).reduce(child => ({ child }), "$prompt");
  const bad = [
    null, [], { ...imageProtocol, id: "openai-images" }, { ...imageProtocol, id: "custom-BAD" },
    { ...imageProtocol, id: "custom-" + "a".repeat(49) }, { ...imageProtocol, label: " " },
    { ...imageProtocol, headers: {} }, { ...imageProtocol, baseUrl: "https://invalid.invalid/" },
    ...["", "//host", "https://host", "../bad", "path/../bad", "/%2e%2e/x", "a%2Fb", "a?key=b", "a#bad",
      "a\\b", "a//b", "a/b/", "x/.", "p\nx", "a".repeat(257)].map(path => ({ ...imageProtocol, path })),
    ...["", "data..images", "constructor.x", "result.__proto__", "x.01", "x[0]", "a.".repeat(16) + "b"]
      .map(resultPath => ({ ...imageProtocol, resultPath })),
    ...[null, [], { a: 1 }, { text: "prefix $prompt" }, proto, depth,
      { text: "$prompt", entries: Array(513).fill(null) }, { text: "$prompt", entries: Array(5).fill("a".repeat(4000)) },
      { text: "$prompt", x: { constructor: "x" } }, { text: "$prompt", authorization: "x" },
      { text: "$prompt", nested: { "X-API-Key": "x" } }, { text: "$prompt", api_key: "x" },
      { text: "$prompt", x: "Bearer test" }, { text: "$prompt", x: "sk-1234567890" },
      { text: "$prompt", value: "https://private.invalid" }, { text: "$prompt", images: "$unknown" },
    ].map(body => ({ ...imageProtocol, body })),
    { ...imageProtocol, editBody: { text: "$prompt" } }, { ...imageProtocol, editBody: { refs: "$images" } },
    { ...imageProtocol, editPath: undefined }, { ...imageProtocol, editPath: "/../upload" },
    { ...imageProtocol, editResultPath: "x..b" },
  ];
  for (const protocol of bad) {
    assert.throws(() => validateImageProtocol(protocol), { message: "invalidProtocol" });
    await assert.rejects(generateTemplateImages(protocol, { ...defaults, fetch }), { message: "invalidProtocol" });
  }
  const generation = { id: "custom-a", label: "A", path: "generate", body: { text: "$prompt" }, resultPath: "image" };
  await assert.rejects(generateTemplateImages(generation, { ...defaults, fetch, images: [ref] }), { message: "unsupportedInput" });
  await assert.rejects(generateTemplateImages(imageProtocol, { ...defaults, fetch, images: ["https://private.invalid"] }), { message: "invalidImage" });
  await assert.rejects(generateTemplateImages(imageProtocol, { ...defaults, fetch, signal: AbortSignal.abort() }), { message: "cancelled" });
  await assert.rejects(generateTemplateImages({ ...generation, body: { text: Array(36).fill("$prompt") } },
    { ...defaults, fetch, prompt: "a".repeat(1024 * 1024) }), { message: "tooLarge" });
  assert.deepEqual(calls, []);
});

test("custom selectors stay bounded, reject links and malformed images, and never retry", async () => {
  const protocol = { ...imageProtocol, resultPath: "pictures.*" };
  for (const [reply, error] of [
    [() => Response.json({ pictures: ["https://invalid.invalid/file"] }), "invalidImage"],
    [() => Response.json({ pictures: ["PHN2Zy8+"] }), "invalidImage"],
    [() => Response.json({ pictures: Array(9).fill(png) }), "tooLarge"],
    [() => Response.json({ unrelated: [png] }), "noImages"],
    [() => new Response("sensitive", { status: 403 }), "http:403"],
    [() => { throw Error("sensitive"); }, "network"],
  ]) {
    let calls = 0;
    await assert.rejects(generateTemplateImages(protocol, {
      ...defaults, fetch: async () => { calls++; return reply(); },
    }), { message: error });
    assert.equal(calls, 1);
  }
});
