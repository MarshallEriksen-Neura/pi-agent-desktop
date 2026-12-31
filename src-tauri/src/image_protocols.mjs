// Also embedded in the Pi extension. Keep this module free of startup I/O.
const imageMaxChars = 16 * 1024 * 1024;
const imageBatchChars = 2 * imageMaxChars;
const imageResponseBytes = imageBatchChars + 1024 * 1024;

// Match the desktop image viewer and save_tool_image. Some compatible APIs
// omit the media type, so identify inline raster content from its bytes.
function imageRaster(value, declaredType) {
  if (typeof value !== "string" || !value) throw new Error("invalidImage");
  const prefix = /^data:(image\/(?:png|jpeg|webp|gif));base64,/.exec(value);
  const data = value.slice(prefix?.[0].length ?? 0);
  if (data.length > imageMaxChars) throw new Error("tooLarge");
  if (!data || data.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data) ||
    Buffer.from(data.slice(-4), "base64").toString("base64") !== data.slice(-4)) throw new Error("invalidImage");
  const head = Buffer.from(data.slice(0, 16), "base64");
  const signature = head.toString("latin1");
  const mimeType = signature.startsWith("\x89PNG\r\n\x1a\n") ? "image/png"
    : signature.startsWith("\xff\xd8\xff") ? "image/jpeg"
    : /^GIF8[79]a/.test(signature) ? "image/gif"
    : signature.startsWith("RIFF") && signature.slice(8) === "WEBP" ? "image/webp" : null;
  if (!mimeType || (declaredType && mimeType !== declaredType) || (prefix && prefix[1] !== mimeType)) {
    throw new Error("invalidImage");
  }
  return { mimeType, data };
}

function imageDimensions(model, size, ratio) {
  if (!size && !ratio) return undefined;
  const preset = size || "1K";
  const shape = ratio || (preset === "4K" ? "16:9" : "1:1");
  const dimensions = {
    "1K": { "1:1": "1024x1024", "16:9": "1536x864", "9:16": "864x1536", "4:3": "1152x864",
      "3:4": "864x1152", "3:2": "1536x1024", "2:3": "1024x1536" },
    "2K": { "1:1": "2048x2048", "16:9": "2048x1152", "9:16": "1152x2048", "4:3": "2048x1536",
      "3:4": "1536x2048", "3:2": "2016x1344", "2:3": "1344x2016" },
    "4K": { "16:9": "3840x2160", "9:16": "2160x3840" },
  };
  const custom = /^\d{2,4}X\d{2,4}$/.test(preset);
  const pixels = custom ? preset.toLowerCase() : dimensions[preset]?.[shape];
  if (typeof pixels !== "string") throw new Error("unsupportedOptions");
  const [w, h] = pixels.split("x").map(Number);
  if (custom && ratio && (!/^[1-9]\d{0,3}:[1-9]\d{0,3}$/.test(ratio) ||
    w * Number(ratio.split(":")[1]) !== h * Number(ratio.split(":")[0]))) throw new Error("unsupportedOptions");
  if (w % 16 || h % 16 || Math.max(w, h) > Math.min(3840, Math.min(w, h) * 3) ||
    w * h < 655360 || w * h > 8294400) throw new Error("unsupportedOptions");
  if (/(?:^|\/)gpt-image-1(?:$|[-.])/i.test(model) &&
    !["1024x1024", "1536x1024", "1024x1536"].includes(pixels)) throw new Error("unsupportedOptions");
  return pixels;
}

