const MAX_IMAGE_CHARS = 16 * 1024 * 1024;
const MAX_TOTAL_CHARS = 32 * 1024 * 1024;

/** Only inline raster images. Never open paths or URLs supplied by a tool or an SSH host. */
export function toolMedia(result: unknown, duration: unknown) {
  const content = (result as { content?: unknown } | null)?.content;
  const images: string[] = [];
  let size = 0;
  let omittedImages = false;
  if (Array.isArray(content)) for (const block of content) {
    if (block?.type !== "image") continue;
    const { data, mimeType } = block;
    if (images.length >= 8 || typeof mimeType !== "string" || !/^image\/(png|jpeg|webp|gif)$/.test(mimeType) ||
        typeof data !== "string" || !data || data.length > MAX_IMAGE_CHARS || size + data.length > MAX_TOTAL_CHARS ||
        data.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) {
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
