import React from "react";
import { FolderSync, History, Info, Network, Radio } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { useAppStore } from "../../store/useAppStore";
import { ConnectionDot } from "../terminal/TerminalPane";

export const StatusBar: React.FC = () => {
  const { t } = useI18n();
  const activeTab = useAppStore((s) => s.getActiveTab());
  const activePane = useAppStore((s) => s.getActivePane());
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightPanelTab = useAppStore((s) => s.rightPanelTab);
  const bottomPanelOpen = useAppStore((s) => s.bottomPanelOpen);
  const bottomPanelTab = useAppStore((s) => s.bottomPanelTab);
  const setRightPanel = useAppStore((s) => s.setRightPanel);
  const setBottomPanel = useAppStore((s) => s.setBottomPanel);
  const portForwardsByConn = useAppStore((s) => s.portForwardsByConn);

  const activeForwardsCount = activePane
    ? (portForwardsByConn[activePane.connectionId] ?? []).filter(
        (f) => f.status === "listening"
      ).length
    : 0;

  return (
    <footer
      style={{ height: 28 }}
      className="flex shrink-0 items-center justify-between border-t border-border bg-sidebar px-2.5 text-[11px] text-text-secondary"
    >
      {/* Left: Connection status */}
      <div className="flex min-w-0 items-center gap-3">
        {activePane ? (
          <>
            <div className="flex items-center gap-1.5">
              <ConnectionDot
                state={activePane.state}
                hasError={
                  activePane.state === "disconnected" && Boolean(activePane.statusMessage)
                }
              />
              <span className="font-medium text-text-primary">
                {activePane.state === "connected"
                  ? t("conn.connected")
                  : activePane.state === "connecting"
                    ? t("conn.connecting")
                    : activePane.state === "authenticating"
                      ? t("conn.authenticating")
                      : activePane.state === "reconnecting"
                        ? t("conn.reconnecting")
                        : t("conn.disconnected")}
              </span>
            </div>
            <span className="truncate text-text-muted">
              {activePane.username}@{activePane.host}:{activePane.port}
            </span>
            {activePane.proxyJumps.length > 0 && (
              <span className="rounded-sm bg-hover px-1.5 py-0.5 text-[10px] text-accent">
                {activePane.proxyJumps.length} hop
              </span>
            )}
          </>
        ) : (
          <span className="text-text-muted">{t("status.noActiveSession")}</span>
        )}
      </div>

      {/* Right: Quick Panel Toggles */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() =>
            setBottomPanel(!(bottomPanelOpen && bottomPanelTab === "history"), "history")
          }
          className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 ${
            bottomPanelOpen && bottomPanelTab === "history"
              ? "bg-hover text-accent"
              : "hover:bg-hover hover:text-text-primary"
          }`}
        >
          <History className="h-3 w-3" />
          <span>{t("status.historyBtn")}</span>
        </button>

        <button
          type="button"
          onClick={() =>
            setBottomPanel(!(bottomPanelOpen && bottomPanelTab === "broadcast"), "broadcast")
          }
          className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 ${
            activeTab?.broadcastEnabled
              ? "bg-warning/20 text-warning"
              : bottomPanelOpen && bottomPanelTab === "broadcast"
                ? "bg-hover text-accent"
                : "hover:bg-hover hover:text-text-primary"
          }`}
        >
          <Radio className="h-3 w-3" />
          <span>
            {activeTab?.broadcastEnabled
              ? t("status.broadcastActive", { count: activeTab.broadcastPaneIds.length })
              : t("status.broadcastBtn")}
          </span>
        </button>

        <div className="mx-1 h-3 w-px bg-border" />

        <button
          type="button"
          onClick={() => setRightPanel(!(rightPanelOpen && rightPanelTab === "sftp"), "sftp")}
          className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 ${
            rightPanelOpen && rightPanelTab === "sftp"
              ? "bg-hover text-accent"
              : "hover:bg-hover hover:text-text-primary"
          }`}
        >
          <FolderSync className="h-3 w-3" />
          <span>{t("status.sftpBtn")}</span>
        </button>

        <button
          type="button"
          onClick={() =>
            setRightPanel(
              !(rightPanelOpen && rightPanelTab === "portForward"),
              "portForward"
            )
          }
          className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 ${
            rightPanelOpen && rightPanelTab === "portForward"
              ? "bg-hover text-accent"
              : "hover:bg-hover hover:text-text-primary"
          }`}
        >
          <Network className="h-3 w-3" />
          <span>
            {t("status.portForwardBtn")}
            {activeForwardsCount > 0 ? ` (${activeForwardsCount})` : ""}
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            setRightPanel(
              !(rightPanelOpen && rightPanelTab === "connectionInfo"),
              "connectionInfo"
            )
          }
          className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 ${
            rightPanelOpen && rightPanelTab === "connectionInfo"
              ? "bg-hover text-accent"
              : "hover:bg-hover hover:text-text-primary"
          }`}
        >
          <Info className="h-3 w-3" />
          <span>{t("right.connectionInfo")}</span>
        </button>
      </div>
    </footer>
  );
};