function imagePayload({ api, model, mainModel, prompt, images, size, aspectRatio }, refs) {
  const path = images.length ? "images/edits" : "images/generations";
  if (api === "google-generative-ai-image") {
    const id = model.replace(/^models\//, "");
    if (!/^[\w-][\w.-]*$/.test(id)) throw new Error("invalidRequest");
    const fixedSize = /^gemini-2\.5-flash-image/.test(id);
    if (size && !(fixedSize ? ["1K"] : ["512", "1K", "2K", "4K"]).includes(size)) throw new Error("unsupportedOptions");
    if (aspectRatio && !["1:1", "1:4", "4:1", "1:8", "8:1", "2:3", "3:2", "3:4", "4:3",
      "4:5", "5:4", "9:16", "16:9", "21:9"].includes(aspectRatio)) throw new Error("unsupportedOptions");
    return { path: `models/${id}:generateContent`, body: {
      contents: [{ role: "user", parts: [{ text: prompt }, ...refs.map((inlineData) => ({ inlineData }))] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"],
        ...((aspectRatio || (size && !fixedSize)) && { imageConfig: { aspectRatio, imageSize: fixedSize ? undefined : size } }) },
    } };
  }
  if (api === "xai-images") {
    if ((size && !["1K", "2K"].includes(size)) || images.length > 5 || (images.length === 1 && aspectRatio) ||
      (aspectRatio && !["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "2:1", "1:2",
        "19.5:9", "9:19.5", "20:9", "9:20", "21:9", "5:2"].includes(aspectRatio))) throw new Error("unsupportedOptions");
    const sources = images.map((url) => ({ url, type: "image_url" }));
    return { path, body: { model, prompt, response_format: "b64_json", aspect_ratio: aspectRatio,
      resolution: size?.toLowerCase(), ...(sources.length === 1 ? { image: sources[0] } : sources.length ? { images: sources } : {}) } };
  }
  if (api !== "openai-images" && api !== "openai-responses-image") throw new Error("unsupportedApi");
  const dimensions = imageDimensions(model, size, aspectRatio);
  if (api === "openai-responses-image") {
    if (typeof mainModel !== "string" || !mainModel.trim() || mainModel === model) throw new Error("missingMainModel");
    return { path: "responses", body: {
      model: mainModel, store: false,
      input: [{ role: "user", content: [{ type: "input_text", text: prompt },
        ...images.map((image_url) => ({ type: "input_image", image_url }))] }],
      tools: [{ type: "image_generation", model, size: dimensions }],
      tool_choice: { type: "image_generation" },
    } };
  }
  if (!refs.length) return { path, body: { model, prompt, size: dimensions } };
  const body = new FormData();
  body.set("model", model);
  body.set("prompt", prompt);
  if (dimensions) body.set("size", dimensions);
  for (const [index, { mimeType, data }] of refs.entries()) {
    if (mimeType === "image/gif") throw new Error("unsupportedOptions");
    body.append(refs.length === 1 ? "image" : "image[]", new Blob([Buffer.from(data, "base64")], { type: mimeType }),
      `reference-${index}.${mimeType.slice(6)}`);
  }
  return { path, body };
}

async function readImageResponse(response, signal) {
  const oversized = Number(response.headers.get("content-length")) > imageResponseBytes;
  if (!response.ok || oversized) {
    await response.body?.cancel().catch(() => {});
    throw new Error(!response.ok ? `http:${response.status}` : "tooLarge");
  }
  if (!response.body) throw new Error("invalidResponse");
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > imageResponseBytes) break;
      chunks.push(chunk);
    }
  } catch {
    throw new Error(signal?.aborted ? "cancelled" : "network");
  }
  if (bytes > imageResponseBytes) throw new Error("tooLarge");
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } catch {
    throw new Error("invalidResponse");
  }
}

function imageResults(api, response, resultPath) {
  const result = [];
  let chars = 0;
  function add(value, type) {
    const { data, mimeType } = imageRaster(value, type);
    chars += data.length;
    if (result.length >= 8 || chars > imageBatchChars) throw new Error("tooLarge");
    result.push(`data:${mimeType};base64,${data}`);
  }
  if (resultPath) {
    const steps = resultPath.split(".");
    let visited = 0;
    const read = (node, index) => {
      if (++visited > 4096) throw new Error("tooLarge");
      if (index === steps.length) return add(node);
      const key = steps[index];
      if (key === "*") {
        if (Array.isArray(node)) for (const item of node) read(item, index + 1);
      } else if (node && typeof node === "object" && Object.hasOwn(node, key)) {
        read(node[key], index + 1);
      }
    };
    read(response, 0);
  } else if (api === "google-generative-ai-image") {
    if (!Array.isArray(response?.candidates)) throw new Error("noImages");
    for (const candidate of response.candidates) {
      if (!Array.isArray(candidate?.content?.parts)) continue;
      for (const part of candidate.content.parts) {
        // Thinking models may return intermediate image drafts, not final images.
        if (part?.thought) continue;
        const inline = part?.inlineData ?? part?.inline_data;
        if (inline) add(inline.data, inline.mimeType ?? inline.mime_type);
      }
    }
  } else if (api === "openai-responses-image") {
    if (!Array.isArray(response?.output)) throw new Error("invalidResponse");
    for (const item of response.output) {
      if (item?.type === "image_generation_call" && item.result) add(item.result);
    }
  } else {
    if (!Array.isArray(response?.data)) throw new Error("invalidResponse");
    for (const item of response.data) {
      // Never follow provider-supplied links, including signed URLs.
      if (item?.b64_json) add(item.b64_json);
    }
  }
  if (!result.length) throw new Error("noImages");
  return result;
}

