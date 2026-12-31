"use client";

import { useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@appica/ui-react/dialog";
import { Input } from "@appica/ui-react/input";
import { Switch } from "@appica/ui-react/switch";
import { Textarea } from "@appica/ui-react/textarea";
import { Segmented } from "./settings-ui";
import { useT, type MsgKey } from "@/lib/i18n";
import type { ImageProtocol } from "@/lib/pi/image-generation";

type EditorProps = {
  protocol: ImageProtocol | null;
  saveProtocol: (protocol: ImageProtocol, expectedRevision: string | null) => Promise<void>;
  removeProtocol: (id: string, expectedRevision: string) => Promise<void>;
  onSelect: (api: string) => void;
  onClose: () => void;
};

const errors: Record<string, MsgKey> = {
  invalidProtocol: "imageEditor.invalidProtocol",
  invalidId: "imageEditor.invalidId",
  invalidBody: "imageEditor.invalidBody",
  missingImage: "imageEditor.missingImage",
  invalidPath: "imageEditor.invalidPath",
  invalidResult: "imageEditor.invalidResult",
  conflict: "imageEditor.conflict",
  inUse: "imageEditor.inUse",
  tooLarge: "imageEditor.tooLarge",
  launcherUpgrade: "imageError.launcherUpgrade",
  remoteUnavailable: "imageError.remoteUnavailable",
  unsupportedApi: "imageError.unsupportedApi",
  unavailable: "imageEditor.failed",
};

function parseTemplate(value: string, editing: boolean) {
  let parsed;
  try { parsed = JSON.parse(value); } catch { throw Error("invalidBody"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error("invalidBody");
  const tokens = new Set<string>();
  JSON.stringify(parsed, (_key, item) => {
    if (typeof item === "string") tokens.add(item);
    return item;
  });
  if (!tokens.has("$prompt")) throw Error("invalidBody");
  if (editing && !["$images", "$image", "$imageBase64"].some(token => tokens.has(token))) throw Error("missingImage");
  return parsed as Record<string, unknown>;
}

function checkPath(value: string, result: string) {
  if (value.length > 256 || !value.replace(/^\//, "").split("/").every(part => /^[\w~-][\w.~-]*$/.test(part))) throw Error("invalidPath");
  const segments = result.split(".");
  if (result.length > 256 || segments.length > 16 ||
    segments.some(segment => !/^(?:[a-zA-Z_][\w-]*|\d+|\*)$/.test(segment))) throw Error("invalidResult");
}

const field = "grid min-w-0 gap-1.5 text-xs font-medium text-[var(--text-secondary)]";
const hint = "text-xs leading-relaxed text-[var(--text-secondary)]";

export function ImageProtocolEditor({ protocol, saveProtocol, removeProtocol, onSelect, onClose }: EditorProps) {
  const t = useT();
  // Keep the opened revision and draft together while the catalog refreshes.
  const [id, setId] = useState(protocol?.id ?? "custom-");
  const [label, setLabel] = useState(protocol?.label ?? "");
  const [path, setPath] = useState(protocol?.path ?? "images/generations");
  const [result, setResult] = useState(protocol?.resultPath ?? "data.*.b64_json");
  const [body, setBody] = useState(() => JSON.stringify(protocol?.body ?? { model: "$model", prompt: "$prompt" }, null, 2));
  const [allowEdits, setAllowEdits] = useState(!!protocol?.editPath);
  const [editPath, setEditPath] = useState(protocol?.editPath ?? "");
  const [editResult, setEditResult] = useState(protocol?.editResultPath ?? "");
  const [editBody, setEditBody] = useState(() => protocol?.editBody ? JSON.stringify(protocol.editBody, null, 2) : "");
  const [tab, setTab] = useState<"generation" | "editing">("generation");
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MsgKey>();
  const editing = tab === "editing";

  const commit = async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (protocol && !protocol.revision) throw Error("conflict");
      if (deleting && protocol?.revision) {
        await removeProtocol(protocol.id, protocol.revision);
        onSelect("");
      } else {
        if (!/^custom-[a-z0-9][a-z0-9-]{0,47}$/.test(id.trim())) throw Error("invalidId");
        let section: typeof tab = "generation";
        const next: ImageProtocol = { id: id.trim(), label: label.trim(), path: path.trim(), resultPath: result.trim(), body: {} };
        try {
          checkPath(next.path, next.resultPath);
          next.body = parseTemplate(body, false);
          if (allowEdits) {
            section = "editing";
            next.editPath = editPath.trim();
            checkPath(next.editPath, editResult.trim() || next.resultPath);
            if (editResult.trim()) next.editResultPath = editResult.trim();
            if (editBody.trim()) next.editBody = parseTemplate(editBody, true);
            else parseTemplate(body, true);
          }
        } catch (failure) {
          setTab(section);
          throw failure;
        }
        if (new TextEncoder().encode(JSON.stringify(next)).length > 16 * 1024) throw Error("tooLarge");
        await saveProtocol(next, protocol?.revision ?? null);
        onSelect(next.id);
      }
      onClose();
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      setError(Object.hasOwn(errors, code) ? errors[code] : "imageEditor.failed");
      setDeleting(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open disablePointerDismissal onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent closeButton={false} style={{
        width: 540, maxWidth: "94vw", maxHeight: "90vh", padding: 0, gap: 0, overflow: "hidden",
        display: "flex", flexDirection: "column", background: "var(--bg-elevated)", color: "var(--text-primary)",
      }}>
        <DialogHeader className="gap-1.5 border-b border-[var(--separator)] px-5 py-4">
          <DialogTitle className="text-base">{t(deleting ? "imageEditor.deleteTitle" : protocol ? "imageEditor.edit" : "imageEditor.create")}</DialogTitle>
          <DialogDescription className={hint}>
            {deleting ? t("imageEditor.confirmDelete", { label: protocol?.label ?? "" }) : t("imageEditor.description")}
          </DialogDescription>
        </DialogHeader>
        {!deleting && <DialogBody className="min-h-0 overflow-y-auto px-5 py-4" style={{ flex: "1 1 auto" }}>
          <fieldset disabled={busy} className="grid min-w-0 gap-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={field}>{t("imageEditor.label")}
              <Input inputSize="sm" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} autoComplete="off" />
            </label>
            <label className={field}>{t("imageEditor.id")}
              <Input inputSize="sm" disabled={!!protocol} value={id} onChange={(e) => setId(e.target.value)}
                maxLength={55} autoComplete="off" spellCheck={false} />
            </label>
          </div>
          <Segmented value={tab} options={["generation", "editing"] as const}
            labelOf={value => t(`imageEditor.${value}`)} onChange={setTab} disabled={busy} />
          {editing && <div className="flex items-center justify-between gap-3 text-sm">
            {t("imageEditor.enableEdits")}
            <Switch aria-label={t("imageEditor.enableEdits")} checked={allowEdits} onCheckedChange={setAllowEdits} disabled={busy} />
          </div>}
          {(!editing || allowEdits) && <>
            <label className={field}>{t("imageEditor.path")}
              <Input inputSize="sm" value={editing ? editPath : path} placeholder={editing ? "images/edits" : "images/generations"}
                onChange={(e) => (editing ? setEditPath : setPath)(e.target.value)} maxLength={256} spellCheck={false} autoComplete="off" />
            </label>
            <div className="grid gap-1.5">
              <label className={field}>{t("imageEditor.body")}
                <Textarea rows={5} inputSize="sm" spellCheck={false} style={{ fontFamily: "var(--font-mono)" }}
                  value={editing ? editBody : body} placeholder={editing ? t("imageEditor.inherit") : undefined}
                  onChange={(e) => (editing ? setEditBody : setBody)(e.target.value)} />
              </label>
              <p className={hint}>{t("imageEditor.tokens")}</p>
              {editing && <p className={hint}>{t("imageEditor.images")}</p>}
            </div>
            <label className={field}>{t("imageEditor.result")}
              <Input inputSize="sm" value={editing ? editResult : result} placeholder={editing ? result : "data.*.b64_json"}
                onChange={(e) => (editing ? setEditResult : setResult)(e.target.value)} maxLength={256} spellCheck={false} autoComplete="off" />
            </label>
          </>}
          </fieldset>
        </DialogBody>}
        <DialogFooter className="block shrink-0 border-t border-[var(--separator)] px-5 py-3"
          style={{ background: "var(--bg-elevated)" }}>
          {error && <p role="alert" className="mb-3 text-xs text-[var(--danger)]">{t(error)}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {protocol && !deleting && <Button size="sm" type="button" variant="ghost" className="mr-auto text-[var(--danger)]"
              disabled={busy} onClick={() => { setError(undefined); setDeleting(true); }}>{t("common.delete")}</Button>}
            <Button size="sm" type="button" variant="outline" disabled={busy}
              onClick={() => deleting ? setDeleting(false) : onClose()}>{t("common.cancel")}</Button>
            <Button size="sm" type="button" disabled={busy || (!deleting && (!label.trim() || !id.trim()))}
              onClick={() => void commit()}>{t(busy ? "common.loading" : deleting ? "imageEditor.deleteTitle" : "imageEditor.save")}</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
