"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { TooltipProvider } from "@appica/ui-react/tooltip";
import { NavRail } from "./NavRail";
import { NotificationDrawer } from "./NotificationDrawer";
import { ExtensionSheet } from "./ExtensionSheet";
import { RemoteFileDrop } from "./RemoteFileDrop";
import { CliUpdateToast } from "./CliUpdateToast";
import { RestartPiToast } from "./RestartPiToast";
import { cliUpdateTargetStamp, useCliUpdate } from "@/lib/pi/cli-update";
import { refreshThinkingCatalog } from "@/lib/pi/thinking-catalog";
import { ensureThinkingDefaults } from "@/lib/pi/auto-thinking";
import { usePi } from "@/lib/pi/store";
import {
  configureSessionProjectRootResolver,
  configureWorkspaceTargetSwitch,
  useSessions,
} from "@/lib/pi/sessions";
import { useExtUi } from "@/lib/pi/ext-ui";
import { useSubagents } from "@/lib/pi/subagents";
import { destroyAgentBridge, initAgentBridge } from "@/lib/pi/agent-bridge";
import { useWorkspace } from "@/lib/workspace";
import { useI18n } from "@/lib/i18n";
import { useAppearance } from "@/lib/appearance";
import { useUI } from "@/lib/store";
import { usePet } from "@/lib/pet/store";
import { loadBuiltinPet } from "@/lib/pet/index";
import { loadPetPreferences } from "@/lib/pet/persistence";
import { prewarmPetWindow, showPetWindow } from "@/lib/pet/commands";
import { runWhenIdle } from "@/lib/idle";
import { requestClose } from "@/lib/window-close";
import { CloseConfirmDialog } from "./CloseConfirmDialog";
import type { PetConfigUpdate } from "@/lib/pet/types";
import {
  getBackendKind,
  getPort,
} from "@/lib/backend/composition/container";
import { configureChatRecovery } from "@/lib/orchestration/chat-recovery";

const chatRecoveryService = {
  getTarget(taskId?: string) {
    const root = useWorkspace.getState().root ?? undefined;
    const state = useSessions.getState();
    const id = taskId || state.activeId;
    const session = state.sessions.find((item) => item.id === id);
    const binding = session?.executionBinding ?? state.executionBinding;
    return {
      cwd: binding.kind === "ssh" ? binding.remoteCwd : root,
      resumePath: session?.sessionPath || undefined,
      executionBinding: binding,
    };
  },
};

/** Root chrome: nav rail + page content. Connects to pi on mount. */
export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  // The pet companion runs in its own tiny transparent window — no app chrome,
  // and no pi connection (the main window owns the pi process).
  if (pathname?.startsWith("/pet")) {
    return <>{children}</>;
  }
  return <MainShell>{children}</MainShell>;
}

