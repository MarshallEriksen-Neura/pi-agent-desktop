import type { ChatMessage } from "./chat";
import type { PiImage } from "./protocol";
import { dataUrlToPiImage, MAX_TOOL_IMAGES, MAX_TOTAL_CHARS, validToolImage } from "./tool-media";

/** Only the first ordinary chat turn after a drawing needs a bridge into Pi's history. */
function precedingDrawing(messages: readonly ChatMessage[], before: number, target: string) {
  for (let i = before - 1; i > 0; i--) {
    const result = messages[i];
    if (!result.imageGeneration) {
      if (result.role === "user" && !result.text.startsWith("/") &&
          !result.isError && result.deliveryStatus !== "withdrawn") return;
      continue;
    }
    const request = messages[i - 1];
    const tool = result.tools[0];
    if (result.role !== "assistant" || result.streaming || result.isError ||
        request.role !== "user" || !request.imageGeneration ||
        (request.imageGeneration.targetKey ?? "local:") !== target ||
        (result.imageGeneration.targetKey ?? "local:") !== target ||
        tool?.id !== "image-" + result.id || tool.status !== "done" ||
        !Array.isArray(tool.images) || !tool.images.length || tool.images.length > MAX_TOOL_IMAGES) return;
    return { prompt: request.text, images: tool.images };
  }
}

// Keep the historical instruction quoted and bounded. Explicit attachments
// come first. Pi may resize or drop images before persisting the native turn.
function prefix(prompt: string, explicit: number, appended: number) {
  return JSON.stringify({
    previous_image_generation: {
      prompt: prompt.slice(0, 8192),
      user_images: explicit,
      generated_images_appended: appended,
    },
  }) + "\n\n";
}

export function withDrawingContext(
  history: readonly ChatMessage[], before: number, target: string,
  message: string, explicit: PiImage[], vision: boolean,
) {
  const drawing = message.startsWith("/") ? undefined : precedingDrawing(history, before, target);
  if (!drawing) return { message, images: explicit };
  const images = [...explicit];
  let size = images.reduce((sum, image) => sum + image.data.length, 0);
  if (vision) for (const url of drawing.images) {
    if (images.length >= MAX_TOOL_IMAGES) break;
    if (typeof url !== "string") continue;
    const output = dataUrlToPiImage(url);
    if (!output || !validToolImage(output.mimeType, output.data)) continue;
    const { mimeType, data } = output;
    if (size + data.length > MAX_TOTAL_CHARS ||
        images.some(image => image.mimeType === mimeType && image.data === data)) continue;
    images.push(output);
    size += data.length;
  }
  return { message: prefix(drawing.prompt, explicit.length, images.length - explicit.length) + message, images };
}

/** Hide only the context belonging to a matching desktop card on this branch. */
export function restoreDrawingPrompts(messages: ChatMessage[], target: string) {
  return messages.map((m, index) => {
    if (m.role !== "user" || m.imageGeneration || !m.text.startsWith('{"previous_image_generation":')) return m;
    const drawing = precedingDrawing(messages, index, target);
    if (!drawing) return m;
    const end = m.text.indexOf("\n\n");
    if (end < 0 || end > 64 * 1024) return m;
    try {
      const { user_images: explicit, generated_images_appended: appended } =
        JSON.parse(m.text.slice(0, end)).previous_image_generation;
      if (!Number.isSafeInteger(explicit) || explicit < 0 || !Number.isSafeInteger(appended) ||
          appended < 0 || appended > drawing.images.length || (m.images?.length ?? 0) > explicit + appended ||
          !m.text.startsWith(prefix(drawing.prompt, explicit, appended))) return m;
      const images = m.images?.slice(0, explicit);
      return { ...m, text: m.text.slice(end + 2), images: images?.length ? images : undefined };
    } catch {
      return m;
    }
  });
}
