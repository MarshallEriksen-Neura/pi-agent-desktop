"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { motion, AnimatePresence } from "motion/react";
import { Button } from "@appica/ui-react/button";
import {
  TriangleAlert,
  Gem,
  SunMoon,
  Zap,
  Ellipsis,
  Shrink,
  RotateCw,
  RotateCcw,
  Braces,
  Activity,
  Columns3,
  SquareSlash,
  GitBranch,
  Image as ImageIcon,
  ImageOff,
  Radio,
  MessagesSquare,
  FileText,
  ArrowDownToLine,
  ChevronRight,
  Bell,
  Volume2,
  SlidersHorizontal,
  Palette,
  Bot,
  SquareTerminal,
  KeyRound,
  Keyboard,
  Wrench,
} from "lucide-react";
import { APP_VERSION } from "@/lib/update";
import { usePiSettings, type SettingsScope, type PiSettings } from "@/lib/pi/settings";
import { activeTools, CORE_TOOLS, editTools, parseSetting } from "@/lib/pi/tool-settings";
import { useExtUi } from "@/lib/pi/ext-ui";
import { usePi, THINKING_LEVELS } from "@/lib/pi/store";
import { useSessions } from "@/lib/pi/sessions";
import { getBackendKind, getPort } from "@/lib/backend/composition/container";
import { useWorkspace } from "@/lib/workspace";
import { useI18n, useT } from "@/lib/i18n";
import type { ThinkingLevel } from "@/lib/pi/protocol";
import {
  useAppearance,
  imageFileToDataUrl,
  ACCENT_PRESETS,
  BG_PRESETS,
  TEXT_PRESETS,
  FONT_SCALES,
} from "@/lib/appearance";
import {
  requestNotificationPermission,
  refreshNotificationPermission,
  type NotificationPermissionState,
} from "@/lib/notifications";
import { useUI, type LayoutMode } from "@/lib/store";

/** The two layouts you can *start* in. `work-only` is not here — it is the
 *  "remove the editor" switch, which overrides this choice rather than
 *  extending it. Editor first: it is the historical default. */
const STARTUP_INTERFACE_OPTIONS = ["default", "work"] as const satisfies readonly LayoutMode[];
import {
  SettingsPage,
  InsetGroup,
  GroupRow,
  IOSSwitch,
  Segmented,
  ColorSwatches,
  TextRow,
  NumberRow,
  SliderRow,
  CodeArea,
  ChipMultiSelect,
} from "@/components/settings-ui";
import { PetSettings } from "@/components/PetSettings";
import { ShortcutsSettings } from "@/components/ShortcutsSettings";
import { RemoteControlSection } from "@/components/remote-control/RemoteControlSection";
import { WeixinSection } from "@/components/WeixinSection";
import { RemoteAgentSettings } from "@/components/RemoteAgentSettings";
import { ProviderAuthSection } from "@/components/provider-auth/ProviderAuthSection";

const TRUST_OPTIONS = ["ask", "always", "never"] as const;
const BUILTIN_THEMES = ["dark", "light"] as const;
const THEME_OPTIONS = ["dark", "light", "custom"] as const;
const DELIVERY_OPTIONS = ["one-at-a-time", "all"] as const;
const TRANSPORT_OPTIONS = ["auto", "sse", "websocket", "websocket-cached"] as const;
/**
 * Built-in tools selectable through `defaultTools` (pi docs/settings.md), in the
 * order pi itself documents them. `powershell` is Windows-only at runtime; pi
 * accepts it in the array on any platform, so it stays listed everywhere.
 */
const BUILTIN_TOOL_OPTIONS = [
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "codemode",
  "tool_search",
] as const;
/** thinkingBudgets levels with pi's built-in defaults (docs/settings.md) */
const THINKING_BUDGET_DEFAULTS = {
  minimal: 1024,
  low: 4096,
  medium: 10240,
  high: 32768,
} as const;

/** read a dotted path ("retry.provider.timeoutMs") off a settings object */
function getPath(obj: PiSettings, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (o, k) =>
        o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined,
      obj
    );
}

/** display labels for the UI text-scale steps (locale-neutral) */
const FONT_SCALE_LABELS = FONT_SCALES.map((s) => `${Math.round(s * 100)}%`);

type SettingsCategory =
  | "general"
  | "appearance"
  | "shortcuts"
  | "agent"
  | "runtime"
  | "accounts"
  | "remote"
  | "weixin"
  | "advanced";

/**
 * Categories with nothing to show while the agent runs over SSH: they all edit
 * the local pi's settings.json, which the remote process never reads. Both the
 * nav filter and the fallback that pushes an already-open category back to
 * "general" read this list, so the two can't drift apart.
 */
const REMOTE_HIDDEN_CATEGORIES: readonly SettingsCategory[] = ["agent", "accounts", "advanced"];

interface SettingsCategoryItem {
  id: SettingsCategory;
  title: string;
  detail: string;
  icon: React.ReactNode;
}

function SettingsCategoryNav({
  items,
  value,
  onChange,
  label,
}: {
  items: SettingsCategoryItem[];
  value: SettingsCategory;
  onChange: (category: SettingsCategory) => void;
  label: string;
}) {
  return (
    <nav className="settings-category-nav" aria-label={label}>
      {items.map((item, index) => {
        const active = item.id === value;
        return (
          <motion.button
            key={item.id}
            type="button"
            className="settings-category-button"
            aria-current={active ? "page" : undefined}
            onClick={() => onChange(item.id)}
            whileTap={{ scale: 0.98 }}
            style={{
              borderTop: index === 0 ? "none" : "1px solid var(--separator)",
              background: active ? "var(--accent-muted)" : "transparent",
            }}
          >
            <span
              className="settings-category-icon"
              style={{
                color: active ? "#fff" : "var(--text-secondary)",
                background: active ? "var(--accent)" : "var(--bg-sunken)",
              }}
            >
              {item.icon}
            </span>
            <span className="settings-category-copy">
              <span
                className="settings-category-title"
                style={{ color: active ? "var(--text-primary)" : "var(--text-secondary)" }}
              >
                {item.title}
              </span>
              <span className="settings-category-detail">{item.detail}</span>
            </span>
            <ChevronRight
              className="settings-category-chevron"
              size={14}
              color={active ? "var(--accent)" : "var(--text-tertiary)"}
            />
          </motion.button>
        );
      })}
    </nav>
  );
}

