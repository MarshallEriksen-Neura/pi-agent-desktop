// The CLI continues to own tool selection, model resolution, credentials and history.
// Register only the missing image transports on providers that explicitly use them.
export default function registerDesktopImageApis(pi) {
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
  });
}
