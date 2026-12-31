import assert from "node:assert/strict";
import test from "node:test";
import { generateDirectImages } from "../src-tauri/src/image_protocols.mjs";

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
