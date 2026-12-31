"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Button } from "@appica/ui-react/button";
import { Input } from "@appica/ui-react/input";
import { ImageApiPicker } from "./ImageApiPicker";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuGroupLabel,
  DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
  DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent,
} from "@appica/ui-react/dropdown-menu";
import { Check, ChevronDown, Crop, ImagePlus, Maximize2, Plus, RefreshCw, SlidersHorizontal, X } from "lucide-react";
import { getPort } from "@/lib/backend/composition/container";
import { modelConfigurationKey } from "@/lib/backend/ports/model-configuration";
import { piManagementTargetKey } from "@/lib/backend/ports/pi-management";
import { useImageCatalog } from "@/lib/pi/image-catalog";
import { useT } from "@/lib/i18n";
import {
  imageCandidate, imageGenerationError, imagePresets, imageModelInput, imageModelOptions, recommendImageApi,
  type ImageCatalogModel, type ImageGenerationOptions,
} from "@/lib/pi/image-generation";
import { usePiModels } from "@/lib/pi/models";
import { useSessions } from "@/lib/pi/sessions";
import { usePi } from "@/lib/pi/store";

export function useImageComposer(taskId: string, references = 0) {
  const [active, setActive] = useState(false);
  const [options, setOptions] = useState<ImageGenerationOptions>({});
  const binding = useSessions((s) => s.executionBinding);
  const inventory = useImageCatalog(active, binding);
  const remote = binding.kind === "ssh";
  const target = modelConfigurationKey(binding);
  const snapshot = usePiModels((s) => remote && s.targetKey === target ? s.remoteSnapshot : null);
  const scope = snapshot?.projectAgent ? "project" : "global";
  const providers = usePiModels((s) => active && s.targetKey === target && s.scope === scope && s.loaded
    ? s.data.providers : undefined);
  const failed = usePiModels((s) => s.targetKey === target && !!s.parseError);
  const saving = usePiModels((s) => s.busy);
  const runtime = usePi((s) => active ? s.models : undefined);
  const current = usePi((s) => active ? s.currentModel : null);
  const [apiDraft, setApiDraft] = useState("");
  const [discovered, setDiscovered] = useState<ImageCatalogModel[]>([]);
  const [checking, setChecking] = useState("");
  const [discoveryError, setDiscoveryError] = useState("");
  const lastDiscovery = useRef(0);
  useEffect(() => {
    setActive(false);
    setOptions({});
    setApiDraft("");
    setDiscovered([]);
    setChecking("");
    setDiscoveryError("");
    return () => { lastDiscovery.current++; };
  }, [taskId, target]);

  // Opening the picker is offline. Only contact the provider explicitly
  // selected for discovery, never every configured service on menu open.
  const discover = async (provider: string) => {
    const service = getPort("piConfiguration");
    const current = providers?.[provider];
    if (!current || !service.imageCatalog || checking) return;
    const serial = ++lastDiscovery.current;
    setChecking(provider);
    setDiscoveryError("");
    try {
      const result = await service.imageCatalog({ operation: "discover", provider }, binding);
      const state = usePiModels.getState();
      if (serial !== lastDiscovery.current || state.targetKey !== target || state.scope !== scope ||
        state.data.providers[provider] !== current) return;
      const models = result.models.filter(m => m.provider === provider);
      setDiscovered(prev => [...prev.filter(m => m.provider !== provider), ...models]);
      if (!models.some(imageCandidate)) setDiscoveryError("noImageModels");
    } catch (error) {
      if (serial === lastDiscovery.current) setDiscoveryError(error instanceof Error ? error.message : "network");
    } finally {
      if (serial === lastDiscovery.current) setChecking("");
    }
  };

  useEffect(() => {
    if (!active) return;
    const state = usePiModels.getState();
    if (!state.busy && (state.targetKey !== target || state.scope !== scope || !state.loaded || !remote)) {
      void state.load(binding, scope, { readOnly: true });
    }
  }, [active, binding, remote, scope, target]);

  const catalog = inventory.catalog;
  const models = useMemo(() => imageModelOptions(providers ?? {}, runtime ?? [], [], catalog, discovered),
    [providers, runtime, catalog, discovered]);
  const selected = models.find((m) => m.ref === options.model);
  const loading = (!providers && !failed) || inventory.loading;
  const recommended = selected && recommendImageApi(selected.provider, selected.id, providers?.[selected.provider], catalog,
    discovered.find(m => m.provider === selected.provider && m.id === selected.id));
  const editingApi = !!apiDraft && apiDraft !== selected?.api;
  const configured = providers?.[selected?.provider ?? ""]?.models?.find((m) => m.type === "image" && m.id === selected?.id);
  const responses = selected?.api === "openai-responses-image";
  const mainModel = responses ? options.mainModel ?? (current?.provider === selected.provider ? current.id : "") : undefined;
  const unsupportedInput = references > 0 && (selected?.acceptsImages === false || selected?.canEdit === false);
  const requiresInput = references === 0 && selected?.canGenerate === false;
  const presets = imagePresets(selected?.api, selected?.id, references, options);
  const missingProtocol = selected?.api?.startsWith("custom-") && !catalog.protocols.some(p => p.id === selected.api);
  const blocked = active && (loading || saving || !!checking || failed || !selected || selected.needsSetup || !!missingProtocol || editingApi ||
    requiresInput || unsupportedInput || (responses && !mainModel?.trim()));
  return { active, setActive, options, setOptions, models, selected, loading, failed, blocked,
    target, scope, executionKey: piManagementTargetKey(binding, null), catalog, recommended, requiresInput,
    missingProtocol, discover, checking, discoveryError,
    sources: Object.keys(providers ?? {}).filter(id => providers?.[id].baseUrl),
    catalogError: inventory.error, refresh: inventory.refresh, saving, configured, apiDraft, setApiDraft,
    editingApi, presets, unsupportedInput, mainModel };
}