function imageRequestRefs({ model, prompt, images = [], size, aspectRatio, signal }) {
  if (signal?.aborted) throw new Error("cancelled");
  if (typeof model !== "string" || !model.trim() || typeof prompt !== "string" || !prompt.trim() ||
    !Array.isArray(images) || (size != null && typeof size !== "string") ||
    (aspectRatio != null && typeof aspectRatio !== "string")) throw new Error("invalidRequest");
  if (images.length > 8 || prompt.length > 1024 * 1024) throw new Error("tooLarge");
  let chars = 0;
  return images.map((url) => {
    if (typeof url !== "string" || !url.startsWith("data:image/")) throw new Error("invalidImage");
    const ref = imageRaster(url);
    chars += ref.data.length;
    if (chars > imageBatchChars) throw new Error("tooLarge");
    return ref;
  });
}

/** Send exactly one billed operation. Auth and cancellation are owned by the caller. */
async function postImagePayload({ baseUrl, apiKey, headers, signal, fetch: requestFetch = globalThis.fetch },
  api, { path, body }, resultPath) {
  let url, requestHeaders;
  try {
    url = new URL(baseUrl);
    const google = api === "google-generative-ai-image";
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
    const root = url.pathname.replace(/\/+$/, "") ||
      (google && url.hostname === "generativelanguage.googleapis.com" ? "/v1beta" : "");
    url.pathname = `${root}/${path}`;
    requestHeaders = new Headers(headers);
    if (apiKey && !requestHeaders.has("authorization") && !requestHeaders.has("x-goog-api-key")) {
      if (google) requestHeaders.set("x-goog-api-key", apiKey);
      else requestHeaders.set("authorization", `Bearer ${apiKey}`);
    }
    // Let fetch choose the multipart boundary, even when a provider sets a JSON default.
    if (body instanceof FormData) requestHeaders.delete("content-type");
    else requestHeaders.set("content-type", "application/json");
  } catch {
    throw new Error("invalidRequest");
  }
  let response;
  try {
    response = await requestFetch(url, {
      method: "POST", headers: requestHeaders, signal, redirect: "error", credentials: "omit",
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
  } catch {
    throw new Error(signal?.aborted ? "cancelled" : "network");
  }
  const payload = await readImageResponse(response, signal);
  if (signal?.aborted) throw new Error("cancelled");
  return imageResults(api, payload, resultPath);
}

export async function generateDirectImages(options) {
  const refs = imageRequestRefs(options);
  const { api, model, mainModel, prompt, images = [], size, aspectRatio } = options;
  return postImagePayload(options, api, imagePayload({
    api, model, mainModel, prompt, images, size: size?.trim().toUpperCase() || undefined,
    aspectRatio: aspectRatio?.trim() || undefined,
  }, refs));
}

const imageProtocolFields = new Set(["id", "label", "path", "editPath", "body", "editBody", "resultPath", "editResultPath"]);
const imageTokens = new Set(["$model", "$prompt", "$images", "$image", "$imageBase64", "$size", "$aspectRatio"]);

function requireImageProtocol(condition) {
  if (!condition) throw new Error("invalidProtocol");
}

function imageTemplateObject(value) {
  return value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function safeImageField(name) {
  const key = name.replace(/[-_]/g, "").toLowerCase();
  return /^[A-Za-z_][\w-]{0,63}$/.test(name) &&
    !/^(?:proto|prototype|constructor|key|auth|bearer|signature)$/.test(key) &&
    !/(?:headers?|authorization|authentication|cookies?|apikey|token|secret|password|accesskey|privatekey|credentials?)$/.test(key);
}

function safeImageLiteral(value) {
  // Descriptors may be displayed on a different device. Never accept connection
  // credentials, header literals or external resource references as parameters.
  return !/[\u0000-\u001f\u007f]|\/\/|\\\\|\b(?:data|file|javascript):/i.test(value) &&
    !/\b(?:bearer|basic)\s+\S+|(?:authorization|cookie|api[-_]?key|token|secret|password)\s*[:=]/i.test(value) &&
    !/\b(?:sk-|AIza|gh[pousr]_)[\w-]{6,}|eyJ[\w-]+\.[\w-]+\.[\w-]+/i.test(value);
}

function imageTemplatePath(value) {
  requireImageProtocol(typeof value === "string" && value.length <= 256 && safeImageLiteral(value));
  // A leading slash is cosmetic: never let URL resolution replace a provider's
  // configured prefix, switch hosts, or decode dot segments.
  const relative = value.replace(/^\//, "");
  requireImageProtocol(relative.split("/").every(part => /^[\w~-][\w.~-]*$/.test(part)));
  return relative;
}

function imageResultPath(value) {
  requireImageProtocol(typeof value === "string" && value.length <= 256 && safeImageLiteral(value));
  const parts = value.split(".");
  requireImageProtocol(parts.length <= 16 &&
    parts.every(key => key === "*" || /^(?:0|[1-9]\d{0,8})$/.test(key) || safeImageField(key)));
  return value;
}

/** A declarative JSON POST body, never executable code or a source of authentication. */
export function validateImageProtocol(raw) {
  requireImageProtocol(imageTemplateObject(raw) && Object.keys(raw).every(field => imageProtocolFields.has(field)));
  const { id, label } = raw;
  requireImageProtocol(typeof id === "string" && /^custom-[a-z0-9][a-z0-9-]{0,47}$/.test(id));
  requireImageProtocol(typeof label === "string" && label.trim() && label.length <= 80 && safeImageLiteral(label));
  let nodes = 0;
  function checkBody(body, editing) {
    requireImageProtocol(imageTemplateObject(body));
    const tokens = new Set();
    function inspect(value, depth) {
      requireImageProtocol(++nodes <= 512 && depth <= 10);
      if (typeof value === "string") {
        requireImageProtocol(value.length <= 4096 && safeImageLiteral(value));
        if (value.includes("$")) {
          requireImageProtocol(imageTokens.has(value));
          tokens.add(value);
        }
      } else if (Array.isArray(value)) {
        requireImageProtocol(value.length <= 512);
        for (const child of value) inspect(child, depth + 1);
      } else if (imageTemplateObject(value)) {
        for (const [key, child] of Object.entries(value)) {
          requireImageProtocol(safeImageField(key));
          inspect(child, depth + 1);
        }
      } else {
        requireImageProtocol(value === null || typeof value === "boolean" || Number.isFinite(value));
      }
    }
    inspect(body, 0);
    requireImageProtocol(tokens.has("$prompt"));
    if (editing) requireImageProtocol(tokens.has("$images") || tokens.has("$image") || tokens.has("$imageBase64"));
  }

  const protocol = { id, label: label.trim(), path: imageTemplatePath(raw.path), body: raw.body,
    resultPath: imageResultPath(raw.resultPath) };
  checkBody(raw.body, raw.editPath !== undefined && raw.editBody === undefined);
  if (raw.editPath !== undefined) {
    protocol.editPath = imageTemplatePath(raw.editPath);
    if (raw.editBody !== undefined) {
      checkBody(raw.editBody, true);
      protocol.editBody = raw.editBody;
    }
    if (raw.editResultPath !== undefined) protocol.editResultPath = imageResultPath(raw.editResultPath);
  } else {
    requireImageProtocol(raw.editBody === undefined && raw.editResultPath === undefined);
  }
  requireImageProtocol(Buffer.byteLength(JSON.stringify(protocol)) <= 16 * 1024);
  return protocol;
}

export async function generateTemplateImages(raw, options) {
  const protocol = validateImageProtocol(raw);
  const refs = imageRequestRefs(options);
  const editing = refs.length > 0;
  if (editing && !protocol.editPath) throw new Error("unsupportedInput");
  const values = {
    $prompt: options.prompt, $model: options.model, $images: options.images ?? [],
    $image: options.images?.[0], $imageBase64: refs[0]?.data,
    $size: options.size?.trim() || undefined, $aspectRatio: options.aspectRatio?.trim() || undefined,
  };
  // Repeated references must not inflate a small descriptor into an unbounded request.
  let remaining = 34 * 1024 * 1024;
  const sizes = new Map();
  function render(value) {
    if (Array.isArray(value)) return value.map(render).filter(item => item !== undefined);
    if (imageTemplateObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, render(child)]));
    }
    if (!imageTokens.has(value)) return value;
    const resolved = values[value];
    if (resolved === undefined) return undefined;
    if (!sizes.has(value)) sizes.set(value, Buffer.byteLength(JSON.stringify(resolved)));
    remaining -= sizes.get(value);
    if (remaining < 0) throw new Error("tooLarge");
    return resolved;
  }
  const path = editing ? protocol.editPath : protocol.path;
  const body = render(editing ? protocol.editBody ?? protocol.body : protocol.body);
  const resultPath = editing ? protocol.editResultPath ?? protocol.resultPath : protocol.resultPath;
  return postImagePayload(options, protocol.id, { path, body }, resultPath);
}
