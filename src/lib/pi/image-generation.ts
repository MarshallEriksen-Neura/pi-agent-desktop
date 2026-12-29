import type { PiImage, PiModel } from "./protocol";
import type { ModelsJson } from "./models";
import { hasGlobEntry, isModelEnabled, modelRef } from "./model-scope";

export const IMAGE_GENERATION_TIMEOUT_MS = 300_000;
export const IMAGE_ASPECT_RATIO_PRESETS = ["1:1", "16:9", "4:3", "9:16", "3:4"] as const;
export const IMAGE_SIZE_PRESETS = ["1K", "2K", "4K"] as const;

export interface ImageModelOption {
  provider: string;
  id: string;
  ref: string;
  needsSetup: boolean;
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
  function include(provider: string, id: string, explicit: boolean, custom: boolean) {
    if (!provider || typeof id !== "string" || !id.trim()) return;
    const ref = modelRef(provider, id);
    // enabledModels scopes chat entries. Dedicated image entries have no
    // enable switch on the Models page and remain selectable independently.
    if (!explicit && scoped && !isModelEnabled(scoped, provider, id)) return;
    const needsSetup = !explicit && !registered.has(ref);
    if (needsSetup && (!custom || !IMAGE_ID.test(id))) return;
    if (!needsSetup || !options.has(ref)) options.set(ref, { provider, id, ref, needsSetup });
  }
  for (const [provider, config] of Object.entries(providers)) {
    if (Array.isArray(config?.models)) {
      for (const model of config.models) {
        if (!model || model.type === "classifier") continue;
        include(provider, model.id, model.type === "image", true);
      }
    }
    for (const id of Object.keys(config?.imageModelOverrides ?? {})) include(provider, id, true, true);
  }
  // The static catalog is evidence of capability only. It must never add
  // providers or ids absent from the user's current list.
  for (const { provider, id } of runtime) include(provider, id, false, false);
  return [...options.values()];
}

export interface ImageGenerationOptions {
  model?: string;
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
