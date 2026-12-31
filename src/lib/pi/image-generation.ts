import type { PiModel } from "./protocol";
import type { CustomProvider, ModelsJson } from "./models";
import { modelRef } from "./model-scope";
import { t } from "../i18n";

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

export interface ImageProtocol {
  id: string;
  label: string;
  path: string;
  body: Record<string, unknown>;
  resultPath: string;
  editPath?: string;
  editBody?: Record<string, unknown>;
  editResultPath?: string;
  revision?: string;
}

export interface ImageCatalogModel {
  provider: string;
  id: string;
  api: string;
  input: boolean;
  generate: boolean;
  edit: boolean;
  known?: boolean;
}

export interface ImageCatalog {
  models: ImageCatalogModel[];
  protocols: ImageProtocol[];
  issues: string[];
}

export type ImageCatalogAction =
  | { operation: "catalog" }
  | { operation: "discover"; provider: string }
  | { operation: "saveProtocol"; protocol: ImageProtocol; expectedRevision: string | null }
  | { operation: "removeProtocol"; id: string; expectedRevision: string };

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
    "busy", "launcherUpgrade", "targetChanged", "remoteUnavailable", "unavailable", "invalidRequest", "cancelled",
    "noModels", "noImageModels", "invalidProtocol", "conflict", "inUse"];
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
  canGenerate?: boolean;
  canEdit?: boolean;
}

// A fetched provider list often contains only ids. Vision input alone never
// implies generation, and an id match is only a setup suggestion, not an API.
const IMAGE_ID = /(?:^|\/)(?:gpt-image(?:-|$)|gpt-[\d.]+-image(?:-|$)|grok-imagine-image(?:-|$)|dall-e(?:-|$)|gemini-(?:[^/]*-image|nano-banana)(?:[-:]|$)|flux[.-]|seedream[-.]|imagen-\d)/i;

export function imageCandidate(model: ImageCatalogModel) {
  return model.generate || model.edit || (!model.known && IMAGE_ID.test(model.id));
}

/** An exact Pi registration outranks a provider route, which outranks an ID hint. */
export function recommendImageApi(
  providerId: string, id: string, provider: CustomProvider | undefined, catalog: ImageCatalog,
  discovered?: ImageCatalogModel,
): string | undefined {
  if (!id) return;
  const registered = catalog.models.find(m => m.provider === providerId && m.id === id);
  if (registered?.api) return registered.api;
  if (discovered?.known && !imageCandidate(discovered)) return;
  const base = provider?.baseUrl ?? "";
  let host = "";
  try { host = new URL(base).hostname; } catch { /* Providers can inherit a base URL. */ }
  const router = providerId === "openrouter" || host === "openrouter.ai";
  if (router) return discovered?.api || (/gemini-|grok-imagine|nano-banana/i.test(id)
    ? "openrouter-chat-images" : "openrouter-images");
  if (providerId === "xai" || host === "api.x.ai") return "xai-images";
  if (discovered?.api) return discovered.api;
  if (provider?.api === "google-generative-ai" || host === "generativelanguage.googleapis.com") return "google-generative-ai-image";
  if (/^(?:models\/)?gemini-/i.test(id)) return "google-generative-ai-image";
  if (/^grok-imagine-image/i.test(id)) return "xai-images";
  if (/^(?:gpt-(?:[\d.]+-)?image|dall-e)/i.test(id) || (discovered?.generate && provider?.api?.startsWith("openai-"))) {
    return "openai-images";
  }
}

export function imageModelOptions(
  providers: ModelsJson["providers"],
  runtime: readonly PiModel[],
  catalog: readonly string[],
  inventory?: ImageCatalog,
  discovered: readonly ImageCatalogModel[] = [],
): ImageModelOption[] {
  const registered = new Set(catalog);
  const options = new Map<string, ImageModelOption>();
  function include(provider: string, id: string, explicit: boolean, custom: boolean, api?: string, acceptsImages?: boolean) {
    if (!provider || typeof id !== "string" || !id.trim()) return;
    const ref = modelRef(provider, id);
    // The enabled model list scopes chat. Image choices come from the active provider inventory.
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
  // A structured runtime entry identifies the provider and model independently.
  // Include image-only native models even if no chat row exists.
  for (const model of inventory?.models ?? []) {
    if (!model.generate && !model.edit) continue;
    const { provider, id, api, input, generate, edit } = model;
    const ref = modelRef(provider, id);
    const current = options.get(ref);
    if (current?.api && current.api !== api) continue;
    if (api.startsWith("custom-") && !inventory?.protocols.some(p => p.id === api)) continue;
    options.set(ref, { provider, id, api, ref, needsSetup: false, acceptsImages: current?.acceptsImages ?? input,
      canGenerate: generate, canEdit: edit });
  }
  for (const model of discovered) {
    if (!Object.hasOwn(providers, model.provider)) continue;
    const ref = modelRef(model.provider, model.id);
    const existing = options.get(ref);
    if (existing && !existing.needsSetup) continue;
    if (!imageCandidate(model)) { options.delete(ref); continue; }
    options.set(ref, { provider: model.provider, id: model.id, ref, needsSetup: true,
      acceptsImages: model.known ? model.input : undefined,
      canGenerate: model.known ? model.generate : undefined, canEdit: model.known ? model.edit : undefined });
  }
  for (const option of options.values()) {
    if (!option.api?.startsWith("custom-")) continue;
    const protocol = inventory?.protocols.find(p => p.id === option.api);
    option.canEdit = !!protocol?.editPath && option.acceptsImages !== false;
  }
  return [...options.values()];
}

export function imageModelInput(model: Pick<ImageModelOption, "canGenerate" | "acceptsImages" | "canEdit">,
  api: string, catalog: ImageCatalog): ("text" | "image")[] {
  if (api.startsWith("custom-") && !catalog.protocols.find(p => p.id === api)?.editPath) return ["text"];
  if (model.canEdit && model.canGenerate === false) return ["image"];
  return model.acceptsImages === false || model.canEdit === false ? ["text"] : ["text", "image"];
}

export interface ImageGenerationOptions {
  model?: string;
  mainModel?: string;
  aspectRatio?: string;
  size?: string;
}