type ImageComposer = ReturnType<typeof useImageComposer>;
const chip = "inline-flex min-w-0 max-w-full shrink-0 cursor-pointer items-center gap-1 rounded-lg px-1.5 py-1 text-[11.5px] font-medium leading-4 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-sunken)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-50";
const row = "flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-[var(--text-primary)] data-[highlighted]:bg-[var(--accent-muted)]";

function Menu({ label, value, icon, disabled, children, onClose }: {
  label: string; value: string; icon?: ReactNode; disabled: boolean; children: ReactNode; onClose?: () => void;
}) {
  return <DropdownMenu onOpenChange={(open) => { if (!open) onClose?.(); }}>
    <DropdownMenuTrigger disabled={disabled} render={<Button type="button" variant="ghost" size="sm" aria-label={label} title={value} className={chip} style={{ height: 26, maxWidth: "100%" }} />}>
      {icon}<span className="truncate">{value}</span><ChevronDown size={11} className="shrink-0 opacity-60" />
    </DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="start" sideOffset={7} className="bg-[var(--bg-elevated)]"
      style={{ zIndex: 60, width: onClose ? "min(364px, 90vw)" : undefined, maxHeight: "min(390px, 50vh)", maxWidth: "min(364px, 90vw)", overflowY: "auto",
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
  if (editing) return <Input inputSize="sm" autoFocus aria-label={label} disabled={disabled} defaultValue={value}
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
  const { active, setActive, options, setOptions, models, selected, loading, failed, configured,
    apiDraft, setApiDraft, editingApi, presets, unsupportedInput, mainModel } = composer;
  const api = apiDraft || selected?.api || "";
  const [saveFailed, setSaveFailed] = useState(false);
  const [search, setSearch] = useState("");
  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    const groups = new Map<string, typeof models>();
    for (const model of models) {
      if (query && !model.ref.toLowerCase().includes(query)) continue;
      if (!groups.has(model.provider)) groups.set(model.provider, []);
      groups.get(model.provider)!.push(model);
    }
    return [...groups];
  }, [models, search]);
  const select = (model: string) => {
    setApiDraft("");
    setSaveFailed(false);
    setOptions({ model });
  };
  const add = async () => {
    const store = usePiModels.getState();
    if (!api || !selected || !editingApi || !store.loaded || store.busy || store.targetKey !== composer.target || store.scope !== composer.scope) return;
    const textOnly = api.startsWith("custom-") && !composer.catalog.protocols.find(p => p.id === api)?.editPath;
    await store.addModel(selected.provider, { api: "", baseUrl: "" }, {
      ...(configured ?? { output: ["image"] }),
      input: textOnly ? ["text"] : configured ? configured.input : imageModelInput(selected, api, composer.catalog),
      type: "image", id: selected.id, api,
    });
    const next = usePiModels.getState();
    if (store.generation !== next.generation) return;
    if (next.lastError) setSaveFailed(true);
    else {
      setApiDraft("");
      setOptions({ model: selected.ref });
    }
  };
  const locked = disabled || composer.saving;
  return <>
    <Button type="button" variant="ghost" size="sm" style={{ height: 26 }} aria-label={t("agent.draw")} aria-pressed={active} disabled={locked}
      onClick={() => setActive(!active)} className={chip + " aria-pressed:bg-[var(--accent-muted)] aria-pressed:text-[var(--accent)]"}>
      <ImagePlus size={14} />{t("agent.draw")}{active && <X size={11} />}
    </Button>
    {active && <>
      <Menu label={t("agent.drawModel")} value={options.model || t("agent.drawModel")} disabled={locked} onClose={() => setSearch("")}>
        {models.length > 8 && <div className="sticky top-0 z-10 shrink-0 bg-[var(--bg-elevated)] p-1">
          <Input inputSize="sm" value={search} aria-label={t("imageApi.search")} placeholder={t("imageApi.search")}
            onChange={e => setSearch(e.currentTarget.value)} onKeyDown={e => {
              if (!["Escape", "ArrowDown", "ArrowUp", "Tab"].includes(e.key)) e.stopPropagation();
            }} />
        </div>}
        {(composer.catalogError || composer.catalog.issues.length > 0) && <DropdownMenuItem className={row} onClick={composer.refresh}>
          {t(composer.catalogError === "launcherUpgrade" ? "imageError.launcherUpgrade" : "imageApi.partial")}
          <span className="text-[var(--accent)]">{t("imageEditor.refresh")}</span>
        </DropdownMenuItem>}
        {composer.sources.length > 0 && <DropdownMenuGroup className="shrink-0">
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className={row}>
              <RefreshCw size={13} className={composer.checking ? "animate-spin" : ""} />
              {t("imageApi.discover")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="overflow-y-auto" style={{ maxHeight: "min(320px, 50vh)" }}>
              {composer.sources.map(id =>
                <DropdownMenuItem key={id} className={row} disabled={!!composer.checking} closeOnClick={false}
                  aria-label={t("imageApi.discoverFrom", { id })} onClick={() => void composer.discover(id)}>
                  <RefreshCw size={12} className={composer.checking === id ? "animate-spin" : ""} />
                  <span className="truncate">{id}</span>
                </DropdownMenuItem>)}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {composer.discoveryError && <span role="alert" className="block px-2 py-1 text-xs text-[var(--text-secondary)]">
            {imageGenerationError(composer.discoveryError)}
          </span>}
          <DropdownMenuSeparator />
        </DropdownMenuGroup>}
        {visible.map(([provider, items]) => <DropdownMenuGroup key={provider} className="shrink-0">
          <DropdownMenuGroupLabel className="px-2.5 pt-2 text-[11px] text-[var(--text-tertiary)]">{provider}</DropdownMenuGroupLabel>
          {items.map((m) =>
            <DropdownMenuItem key={m.ref} className={row} onClick={() => select(m.ref)} title={m.ref}>
              <span className="truncate">{m.id}</span>
              <span className="ml-auto shrink-0 text-[10px] text-[var(--text-secondary)]">
                {m.needsSetup ? t("imageApi.notConfigured") : [m.canGenerate !== false && t("imageApi.generate"),
                  (m.canEdit ?? m.acceptsImages) && t("imageApi.edit")].filter(Boolean).join(" · ")}
              </span>
              {m.needsSetup ? <Plus aria-label={t("agent.drawSetup")} size={13} className="ml-auto shrink-0" />
                : m.ref === options.model && <Check size={13} className="ml-auto shrink-0" />}
            </DropdownMenuItem>)}
        </DropdownMenuGroup>)}
        {(loading || failed || !visible.length) && <div role="status" className="px-2.5 py-2 text-xs text-[var(--text-tertiary)]">
          {t(loading ? "common.loading" : failed ? "modelPicker.loadFailed" : search ? "models.noSearchResults" : "agent.drawEmpty")}
        </div>}
        <DropdownMenuSeparator />
        <DropdownMenuItem render={<Link href="/models/" className={row} />}>
          <SlidersHorizontal size={13} />{t("modelPicker.manage")}
        </DropdownMenuItem>
      </Menu>
      {selected && (selected.needsSetup || configured) && (
        <ImageApiPicker value={api} disabled={locked || loading} compact catalog={composer.catalog} recommended={composer.recommended}
          onChange={(value) => { setApiDraft(value); setSaveFailed(false); }} />
      )}
      {selected?.needsSetup || editingApi ? <>
        <Button type="button" variant="soft" size="sm" disabled={locked || loading || !api} onClick={add}>
          {selected?.needsSetup && <Plus size={13} />}{t(selected?.needsSetup ? "agent.drawSetup" : "agent.drawUpdate")}
        </Button>
        {editingApi && !selected?.needsSetup && <Button type="button" variant="ghost" size="icon-sm"
          aria-label={t("agent.drawRevert")} disabled={locked} onClick={() => { setApiDraft(""); setSaveFailed(false); }}>
          <X size={13} />
        </Button>}
        {saveFailed && <span role="alert" className="text-xs text-[var(--danger)]">{t("agent.drawSaveFailed")}</span>}
      </> : <>
        {mainModel !== undefined && <Input inputSize="sm" aria-label={t("agent.drawMainModel")} placeholder={t("agent.drawMainModel")}
          className="min-w-24 max-w-40 rounded-md bg-[var(--bg-base)] px-2 py-1 text-xs" value={mainModel}
          disabled={locked} onChange={(e) => setOptions({ ...options, mainModel: e.target.value })} />}
        {presets.ratios.length > 0 && <Preset label={t("agent.drawRatio")} icon={<Crop size={13} />} value={options.aspectRatio}
          disabled={locked} presets={presets.ratios} onChange={(aspectRatio) => setOptions({ ...options, aspectRatio })} />}
        <Preset label={t("agent.drawSize")} icon={<Maximize2 size={13} />} value={options.size}
          disabled={locked} presets={presets.sizes} onChange={(size) => setOptions({ ...options, size })} />
        {unsupportedInput && <span role="alert" className="text-xs">{t("imageError.unsupportedInput")}</span>}
        {composer.requiresInput && <span role="alert" className="text-xs">{t("imageApi.requiresInput")}</span>}
        {!loading && composer.missingProtocol && <span role="alert" className="text-xs">{t("imageError.unsupportedApi")}</span>}
      </>}
    </>}
  </>;
}
