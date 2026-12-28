"use client";

import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ChevronDown, ChevronUp, Info } from "lucide-react";
import { useT, t } from "@/lib/i18n";
import type { McpServerConfig } from "@/lib/pi/mcp";
import { BACKDROP, HAIRLINE, INK, PAPER, SEAL, SANS, SERIF } from "./mcp-tokens";
import { InkSwitch, PillSegmented } from "./mcp-ui";

export interface ServerForm {
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string;
  cwd: string;
  url: string;
  env: string;
  headers: string;
  disabled: boolean;
  override?: boolean;
  exposure?: string;
  toolExposure?: string;
  preserved?: McpServerConfig;
}

export const EMPTY_FORM: ServerForm = {
  name: "",
  transport: "stdio",
  command: "",
  args: "",
  cwd: "",
  url: "",
  env: "",
  headers: "",
  disabled: false,
};

export function asLines(values: unknown): string {
  return Array.isArray(values) ? values.filter((value) => typeof value === "string").join("\n") : "";
}

export function asObjectText(value: unknown): string {
  return value && typeof value === "object" && !Array.isArray(value)
    ? JSON.stringify(value, null, 2)
    : "";
}

export function toForm(name: string, server: McpServerConfig): ServerForm {
  return {
    name,
    transport: server.url ? "http" : "stdio",
    command: server.command ?? "",
    args: asLines(server.args),
    cwd: server.cwd ?? "",
    url: server.url ?? "",
    env: asObjectText(server.env),
    headers: asObjectText(server.headers),
    disabled: server.enabled === false,
    exposure: server.exposure,
    toolExposure: asObjectText(server.toolExposure),
    preserved: { ...server },
  };
}

function parseObject(text: string, label: string): Record<string, string> | undefined {
  if (!text.trim()) return undefined;
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") throw new Error(`${label}.${key} must be a string`);
  }
  return parsed as Record<string, string>;
}

export function toConfig(form: ServerForm): McpServerConfig {
  const config: McpServerConfig = {
    ...(form.preserved ?? {}),
    enabled: !form.disabled,
  };
  if (form.exposure) config.exposure = form.exposure;
  else delete config.exposure;
  const rules = parseObject(form.toolExposure || "", t("mcp.toolExposure"));
  if (rules && Object.values(rules).some((v) => !["hidden", "direct", "deferred", "codemode", "codemode-deferred"].includes(v))) {
    throw new Error(t("mcp.invalidExposure"));
  }
  if (rules) config.toolExposure = rules;
  else delete config.toolExposure;
  if (form.override) return config;
  if (config.type) config.type = form.transport;
  delete config.command;
  delete config.args;
  delete config.cwd;
  delete config.url;
  delete config.env;
  delete config.headers;
  if (form.transport === "stdio") {
    if (!form.command.trim()) throw new Error("A command is required for stdio servers");
    config.command = form.command.trim();
    const args = form.args.split("\n").map((arg) => arg.trim()).filter(Boolean);
    if (args.length) config.args = args;
    if (form.cwd.trim()) config.cwd = form.cwd.trim();
  } else {
    if (!form.url.trim()) throw new Error("A URL is required for HTTP servers");
    config.url = form.url.trim();
  }
  const env = parseObject(form.env, "Environment variables");
  const headers = parseObject(form.headers, "Headers");
  if (env) config.env = env;
  if (headers) config.headers = headers;
  return config;
}

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  border: `1px solid ${HAIRLINE}`,
  borderRadius: 12,
  background: PAPER.sunken,
  color: INK.ink900,
  fontFamily: SANS,
  fontSize: 13.5,
  padding: "9px 12px",
  resize: "vertical",
  outline: "none",
  caretColor: SEAL.red,
};

function Field({
  label,
  value,
  onChange,
  placeholder,
  multiline = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  multiline?: boolean;
}) {
  return (
    <label style={{ display: "grid", gap: 5 }}>
      <span style={{ fontSize: 12, fontWeight: 600, color: INK.ink700 }}>{label}</span>
      {multiline ? (
        <textarea
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          rows={3}
          style={{ ...inputStyle, fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 12 }}
        />
      ) : (
        <input
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          style={{ ...inputStyle, ...(value ? {} : { color: INK.ink300 }) }}
        />
      )}
    </label>
  );
}

