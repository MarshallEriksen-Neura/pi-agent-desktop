import type { PiImage, PiModel } from "./protocol";
import type { ModelsJson } from "./models";
import { hasGlobEntry, isModelEnabled, modelRef } from "./model-scope";
import { t } from "../i18n";

export const IMAGE_GENERATION_TIMEOUT_MS = 300_000;
export const IMAGE_ASPECT_RATIO_PRESETS = ["1:1", "16:9", "4:3", "9:16", "3:4"] as const;
export const IMAGE_SIZE_PRESETS = ["1K", "2K", "4K"] as const;
export const PI_IMAGE_APIS = ["openrouter-images", "openrouter-chat-images", "pi-image"] as const;
export const IMAGE_APIS = [
  "openai-images", "openai-responses-image", "google-generative-ai-image", "xai-images", ...PI_IMAGE_APIS,
] as const;
export const IMAGE_ENDPOINTS: Record<typeof IMAGE_APIS[number], string> = {
  "openai-images": "/images/generations · /images/edits",
  "openai-responses-image": "/responses · image_generation",
  "google-generative-ai-image": "/models/{model}:generateContent",
  "xai-images": "/images/generations · /images/edits",
  "openrouter-images": "/images",
  "openrouter-chat-images": "/chat/completions",
  "pi-image": "/image",
};

export interface ImageGenerationRequest {
  provider: string;
  model: string;
  api?: string;
  mainModel?: string;
  prompt: string;
  images: string[];
  aspectRatio?: string;
  size?: string;
}

export function imageGenerationError(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  const http = /^http:(\d{3})$/.exec(code);
  if (http) return t("imageError.http", { status: http[1] });
  const known = ["unsupportedOptions", "noImages", "invalidImage", "invalidResponse", "missingMainModel",
    "unsupportedApi", "network", "tooLarge", "missingModel", "credentials", "timeout", "unsupportedInput",
    "busy", "unavailable", "invalidRequest", "cancelled"];
  return t(known.includes(code) ? `imageError.${code}` : "imageError.failed");
}

export function imagePresets(api?: string, id = "", references = 0, options: ImageGenerationOptions = {}) {
  const openai = api === "openai-images" || api === "openai-responses-image";
  const legacy = openai && /(?:^|\/)gpt-image-1(?:[.-]|$)/i.test(id);
  const ratios = legacy ? ["1:1", "3:2", "2:3"] : openai ? [...IMAGE_ASPECT_RATIO_PRESETS, "3:2", "2:3"]
    : api === "xai-images" && references === 1 ? [] : IMAGE_ASPECT_RATIO_PRESETS;
  const sizes = legacy || (api === "google-generative-ai-image" && /2\.5-flash-image/.test(id))
    ? ["1K"] : api === "xai-images" ? ["1K", "2K"] : IMAGE_SIZE_PRESETS;
  if (!openai || legacy) return { ratios, sizes };
  const wide = ["16:9", "9:16"];
  return {
    ratios: options.size === "4K" ? wide : ratios,
    sizes: options.aspectRatio && !wide.includes(options.aspectRatio) ? ["1K", "2K"] : sizes,
  };
}

export interface ImageModelOption {
  provider: string;
  id: string;
  ref: string;
  needsSetup: boolean;
  api?: string;
  acceptsImages?: boolean;
}

// A fetched provider list often contains only ids. Vision input alone never
// implies generation, and an id match is only a setup suggestion, not an API.
const IMAGE_ID = /(?:^|\/)(?:gpt-image(?:-|$)|gpt-[\d.]+-image(?:-|$)|grok-imagine-image(?:-|$)|dall-e(?:-|$)|gemini-[^/]*(?:-image|-nano-banana)(?:[-:]|$)|flux[.-]|seedream[-.]|imagen-\d)/i;

export function imageModelOptions(
  providers: ModelsJson["providers"],
  runtime: readonly PiModel[],
  catalog: readonly string[],
  enabled?: readonly string[] | null,
): ImageModelOption[] {
  const registered = new Set(catalog);
  const options = new Map<string, ImageModelOption>();
  const scoped = enabled?.length && !hasGlobEntry(enabled) ? enabled : null;
  function include(provider: string, id: string, explicit: boolean, custom: boolean, api?: string, acceptsImages?: boolean) {
    if (!provider || typeof id !== "string" || !id.trim()) return;
    const ref = modelRef(provider, id);
    // enabledModels scopes chat entries. Dedicated image entries have no
    // enable switch on the Models page and remain selectable independently.
    if (!explicit && scoped && !isModelEnabled(scoped, provider, id)) return;
    const needsSetup = !explicit && !registered.has(ref);
    if (needsSetup && (!custom || !IMAGE_ID.test(id))) return;
    if (!options.has(ref) || (explicit && (api || !options.get(ref)?.api))) {
      options.set(ref, { provider, id, ref, needsSetup, api, acceptsImages });
    }
  }
  for (const [provider, config] of Object.entries(providers)) {
    if (Array.isArray(config?.models)) {
      for (const model of config.models) {
        if (!model || model.type === "classifier") continue;
        const image = model.type === "image";
        include(provider, model.id, image, true, image ? model.api : undefined,
          image ? !!model.input?.includes("image") : undefined);
      }
    }
    for (const [id, override] of Object.entries(config?.imageModelOverrides ?? {})) {
      include(provider, id, true, true, undefined, override?.input?.includes("image"));
    }
  }
  // The static catalog is evidence of capability only. It must never add
  // providers or ids absent from the user's current list.
  for (const { provider, id } of runtime) include(provider, id, false, false);
  return [...options.values()];
}

export interface ImageGenerationOptions {
  model?: string;
  mainModel?: string;
  aspectRatio?: string;
  size?: string;
}

export function normalizeImageGenerationOptions(options: ImageGenerationOptions): ImageGenerationOptions {
  const normalized: ImageGenerationOptions = {};
  for (const key of ["model", "aspectRatio", "size"] as const) {
    const value = options[key]?.trim();
    if (value) normalized[key] = value;
  }
  return normalized;
}

export function buildImageGenerationPrompt(
  prompt: string,
  options: ImageGenerationOptions,
  references: readonly PiImage[] = [],
): string {
  const normalized = normalizeImageGenerationOptions(options);
  return [
    "Generate an image using Pi codemode.",
    'Use models.getModelOfType("image", provider, id) for the selected provider/id, or models.getAvailableOfType("image") when no model is selected.',
    "Call models.generateImages with the text prompt and any attached reference images.",
    "The third argument may contain only aspectRatio and size. Pass the selected values unchanged.",
    'Start the codemode script with // @options: {"timeout_ms":300000} because image generation can take minutes.',
    "Emit every returned image block with image(block). If generation is unavailable, explain the missing model or credential and do not use another image service.",
    `Selected options: ${JSON.stringify(normalized)}`,
    `Attached reference images: ${references.length}`,
    `Request: ${prompt}`,
  ].join("\n");
}
