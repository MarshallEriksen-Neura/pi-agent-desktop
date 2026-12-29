"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuGroupLabel,
  DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@appica/ui-react/dropdown-menu";
import { Check, ChevronDown, Crop, ImagePlus, Maximize2, Plus, SlidersHorizontal, X } from "lucide-react";
import { getPort } from "@/lib/backend/composition/container";
import { remoteEnabledModels } from "@/lib/backend/ports/model-configuration";
import { piManagementTargetKey } from "@/lib/backend/ports/pi-management";
import { useT } from "@/lib/i18n";
import {
  IMAGE_ASPECT_RATIO_PRESETS, IMAGE_SIZE_PRESETS, imageModelOptions, type ImageGenerationOptions,
} from "@/lib/pi/image-generation";
import { usePiManagement } from "@/lib/pi/management";
import { usePiModels } from "@/lib/pi/models";
import { useSessions } from "@/lib/pi/sessions";
import { usePiSettings } from "@/lib/pi/settings";
import { usePi } from "@/lib/pi/store";

export function useImageComposer(taskId: string) {
  const [active, setActive] = useState(false);
  const [options, setOptions] = useState<ImageGenerationOptions>({});
  const [catalog, setCatalog] = useState<string[]>();
  const binding = useSessions((s) => s.executionBinding);
  const remote = binding.kind === "ssh";
  const target = remote ? piManagementTargetKey(binding, null) : "local";
  const snapshot = usePiModels((s) => remote && s.targetKey === target ? s.remoteSnapshot : null);
  const scope = snapshot?.projectAgent ? "project" : "global";
  const providers = usePiModels((s) => active && s.targetKey === target && s.scope === scope && s.loaded
    ? s.data.providers : undefined);
  const failed = usePiModels((s) => s.targetKey === target && !!s.parseError);
  const runtime = usePi((s) => active ? s.models : undefined);
  const localEnabled = usePiSettings((s) => active && !remote ? s.effective().enabledModels : undefined);
  const enabled = snapshot ? remoteEnabledModels(snapshot) : localEnabled;
  const localDirty = usePiSettings((s) => s.dirtyRestart);
  const remoteDirty = usePiManagement((s) => s.dirtyTasks[taskId]);
  const [added, setAdded] = useState<string>();
  const dirty = remote ? remoteDirty : localDirty;
  useEffect(() => { if (!dirty) setAdded(undefined); }, [dirty]);
  useEffect(() => {
    setActive(false);
    setOptions({});
    setAdded(undefined);
  }, [taskId, target]);

  useEffect(() => {
    if (!active) return;
    const state = usePiModels.getState();
    if (!state.busy && (state.targetKey !== target || state.scope !== scope || !state.loaded || !remote)) {
      void state.load(binding, scope, { readOnly: true });
    }
    if (remote) return;
    let cancelled = false;
    setCatalog(undefined);
    const request = getPort("piConfiguration").listImageModels?.() ?? Promise.resolve([]);
    void request.catch(() => []).then((refs) => { if (!cancelled) setCatalog(refs); });
    return () => { cancelled = true; };
  }, [active, binding, remote, scope, target]);

  const models = useMemo(() => imageModelOptions(providers ?? {}, runtime ?? [], remote ? [] : catalog ?? [], enabled),
    [providers, runtime, remote, catalog, enabled]);
  const selected = models.find((m) => m.ref === options.model);
  const loading = (!providers && !failed) || (!remote && !catalog);
  const pendingRestart = !!added && added === options.model && dirty;
  const blocked = active && !!options.model && (!selected || selected.needsSetup || pendingRestart);
  return { active, setActive, options, setOptions, models, selected, loading, failed, blocked,
    target, scope, setAdded, pendingRestart };
}

type ImageComposer = ReturnType<typeof useImageComposer>;
const chip = "inline-flex min-w-0 max-w-full shrink-0 cursor-pointer items-center gap-1 rounded-lg px-1.5 py-1 text-[11.5px] font-medium leading-4 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-sunken)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-50";
const row = "flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-[var(--text-primary)] data-[highlighted]:bg-[var(--accent-muted)]";

function Menu({ label, value, icon, disabled, children }: {
  label: string; value: string; icon?: ReactNode; disabled: boolean; children: ReactNode;
}) {
  return <DropdownMenu>
    <DropdownMenuTrigger disabled={disabled} render={<button type="button" aria-label={label} title={value} className={chip} />}>
      {icon}<span className="truncate">{value}</span><ChevronDown size={11} className="shrink-0 opacity-60" />
    </DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="start" sideOffset={7} className="material-thick"
      style={{ zIndex: 60, maxHeight: "min(320px, 50vh)", maxWidth: "min(360px, 90vw)", overflowY: "auto",
        padding: 5, border: "1px solid var(--separator)", borderRadius: 12, boxShadow: "var(--shadow-lg)" }}>
      {children}
    </DropdownMenuContent>
  </DropdownMenu>;
}

