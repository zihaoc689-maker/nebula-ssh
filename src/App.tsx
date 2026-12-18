import React, { Suspense, lazy, useEffect, useRef } from "react";
import { AlertCircle, CheckCircle2, ExternalLink, Info, X } from "lucide-react";
import {
  resolveGlobalShortcutDisposition,
  triggerRemoteEditorClose,
} from "./lib/dbTabGuards";
import { isModKey } from "./lib/shortcuts";
import { api } from "./lib/tauri";
import { ensureGlobalTerminalOutputListener } from "./lib/terminalBuffer";
import { saveWorkspaceSnapshot } from "./lib/workspaceSnapshot";
import { useAppStore } from "./store/useAppStore";
import { TopBar } from "./components/layout/TopBar";
import { Sidebar } from "./components/layout/Sidebar";
import { Workspace } from "./components/layout/Workspace";
import { RightPanel } from "./components/layout/RightPanel";
import { BottomPanel } from "./components/layout/BottomPanel";
import { StatusBar } from "./components/layout/StatusBar";
import { HostKeyModal } from "./components/modals/HostKeyModal";
import { ConfirmModal } from "./components/modals/ConfirmModal";
import { AppLockOverlay } from "./components/modals/AppLockOverlay";

const NewConnectionModal = lazy(() =>
  import("./components/modals/NewConnectionModal").then((m) => ({ default: m.NewConnectionModal }))
);
const SessionModal = lazy(() =>
  import("./components/modals/SessionModal").then((m) => ({ default: m.SessionModal }))
);
const DatabaseModal = lazy(() =>
  import("./components/modals/DatabaseModal").then((m) => ({ default: m.DatabaseModal }))
);
const SnippetModal = lazy(() =>
  import("./components/modals/SnippetModal").then((m) => ({ default: m.SnippetModal }))
);
const SnippetParamModal = lazy(() =>
  import("./components/modals/SnippetParamModal").then((m) => ({ default: m.SnippetParamModal }))
);
const RemoteEditorModal = lazy(() =>
  import("./components/modals/RemoteEditorModal").then((m) => ({ default: m.RemoteEditorModal }))
);
const ChmodModal = lazy(() =>
  import("./components/modals/ChmodModal").then((m) => ({ default: m.ChmodModal }))
);
const SettingsModal = lazy(() =>
  import("./components/modals/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const KeyManagerModal = lazy(() =>
  import("./components/modals/KeyManagerModal").then((m) => ({ default: m.KeyManagerModal }))
);
const BatchExecModal = lazy(() =>
  import("./components/modals/BatchExecModal").then((m) => ({ default: m.BatchExecModal }))
);
const UpdateModal = lazy(() =>
  import("./components/modals/UpdateModal").then((m) => ({ default: m.UpdateModal }))
);
const CommandPaletteModal = lazy(() =>
  import("./components/modals/CommandPaletteModal").then((m) => ({ default: m.CommandPaletteModal }))
);
const SshConfigImportModal = lazy(() =>
  import("./components/modals/SshConfigImportModal").then((m) => ({ default: m.SshConfigImportModal }))
);

export const App: React.FC = () => {
  const toasts = useAppStore((s) => s.toasts);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const bootstrap = useAppStore((s) => s.bootstrap);
  const keyManagerModalOpen = useAppStore((s) => s.keyManagerModalOpen);
  const setKeyManagerModalOpen = useAppStore((s) => s.setKeyManagerModalOpen);
  const batchExecModalOpen = useAppStore((s) => s.batchExecModalOpen);
  const setBatchExecModalOpen = useAppStore((s) => s.setBatchExecModalOpen);
  const appLocked = useAppStore((s) => s.appLocked);
  const appLockHasPassword = useAppStore((s) => s.appLockHasPassword);
  const setAppLocked = useAppStore((s) => s.setAppLocked);
  const autoLockMinutes = useAppStore((s) => s.settings.autoLockMinutes);
  const tabs = useAppStore((s) => s.tabs);
  const workspaceHydrated = useAppStore((s) => s.workspaceHydrated);
  const lastActivityRef = useRef<number>(Date.now());

  // Idle auto-lock tracker (keeps SSH/DB sessions & tunnels alive behind the lock screen)
  useEffect(() => {
    if (!appLockHasPassword || !autoLockMinutes || autoLockMinutes <= 0) return;
    lastActivityRef.current = Date.now();
    const markActive = () => {
      lastActivityRef.current = Date.now();
    };
    const events: (keyof WindowEventMap)[] = [
      "mousemove",
      "mousedown",
      "keydown",
      "wheel",
      "touchstart",
    ];
    events.forEach((ev) => window.addEventListener(ev, markActive, { passive: true }));
    const timer = window.setInterval(() => {
      const state = useAppStore.getState();
      if (state.appLocked || !state.appLockHasPassword) return;
      const idleMs = Date.now() - lastActivityRef.current;
      if (idleMs >= autoLockMinutes * 60_000) {
        setAppLocked(true);
      }
    }, 10_000);
    return () => {
      events.forEach((ev) => window.removeEventListener(ev, markActive));
      window.clearInterval(timer);
    };
  }, [appLockHasPassword, autoLockMinutes, appLocked, setAppLocked]);

  // Persist open saved tabs snapshot for startup workspace restoration (only after hydration completes)
  useEffect(() => {
    saveWorkspaceSnapshot(tabs, workspaceHydrated);
  }, [tabs, workspaceHydrated]);

  // Bootstrap persisted data & register Tauri backend event streams
  useEffect(() => {
    ensureGlobalTerminalOutputListener();
    void bootstrap();

    const unlisteners: (() => void)[] = [];
    const store = useAppStore.getState();

    void api
      .onConnectionState((ev) => store.handleConnectionStateEvent(ev))
      .then((fn) => unlisteners.push(fn));
    void api
      .onHostKeyPrompt((ev) => store.enqueueHostKeyPrompt(ev))
      .then((fn) => unlisteners.push(fn));
    void api
      .onPortForwardStatus((ev) => store.setPortForwards(ev.connectionId, ev.forwards))
      .then((fn) => unlisteners.push(fn));
    void api
      .onTransferUpdate((task) => store.upsertTransfer(task))
      .then((fn) => unlisteners.push(fn));
    void api
      .onUpdateDownloadProgress((ev) => store.setUpdateProgress(ev))
      .then((fn) => unlisteners.push(fn));
    void api
      .onAppExitRequested(() => {
        void useAppStore.getState().requestAppExit();
      })
      .then((fn) => unlisteners.push(fn));

    return () => {
      unlisteners.forEach((fn) => fn());
    };
  }, [bootstrap]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isModKey(e)) return;
      const key = e.key.toLowerCase();
      const state = useAppStore.getState();
      const hasOtherModalOpen = Boolean(
        state.newConnectionModalOpen ||
          state.sessionModalOpen ||
          state.dbModalOpen ||
          state.snippetModalOpen ||
          state.snippetParamModal ||
          state.settingsModalOpen ||
          state.keyManagerModalOpen ||
          state.batchExecModalOpen ||
          state.updateModalOpen ||
          state.sshConfigImportOpen ||
          state.chmodModal ||
          state.hostKeyQueue.length > 0
      );
      const disposition = resolveGlobalShortcutDisposition(
        {
          appLocked: state.appLocked,
          hasConfirmDialog: Boolean(state.confirmDialog),
          hasRemoteEditor: Boolean(state.remoteEditor),
          hasCommandPalette: state.commandPaletteOpen,
          hasOtherModalOpen,
        },
        key
      );

      if (disposition === "close_remote_editor") {
        e.preventDefault();
        e.stopPropagation();
        triggerRemoteEditorClose();
        return;
      }
      if (disposition === "ignore") return;

      if (key === "b") {
        e.preventDefault();
        state.toggleSidebar();
      } else if (key === "d" && !e.shiftKey) {
        e.preventDefault();
        void state.splitActiveTab("vertical");
      } else if (key === "d" && e.shiftKey) {
        e.preventDefault();
        void state.splitActiveTab("horizontal");
      } else if (e.key === "[") {
        e.preventDefault();
        state.cyclePaneFocus(-1);
      } else if (e.key === "]") {
        e.preventDefault();
        state.cyclePaneFocus(1);
      } else if (key === "w") {
        if (state.activeTabId) {
          e.preventDefault();
          void state.closeTab(state.activeTabId);
        }
      } else if (key === "f") {
        const activeTab = state.tabs.find((t) => t.id === state.activeTabId);
        if (activeTab && activeTab.kind !== "database") {
          e.preventDefault();
          state.togglePaneSearch();
        }
      } else if (key === "n") {
        e.preventDefault();
        state.setNewConnectionModalOpen(true);
      } else if (key === "k") {
        e.preventDefault();
        state.setCommandPaletteOpen(!state.commandPaletteOpen);
      } else if (key === "l" && e.shiftKey) {
        if (state.appLockHasPassword) {
          e.preventDefault();
          state.setAppLocked(true);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden border border-border bg-app text-text-primary">
      <TopBar />

      {/* Three-region body + optional bottom panel (always mounted for smooth open/collapse animations) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <Workspace />
            <RightPanel />
          </div>
          <BottomPanel />
        </div>
      </div>

      <StatusBar />

      {/* Modals (lazy-loaded chunks for fast cold start) */}
      <HostKeyModal />
      <ConfirmModal />
      <Suspense fallback={null}>
        <NewConnectionModal />
        <SessionModal />
        <DatabaseModal />
        <SnippetModal />
        <SnippetParamModal />
        <RemoteEditorModal />
        <ChmodModal />
        <SettingsModal />
        <KeyManagerModal
          open={keyManagerModalOpen}
          onClose={() => setKeyManagerModalOpen(false)}
        />
        <BatchExecModal
          open={batchExecModalOpen}
          onClose={() => setBatchExecModalOpen(false)}
        />
        <UpdateModal />
        <CommandPaletteModal />
        <SshConfigImportModal />
      </Suspense>

      {/* Master Password Lock Screen Overlay */}
      <AppLockOverlay />

      {/* Toast Notifications */}
      {toasts.length > 0 && (
        <div className="pointer-events-none fixed bottom-9 right-4 z-[70] flex flex-col gap-2">
          {toasts.map((t) => (
            <div
              key={t.id}
              onClick={t.onClick}
              role={t.onClick ? "button" : undefined}
              tabIndex={t.onClick ? 0 : undefined}
              onKeyDown={(e) => {
                if (t.onClick && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  t.onClick();
                }
              }}
              className={`pointer-events-auto flex max-w-md items-start gap-2.5 rounded-md border border-border bg-panel px-3 py-2.5 text-xs shadow-xl ${
                t.closing ? "anim-toast-exit" : "anim-toast-enter"
              } ${
                t.onClick ? "cursor-pointer hover:border-accent hover:bg-hover/60" : ""
              }`}
            >
              <div className="mt-0.5 shrink-0">
                {t.kind === "success" && <CheckCircle2 className="h-4 w-4 text-success" />}
                {t.kind === "error" && <AlertCircle className="h-4 w-4 text-error" />}
                {t.kind === "warning" && <AlertCircle className="h-4 w-4 text-warning" />}
                {t.kind === "info" && <Info className="h-4 w-4 text-accent" />}
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="font-medium text-text-primary">{t.text}</div>
                {t.detail && (
                  <div className="break-all font-mono text-[11px] text-text-secondary">
                    {t.detail}
                  </div>
                )}
                {t.actionLabel && (
                  <div className="inline-flex items-center gap-1 text-[11px] font-medium text-accent">
                    <ExternalLink className="h-3 w-3" />
                    <span>{t.actionLabel}</span>
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  dismissToast(t.id);
                }}
                className="rounded-sm p-0.5 text-text-muted hover:text-text-primary"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default App;