function MainShell({ children }: { children: React.ReactNode }) {
  // drives the close-request listener below; initCloseBehavior() reconciles it
  const closeBehavior = useUI((s) => s.closeBehavior);
  const pathname = usePathname();
  const router = useRouter();
  const remoteMode = useSessions((s) => s.executionBinding.kind === "ssh");
  const remoteServerId = useSessions((s) => s.remoteServerId);
  const projectRoot = useSessions((s) => s.projectRoot);
  useEffect(() => {
    if (!remoteServerId || !remoteMode) return;
    const refresh = () => {
      if (document.visibilityState === "visible") void useSessions.getState().refreshRemoteHistory(true);
    };
    const timer = window.setInterval(refresh, 20_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [remoteMode, remoteServerId, projectRoot]);
  const remoteRouteAllowed =
    pathname === "/" ||
    pathname?.startsWith("/settings") ||
    pathname?.startsWith("/models") ||
    pathname?.startsWith("/mcp") ||
    pathname?.startsWith("/update") ||
    pathname?.startsWith("/plugins") ||
    pathname?.startsWith("/skills");
  useEffect(() => {
    let disposed = false;
    let stopUpdateTargetWatch: (() => void) | undefined;
    // restore the saved UI language (or detect from the system) before first paint settles
    useI18n.getState().initLocale();
    // restore the saved light/dark theme before the appearance overrides land
    useUI.getState().initTheme();
    // restore the saved window close behavior (ask / minimize / quit)
    useUI.getState().initCloseBehavior();
    useUI.getState().initNotificationSettings();
    // restore the saved layout before EditorCanvas may mount
    useUI.getState().initLayout();
    // restore the user's dragged chat-rail width
    useUI.getState().initAgentPanelWidth();
    // restore the composer's send shortcut (⌘↩ / ↩ / ⇧↩)
    useUI.getState().initSendShortcut();
    // restore rebound keyboard chords before the global key listener mounts
    useUI.getState().initShortcuts();
    // restore the dragged width of the subagent inspector column
    useUI.getState().initSubagentPanelWidth();
    // restore the dragged width of the file inspector column
    useUI.getState().initInspectorPanelWidth();
    // restore the dragged height of the terminal drawer
    useUI.getState().initTerminalHeight();
    // restore the shell profile used by newly launched native local terminals
    useUI.getState().initTerminalShellProfile();
    // restore user-customized appearance (colors, background, text scale)
    useAppearance.getState().init();
    try {
      configureChatRecovery(chatRecoveryService);
    } catch (error) {
      // Next dev Fast Refresh can remount this component with a new service
      // object while the module-level singleton is intentionally preserved.
      // Keep the first service rather than taking down the whole preview.
      if (!(error instanceof Error && error.message === "Chat recovery service is already configured.")) {
        throw error;
      }
    }
    configureSessionProjectRootResolver(
      () => useWorkspace.getState().root,
    );
    // The session store owns the execution target but cannot import the
    // workspace store (that direction already exists and would cycle), so the
    // repoint travels through this seam.
    configureWorkspaceTargetSwitch((targetId) =>
      useWorkspace.getState().retarget(targetId),
    );
    // subscribe before connecting so no early events are missed
    useExtUi.getState().init();
    useSubagents.getState().initPiBridge();
    initAgentBridge(); // tool events → task strip / editor highlights / terminal + pet bridge
    // Resolve the project root before restoring sessions so Pi starts in the
    // same workspace the UI displays.
    void useWorkspace
      .getState()
      .init()
      // session history restores after the workspace resolves; sessions.init()
      // spawns the active conversation's own pi process with its saved
      // --session path, so every task runs in its own process (parallel tasks)
      .then(() => useSessions.getState().init(useWorkspace.getState().root ?? ""))

      // Check the final restored target, then only re-check when host identity or
      // profile revision changes. A remote workspace change is not a host change.
      .then(() => {
        if (disposed) return;
        let stamp = cliUpdateTargetStamp(useSessions.getState().executionBinding);
        stopUpdateTargetWatch = useSessions.subscribe((state) => {
          const nextStamp = cliUpdateTargetStamp(state.executionBinding);
          if (nextStamp === stamp) return;
          stamp = nextStamp;
          void useCliUpdate.getState().checkOnLaunch(state.executionBinding);
        });
        void useCliUpdate.getState().checkOnLaunch(useSessions.getState().executionBinding);
      })
      .catch((cause) => {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        usePi.setState({ status: "disconnected", lastError: error.message });
        console.error("[AppShell] backend bootstrap failed:", error);
      });

    /**
     * Esc closes the subagent inspector — but it is a docked panel, not a modal,
     * so it does not own the key. While the caret is in a field, Esc belongs to
     * whatever is being typed into (the composer's slash menu, an inline rename).
     * Bubbling and without stopPropagation for the same reason: more local
     * handlers get their turn.
     */
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !useSubagents.getState().focusedId) return;
      const el = e.target as HTMLElement | null;
      const typing =
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el?.isContentEditable === true;
      if (typing) return;
      useSubagents.getState().focus(null);
    };
    window.addEventListener("keydown", onKey);

    // Disable the browser's native context menu so custom menus can show
    const preventDefaultCtx = (e: MouseEvent) => e.preventDefault();
    const isDesktop = getBackendKind() === "desktop-tauri";
    if (isDesktop) {
      document.addEventListener("contextmenu", preventDefaultCtx);
    }

    return () => {
      disposed = true;
      stopUpdateTargetWatch?.();
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("contextmenu", preventDefaultCtx);
      destroyAgentBridge();
    };
  }, []);

  // Keep the online refresh independent of workspace startup and Pi session recovery.
  useEffect(() => {
    if (getBackendKind() !== "desktop-tauri") return;
    let disposed = false;
    let running = false;
    let timer: number | undefined;
    const run = async () => {
      if (disposed || running) return;
      running = true;
      window.clearTimeout(timer);
      try {
        const changed = await refreshThinkingCatalog(getPort("piConfiguration"));
        // Leave an open model editor's snapshot intact. The next Pi start or
        // model page load will reconcile it without disrupting a running session.
        if (changed && !disposed && !window.location.pathname.startsWith("/models")) {
          await ensureThinkingDefaults(useSessions.getState().executionBinding);
        }
      } finally {
        running = false;
        if (!disposed) timer = window.setTimeout(run, 4 * 60 * 60 * 1000);
      }
    };
    const cancelIdle = runWhenIdle(run);
    window.addEventListener("online", run);
    return () => {
      disposed = true;
      cancelIdle();
      window.clearTimeout(timer);
      window.removeEventListener("online", run);
    };
  }, []);

  useEffect(() => {
    if (remoteMode && !remoteRouteAllowed) router.replace("/");
  }, [remoteMode, remoteRouteAllowed, router]);

  // Intercept the window close request (caption button, Alt+F4, native close) so
  // the user's saved behavior is honored instead of always quitting.
  //
  // Only ask/minimize needs the listener. In quit mode there must be none at
  // all: a registered JS handler puts the renderer on the close path, so a hung
  // WebView stalls the close before Rust ever sees ExitRequested. With no
  // listener the request goes straight to the event loop, which tears the
  // backend down itself.
  useEffect(() => {
    if (getBackendKind() !== "desktop-tauri" || closeBehavior === "quit") return;

    let closeUnlisten: (() => void) | undefined;
    let disposed = false;
    getPort("window")
      .onCloseRequested((event) => {
        event.preventDefault();
        requestClose();
      })
      .then((fn) => {
        if (disposed) fn();
        else closeUnlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      closeUnlisten?.();
    };
  }, [closeBehavior]);

  // Dismiss the boot screen once the real shell has actually painted (see
  // BootScreen). Two frames, not one: the first callback still runs *before* the
  // paint that puts this tree on screen, so dismissing there would uncover an
  // empty window for a frame.
  useEffect(() => {
    let cancelled = false;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!cancelled) document.documentElement.dataset.appReady = "1";
      }),
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-launch the pet companion on startup when the user previously enabled
  // it — instead of waiting until they open PetSettings. (PetSettings also does
  // this on its own mount, but it only mounts when the settings page is open.)
  //
  // Everything here is deferred past first paint. The pet runs in a second
  // webview that loads this same bundle, so kicking it off during mount made the
  // two windows compete for the renderer (and, in dev, for the Next compiler)
  // and pushed the main window's first screen out. The window is pre-warmed
  // *hidden* and revealed by the pet bridge once /pet reports it has content
  // (see lib/pet/bridge.ts), so the background load stays invisible.
  useEffect(() => {
    if (getBackendKind() !== "desktop-tauri") return;
    const prefs = loadPetPreferences();
    if (!prefs.enabled || !prefs.petId) return;
    const petId = prefs.petId;
    let cancelled = false;
    let revealFallback: number | undefined;

    const cancelIdle = runWhenIdle(
      () => {
        // Start the hidden webview and the manifest load in parallel: the pet
        // window loads its own copy of the pet, and the main window needs one
        // too for PetSettings and the state bridge.
        void prewarmPetWindow().catch((e) =>
          console.error("[AppShell] failed to prewarm pet window:", e),
        );
        void loadBuiltinPet(petId)
          .then((pet) => {
            if (cancelled) return;
            usePet.getState().loadPet(pet);
            return getPort("petWindow")
              .emitConfigUpdate({ petId } satisfies PetConfigUpdate)
              .catch(() => {});
          })
          .catch((e) =>
            console.error("[AppShell] failed to auto-launch pet:", e),
          );

        // Safety net: the reveal rides on the pet window's ready event. If that
        // never lands (a listen() failure inside the pet webview, say), show it
        // anyway — an enabled pet that stays invisible with no explanation is
        // worse than one that renders its own error.
        revealFallback = window.setTimeout(() => {
          if (cancelled || usePet.getState().windowVisible) return;
          const current = loadPetPreferences();
          if (!current.enabled || !current.windowVisible) return;
          void showPetWindow().catch(() => {});
        }, 6000);
      },
      { timeout: 4000 },
    );

    return () => {
      cancelled = true;
      cancelIdle();
      if (revealFallback !== undefined) window.clearTimeout(revealFallback);
    };
  }, []);

  return (
    <TooltipProvider delay={400}>
      <div style={{ display: "flex", height: "100vh", overflow: "hidden" }} data-testid="app-shell">
        <NavRail />
        <div style={{ flex: 1, minWidth: 0, height: "100%" }}>
          {!remoteMode || remoteRouteAllowed ? children : null}
        </div>
        <NotificationDrawer />
        <ExtensionSheet />
        {remoteMode && <RemoteFileDrop />}
        <CliUpdateToast />
        <RestartPiToast />
        <CloseConfirmDialog />
      </div>
    </TooltipProvider>
  );
}
