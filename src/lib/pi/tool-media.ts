import type { PiImage } from "./protocol";

const MAX_IMAGE_CHARS = 16 * 1024 * 1024;
export const MAX_TOTAL_CHARS = 32 * 1024 * 1024;
export const MAX_TOOL_IMAGES = 8;

/** "data:image/png;base64,AAAA…" → pi RPC ImageContent, or null if not a base64 data URL */
export function dataUrlToPiImage(dataUrl: string): PiImage | null {
  const m = /^data:([^;,]+);base64,(.+)$/.exec(dataUrl);
  return m ? { type: "image", data: m[2], mimeType: m[1] } : null;
}

export function validToolImage(mimeType: unknown, data: unknown): data is string {
  return typeof mimeType === "string" && /^image\/(png|jpeg|webp|gif)$/.test(mimeType) &&
    typeof data === "string" && data.length > 0 && data.length <= MAX_IMAGE_CHARS &&
    data.length % 4 === 0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(data);
}

/** Only inline raster images. Never open paths or URLs supplied by a tool or an SSH host. */
export function toolMedia(result: unknown, duration: unknown) {
  const content = (result as { content?: unknown } | null)?.content;
  const images: string[] = [];
  let size = 0;
  let omittedImages = false;
  if (Array.isArray(content)) for (const block of content) {
    if (block?.type !== "image") continue;
    const { data, mimeType } = block;
    if (images.length >= MAX_TOOL_IMAGES || !validToolImage(mimeType, data) || size + data.length > MAX_TOTAL_CHARS) {
      omittedImages = true;
      continue;
    }
    size += data.length;
    images.push("data:" + mimeType + ";base64," + data);
  }
  return {
    ...(images.length ? { images } : {}),
    ...(omittedImages ? { omittedImages } : {}),
    ...(typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? { durationMs: duration } : {}),
  };
}