export function ServerEditorModal({
  title,
  initial,
  onSave,
  onCancel,
}: {
  title: string;
  initial: ServerForm;
  onSave: (form: ServerForm) => Promise<void>;
  onCancel: () => void;
}) {
  const t = useT();
  const [form, setForm] = useState(initial);
  const [advanced, setAdvanced] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof ServerForm>(key: K, value: ServerForm[K]) =>
    setForm((current) => ({ ...current, [key]: value }));
  const save = async () => {
    setError(null);
    try {
      toConfig(form);
      setSaving(true);
      await onSave(form);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.18 }}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 60,
          background: BACKDROP,
          display: "flex",
          alignItems: "flex-end",
          justifyContent: "center",
        }}
        onClick={onCancel}
      >
        <motion.div
          initial={{ y: 48, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 48, opacity: 0 }}
          transition={{ type: "spring", stiffness: 380, damping: 32 }}
          onClick={(event) => event.stopPropagation()}
          style={{
            width: "min(560px, 100%)",
            maxHeight: "88vh",
            overflowY: "auto",
            background: PAPER.elevated,
            border: `1px solid ${HAIRLINE}`,
            borderBottom: "none",
            borderRadius: "18px 18px 0 0",
            display: "grid",
            gap: 0,
          }}
        >
          {/* sheet header */}
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              justifyContent: "space-between",
              gap: 12,
              padding: "20px 22px 12px",
            }}
          >
            <h2
              style={{
                margin: 0,
                fontFamily: SERIF,
                fontSize: 22,
                fontWeight: 500,
                letterSpacing: "0.01em",
                color: INK.ink900,
              }}
            >
              {title}
            </h2>
            <button
              type="button"
              onClick={onCancel}
              style={{
                border: "none",
                background: "transparent",
                cursor: "pointer",
                fontFamily: SANS,
                fontSize: 13,
                color: INK.ink500,
                padding: "4px 0",
              }}
            >
              {t("mcp.cancel")}
            </button>
          </div>

          {/* form body */}
          <div style={{ padding: "6px 22px 10px", display: "grid", gap: 13 }}>
            <Field
              label={t("mcp.serverName")}
              value={form.name}
              onChange={(value) => set("name", value)}
              placeholder="chrome-devtools"
            />
            {!form.override && <>
            <div style={{ display: "grid", gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: INK.ink700 }}>{t("mcp.transport")}</span>
              <PillSegmented
                options={["stdio", "http"] as const}
                value={form.transport}
                onChange={(value) => set("transport", value)}
                labelOf={(value) => (value === "stdio" ? "stdio" : "http")}
              />
            </div>
            {form.transport === "stdio" ? (
              <>
                <Field label={t("mcp.command")} value={form.command} onChange={(value) => set("command", value)} placeholder="npx" />
                <Field label={t("mcp.arguments")} value={form.args} onChange={(value) => set("args", value)} placeholder={"-y\nchrome-devtools-mcp@1.6.0"} multiline />
                <Field label={t("mcp.cwd")} value={form.cwd} onChange={(value) => set("cwd", value)} placeholder="~/projects/docs" />
              </>
            ) : (
              <Field label={t("mcp.url")} value={form.url} onChange={(value) => set("url", value)} placeholder="https://mcp.example.com/mcp" />
            )}
            </>}
              <label>{t("mcp.exposure")} <select style={inputStyle} value={form.exposure ?? ""} onChange={(e) => set("exposure", e.target.value)}>
                <option value="">{t("models.reasoningInherit")}</option>
                {["codemode", "deferred", "direct", "hidden", "codemode-deferred"].map((v) => <option key={v}>{v}</option>)}
              </select></label>
              <Field label={t("mcp.toolExposure")} value={form.toolExposure ?? ""} onChange={(v) => set("toolExposure", v)} placeholder={'{"search_*":"direct"}'} multiline />
            {!form.override && <div>
              <button
                type="button"
                onClick={() => setAdvanced((value) => !value)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  width: "fit-content",
                  border: "none",
                  background: "transparent",
                  color: INK.ink500,
                  cursor: "pointer",
                  padding: "4px 0",
                  fontFamily: SANS,
                  fontSize: 12.5,
                  fontWeight: 600,
                }}
              >
                {advanced ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                {t("mcp.advanced")}
                <span style={{ fontWeight: 400, color: INK.ink300 }}>{t("mcp.advancedHint")}</span>
              </button>
              {advanced && (
                <div style={{ display: "grid", gap: 13, paddingTop: 10 }}>
                  <Field label={t("mcp.envJson")} value={form.env} onChange={(value) => set("env", value)} placeholder={'{"TOKEN":"${TOKEN}"}'} multiline />
                  <Field label={t("mcp.headersJson")} value={form.headers} onChange={(value) => set("headers", value)} placeholder={'{"Authorization":"Bearer ${TOKEN}"}'} multiline />
                </div>
              )}
            </div>}

            {/* enabled toggle */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "8px 0 2px",
              }}
            >
              <div>
                <div style={{ fontSize: 13.5, color: INK.ink900 }}>{t("mcp.enabled")}</div>
                <div style={{ fontSize: 11.5, color: INK.ink500, marginTop: 2 }}>{t("mcp.enabledDetail")}</div>
              </div>
              <InkSwitch checked={!form.disabled} onChange={(value) => set("disabled", !value)} />
            </div>

            {error && (
              <div role="alert" style={{ fontSize: 12.5, color: SEAL.red }}>
                {error}
              </div>
            )}

            {/* credential hint */}
            <div
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 7,
                fontSize: 11.5,
                color: INK.ink500,
                lineHeight: 1.5,
              }}
            >
              <Info size={13} style={{ flexShrink: 0, marginTop: 1, color: SEAL.red, opacity: 0.75 }} />
              <span>{t("mcp.credHint")}</span>
            </div>
          </div>

          {/* sheet footer — save bar */}
          <div style={{ padding: "14px 22px 20px", borderTop: `1px solid ${HAIRLINE}` }}>
            <button
              type="button"
              onClick={save}
              disabled={saving}
              style={{
                width: "100%",
                height: 42,
                borderRadius: 99,
                border: "none",
                background: SEAL.fill,
                color: SEAL.onSeal,
                fontFamily: SANS,
                fontSize: 14,
                fontWeight: 600,
                cursor: saving ? "wait" : "pointer",
                transition: "background 180ms",
              }}
              onMouseEnter={(event) => {
                if (!saving) event.currentTarget.style.background = SEAL.fillHover;
              }}
              onMouseLeave={(event) => {
                event.currentTarget.style.background = SEAL.fill;
              }}
            >
              {saving ? t("mcp.saving") : t("mcp.save")}
            </button>
            <div
              style={{
                marginTop: 10,
                textAlign: "center",
                fontSize: 11,
                color: INK.ink500,
              }}
            >
              {t("mcp.trustHint")}
            </div>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}
