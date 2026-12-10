import React, { useRef, useState } from "react";
import { Database, Terminal } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { useAppStore } from "../../store/useAppStore";
import { DatabaseTree } from "../sidebar/DatabaseTree";
import { SessionTree } from "../sidebar/SessionTree";
import { SnippetList } from "../sidebar/SnippetList";

export const Sidebar: React.FC = () => {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const sidebarMode = useAppStore((s) => s.sidebarMode);
  const setSidebarMode = useAppStore((s) => s.setSidebarMode);
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  const setSidebarWidth = useAppStore((s) => s.setSidebarWidth);

  // Default 60% SessionTree (top) / 40% SnippetList (bottom), draggable divider
  const [topRatio, setTopRatio] = useState(60);
  const [draggingWidth, setDraggingWidth] = useState(false);

  const handleVerticalSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;

    const onMouseMove = (moveEvent: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      const offsetY = moveEvent.clientY - rect.top;
      const pct = Math.min(82, Math.max(22, (offsetY / rect.height) * 100));
      setTopRatio(pct);
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const handleWidthDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setDraggingWidth(true);
    const startX = e.clientX;
    const startW = sidebarWidth;
    document.body.style.cursor = "col-resize";

    const onMouseMove = (moveEvent: MouseEvent) => {
      setSidebarWidth(startW + (moveEvent.clientX - startX));
    };

    const onMouseUp = () => {
      setDraggingWidth(false);
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  return (
    <div
      style={{ width: sidebarOpen ? sidebarWidth : 0, opacity: sidebarOpen ? 1 : 0 }}
      className={`relative flex h-full shrink-0 overflow-hidden ${
        draggingWidth ? "anim-no-transition" : "anim-panel-x"
      } ${sidebarOpen ? "border-r border-border" : "pointer-events-none"}`}
    >
      <aside
        ref={containerRef}
        style={{ width: sidebarWidth }}
        className="flex h-full shrink-0 flex-col bg-sidebar"
      >
        {/* Mode Switcher: SSH Hosts / Databases */}
        <div className="grid shrink-0 grid-cols-2 gap-1 border-b border-border bg-sidebar p-1.5 text-xs">
          <button
            type="button"
            onClick={() => setSidebarMode("ssh")}
            className={`inline-flex items-center justify-center gap-1.5 rounded-sm py-1 font-medium ${
              sidebarMode === "ssh"
                ? "bg-panel text-accent shadow-sm ring-1 ring-border"
                : "text-text-secondary hover:bg-hover hover:text-text-primary"
            }`}
          >
            <Terminal className="h-3.5 w-3.5" />
            <span>{t("db.tabSsh")}</span>
          </button>
          <button
            type="button"
            onClick={() => setSidebarMode("database")}
            className={`inline-flex items-center justify-center gap-1.5 rounded-sm py-1 font-medium ${
              sidebarMode === "database"
                ? "bg-panel text-accent shadow-sm ring-1 ring-border"
                : "text-text-secondary hover:bg-hover hover:text-text-primary"
            }`}
          >
            <Database className="h-3.5 w-3.5" />
            <span>{t("db.tabDatabase")}</span>
          </button>
        </div>

        <div style={{ height: `${topRatio}%` }} className="min-h-0 flex-1 overflow-hidden">
          {sidebarMode === "ssh" ? <SessionTree /> : <DatabaseTree />}
        </div>

        {/* Draggable internal splitter */}
        <div
          role="separator"
          aria-orientation="horizontal"
          title="拖拽调整会话树与快捷命令比例"
          onMouseDown={handleVerticalSplitDrag}
          className="group relative h-1.5 shrink-0 cursor-row-resize border-y border-border bg-sidebar hover:bg-accent/30"
        >
          <div className="mx-auto mt-[1px] h-0.5 w-8 rounded-full bg-text-muted/40 group-hover:bg-accent" />
        </div>

        <div style={{ height: `${100 - topRatio}%` }} className="min-h-0 overflow-hidden">
          <SnippetList />
        </div>
      </aside>

      {/* Right-edge resize handle */}
      {sidebarOpen && (
        <div
          role="separator"
          aria-orientation="vertical"
          title="拖拽调整左侧栏宽度"
          onMouseDown={handleWidthDrag}
          className={`absolute bottom-0 right-0 top-0 z-20 w-1.5 cursor-col-resize hover:bg-accent/50 ${
            draggingWidth ? "bg-accent" : "bg-transparent"
          }`}
        />
      )}
    </div>
  );
};