function Preset({ label, icon, value, presets, disabled, onChange }: {
  label: string; icon: ReactNode; value?: string; presets: readonly string[];
  disabled: boolean; onChange: (v: string) => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  if (editing) return <input autoFocus aria-label={label} disabled={disabled} defaultValue={value}
    className="w-20 rounded-md bg-[var(--bg-base)] px-2 py-1 text-xs" placeholder={label}
    onBlur={(e) => { onChange(e.currentTarget.value.trim()); setEditing(false); }}
    onKeyDown={(e) => {
      if (e.key === "Enter") e.currentTarget.blur();
      if (e.key === "Escape") { e.currentTarget.value = value ?? ""; e.currentTarget.blur(); }
    }} />;
  return <Menu label={label} value={value || label} icon={icon} disabled={disabled}>
    {["", ...presets].map((v) => <DropdownMenuItem key={v} className={row} onClick={() => onChange(v)}>
      {v || t("agent.drawAuto")}{v === (value ?? "") && <Check size={13} className="ml-auto" />}
    </DropdownMenuItem>)}
    <DropdownMenuItem className={row} onClick={() => setEditing(true)}>{t("agent.drawCustom")}</DropdownMenuItem>
  </Menu>;
}

export function ImageGenerationControls({ composer, disabled }: { composer: ImageComposer; disabled: boolean }) {
  const t = useT();
  const { active, setActive, options, setOptions, models, selected, loading, failed, pendingRestart } = composer;
  const busy = usePiModels((s) => s.busy);
  const [api, setApi] = useState("");
  const [saveFailed, setSaveFailed] = useState(false);
  const select = (model: string) => {
    setApi("");
    setSaveFailed(false);
    setOptions({ ...options, model });
  };
  const add = async () => {
    const store = usePiModels.getState();
    if (!api || !selected?.needsSetup || !store.loaded || store.busy || store.targetKey !== composer.target || store.scope !== composer.scope) return;
    await store.addModel(selected.provider, { api: "", baseUrl: "" }, {
      type: "image", id: selected.id, api, output: ["image"],
    });
    const next = usePiModels.getState();
    if (store.generation !== next.generation) return;
    if (next.lastError) setSaveFailed(true);
    else composer.setAdded(selected.ref);
  };
  const locked = disabled || busy;
  return <>
    <button type="button" aria-label={t("agent.draw")} aria-pressed={active} disabled={locked}
      onClick={() => setActive(!active)} className={chip + " aria-pressed:bg-[var(--accent-muted)] aria-pressed:text-[var(--accent)]"}>
      <ImagePlus size={14} />{t("agent.draw")}{active && <X size={11} />}
    </button>
    {active && <>
      <Menu label={t("agent.drawModel")} value={options.model || t("agent.drawModel")} disabled={locked}>
        <DropdownMenuItem className={row} onClick={() => select("")}>
          {t("agent.drawAuto")}{!options.model && <Check className="ml-auto" size={13} />}
        </DropdownMenuItem>
        {Array.from(new Set(models.map((m) => m.provider)), (provider) => <DropdownMenuGroup key={provider}>
          <DropdownMenuGroupLabel className="px-2.5 pt-2 text-[11px] text-[var(--text-tertiary)]">{provider}</DropdownMenuGroupLabel>
          {models.filter((m) => m.provider === provider).map((m) =>
            <DropdownMenuItem key={m.ref} className={row} onClick={() => select(m.ref)} title={m.ref}>
              <span className="truncate">{m.id}</span>
              {m.needsSetup ? <Plus aria-label={t("agent.drawSetup")} size={13} className="ml-auto shrink-0" />
                : m.ref === options.model && <Check size={13} className="ml-auto shrink-0" />}
            </DropdownMenuItem>)}
        </DropdownMenuGroup>)}
        {(loading || failed || !models.length) && <div role="status" className="px-2.5 py-2 text-xs text-[var(--text-tertiary)]">
          {t(loading ? "common.loading" : failed ? "modelPicker.loadFailed" : "agent.drawEmpty")}
        </div>}
        <DropdownMenuSeparator />
        <DropdownMenuItem render={<Link href="/models/" className={row} />}>
          <SlidersHorizontal size={13} />{t("modelPicker.manage")}
        </DropdownMenuItem>
      </Menu>
      {selected?.needsSetup ? <>
        <Menu label={t("models.apiType")} value={api || t("models.apiType")} disabled={locked || loading}>
          {["openrouter-images", "openrouter-chat-images", "pi-image"].map((v) =>
            <DropdownMenuItem key={v} className={row} onClick={() => setApi(v)}>{v}</DropdownMenuItem>)}
        </Menu>
        <button type="button" className={chip} disabled={locked || loading || !api} onClick={add}>
          <Plus size={12} />{t("agent.drawSetup")}
        </button>
        {saveFailed && <span role="alert" className="text-xs text-[var(--danger)]">{t("agent.drawSaveFailed")}</span>}
      </> : <>
        <Preset label={t("agent.drawRatio")} icon={<Crop size={13} />} value={options.aspectRatio}
          disabled={locked} presets={IMAGE_ASPECT_RATIO_PRESETS} onChange={(aspectRatio) => setOptions({ ...options, aspectRatio })} />
        <Preset label={t("agent.drawSize")} icon={<Maximize2 size={13} />} value={options.size}
          disabled={locked} presets={IMAGE_SIZE_PRESETS} onChange={(size) => setOptions({ ...options, size })} />
        {pendingRestart && <span className="text-xs">{t("restart.pendingDetail")}</span>}
      </>}
    </>}
  </>;
}
