// Pi normalizes a missing input declaration to ["text"]. Retain just the
// identities of automatic chat entries, never the profile's credentials.
function automaticChatModels() {
  const automatic = new Map();
  const file = imagePath.join(imagePath.dirname(imageProtocolDirectory()), "models.json");
  try {
    const stat = imageFs.lstatSync(file);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return automatic;
    const { providers } = JSON.parse(imageFs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    for (const [provider, config] of Object.entries(providers ?? {})) {
      if (!Array.isArray(config?.models)) continue;
      const ids = new Set();
      for (const entry of config.models) {
        if ((entry?.type ?? "chat") !== "chat" || !entry?.id) continue;
        if (entry.input === undefined && config.modelOverrides?.[entry.id]?.input === undefined) ids.add(entry.id);
        else ids.delete(entry.id);
      }
      if (ids.size) automatic.set(provider, ids);
    }
  } catch { /* No readable custom profile: keep Pi's own declarations. */ }
  return automatic;
}

const visionCatalogProviders = new Map([
  ["openai-responses", "openai"], ["openai-completions", "openai"],
  ["openai-codex-responses", "openai-codex"], ["anthropic-messages", "anthropic"],
  ["google-generative-ai", "google"], ["bedrock-converse-stream", "amazon-bedrock"],
]);

// Match only explicit capability errors. A corrupt upload, rate limit or
// authentication error says nothing about the model's input modalities.
function rejectedVision(error) {
  if (typeof error !== "string" || /image (?:size|format|resolution|type|generation|editing)|image\/(?:png|jpeg|webp|gif)/i.test(error)) return false;
  return [
    /\bmodel\b[^\n]{0,80}?(?:does not support|doesn't support|cannot (?:accept|process)) (?:the |any )?(?:images?|image inputs?|vision|multimodal input)\b/i,
    /(?:image inputs?|images|vision|input_image|image_url)["']? (?:is |are )?(?:not supported|unsupported|not allowed) (?:by|for|on|with|in) (?:this |the )?model/i,
    /模型不支持(?:图片|图像|视觉|多模态)(?!生成|编辑|格式|大小)/,
  ].some(pattern => pattern.test(error));
}

// The CLI continues to own tool selection, model resolution, credentials and history.
// Register only the missing image transports on providers that explicitly use them.
export default function registerDesktopImageApis(pi) {
  let automatic = new Map();
  let sentImages = false;
  const isAuto = (model, registry) => model && (model.type ?? "chat") === "chat" &&
    automatic.get(model.provider)?.has(model.id) && !registry.getRegisteredNativeProvider?.(model.provider) &&
    !registry.getRegisteredProviderConfig?.(model.provider)?.models;
  function resolveVision(model, registry) {
    if (!isAuto(model, registry)) return;
    const declared = readChatVision(model.provider, model.baseUrl, model.id);
    const native = visionCatalogProviders.get(model.api);
    const official = declared === undefined && native && native !== model.provider &&
      !automatic.get(native)?.has(model.id) ? registry.find?.(native, model.id) : undefined;
    const enabled = declared ?? (official && official.api === model.api ? official.input?.includes("image") : undefined) ?? true;
    model.input = enabled ? ["text", "image"] : ["text"];
  }

  pi.on("session_start", (_event, ctx) => {
    const registry = ctx.modelRegistry;
    const byProvider = new Map();
    const custom = new Set(readImageProtocols().protocols.map(p => p.id));
    for (const model of registry.getModelsOfType?.("image") ?? []) {
      if (!directImageApis.has(model.api) && !custom.has(model.api)) continue;
      const provider = model.provider;
      if (registry.getRegisteredNativeProvider?.(provider)) continue;
      const images = byProvider.get(provider) ?? { ...registry.getRegisteredProviderConfig?.(provider)?.images };
      if (images[model.api]) continue;
      images[model.api] = {
        async generateImages(selected, context, options = {}) {
          const result = { api: selected.api, provider, model: selected.id, timestamp: Date.now(), output: [] };
          const timeout = AbortSignal.timeout(300000);
          const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
          try {
            const refs = context.input.filter(block => block.type === "image");
            if (refs.length && !selected.input.includes("image")) throw Error("unsupportedInput");
            if (!refs.length && !selected.input.includes("text")) throw Error("unsupportedInput");
            const output = await invokeImageAdapter(selected, options, {
              prompt: context.input.filter(block => block.type === "text").map(block => block.text).join("\n\n"),
              images: refs.map(imageDataUrl),
              mainModel: ctx.model?.provider === provider ? ctx.model.id : undefined,
              aspectRatio: options.aspectRatio, size: options.size,
            }, signal);
            return { ...result, output: output.map(imageContext), stopReason: "stop" };
          } catch (error) {
            return { ...result, stopReason: signal.aborted ? "aborted" : "error",
              errorMessage: timeout.aborted ? "timeout" : error.message };
          }
        },
      };
      byProvider.set(provider, images);
    }
    for (const [provider, images] of byProvider) pi.registerProvider(provider, { images });
    automatic = automaticChatModels();
    sentImages = false;
    resolveVision(ctx.model, registry);
  });
  pi.on("model_select", ({ model }, ctx) => resolveVision(model, ctx.modelRegistry));
  pi.on("input", (event, ctx) => {
    if (!event.images?.length) return;
    if (pi.getSettings?.()?.images?.blockImages) {
      ctx.ui?.notify?.("pi-desktop:vision-blocked", "warning");
      return { action: "handled" };
    }
    resolveVision(ctx.model, ctx.modelRegistry);
    // A model switch or discovery in another process can race the desktop's
    // snapshot. Don't let Pi quietly drop the attachment on a text-only route.
    if (Array.isArray(ctx.model?.input) && !ctx.model.input.includes("image")) {
      ctx.ui?.notify?.("pi-desktop:vision-unavailable", "warning");
      return { action: "handled" };
    }
  });
  pi.on("before_agent_start", (_event, ctx) => resolveVision(ctx.model, ctx.modelRegistry));
  pi.on("message_end", ({ message }, ctx) => {
    if (message?.role === "user") {
      sentImages = Array.isArray(message.content) && message.content.some(block => block.type === "image");
      return;
    }
    if (message?.role !== "assistant" || !sentImages) return;
    sentImages = false;
    const model = ctx.model;
    if (message.stopReason !== "error" || !rejectedVision(message.errorMessage) ||
        !model || model.provider !== message.provider || model.id !== message.model) return;
    if (isAuto(model, ctx.modelRegistry)) {
      rememberVisionRejection(model.provider, model.baseUrl, model.id);
      model.input = ["text"];
    }
    ctx.ui?.notify?.("pi-desktop:vision-rejected", "warning");
  });
}
