import React, { useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronUp,
  FolderSync,
  History,
  Info,
  Network,
  TableProperties,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import type { I18nKey } from "../../lib/i18n";
import { useAppStore } from "../../store/useAppStore";
import type { DbRightPanelTab, RightBottomPanelTab, RightPanelTab } from "../../types";
import { SftpPanel } from "../panels/SftpPanel";
import { PortForwardPanel } from "../panels/PortForwardPanel";
import { ServerMonitorPanel } from "../panels/ServerMonitorPanel";
import { CommandHistoryPanel } from "../panels/CommandHistoryPanel";
import { ConnectionInfoPanel } from "../panels/ConnectionInfoPanel";
import { DbSchemaSidePanel } from "../panels/DbSchemaSidePanel";
import { DbHistorySidePanel } from "../panels/DbHistorySidePanel";
import { DbInfoSidePanel } from "../panels/DbInfoSidePanel";

const SSH_TOP_TABS: { id: RightPanelTab; labelKey: I18nKey; icon: React.ReactNode }[] = [
  { id: "sftp", labelKey: "right.sftp", icon: <FolderSync className="h-3.5 w-3.5 shrink-0" /> },
  { id: "history", labelKey: "right.history", icon: <History className="h-3.5 w-3.5 shrink-0" /> },
  {
    id: "connectionInfo",
    labelKey: "right.connectionInfo",
    icon: <Info className="h-3.5 w-3.5 shrink-0" />,
  },
];

const SSH_BOTTOM_TABS: { id: RightBottomPanelTab; labelKey: I18nKey; icon: React.ReactNode }[] = [
  { id: "monitor", labelKey: "right.monitor", icon: <Activity className="h-3.5 w-3.5 shrink-0" /> },
  {
    id: "portForward",
    labelKey: "right.portForward",
    icon: <Network className="h-3.5 w-3.5 shrink-0" />,
  },
];

const DB_TABS: { id: DbRightPanelTab; labelKey: I18nKey; icon: React.ReactNode }[] = [
  {
    id: "dbSchema",
    labelKey: "right.dbSchema",
    icon: <TableProperties className="h-3.5 w-3.5 shrink-0" />,
  },
  {
    id: "dbHistory",
    labelKey: "right.dbHistory",
    icon: <History className="h-3.5 w-3.5 shrink-0" />,
  },
  { id: "dbInfo", labelKey: "right.dbInfo", icon: <Info className="h-3.5 w-3.5 shrink-0" /> },
];

export const RightPanel: React.FC = () => {
  const { t } = useI18n();
  const asideRef = useRef<HTMLElement>(null);
  const activeTab = useAppStore((s) => s.getActiveTab());
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightPanelWidth = useAppStore((s) => s.rightPanelWidth);
  const rightPanelTab = useAppStore((s) => s.rightPanelTab);
  const rightBottomOpen = useAppStore((s) => s.rightBottomOpen);
  const rightBottomTab = useAppStore((s) => s.rightBottomTab);
  const dbRightPanelTab = useAppStore((s) => s.dbRightPanelTab);
  const setRightPanel = useAppStore((s) => s.setRightPanel);
  const setRightBottomPanel = useAppStore((s) => s.setRightBottomPanel);
  const setDbRightPanel = useAppStore((s) => s.setDbRightPanel);
  const setRightPanelWidth = useAppStore((s) => s.setRightPanelWidth);

  const [dragging, setDragging] = useState(false);
  const [topRatio, setTopRatio] = useState(58);

  const isDbActive = activeTab?.kind === "database";

  const handleWidthDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setDragging(true);
    const startX = e.clientX;
    const startW = rightPanelWidth;
    document.body.style.cursor = "col-resize";

    const onMouseMove = (moveEvent: MouseEvent) => {
      setRightPanelWidth(startW - (moveEvent.clientX - startX));
    };

    const onMouseUp = () => {
      setDragging(false);
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const handleVerticalSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = asideRef.current;
    if (!container) return;
    document.body.style.cursor = "row-resize";

    const onMouseMove = (moveEvent: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      const offsetY = moveEvent.clientY - rect.top;
      const pct = Math.min(82, Math.max(22, (offsetY / rect.height) * 100));
      setTopRatio(pct);
    };

    const onMouseUp = () => {
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  return (
    <div
      style={{ width: rightPanelOpen ? rightPanelWidth : 0, opacity: rightPanelOpen ? 1 : 0 }}
      className={`relative flex h-full shrink-0 overflow-hidden ${
        dragging ? "anim-no-transition" : "anim-panel-x"
      } ${rightPanelOpen ? "border-l border-border" : "pointer-events-none"}`}
    >
      {/* Left-edge resize handle */}
      {rightPanelOpen && (
        <div
          role="separator"
          aria-orientation="vertical"
          title="拖拽调整右侧面板宽度"
          onMouseDown={handleWidthDrag}
          className={`absolute bottom-0 left-0 top-0 z-20 w-1.5 cursor-col-resize hover:bg-accent/50 ${
            dragging ? "bg-accent" : "bg-transparent"
          }`}
        />
      )}

      <aside
        ref={asideRef}
        style={{ width: rightPanelWidth }}
        className="flex h-full shrink-0 flex-col bg-panel"
      >
        {isDbActive ? (
          /* Database Mode: Full-height 3 spacious tabs */
          <>
            <div className="flex min-h-[36px] shrink-0 items-center justify-between gap-1 border-b border-border bg-sidebar px-1.5 py-1">
              <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
                {DB_TABS.map((tabItem) => {
                  const active = dbRightPanelTab === tabItem.id;
                  const label = t(tabItem.labelKey);
                  return (
                    <button
                      key={tabItem.id}
                      type="button"
                      title={label}
                      onClick={() => setDbRightPanel(true, tabItem.id)}
                      className={`relative flex min-w-0 shrink items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium ${
                        active
                          ? "bg-panel text-text-primary"
                          : "text-text-secondary hover:bg-hover hover:text-text-primary"
                      }`}
                    >
                      {tabItem.icon}
                      <span className="truncate">{label}</span>
                      {active && (
                        <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-accent" />
                      )}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                title={t("right.collapse")}
                onClick={() => setRightPanel(false)}
                className="shrink-0 rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
              {rightPanelOpen && dbRightPanelTab === "dbSchema" && <DbSchemaSidePanel />}
              {rightPanelOpen && dbRightPanelTab === "dbHistory" && <DbHistorySidePanel />}
              {rightPanelOpen && dbRightPanelTab === "dbInfo" && <DbInfoSidePanel />}
            </div>
          </>
        ) : (
          /* SSH Mode: Vertical Top (SFTP / History / Info) + Bottom (Monitor / Port Forward) */
          <>
            {/* Top Area */}
            <div
              style={{ height: rightBottomOpen ? `${topRatio}%` : undefined }}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              <div className="flex min-h-[36px] shrink-0 items-center justify-between gap-1 border-b border-border bg-sidebar px-1.5 py-1">
                <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
                  {SSH_TOP_TABS.map((tabItem) => {
                    const active = rightPanelTab === tabItem.id;
                    const label = t(tabItem.labelKey);
                    return (
                      <button
                        key={tabItem.id}
                        type="button"
                        title={label}
                        onClick={() => setRightPanel(true, tabItem.id)}
                        className={`relative flex min-w-0 shrink items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium ${
                          active
                            ? "bg-panel text-text-primary"
                            : "text-text-secondary hover:bg-hover hover:text-text-primary"
                        }`}
                      >
                        {tabItem.icon}
                        <span className="truncate">{label}</span>
                        {active && (
                          <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-accent" />
                        )}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  title={t("right.collapse")}
                  onClick={() => setRightPanel(false)}
                  className="shrink-0 rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-hidden">
                {rightPanelOpen && rightPanelTab === "sftp" && <SftpPanel />}
                {rightPanelOpen && rightPanelTab === "history" && <CommandHistoryPanel />}
                {rightPanelOpen && rightPanelTab === "connectionInfo" && <ConnectionInfoPanel />}
              </div>
            </div>

            {/* Draggable Horizontal Splitter */}
            {rightBottomOpen && (
              <div
                role="separator"
                aria-orientation="horizontal"
                title="拖拽调整上下区域比例"
                onMouseDown={handleVerticalSplitDrag}
                className="group relative h-1.5 shrink-0 cursor-row-resize border-y border-border bg-sidebar hover:bg-accent/30"
              >
                <div className="mx-auto mt-[1px] h-0.5 w-8 rounded-full bg-text-muted/40 group-hover:bg-accent" />
              </div>
            )}

            {/* Bottom Area: Real-time Monitor & Port Forwarding */}
            <div
              style={{ height: rightBottomOpen ? `${100 - topRatio}%` : undefined }}
              className={`flex shrink-0 flex-col overflow-hidden ${
                rightBottomOpen ? "min-h-0" : "border-t border-border"
              }`}
            >
              <div className="flex min-h-[34px] shrink-0 items-center justify-between gap-1 border-b border-border bg-sidebar px-1.5 py-1">
                <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
                  {SSH_BOTTOM_TABS.map((tabItem) => {
                    const active = rightBottomOpen && rightBottomTab === tabItem.id;
                    const label = t(tabItem.labelKey);
                    return (
                      <button
                        key={tabItem.id}
                        type="button"
                        title={label}
                        onClick={() => setRightBottomPanel(true, tabItem.id)}
                        className={`relative flex min-w-0 shrink items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium ${
                          active
                            ? "bg-panel text-text-primary"
                            : "text-text-secondary hover:bg-hover hover:text-text-primary"
                        }`}
                      >
                        {tabItem.icon}
                        <span className="truncate">{label}</span>
                        {active && (
                          <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-accent" />
                        )}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  title={rightBottomOpen ? t("bottom.collapse") : t("right.monitor")}
                  onClick={() => setRightBottomPanel(!rightBottomOpen)}
                  className="shrink-0 rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
                >
                  {rightBottomOpen ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronUp className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>

              {rightBottomOpen && (
                <div className="min-h-0 flex-1 overflow-hidden">
                  {rightPanelOpen && rightBottomTab === "monitor" && <ServerMonitorPanel />}
                  {rightPanelOpen && rightBottomTab === "portForward" && <PortForwardPanel />}
                </div>
              )}
            </div>
          </>
        )}
      </aside>
    </div>
  );
};
