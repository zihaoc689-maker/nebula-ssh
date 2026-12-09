import React, { useState } from "react";
import { History, Radio, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import type { I18nKey } from "../../lib/i18n";
import { useAppStore } from "../../store/useAppStore";
import type { BottomPanelTab } from "../../types";
import { CommandHistoryPanel } from "../panels/CommandHistoryPanel";
import { BroadcastPanel } from "../panels/BroadcastPanel";

const TABS: { id: BottomPanelTab; labelKey: I18nKey; icon: React.ReactNode }[] = [
  { id: "history", labelKey: "bottom.history", icon: <History className="h-3.5 w-3.5" /> },
  { id: "broadcast", labelKey: "bottom.broadcast", icon: <Radio className="h-3.5 w-3.5" /> },
];

export const BottomPanel: React.FC = () => {
  const { t } = useI18n();
  const bottomPanelOpen = useAppStore((s) => s.bottomPanelOpen);
  const bottomPanelHeight = useAppStore((s) => s.bottomPanelHeight);
  const bottomPanelTab = useAppStore((s) => s.bottomPanelTab);
  const setBottomPanel = useAppStore((s) => s.setBottomPanel);
  const setBottomPanelHeight = useAppStore((s) => s.setBottomPanelHeight);
  const [dragging, setDragging] = useState(false);

  const handleHeightDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setDragging(true);
    const startY = e.clientY;
    const startH = bottomPanelHeight;
    document.body.style.cursor = "row-resize";

    const onMouseMove = (moveEvent: MouseEvent) => {
      setBottomPanelHeight(startH - (moveEvent.clientY - startY));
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
      style={{ height: bottomPanelOpen ? bottomPanelHeight : 0, opacity: bottomPanelOpen ? 1 : 0 }}
      className={`relative flex shrink-0 flex-col overflow-hidden bg-panel ${
        dragging ? "anim-no-transition" : "anim-panel-y"
      } ${bottomPanelOpen ? "border-t border-border" : "pointer-events-none"}`}
    >
      {/* Top-edge resize handle */}
      {bottomPanelOpen && (
        <div
          role="separator"
          aria-orientation="horizontal"
          title="拖拽调整底部面板高度"
          onMouseDown={handleHeightDrag}
          className={`absolute left-0 right-0 top-0 z-20 h-1.5 cursor-row-resize hover:bg-accent/50 ${
            dragging ? "bg-accent" : "bg-transparent"
          }`}
        />
      )}

      <section
        style={{ height: bottomPanelHeight }}
        className="flex shrink-0 flex-col bg-panel"
      >
        <div className="flex h-8 shrink-0 items-center justify-between border-b border-border bg-sidebar px-2">
          <div className="flex items-center gap-1">
            {TABS.map((tabItem) => {
              const active = bottomPanelTab === tabItem.id;
              return (
                <button
                  key={tabItem.id}
                  type="button"
                  onClick={() => setBottomPanel(true, tabItem.id)}
                  className={`relative flex items-center gap-1.5 rounded-sm px-2.5 py-1 text-xs font-medium ${
                    active
                      ? "bg-panel text-text-primary"
                      : "text-text-secondary hover:bg-hover hover:text-text-primary"
                  }`}
                >
                  {tabItem.icon}
                  <span>{t(tabItem.labelKey)}</span>
                  {active && (
                    <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-accent" />
                  )}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            title={t("bottom.collapse")}
            onClick={() => setBottomPanel(false)}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          {bottomPanelOpen && bottomPanelTab === "history" && <CommandHistoryPanel />}
          {bottomPanelOpen && bottomPanelTab === "broadcast" && <BroadcastPanel />}
        </div>
      </section>
    </div>
  );
};
