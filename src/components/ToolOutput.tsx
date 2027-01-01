"use client";

import { useState } from "react";
import { ChevronLeft, ChevronRight, Download, ImageOff, ImagePlus, LoaderCircle, Maximize2 } from "lucide-react";
import { getPort } from "@/lib/backend/composition/container";
import { useT } from "@/lib/i18n";
import type { ChatMessage, ChatToolCall } from "@/lib/pi/chat";
import { useExtUi } from "@/lib/pi/ext-ui";
import { ImageLightbox } from "./ImageLightbox";
import styles from "./ToolOutput.module.css";

export function ToolOutput({ tool, generation }: {
  tool: ChatToolCall;
  generation?: ChatMessage["imageGeneration"];
}) {
  const t = useT();
  if (generation && tool.status === "running") {
    return (
      <div className={styles.pending} role="status">
        <ImagePlus size={21} />
        <span>{t("agent.drawWorking")}</span>
        <small>{generation.model}</small>
      </div>
    );
  }

  const duration = tool.durationMs === undefined ? undefined : (tool.durationMs / 1000).toFixed(2) + " s";
  if (!tool.images?.length && !tool.omittedImages && !duration) return null;
  return (
    <div className={styles.output}>
      {tool.images?.length ? <ImageGallery images={tool.images} duration={duration} /> : duration}
      {tool.omittedImages && <div>{t("agent.outputImagesLimit")}</div>}
    </div>
  );
}

// Keep the preview above transformed, scrollable transcript rows and trap focus until dismissed.
function openDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.showModal();
  return () => dialog.close();
}

function ImageGallery({ images, duration }: { images: string[]; duration?: string }) {
  const t = useT();
  const [selected, setSelected] = useState(0);
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const index = Math.min(selected, images.length - 1);
  const src = images[index];
  const multiple = images.length > 1;
  function step(delta: number) {
    setSaveFailed(false);
    setSelected((index + delta + images.length) % images.length);
  }
  const position = (i: number) => t("agent.imagePosition", { index: i + 1, total: images.length });
  const format = src.slice("data:image/".length, src.indexOf(";"));
  const saveImage = getPort("piConfiguration").saveToolImage;
  const label = t("agent.saveImage");

  async function save() {
    if (!saveImage || saving) return;
    setSaveFailed(false);
    setSaving(true);
    try {
      await saveImage(src);
    } catch {
      // A modal dialog sits above the application's toast layer.
      if (preview) setSaveFailed(true);
      else useExtUi.getState().pushToast(t("agent.saveImageFailed"), "error", 5000);
    } finally {
      setSaving(false);
    }
  }

  const download = saveImage ? (
    <button type="button" aria-label={label} title={label} disabled={saving} onClick={save}>
      {saving ? <LoaderCircle className={styles.spinner} size={17} /> : <Download size={17} />}
    </button>
  ) : (
    <a aria-label={label} title={label} href={src} download={`pi-${index + 1}.${format}`}>
      <Download size={17} />
    </a>
  );

  return (
    <div className={styles.gallery}>
      <div className={styles.frame}>
        <ImageSurface src={src} format={format} duration={duration} onOpen={() => {
          setSaveFailed(false);
          setPreview(true);
        }} />
        <div className={styles.save}>{download}</div>
      </div>
      {multiple && (
        <div className={styles.strip}>
          {images.map((url, i) => (
            <button key={i} type="button" aria-label={position(i)} aria-pressed={index === i}
              onClick={() => setSelected(i)}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={url} alt="" decoding="async" loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {preview && (
        <dialog ref={openDialog} className={styles.dialog} aria-label={t("agent.viewImage")}
          onCancel={() => setPreview(false)}
          onKeyDown={(event) => {
            if (!multiple || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
            event.preventDefault();
            step(event.key === "ArrowLeft" ? -1 : 1);
          }}>
          <ImageLightbox src={src} onClose={() => setPreview(false)} controls={
            <div className={styles.controls} onClick={(event) => event.stopPropagation()}>
              {saveFailed && <div role="alert" className={styles.saveError}>{t("agent.saveImageFailed")}</div>}
              {multiple && (
                <>
                  <button type="button" aria-label={t("agent.previousImage")} onClick={() => step(-1)}>
                    <ChevronLeft size={18} />
                  </button>
                  <span aria-live="polite">{index + 1} / {images.length}</span>
                  <button type="button" aria-label={t("agent.nextImage")} onClick={() => step(1)}>
                    <ChevronRight size={18} />
                  </button>
                </>
              )}
              {download}
            </div>
          } />
        </dialog>
      )}
    </div>
  );
}

function ImageSurface({ src, format, duration, onOpen }: {
  src: string;
  format: string;
  duration?: string;
  onOpen: () => void;
}) {
  const t = useT();
  const [loaded, setLoaded] = useState<{ src: string; dimensions: string | null }>();
  const dimensions = loaded?.src === src ? loaded.dimensions : undefined;
  if (dimensions === null) {
    return <div className={styles.failed}><ImageOff size={18} />{t("editor.imageError")}</div>;
  }
  return (
    <button type="button" className={styles.surface} aria-label={t("agent.viewImage")} onClick={onOpen}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" decoding="async" loading="lazy" onError={() => setLoaded({ src, dimensions: null })}
        onLoad={({ currentTarget }) => setLoaded({
          src, dimensions: `${currentTarget.naturalWidth} × ${currentTarget.naturalHeight}`,
        })} />
      <span className={styles.info}>
        <span>{[format.toUpperCase(), dimensions, duration].filter(Boolean).join(" · ")}</span>
        <Maximize2 size={16} />
      </span>
    </button>
  );
}
