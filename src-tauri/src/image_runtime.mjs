// Embedded after image_protocols.mjs in both the isolated helper and Pi extension.
import * as imageFs from "node:fs";
import * as imagePath from "node:path";
import { homedir as imageHome } from "node:os";
import { createHash as imageHash } from "node:crypto";

const directImageApis = new Set(["openai-images", "openai-responses-image", "google-generative-ai-image", "xai-images"]);

function imageProtocolDirectory() {
  const home = imageHome();
  const root = process.env.PI_CODING_AGENT_DIR || imagePath.join(home, ".pi", "agent");
  return imagePath.resolve(root.replace(/^~(?=[/\\]|$)/, () => home), "image-apis");
}

// Each extension is a declarative descriptor in the active Pi profile. Loading
// the catalog must never evaluate code from a workspace or start an auth flow.
function readImageProtocols() {
  const protocols = [];
  const issues = new Set();
  const dir = imageProtocolDirectory();
  try {
    const stat = imageFs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return { protocols, issues: [] };
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("invalidProtocol");
    const entries = imageFs.opendirSync(dir);
    try {
      for (let count = 0; ; count++) {
        const entry = entries.readSync();
        if (!entry) break;
        if (count >= 256) { issues.add("tooLarge"); break; }
        if (!entry.name.endsWith(".json")) continue;
        if (protocols.length >= 48) { issues.add("tooLarge"); break; }
        try {
          if (!entry.isFile() || !/^custom-[a-z0-9][a-z0-9-]{0,47}\.json$/.test(entry.name)) throw Error();
          const file = imagePath.join(dir, entry.name);
          const fd = imageFs.openSync(file, imageFs.constants.O_RDONLY | (imageFs.constants.O_NOFOLLOW ?? 0)
            | (imageFs.constants.O_NONBLOCK ?? 0));
          try {
            const info = imageFs.fstatSync(fd);
            if (!info.isFile() || info.size > 16384 || info.nlink !== 1) throw Error();
            const bytes = Buffer.alloc(info.size);
            if (imageFs.readSync(fd, bytes) !== bytes.length) throw Error();
            const protocol = validateImageProtocol(JSON.parse(bytes.toString("utf8")));
            if (protocol.id + ".json" !== entry.name) throw Error();
            protocols.push({ ...protocol, revision: imageHash("sha256").update(bytes).digest("hex") });
          } finally { imageFs.closeSync(fd); }
        } catch { issues.add("invalidProtocol"); }
      }
    } finally { entries.closeSync(); }
  } catch { issues.add("unavailable"); }
  return { protocols: protocols.sort((a, b) => a.id.localeCompare(b.id)), issues: [...issues] };
}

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
  const options = {
    api: model.api, model: model.id, baseUrl: auth.baseUrl || model.baseUrl,
    apiKey: auth.apiKey, headers: auth.headers, signal,
    mainModel: request.mainModel, prompt: request.prompt, images: request.images,
    aspectRatio: request.aspectRatio, size: request.size,
  };
  if (!model.api.startsWith("custom-")) return generateDirectImages(options);
  const registered = readImageProtocols().protocols.find(p => p.id === model.api);
  if (!registered) throw Error("unsupportedApi");
  const { revision, ...protocol } = registered;
  return generateTemplateImages(protocol, options);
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
  if (!images.length && !model.input.includes("text")) throw Error("unsupportedInput");
  if (directImageApis.has(model.api) || model.api.startsWith("custom-")) {
    if (model.api === "openai-responses-image" && (!mainModel || !runtime.getModel(provider, mainModel))) {
      throw Error("missingMainModel");
    }
    const resolution = await runtime.getAuth(model, { signal }).catch(() => undefined);
    return invokeImageAdapter(model, resolution?.auth, request, signal);
  }
  // Let Pi dispatch all other registered image APIs, including future providers.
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
    if (/no image implementation|no api provider|does not support image generation/i.test(result.errorMessage)) throw Error("unsupportedApi");
    if (/not configured|no api key|authentication/i.test(result.errorMessage)) throw Error("credentials");
    const status = /\b([45]\d\d)\b/.exec(result.errorMessage ?? "");
    throw Error(status ? "http:" + status[1] : "invalidResponse");
  }
  const output = result.output.filter(block => block.type === "image").map(imageDataUrl);
  if (!output.length) throw Error("noImages");
  return output;
}
