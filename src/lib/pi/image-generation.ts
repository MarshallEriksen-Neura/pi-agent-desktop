import type { PiImage } from "./protocol";

export const IMAGE_GENERATION_TIMEOUT_MS = 300_000;
export const IMAGE_ASPECT_RATIO_PRESETS = ["1:1", "16:9", "4:3", "9:16", "3:4"] as const;
export const IMAGE_SIZE_PRESETS = ["1K", "2K", "4K"] as const;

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
