"use client";

import { Button } from "@appica/ui-react/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@appica/ui-react/dropdown-menu";
import { Check, ChevronDown } from "lucide-react";
import { useT } from "@/lib/i18n";
import { IMAGE_APIS, IMAGE_ENDPOINTS, type ImageCatalog } from "@/lib/pi/image-generation";

interface ImageApiPickerProps {
  value: string;
  onChange: (api: string) => void;
  disabled?: boolean;
  compact?: boolean;
  catalog?: ImageCatalog;
  recommended?: string;
}

export function ImageApiPicker({ value, onChange, disabled, compact, catalog, recommended }: ImageApiPickerProps) {
  const t = useT();
  const label = t("models.apiType");
  const entries = new Map<string, { label: string; detail: string }>();
  for (const api of IMAGE_APIS) entries.set(api, { label: t(`imageApi.${api}`), detail: IMAGE_ENDPOINTS[api] });
  for (const { id, label, path, editPath } of catalog?.protocols ?? []) {
    entries.set(id, { label, detail: [path, editPath].filter(Boolean).join(" · ") });
  }
  for (const { api } of catalog?.models ?? []) {
    if (api && !api.startsWith("custom-") && !entries.has(api)) entries.set(api, { label: t("imageApi.native"), detail: api });
  }
  const selected = entries.get(value);
  const title = selected ? (selected.detail === value ? value : selected.label) : value || label;
  const choices = Array.from(entries);
  if (recommended) choices.sort(([a], [b]) => Number(b === recommended) - Number(a === recommended));
  return (
    <DropdownMenu size="sm">
      <DropdownMenuTrigger disabled={disabled} render={
        <Button type="button" variant={compact ? "ghost" : "outline"} size={compact ? "sm" : "md"}
          aria-label={label} title={selected ? `${value} · ${selected.detail}` : title}
          style={compact ? { height: 26, paddingInline: 8, maxWidth: "100%", fontSize: 12 }
            : { width: "100%", justifyContent: "space-between", fontWeight: 400 }} />
      }>
        <span className="min-w-0 truncate">{title}</span>
        <ChevronDown size={13} className="shrink-0 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side={compact ? "top" : "bottom"} align={compact ? "end" : "start"}
        sideOffset={6} className="overflow-y-auto" style={{
          width: compact ? "min(332px, 90vw)" : "min(max(320px, var(--anchor-width)), 90vw)",
          maxHeight: "min(420px, var(--available-height, 60vh))",
          background: "var(--bg-elevated)", color: "var(--text-primary)", padding: 5,
          border: "1px solid var(--separator)", borderRadius: 12, boxShadow: "var(--shadow-lg)",
        }}>
        {choices.map(([api, item]) => (
          <DropdownMenuItem key={api} onClick={() => onChange(api)} title={item.detail}
            className="cursor-pointer rounded-lg px-2.5 py-2 data-[highlighted]:bg-[var(--accent-muted)]"
            style={{ flexShrink: 0, height: "auto", minHeight: 48 }}>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-[13px] font-medium leading-4">{item.label}</span>
              <span className="truncate font-mono text-[11px] leading-4 text-[var(--text-secondary)]">{api}</span>
            </span>
            {api === recommended && <span className="text-[11px] text-[var(--accent)]">{t("imageApi.recommended")}</span>}
            {api === value && <Check size={15} className="shrink-0 text-[var(--accent)]" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