export default function PiSettingsPage() {
  const s = usePiSettings();
  const loadSettings = usePiSettings((state) => state.load);
  const { currentModel } = usePi();
  const [scope, setScope] = useState<SettingsScope>("global");
  const { locale, setLocale } = useI18n();
  const ap = useAppearance();
  const t = useT();
  const router = useRouter();
  const {
    notificationSettings,
    setNotificationEnabled,
    closeBehavior,
    setCloseBehavior,
    layoutMode,
    setLayoutMode,
    terminalShellProfile,
    setTerminalShellProfile,
  } = useUI();
  const editorRemoved = layoutMode === "work-only";
  const [notifPermission, setNotifPermission] =
    useState<NotificationPermissionState>("default");
  const [category, setCategory] = useState<SettingsCategory>("general");
  const [terminalShellMode, setTerminalShellMode] = useState<"auto" | "custom">(
    terminalShellProfile.kind
  );
  const [desktopRuntime, setDesktopRuntime] = useState(false);
  const remoteMode = useSessions((state) => state.executionBinding.kind === "ssh");

  const allCategories: SettingsCategoryItem[] = [
    {
      id: "general",
      title: t("settings.category.general"),
      detail: t("settings.category.generalDetail"),
      icon: <SlidersHorizontal size={15} />,
    },
    {
      id: "appearance",
      title: t("settings.category.appearance"),
      detail: t("settings.category.appearanceDetail"),
      icon: <Palette size={15} />,
    },
    {
      id: "shortcuts",
      title: t("settings.category.shortcuts"),
      detail: t("settings.category.shortcutsDetail"),
      icon: <Keyboard size={15} />,
    },
    {
      id: "agent",
      title: t("settings.category.agent"),
      detail: t("settings.category.agentDetail"),
      icon: <Bot size={15} />,
    },
    {
      id: "runtime",
      title: t("settings.category.runtime"),
      detail: t("settings.category.runtimeDetail"),
      icon: <SquareTerminal size={15} />,
    },
    {
      id: "accounts",
      title: t("settings.category.accounts"),
      detail: t("settings.category.accountsDetail"),
      icon: <KeyRound size={15} />,
    },
    {
      id: "weixin",
      title: t("settings.category.weixin"),
      detail: t("settings.category.weixinDetail"),
      icon: <MessagesSquare size={15} />,
    },
    {
      id: "remote",
      title: t("settings.category.remote"),
      detail: t("settings.category.remoteDetail"),
      icon: <Radio size={15} />,
    },
    {
      id: "advanced",
      title: t("settings.category.advanced"),
      detail: t("settings.category.advancedDetail"),
      icon: <Braces size={15} />,
    },
  ];
  // annotate before filtering: `.filter()` on a bare literal widens `id` to string
  const categories = allCategories.filter(
    (item) => !remoteMode || !REMOTE_HIDDEN_CATEGORIES.includes(item.id),
  );
  const activeCategory = categories.find((item) => item.id === category) ?? categories[0];

  useEffect(() => {
    if (!remoteMode) void loadSettings();
  }, [loadSettings, remoteMode]);

  useEffect(() => {
    setDesktopRuntime(getBackendKind() === "desktop-tauri");
  }, []);

  useEffect(() => {
    setTerminalShellMode(terminalShellProfile.kind);
  }, [terminalShellProfile.kind]);

  useEffect(() => {
    // Check notification permission on mount (async on the Tauri path)
    void refreshNotificationPermission().then(setNotifPermission);
  }, []);

  useEffect(() => {
    if (remoteMode && REMOTE_HIDDEN_CATEGORIES.includes(category)) {
      setCategory("general");
    }
  }, [category, remoteMode]);

  const file = scope === "global" ? s.global : s.project;
  const own: PiSettings = useMemo(() => file.data ?? {}, [file]);
  // effective() deep-merges global+project on every call; only recompute when
  // the underlying data actually changes (already subscribed via `s`).
  const effective = useMemo(
    () => scope === "global" ? own : s.effective(),
    [scope, own, s.global.data, s.project.data]
  );

  /** where a displayed value comes from: this scope's file, or inherited (dotted paths OK) */
  const inherited = (key: string) =>
    scope === "project" &&
    getPath(own, key) === undefined &&
    getPath(effective, key) !== undefined;

  const dim = (key: string): React.CSSProperties =>
    inherited(key) ? { opacity: 0.45 } : {};

  /** effective value helpers for the input rows */
  const num = (key: string) => getPath(effective, key) as number | undefined;
  const str = (key: string) => getPath(effective, key) as string | undefined;

  const commitJson = (path: string, text?: string) => {
    try { void s.setPath(scope, path, parseSetting(path, text)); }
    catch { useExtUi.getState().pushToast(t("settings.invalidValue"), "error", 5000); }
  };
  const compaction = (effective.compaction ?? {}) as { enabled?: boolean };
  const retry = (effective.retry ?? {}) as { enabled?: boolean };

  /** background image picker — reads the file, downscales, applies instantly */
  const onPickImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file
    if (!f) return;
    try {
      ap.set({ bgImage: await imageFileToDataUrl(f) });
    } catch {
      // undecodable file — leave the current background untouched
    }
  };

  /** theme segmented state — "custom" keeps the name input visible before commit */
  const themeVal = effective.theme;
  const isCustomTheme =
    themeVal !== undefined &&
    !(BUILTIN_THEMES as readonly string[]).includes(themeVal);
  const [themeCustomMode, setThemeCustomMode] = useState(false);
  const themeSeg: (typeof THEME_OPTIONS)[number] =
    isCustomTheme || themeCustomMode
      ? "custom"
      : ((themeVal as (typeof BUILTIN_THEMES)[number]) ?? "dark");

  return (
    <SettingsPage
      title={t("settings.title")}
      subtitle={s.mock ? t("settings.subtitleMock") : t("settings.subtitleLive")}
      maxWidth={980}
    >
      <div className="settings-split-layout">
        <SettingsCategoryNav
          items={categories}
          value={category}
          onChange={setCategory}
          label={t("settings.categoryNavigation")}
        />

        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={category}
            className="settings-category-content"
            initial={{ opacity: 0, x: 8 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -6 }}
            transition={{ type: "spring", stiffness: 340, damping: 30 }}
          >
            <header className="settings-category-heading">
              <h2>{activeCategory.title}</h2>
              <p>{activeCategory.detail}</p>
            </header>

      {/* UI language — app-local, not part of pi's settings.json */}
      {category === "general" && (
        <InsetGroup
          header={t("settings.language")}
          footer={t("settings.languageFooter")}
        >
          <div style={{ padding: "12px 14px" }}>
            <Segmented
              options={["English", "中文"] as const}
              value={locale === "zh" ? "中文" : "English"}
              onChange={(v) => setLocale(v === "中文" ? "zh" : "en")}
            />
          </div>
        </InsetGroup>
      )}

      {/* layout — app-local, not part of pi's settings.json.
          Two controls over one stored enum. They answer different questions —
          "where do I start" and "do I want the editor at all" — and a single
          three-way control could not say which of its options can be left. */}
      {category === "general" && (
        <InsetGroup
          header={t("settings.interface")}
          footer={t("settings.interfaceFooter")}
        >
          <GroupRow
            first
            icon={<Columns3 size={15} />}
            iconBg="var(--accent)"
            title={t("settings.startupInterface")}
            detail={t("settings.startupInterfaceDetail")}
            trailing={
              <div style={{ width: 190, flexShrink: 0 }}>
                <Segmented
                  options={STARTUP_INTERFACE_OPTIONS}
                  /* work-only has no startup choice left to make; it shows the
                     chat column because that is what it launches into */
                  value={layoutMode === "default" ? "default" : "work"}
                  onChange={setLayoutMode}
                  labelOf={(v) => t(`settings.startupInterface.${v}`)}
                  disabled={editorRemoved}
                />
              </div>
            }
          />
          <GroupRow
            icon={<SquareSlash size={15} />}
            title={t("settings.removeEditor")}
            detail={t("settings.removeEditorDetail")}
            trailing={
              <IOSSwitch
                checked={editorRemoved}
                /* back on → work, not default: you were in the chat column, and
                   regaining the editor should not also throw you out of it */
                onChange={(on) => setLayoutMode(on ? "work-only" : "work")}
              />
            }
          />
        </InsetGroup>
      )}

      {category === "runtime" && <RemoteAgentSettings />}

      {/* user-customizable UI — app-local, not part of pi's settings.json */}
      {category === "appearance" && <InsetGroup
        header={t("settings.customUi")}
        footer={t("settings.customUiFooter")}
      >
        {(
          [
            {
              key: "accent",
              label: t("settings.accentColor"),
              value: ap.accent,
              presets: ACCENT_PRESETS,
              set: (v: string | null) => ap.set({ accent: v }),
            },
            {
              key: "background",
              label: t("settings.bgColor"),
              value: ap.background,
              presets: BG_PRESETS,
              set: (v: string | null) => ap.set({ background: v }),
            },
            {
              key: "text",
              label: t("settings.textColor"),
              value: ap.textColor,
              presets: TEXT_PRESETS,
              set: (v: string | null) => ap.set({ textColor: v }),
            },
          ] as const
        ).map((row, i) => (
          <div
            key={row.key}
            style={{
              padding: "12px 14px",
              borderTop: i === 0 ? "none" : "1px solid var(--separator)",
            }}
          >
            <div
              style={{
                fontSize: 12,
                color: "var(--text-tertiary)",
                marginBottom: 8,
              }}
            >
              {row.label}
            </div>
            <ColorSwatches
              value={row.value}
              onChange={row.set}
              presets={row.presets}
              defaultLabel={t("settings.defaultOption")}
              customLabel={t("settings.customColor")}
            />
          </div>
        ))}

        {/* background image — full-window picture behind translucent surfaces */}
        <div
          style={{ padding: "12px 14px", borderTop: "1px solid var(--separator)" }}
        >
          <div
            style={{ fontSize: 12, color: "var(--text-tertiary)", marginBottom: 8 }}
          >
            {t("settings.bgImage")} — {t("settings.bgImageDetail")}
          </div>
          {ap.bgImage && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={ap.bgImage}
              alt=""
              style={{
                display: "block",
                width: "100%",
                height: 96,
                objectFit: "cover",
                borderRadius: 10,
                border: "1px solid var(--separator)",
                marginBottom: 10,
              }}
            />
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <Button variant="outline" size="sm" style={{ borderRadius: 8, position: "relative", overflow: "hidden" }}>
              {ap.bgImage ? t("settings.replaceImage") : t("settings.chooseImage")}
              <input
                type="file"
                accept="image/*"
                onChange={onPickImage}
                aria-label={t("settings.chooseImage")}
                style={{
                  position: "absolute",
                  inset: 0,
                  opacity: 0,
                  cursor: "pointer",
                }}
              />
            </Button>
            {ap.bgImage && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => ap.set({ bgImage: null })}
                style={{ borderRadius: 8, color: "var(--danger, #E5484D)" }}
              >
                {t("settings.removeImage")}
              </Button>
            )}
          </div>
          {ap.bgImage && (
            <>
              <SliderRow
                label={t("settings.surfaceOpacity")}
                value={Math.round(ap.bgSurfaceOpacity * 100)}
                min={20}
                max={100}
                onChange={(v) => ap.set({ bgSurfaceOpacity: v / 100 })}
                format={(v) => `${v}%`}
              />
              <SliderRow
                label={t("settings.imageBlur")}
                value={ap.bgImageBlur}
                min={0}
                max={24}
                onChange={(v) => ap.set({ bgImageBlur: v })}
                format={(v) => `${v}px`}
              />
            </>
          )}
        </div>

        <div
          style={{ padding: "12px 14px", borderTop: "1px solid var(--separator)" }}
        >
          <div
            style={{ fontSize: 12, color: "var(--text-tertiary)", marginBottom: 8 }}
          >
            {t("settings.fontSize")} — {t("settings.fontSizeDetail")}
          </div>
          <Segmented
            options={FONT_SCALE_LABELS}
            value={
              FONT_SCALE_LABELS[
                Math.max(0, FONT_SCALES.indexOf(ap.fontScale as (typeof FONT_SCALES)[number]))
              ]
            }
            onChange={(v) =>
              ap.set({ fontScale: FONT_SCALES[FONT_SCALE_LABELS.indexOf(v)] })
            }
          />
        </div>

        {ap.customized() && (
          <GroupRow
            icon={<RotateCcw size={15} />}
            iconBg="var(--gray-1)"
            title={t("settings.resetAppearance")}
            detail={t("settings.resetAppearanceDetail")}
            onClick={() => ap.reset()}
          />
        )}
      </InsetGroup>}

      {/* custom CSS — pasted styles injected live into the app */}
      {category === "appearance" && <InsetGroup
        header={t("settings.customCss")}
        footer={t("settings.customCssFooter")}
      >
        <div style={{ padding: "12px 14px" }}>
          <CodeArea
            value={ap.customCss}
            onChange={(css) => ap.set({ customCss: css })}
            placeholder={t("settings.customCssPlaceholder")}
          />
        </div>
      </InsetGroup>}

      {/* scope switch — mirrors `pi config` (Tab toggles global/project) */}
      {!remoteMode && category !== "remote" && category !== "weixin" && category !== "accounts" && <InsetGroup
        header={t("settings.scope")}
        footer={
          scope === "global"
            ? t("settings.scopeGlobalFooter", {
                path: s.global.path || "~/.pi/agent/settings.json",
              })
            : t("settings.scopeProjectFooter", {
                path: s.project.path || ".pi/settings.json",
              })
        }
      >
        <div style={{ padding: "12px 14px" }}>
          <Segmented
            options={["global", "project"] as const}
            value={scope}
            onChange={setScope}
          />
        </div>
      </InsetGroup>}

      {category === "weixin" ? (
        <WeixinSection />
      ) : category === "remote" ? (
        <RemoteControlSection />
      ) : !remoteMode && category === "accounts" ? (
        <ProviderAuthSection />
      ) : !remoteMode && file.parseError ? (
        <InsetGroup header={t("settings.problem")}>
          <GroupRow
            first
            icon={<TriangleAlert size={15} />}
            iconBg="var(--danger, #E5484D)"
            title={t("settings.invalidJson")}
            detail={file.parseError}
          />
        </InsetGroup>
      ) : (
        <>
          {/* model defaults — pointer to Models page for the picker */}
          {category === "agent" && <>
          <InsetGroup
            header={t("settings.modelDefaults")}
            footer={t("settings.modelDefaultsFooter")}
          >
            <div style={dim("defaultModel")}>
              <GroupRow
                first
                icon={<Gem size={15} />}
                title={t("settings.defaultModel")}
                detail={
                  effective.defaultModel
                    ? `${effective.defaultProvider ?? "?"} / ${effective.defaultModel}`
                    : t("settings.defaultModelUnset")
                }
                trailing={
                  currentModel &&
                  (currentModel.id !== effective.defaultModel ||
                    currentModel.provider !== effective.defaultProvider) ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        s.setKey(scope, "defaultProvider", currentModel.provider);
                        s.setKey(scope, "defaultModel", currentModel.id);
                      }}
                      style={{ borderRadius: 8, color: "var(--accent)", fontWeight: 600 }}
                    >
                      {t("settings.useCurrent")}
                    </Button>
                  ) : undefined
                }
              />
            </div>
            <div style={{ padding: "12px 14px", ...dim("defaultThinkingLevel") }}>
              <div
                style={{
                  fontSize: 12,
                  color: "var(--text-tertiary)",
                  marginBottom: 8,
                }}
              >
                {t("settings.defaultThinkingLevel")}
              </div>
              <Segmented
                options={THINKING_LEVELS}
                value={(effective.defaultThinkingLevel as ThinkingLevel) ?? "medium"}
                onChange={(v) => void s.setKey(scope, "defaultThinkingLevel", v)}
              />
            </div>
            <TextRow label={t("settings.modelThinkingLevels")} value={JSON.stringify(own.modelThinkingLevels)}
              placeholder={'{"provider/model":"high"}'} onCommit={(v) => {
                commitJson("modelThinkingLevels", v);
              }} />
            {(["cacheMisses", "cacheWarming", "compactionCosts", "reasoningDrops"] as const).map((key) => (
              <div key={key} style={dim("notices." + key)}>
                <GroupRow icon={<Activity size={15} />} title={t(`settings.notices.${key}`)}
                  trailing={<IOSSwitch checked={effective.notices?.[key] ?? effective.showCacheMissNotices ?? false}
                    onChange={(v) => s.setPath(scope, "notices." + key, v)} />} />
              </div>
            ))}
            {scope === "global" && (
              <GroupRow
                wrapTrailing
                title={t("settings.cacheWarming")}
                detail={t("settings.cacheWarmingHelp")}
                trailing={
                  <Segmented
                    compact
                    options={["off", "streaming", "idle"] as const}
                    value={own.cacheWarming ?? "idle"}
                    labelOf={(v) => t(v === "off" ? "settings.offMode" : v === "streaming" ? "settings.activeMode" : "settings.idleMode")}
                    onChange={(v) => s.setKey(scope, "cacheWarming", v)}
                  />
                }
              />
            )}
          </InsetGroup>

          {/* thinking budgets — token budget per thinking level */}
          <InsetGroup
            header={t("settings.thinkingBudgets")}
            footer={t("settings.thinkingBudgetsFooter")}
          >
            {(
              Object.entries(THINKING_BUDGET_DEFAULTS) as [
                keyof typeof THINKING_BUDGET_DEFAULTS,
                number,
              ][]
            ).map(([level, def], i) => (
              <NumberRow
                key={level}
                first={i === 0}
                label={level}
                value={num(`thinkingBudgets.${level}`)}
                placeholder={String(def)}
                min={1}
                dimmed={inherited(`thinkingBudgets.${level}`)}
                onCommit={(v) => s.setPath(scope, `thinkingBudgets.${level}`, v)}
              />
            ))}
          </InsetGroup>
          </>}

          {/* appearance & startup */}
          {!remoteMode && category === "appearance" && <InsetGroup header={t("settings.appearance")}>
            <div style={dim("theme")}>
              <GroupRow
                first
                icon={<SunMoon size={15} />}
                title={t("settings.theme")}
                trailing={
                  <div style={{ width: 220 }}>
                    <Segmented
                      options={THEME_OPTIONS}
                      value={themeSeg}
                      onChange={(v) => {
                        if (v === "custom") {
                          setThemeCustomMode(true);
                        } else {
                          setThemeCustomMode(false);
                          s.setKey(scope, "theme", v);
                        }
                      }}
                    />
                  </div>
                }
              />
              {themeSeg === "custom" && (
                <TextRow
                  label={t("settings.customTheme")}
                  detail={t("settings.customThemeDetail")}
                  value={isCustomTheme ? themeVal : undefined}
                  placeholder="e.g. catppuccin-mocha"
                  onCommit={(v) => {
                    if (v === undefined) setThemeCustomMode(false);
                    s.setKey(scope, "theme", v);
                  }}
                />
              )}
            </div>
            <TextRow
              label={t("settings.externalEditor")}
              detail={t("settings.externalEditorDetail")}
              value={own.externalEditor as string | undefined}
              placeholder={str("externalEditor") ?? "code --wait"}
              dimmed={inherited("externalEditor")}
              onCommit={(v) => s.setKey(scope, "externalEditor", v)}
            />
            <div style={dim("quietStartup")}>
              <GroupRow
                icon={<Zap size={15} />}
                title={t("settings.quietStartup")}
                detail={t("settings.quietStartupDetail")}
                trailing={
                  <IOSSwitch
                    checked={effective.quietStartup === true}
                    onChange={(v) => s.setKey(scope, "quietStartup", v)}
                  />
                }
              />
            </div>
            <div style={dim("hideThinkingBlock")}>
              <GroupRow
                icon={<Ellipsis size={15} />}
                title={t("settings.hideThinking")}
                detail={t("settings.hideThinkingDetail")}
                trailing={
                  <IOSSwitch
                    checked={effective.hideThinkingBlock === true}
                    onChange={(v) => s.setKey(scope, "hideThinkingBlock", v)}
                  />
                }
              />
            </div>
          </InsetGroup>}

          {/* behavior */}
          {category === "agent" && <>
          <InsetGroup
            header={t("settings.agentBehavior")}
            footer={t("settings.agentBehaviorFooter")}
          >
            <div style={dim("compaction")}>
              <GroupRow
                first
                icon={<Shrink size={15} />}
                title={t("settings.autoCompaction")}
                trailing={
                  <IOSSwitch
                    checked={compaction.enabled !== false}
                    onChange={(v) => s.setPath(scope, "compaction.enabled", v)}
                  />
                }
              />
            </div>
            <NumberRow
              label={t("settings.reserveTokens")}
              detail={t("settings.reserveTokensDetail")}
              value={num("compaction.reserveTokens")}
              integer
              placeholder="16384"
              min={0}
              dimmed={inherited("compaction.reserveTokens")}
              onCommit={(v) => s.setPath(scope, "compaction.reserveTokens", v)}
            />
            <NumberRow
              label={t("settings.keepRecentTokens")}
              detail={t("settings.keepRecentTokensDetail")}
              value={num("compaction.keepRecentTokens")}
              integer
              placeholder="20000"
              min={0}
              dimmed={inherited("compaction.keepRecentTokens")}
              onCommit={(v) => s.setPath(scope, "compaction.keepRecentTokens", v)}
            />
            <TextRow label={t("settings.compactionOverrides")} value={JSON.stringify(own.compaction?.modelOverrides)}
              placeholder={'{"provider/model":{"reserveTokens":16384}}'} onCommit={(v) => commitJson("compaction.modelOverrides", v)} />
            <div style={dim("retry")}>
              <GroupRow
                icon={<RotateCw size={15} />}
                title={t("settings.autoRetry")}
                trailing={
                  <IOSSwitch
                    checked={retry.enabled !== false}
                    onChange={(v) => s.setPath(scope, "retry.enabled", v)}
                  />
                }
              />
            </div>
            <NumberRow
              label={t("settings.maxRetries")}
              value={num("retry.maxRetries")}
              placeholder="3"
              min={0}
              dimmed={inherited("retry.maxRetries")}
              onCommit={(v) => s.setPath(scope, "retry.maxRetries", v)}
            />
            <NumberRow
              label={t("settings.baseDelayMs")}
              detail={t("settings.baseDelayMsDetail")}
              value={num("retry.baseDelayMs")}
              placeholder="2000"
              min={0}
              dimmed={inherited("retry.baseDelayMs")}
              onCommit={(v) => s.setPath(scope, "retry.baseDelayMs", v)}
            />
            <NumberRow label={t("settings.retryAgentDelay")} value={num("retry.maxAgentDelayMs")} placeholder="60000" min={0}
              onCommit={(v) => s.setPath(scope, "retry.maxAgentDelayMs", v)} />
          </InsetGroup>

          {/* provider-level retry — advanced */}
          <InsetGroup
            header={t("settings.providerRetry")}
            footer={t("settings.providerRetryFooter")}
          >
            <NumberRow
              first
              label={t("settings.providerTimeoutMs")}
              detail={t("settings.providerTimeoutMsDetail")}
              value={num("retry.provider.timeoutMs")}
              placeholder={t("settings.sdkDefault")}
              min={0}
              dimmed={inherited("retry.provider.timeoutMs")}
              onCommit={(v) => s.setPath(scope, "retry.provider.timeoutMs", v)}
            />
            <NumberRow
              label={t("settings.providerMaxRetries")}
              detail={t("settings.providerMaxRetriesDetail")}
              value={num("retry.provider.maxRetries")}
              placeholder="0"
              min={0}
              dimmed={inherited("retry.provider.maxRetries")}
              onCommit={(v) => s.setPath(scope, "retry.provider.maxRetries", v)}
            />
            <NumberRow
              label={t("settings.providerMaxRetryDelayMs")}
              detail={t("settings.providerMaxRetryDelayMsDetail")}
              value={num("retry.provider.maxRetryDelayMs")}
              placeholder="60000"
              min={0}
              dimmed={inherited("retry.provider.maxRetryDelayMs")}
              onCommit={(v) => s.setPath(scope, "retry.provider.maxRetryDelayMs", v)}
            />
          </InsetGroup>

          {/* message delivery & transport */}
          <InsetGroup
            header={t("settings.messageDelivery")}
            footer={t("settings.messageDeliveryFooter")}
          >
            <div style={{ padding: "12px 14px", ...dim("steeringMode") }}>
              <div style={{ fontSize: 12, color: "var(--text-tertiary)", marginBottom: 8 }}>
                {t("settings.steeringMode")}
              </div>
              <Segmented
                options={DELIVERY_OPTIONS}
                value={
                  (effective.steeringMode as (typeof DELIVERY_OPTIONS)[number]) ??
                  "one-at-a-time"
                }
                onChange={(v) => s.setKey(scope, "steeringMode", v)}
              />
            </div>
            <div
              style={{
                padding: "12px 14px",
                borderTop: "1px solid var(--separator)",
                ...dim("followUpMode"),
              }}
            >
              <div style={{ fontSize: 12, color: "var(--text-tertiary)", marginBottom: 8 }}>
                {t("settings.followUpMode")}
              </div>
              <Segmented
                options={DELIVERY_OPTIONS}
                value={
                  (effective.followUpMode as (typeof DELIVERY_OPTIONS)[number]) ??
                  "one-at-a-time"
                }
                onChange={(v) => s.setKey(scope, "followUpMode", v)}
              />
            </div>
            <div
              style={{
                padding: "12px 14px",
                borderTop: "1px solid var(--separator)",
                ...dim("transport"),
              }}
            >
              <div style={{ fontSize: 12, color: "var(--text-tertiary)", marginBottom: 8 }}>
                {t("settings.transport")}
              </div>
              <Segmented
                options={TRANSPORT_OPTIONS}
                value={
                  (effective.transport as (typeof TRANSPORT_OPTIONS)[number]) ?? "auto"
                }
                onChange={(v) => s.setKey(scope, "transport", v)}
              />
            </div>
            <NumberRow
              label={t("settings.httpIdleTimeoutMs")}
              detail={t("settings.zeroDisables")}
              value={num("httpIdleTimeoutMs")}
              placeholder="300000"
              min={0}
              dimmed={inherited("httpIdleTimeoutMs")}
              onCommit={(v) => s.setKey(scope, "httpIdleTimeoutMs", v)}
            />
            <NumberRow
              label={t("settings.websocketConnectTimeoutMs")}
              detail={t("settings.zeroDisables")}
              value={num("websocketConnectTimeoutMs")}
              placeholder="15000"
              min={0}
              dimmed={inherited("websocketConnectTimeoutMs")}
              onCommit={(v) => s.setKey(scope, "websocketConnectTimeoutMs", v)}
            />
          </InsetGroup>
          </>}

          {/* network — global only, like project trust */}
          {!remoteMode && category === "runtime" && scope === "global" && (
            <InsetGroup
              header={t("settings.network")}
              footer={t("settings.networkFooter")}
            >
              <TextRow
                first
                label={t("settings.httpProxy")}
                detail={t("settings.httpProxyDetail")}
                value={effective.httpProxy as string | undefined}
                placeholder="http://127.0.0.1:7890"
                onCommit={(v) => s.setKey("global", "httpProxy", v)}
              />
            </InsetGroup>
          )}

          {/* desktop pet */}
          {category === "appearance" && <InsetGroup header="Desktop Pet" footer="A companion that shows your agent's status">
            <div style={{ padding: "14px" }}>
              <PetSettings />
            </div>
          </InsetGroup>}

          {/* every keyboard chord the app binds — rebindable and fixed alike */}
          {category === "shortcuts" && <ShortcutsSettings />}

          {/* desktop notifications */}
          {category === "general" && <>
          <InsetGroup
            header={t("settings.notifications")}
            footer={t("settings.notificationsDetail")}
          >
            <div data-testid="desktop-notifications">
              <GroupRow
                first
                icon={<Bell size={15} />}
                iconBg="var(--accent)"
                title={t("settings.notifications.taskCompletion")}
                detail={
                  notifPermission === "denied"
                    ? t("settings.notifications.denied")
                    : notifPermission === "unsupported"
                      ? t("settings.notifications.unsupported")
                      : notifPermission === "granted" && notificationSettings.enabled
                        ? t("settings.notifications.granted")
                        : t("settings.notifications.prompt")
                }
                trailing={
                  <IOSSwitch
                    ariaLabel={t("settings.notifications.taskCompletion")}
                    checked={notificationSettings.enabled && notifPermission === "granted"}
                    disabled={notifPermission === "unsupported"}
                    onChange={async (enabled) => {
                      if (enabled && notifPermission !== "granted") {
                        const granted = await requestNotificationPermission();
                        setNotifPermission(await refreshNotificationPermission());
                        if (granted) {
                          setNotificationEnabled(true);
                        }
                      } else {
                        setNotificationEnabled(enabled);
                      }
                    }}
                  />
                }
              />
            </div>
            <GroupRow
              icon={<Volume2 size={15} />}
              iconBg="var(--accent)"
              title={t("settings.notifications.sound")}
              detail={t("settings.notifications.soundDetail")}
              trailing={
                <IOSSwitch
                  ariaLabel={t("settings.notifications.sound")}
                  checked={notificationSettings.sound}
                  disabled={!notificationSettings.enabled || notifPermission !== "granted"}
                  onChange={(sound) => setNotificationEnabled(sound, "sound")}
                />
              }
            />
          </InsetGroup>

          {/* the composer's send key now lives in the Shortcuts category, with
              every other chord the app binds */}

          {/* what happens when the main window is closed */}
          <InsetGroup
            header={t("settings.closeBehavior")}
            footer={t("settings.closeBehaviorFooter")}
          >
            <GroupRow
              first
              icon={<ArrowDownToLine size={15} />}
              iconBg="var(--accent)"
              title={t("settings.closeBehavior")}
              trailing={
                <div style={{ width: 300, flexShrink: 0 }}>
                      <Segmented
                        options={["ask", "minimize", "quit"] as const}
                        value={closeBehavior}
                        onChange={setCloseBehavior}
                        labelOf={(v) => t(`settings.closeBehavior.${v}`)}
                      />
                </div>
              }
            />
          </InsetGroup>
          </>}

          {/* remote control — app-local LAN gateway for mobile clients */}

          {/* images sent to the LLM */}
          {category === "agent" && <>
          <InsetGroup header={t("settings.images")} footer={t("settings.imagesFooter")}>
            <div style={dim("images.autoResize")}>
              <GroupRow
                first
                icon={<ImageIcon size={15} />}
                title={t("settings.imagesAutoResize")}
                detail={t("settings.imagesAutoResizeDetail")}
                trailing={
                  <IOSSwitch
                    checked={getPath(effective, "images.autoResize") !== false}
                    onChange={(v) => s.setPath(scope, "images.autoResize", v)}
                  />
                }
              />
            </div>
            <div style={dim("images.blockImages")}>
              <GroupRow
                icon={<ImageOff size={15} />}
                title={t("settings.imagesBlock")}
                detail={t("settings.imagesBlockDetail")}
                trailing={
                  <IOSSwitch
                    checked={getPath(effective, "images.blockImages") === true}
                    onChange={(v) => s.setPath(scope, "images.blockImages", v)}
                  />
                }
              />
            </div>
          </InsetGroup>

          {/* branch summary — /tree navigation */}
          <InsetGroup
            header={t("settings.branchSummary")}
            footer={t("settings.branchSummaryFooter")}
          >
            <div style={dim("branchSummary.skipPrompt")}>
              <GroupRow
                first
                icon={<GitBranch size={15} />}
                title={t("settings.branchSkipPrompt")}
                detail={t("settings.branchSkipPromptDetail")}
                trailing={
                  <IOSSwitch
                    checked={getPath(effective, "branchSummary.skipPrompt") === true}
                    onChange={(v) => s.setPath(scope, "branchSummary.skipPrompt", v)}
                  />
                }
              />
            </div>
            <NumberRow
              label={t("settings.branchReserveTokens")}
              value={num("branchSummary.reserveTokens")}
              placeholder="16384"
              min={0}
              dimmed={inherited("branchSummary.reserveTokens")}
              onCommit={(v) => s.setPath(scope, "branchSummary.reserveTokens", v)}
            />
          </InsetGroup>
          </>}

          {/* built-in tools */}
          {!remoteMode && category === "runtime" && <InsetGroup
            header={t("settings.tools")}
            footer={t("settings.toolsFooter")}
          >
            {(() => {
              // Three states must stay distinguishable: key absent (pi's own
              // defaults), [] (no built-ins), and a non-empty list. The switch
              // owns absent-vs-present; the chips only edit a present list.
              const ownTools = Array.isArray(own.defaultTools)
                ? (own.defaultTools as string[])
                : undefined;
              const customized = ownTools !== undefined;
              const base = scope === "global" ? CORE_TOOLS : activeTools(s.global.data?.defaultTools);
              const shown = activeTools(ownTools, base);
              return (
                <>
                  <div style={dim("defaultTools")}>
                    <GroupRow
                      first
                      icon={<Wrench size={15} />}
                      title={t("settings.defaultTools")}
                      detail={
                        customized
                          ? shown.length === 0
                            ? t("settings.defaultToolsNone")
                            : t("settings.defaultToolsCount", { count: shown.length })
                          : inherited("defaultTools")
                            ? t("settings.defaultToolsFromGlobal", {
                                tools: shown.join(", ") || "—",
                              })
                            : t("settings.defaultToolsInherited", {
                                tools: shown.join(", "),
                              })
                      }
                      trailing={
                        <IOSSwitch
                          checked={customized}
                          onChange={(v) =>
                            s.setKey(
                              scope,
                              "defaultTools",
                              // Seed from what pi is using now, so turning this
                              // on never silently changes the active tool set.
                              v ? [...shown] : undefined
                            )
                          }
                        />
                      }
                    />
                  </div>
                  {customized && (
                    <ChipMultiSelect
                      options={Array.from(new Set([...BUILTIN_TOOL_OPTIONS, ...shown]))}
                      value={shown}
                      onChange={(next) => s.setKey(scope, "defaultTools", editTools(ownTools, shown, next))}
                    />
                  )}
                </>
              );
            })()}
            <TextRow label={t("settings.toolNames")} value={JSON.stringify(own.defaultTools)}
              placeholder={'["+codemode"]'} onCommit={(v) => commitJson("defaultTools", v)} />
            <GroupRow
              wrapTrailing
              title={t("settings.codeMode")}
              trailing={
                <Segmented
                  compact
                  options={["on", "only"] as const}
                  value={effective.codemode?.mode ?? "on"}
                  labelOf={(v) => t(v === "on" ? "settings.codeOn" : "settings.codeOnly")}
                  onChange={(v) => s.setPath(scope, "codemode.mode", v)}
                />
              }
            />
            <NumberRow label={t("settings.codeBudget")} value={num("codemode.inlineBudget")} min={0} placeholder="0"
              onCommit={(v) => s.setPath(scope, "codemode.inlineBudget", v)} />
          </InsetGroup>}

          {category === "runtime" && <InsetGroup
            header={t("settings.integratedTerminal")}
            footer={t(
              desktopRuntime
                ? "settings.integratedTerminalFooter"
                : "settings.integratedTerminalDesktopOnly"
            )}
          >
            <GroupRow
              first
              title={t("settings.terminalShellProfile")}
              detail={t("settings.terminalShellProfileDetail")}
              trailing={
                <div style={{ width: 220, maxWidth: "42%", flexShrink: 0 }}>
                  <Segmented
                    options={["auto", "custom"] as const}
                    value={terminalShellMode}
                    disabled={!desktopRuntime}
                    labelOf={(option) => t(`settings.terminalShell.${option}`)}
                    onChange={(option) => {
                      setTerminalShellMode(option);
                      if (option === "auto") setTerminalShellProfile({ kind: "auto" });
                    }}
                  />
                </div>
              }
            />
            {desktopRuntime && terminalShellMode === "custom" && <TextRow
              label={t("settings.terminalShellExecutable")}
              detail={t("settings.terminalShellExecutableDetail")}
              value={
                terminalShellProfile.kind === "custom"
                  ? terminalShellProfile.executable
                  : undefined
              }
              placeholder={t("settings.terminalShellExecutablePlaceholder")}
              onCommit={(executable) => {
                if (executable) {
                  setTerminalShellProfile({ kind: "custom", executable });
                } else {
                  setTerminalShellProfile({ kind: "auto" });
                  setTerminalShellMode("auto");
                }
              }}
            />}
          </InsetGroup>}

          {/* shell & sessions */}
          {!remoteMode && category === "runtime" && <InsetGroup
            header={t("settings.shellSessions")}
            footer={t("settings.shellSessionsFooter")}
          >
            <TextRow
              first
              label={t("settings.shellPath")}
              detail={t("settings.shellPathDetail")}
              value={own.shellPath as string | undefined}
              placeholder={str("shellPath")}
              dimmed={inherited("shellPath")}
              onCommit={(v) => s.setKey(scope, "shellPath", v)}
            />
            <TextRow
              label={t("settings.shellCommandPrefix")}
              detail={t("settings.shellCommandPrefixDetail")}
              value={own.shellCommandPrefix as string | undefined}
              placeholder={str("shellCommandPrefix")}
              dimmed={inherited("shellCommandPrefix")}
              onCommit={(v) => s.setKey(scope, "shellCommandPrefix", v)}
            />
            <TextRow
              label={t("settings.npmCommand")}
              detail={t("settings.npmCommandDetail")}
              value={
                Array.isArray(own.npmCommand) ? own.npmCommand.join(" ") : undefined
              }
              placeholder={
                Array.isArray(effective.npmCommand)
                  ? effective.npmCommand.join(" ")
                  : "mise exec node@20 -- npm"
              }
              dimmed={inherited("npmCommand")}
              onCommit={(v) =>
                s.setKey(scope, "npmCommand", v === undefined ? undefined : v.split(/\s+/))
              }
            />
            <TextRow
              label={t("settings.sessionDir")}
              detail={t("settings.sessionDirDetail")}
              value={own.sessionDir as string | undefined}
              placeholder={str("sessionDir") ?? ".pi/sessions"}
              dimmed={inherited("sessionDir")}
              onCommit={(v) => s.setKey(scope, "sessionDir", v)}
            />
            <GroupRow
              wrapTrailing
              title={t("settings.shareTarget")}
              trailing={
                <Segmented
                  compact
                  options={["auto", "gist", "radius"] as const}
                  value={effective.sessionShareDestination ?? "auto"}
                  onChange={(v) => s.setKey(scope, "sessionShareDestination", v)}
                />
              }
            />
            {scope === "global" && <TextRow label={t("settings.commandArray")} detail={t("settings.updateWarn")}
              value={JSON.stringify(own.selfUpdateCommand)} placeholder={'["mise","use","-g","npm:{installSpec}"]'}
              onCommit={(v) => commitJson("selfUpdateCommand", v)} />}
          </InsetGroup>}

          {/* privacy & updates */}
          {category === "general" && <InsetGroup
            header={t("settings.privacy")}
            footer={t("settings.privacyFooter")}
          >
            <GroupRow
              first
              icon={<ArrowDownToLine size={15} />}
              iconBg="var(--success)"
              title={t("settings.softwareUpdate")}
              detail={t("settings.softwareUpdateDetail", { version: APP_VERSION })}
              trailing={<ChevronRight size={15} color="var(--text-tertiary)" />}
              onClick={() => router.push("/update/")}
            />
            {!remoteMode && <>
            {scope === "global" && <GroupRow icon={<Radio size={15} />} title={t("settings.analytics")}
              trailing={<IOSSwitch checked={own.enableAnalytics === true} onChange={(v) => s.setKey(scope, "enableAnalytics", v)} />} />}
            <div style={dim("collapseChangelog")}>
              <GroupRow
                icon={<FileText size={15} />}
                title={t("settings.collapseChangelog")}
                detail={t("settings.collapseChangelogDetail")}
                trailing={
                  <IOSSwitch
                    checked={effective.collapseChangelog === true}
                    onChange={(v) => s.setKey(scope, "collapseChangelog", v)}
                  />
                }
              />
            </div>
            <div style={dim("warnings.anthropicExtraUsage")}>
              <GroupRow
                icon={<TriangleAlert size={15} />}
                title={t("settings.anthropicExtraUsage")}
                detail={t("settings.anthropicExtraUsageDetail")}
                trailing={
                  <IOSSwitch
                    checked={getPath(effective, "warnings.anthropicExtraUsage") !== false}
                    onChange={(v) => s.setPath(scope, "warnings.anthropicExtraUsage", v)}
                  />
                }
              />
            </div>
            </>}
          </InsetGroup>}

          {/* trust — global only, per pi docs */}
          {category === "advanced" && scope === "global" && (
            <InsetGroup
              header={t("settings.projectTrust")}
              footer={t("settings.projectTrustFooter")}
            >
              <div style={{ padding: "12px 14px" }}>
                <Segmented
                  options={TRUST_OPTIONS}
                  value={
                    (effective.defaultProjectTrust as (typeof TRUST_OPTIONS)[number]) ??
                    "ask"
                  }
                  onChange={(v) => s.setKey("global", "defaultProjectTrust", v)}
                />
              </div>
            </InsetGroup>
          )}

          {/* raw file escape hatch */}
          {category === "advanced" && <InsetGroup
            header={t("settings.advanced")}
            footer={t("settings.advancedFooter")}
          >
            <GroupRow
              first
              icon={<Braces size={15} />}
              iconBg="var(--gray-1)"
              title={t("settings.settingsFile")}
              detail={
                file.exists
                  ? file.path
                  : t("settings.fileWillBeCreated", { path: file.path })
              }
            />
          </InsetGroup>}
        </>
      )}

      {s.lastError && (
        <p style={{ marginTop: 16, fontSize: 12.5, color: "var(--danger, #E5484D)" }}>
          {s.lastError}
        </p>
      )}
          </motion.div>
        </AnimatePresence>
      </div>

      <style>{`
        .settings-split-layout {
          display: grid;
          grid-template-columns: 214px minmax(0, 1fr);
          gap: 24px;
          align-items: start;
          margin-top: 18px;
        }
        .settings-category-nav {
          position: sticky;
          top: 58px;
          overflow: hidden;
          border: 1px solid var(--separator);
          border-radius: var(--radius-lg);
          background: var(--bg-base);
          box-shadow: var(--shadow-sm);
        }
        .settings-category-button {
          display: flex;
          align-items: center;
          gap: 10px;
          width: 100%;
          padding: 10px 11px;
          border-right: none;
          border-bottom: none;
          border-left: none;
          text-align: left;
          cursor: pointer;
          font-family: var(--font-ui);
          transition: background-color 160ms ease, color 160ms ease;
        }
        .settings-category-icon {
          display: grid;
          place-items: center;
          width: 29px;
          height: 29px;
          flex: 0 0 29px;
          border-radius: 8px;
          transition: background-color 160ms ease, color 160ms ease;
        }
        .settings-category-copy { min-width: 0; flex: 1; }
        .settings-category-title {
          display: block;
          font-size: 13.5px;
          font-weight: 600;
          line-height: 1.2;
        }
        .settings-category-detail {
          display: block;
          margin-top: 2px;
          overflow: hidden;
          color: var(--text-tertiary);
          font-size: 11px;
          line-height: 1.25;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .settings-category-chevron { flex: 0 0 auto; }
        .settings-category-content { min-width: 0; }
        .settings-category-heading { padding: 0 3px 2px; }
        .settings-category-heading h2 {
          margin: 0;
          color: var(--text-primary);
          font-size: 20px;
          font-weight: 680;
          letter-spacing: -0.02em;
        }
        .settings-category-heading p {
          max-width: 58ch;
          margin: 4px 0 0;
          color: var(--text-tertiary);
          font-size: 12.5px;
          line-height: 1.5;
        }
        @media (max-width: 760px) {
          .settings-split-layout { grid-template-columns: minmax(0, 1fr); gap: 16px; }
          .settings-category-nav {
            position: static;
            display: flex;
            gap: 5px;
            overflow-x: auto;
            padding: 5px;
            scrollbar-width: none;
          }
          .settings-category-nav::-webkit-scrollbar { display: none; }
          .settings-category-button {
            width: auto;
            min-width: max-content;
            padding: 7px 9px;
            border: none !important;
            border-radius: 9px;
          }
          .settings-category-icon { width: 25px; height: 25px; flex-basis: 25px; }
          .settings-category-detail, .settings-category-chevron { display: none; }
        }
      `}</style>
    </SettingsPage>
  );
}

