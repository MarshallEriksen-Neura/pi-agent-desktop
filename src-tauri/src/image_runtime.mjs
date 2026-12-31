// Embedded after image_protocols.mjs in both the isolated helper and Pi extension.
const directImageApis = new Set(["openai-images", "openai-responses-image", "google-generative-ai-image", "xai-images"]);

function imageContext(dataUrl) {
  if (typeof dataUrl !== "string" || dataUrl.length > 16 * 1024 * 1024 + 32) throw Error("invalidImage");
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-zA-Z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match || match[2].length % 4) throw Error("invalidImage");
  return { type: "image", mimeType: match[1], data: match[2] };
}

function imageDataUrl(block) {
  return `data:${block.mimeType};base64,${block.data}`;
}

function invokeImageAdapter(model, auth, request, signal) {
  if (!auth || (!auth.apiKey && !Object.keys(auth.headers ?? {}).length)) throw Error("credentials");
  return generateDirectImages({
    api: model.api, model: model.id, baseUrl: auth.baseUrl || model.baseUrl,
    apiKey: auth.apiKey, headers: auth.headers, signal,
    mainModel: request.mainModel, prompt: request.prompt, images: request.images,
    aspectRatio: request.aspectRatio, size: request.size,
  });
}

async function runImageRequest(runtime, request, signal) {
  const { provider, model: id, api, prompt, images, size, aspectRatio, mainModel } = request;
  if (![provider, id, prompt].every(v => typeof v === "string" && v.trim()) || prompt.length > 65536 ||
      !Array.isArray(images) || images.length > 8 ||
      [api, size, aspectRatio, mainModel].some(v => v !== undefined && (typeof v !== "string" || v.length > 512))) {
    throw Error("invalidRequest");
  }
  // Resolve only the exact image entry. Never use URLs, headers or credentials from the webview.
  const model = runtime.getModelOfType("image", provider, id);
  if (!model || (api && api !== model.api)) throw Error("missingModel");
  if (images.length && !model.input.includes("image")) throw Error("unsupportedInput");
  if (directImageApis.has(model.api)) {
    if (model.api === "openai-responses-image" && (!mainModel || !runtime.getModel(provider, mainModel))) {
      throw Error("missingMainModel");
    }
    const resolution = await runtime.getAuth(model, { signal }).catch(() => undefined);
    return invokeImageAdapter(model, resolution?.auth, request, signal);
  }
  if (!["openrouter-images", "openrouter-chat-images", "pi-image"].includes(model.api)) throw Error("unsupportedApi");
  const refs = images.map(imageContext);
  const result = await runtime.generateImages(model, { input: [{ type: "text", text: prompt }, ...refs] }, {
    signal, size, aspectRatio, maxRetries: 0,
    fetch: async (url, init) => {
      const response = await fetch(url, { ...init, redirect: "error" });
      const bytes = [];
      let length = 0;
      for await (const chunk of response.body ?? []) {
        length += chunk.length;
        if (length > 36 * 1024 * 1024) throw Error("tooLarge");
        bytes.push(chunk);
      }
      return new Response(Buffer.concat(bytes), { status: response.status, headers: response.headers });
    },
  });
  if (result.stopReason === "error" || result.stopReason === "aborted") {
    if (/not configured|no api key|authentication/i.test(result.errorMessage)) throw Error("credentials");
    const status = /\b([45]\d\d)\b/.exec(result.errorMessage ?? "");
    throw Error(status ? "http:" + status[1] : "invalidResponse");
  }
  const output = result.output.filter(block => block.type === "image").map(imageDataUrl);
  if (!output.length) throw Error("noImages");
  return output;
}
