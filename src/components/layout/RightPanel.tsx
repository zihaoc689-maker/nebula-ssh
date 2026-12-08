import React, { useState } from "react";
import { FolderSync, Info, Network, X } from "lucide-react";
import { useAppStore } from "../../store/useAppStore";
import type { RightPanelTab } from "../../types";
import { SftpPanel } from "../panels/SftpPanel";
import { PortForwardPanel } from "../panels/PortForwardPanel";
import { ConnectionInfoPanel } from "../panels/ConnectionInfoPanel";

const TABS: { id: RightPanelTab; label: string; icon: React.ReactNode }[] = [
  { id: "sftp", label: "SFTP", icon: <FolderSync className="h-3.5 w-3.5" /> },
  { id: "portForward", label: "端口转发", icon: <Network className="h-3.5 w-3.5" /> },
  { id: "connectionInfo", label: "连接信息", icon: <Info className="h-3.5 w-3.5" /> },
];

export const RightPanel: React.FC = () => {
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightPanelWidth = useAppStore((s) => s.rightPanelWidth);
  const rightPanelTab = useAppStore((s) => s.rightPanelTab);
  const setRightPanel = useAppStore((s) => s.setRightPanel);
  const setRightPanelWidth = useAppStore((s) => s.setRightPanelWidth);
  const [dragging, setDragging] = useState(false);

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
        style={{ width: rightPanelWidth }}
        className="flex h-full shrink-0 flex-col bg-panel"
      >
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-border bg-sidebar px-1.5">
          <div className="flex items-center gap-0.5">
            {TABS.map((t) => {
              const active = rightPanelTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setRightPanel(true, t.id)}
                  className={`relative flex items-center gap-1.5 rounded-sm px-2 py-1 text-xs font-medium ${
                    active
                      ? "bg-panel text-text-primary"
                      : "text-text-secondary hover:bg-hover hover:text-text-primary"
                  }`}
                >
                  {t.icon}
                  <span>{t.label}</span>
                  {active && (
                    <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-accent" />
                  )}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            title="关闭右侧面板"
            onClick={() => setRightPanel(false)}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          {rightPanelOpen && rightPanelTab === "sftp" && <SftpPanel />}
          {rightPanelOpen && rightPanelTab === "portForward" && <PortForwardPanel />}
          {rightPanelOpen && rightPanelTab === "connectionInfo" && <ConnectionInfoPanel />}
        </div>
      </aside>
    </div>
  );
};
