import React, { useEffect } from "react";
import { AlertCircle, CheckCircle2, ExternalLink, Info, X } from "lucide-react";
import { isModKey } from "./lib/shortcuts";
import { api } from "./lib/tauri";
import { ensureGlobalTerminalOutputListener } from "./lib/terminalBuffer";
import { useAppStore } from "./store/useAppStore";
import { TopBar } from "./components/layout/TopBar";
import { Sidebar } from "./components/layout/Sidebar";
import { Workspace } from "./components/layout/Workspace";
import { RightPanel } from "./components/layout/RightPanel";
import { BottomPanel } from "./components/layout/BottomPanel";
import { StatusBar } from "./components/layout/StatusBar";
import { NewConnectionModal } from "./components/modals/NewConnectionModal";
import { SessionModal } from "./components/modals/SessionModal";
import { DatabaseModal } from "./components/modals/DatabaseModal";
import { HostKeyModal } from "./components/modals/HostKeyModal";
import { SnippetModal } from "./components/modals/SnippetModal";
import { SnippetParamModal } from "./components/modals/SnippetParamModal";
import { RemoteEditorModal } from "./components/modals/RemoteEditorModal";
import { ChmodModal } from "./components/modals/ChmodModal";
import { ConfirmModal } from "./components/modals/ConfirmModal";
import { SettingsModal } from "./components/modals/SettingsModal";
import { UpdateModal } from "./components/modals/UpdateModal";
import { CommandPaletteModal } from "./components/modals/CommandPaletteModal";
import { SshConfigImportModal } from "./components/modals/SshConfigImportModal";

export const App: React.FC = () => {
  const toasts = useAppStore((s) => s.toasts);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const bootstrap = useAppStore((s) => s.bootstrap);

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
        if (state.activeTabId) {
          e.preventDefault();
          state.togglePaneSearch();
        }
      } else if (key === "n") {
        e.preventDefault();
        state.setNewConnectionModalOpen(true);
      } else if (key === "k") {
        e.preventDefault();
        state.setCommandPaletteOpen(!state.commandPaletteOpen);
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

      {/* Modals */}
      <NewConnectionModal />
      <SessionModal />
      <DatabaseModal />
      <HostKeyModal />
      <SnippetModal />
      <SnippetParamModal />
      <RemoteEditorModal />
      <ChmodModal />
      <ConfirmModal />
      <SettingsModal />
      <UpdateModal />
      <CommandPaletteModal />
      <SshConfigImportModal />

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
