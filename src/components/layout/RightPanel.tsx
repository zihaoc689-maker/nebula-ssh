import React, { useMemo, useRef, useState } from "react";
import {
  Activity,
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
import type { DbRightPanelId, RightRailZone, SshRightPanelId } from "../../types";
import { SftpPanel } from "../panels/SftpPanel";
import { PortForwardPanel } from "../panels/PortForwardPanel";
import { ServerMonitorPanel } from "../panels/ServerMonitorPanel";
import { CommandHistoryPanel } from "../panels/CommandHistoryPanel";
import { ConnectionInfoPanel } from "../panels/ConnectionInfoPanel";
import { DbSchemaSidePanel } from "../panels/DbSchemaSidePanel";
import { DbHistorySidePanel } from "../panels/DbHistorySidePanel";
import { DbInfoSidePanel } from "../panels/DbInfoSidePanel";

type AnyRightPanelId = SshRightPanelId | DbRightPanelId;

interface RailMeta {
  id: AnyRightPanelId;
  labelKey: I18nKey;
  renderIcon: (cls?: string) => React.ReactNode;
}

const RAIL_META: Record<AnyRightPanelId, RailMeta> = {
  sftp: {
    id: "sftp",
    labelKey: "right.sftp",
    renderIcon: (cls = "h-[1.15rem] w-[1.15rem]") => <FolderSync className={cls} />,
  },
  history: {
    id: "history",
    labelKey: "right.history",
    renderIcon: (cls = "h-[1.15rem] w-[1.15rem]") => <History className={cls} />,
  },
  connectionInfo: {
    id: "connectionInfo",
    labelKey: "right.connectionInfo",
    renderIcon: (cls = "h-[1.15rem] w-[1.15rem]") => <Info className={cls} />,
  },
  monitor: {
    id: "monitor",
    labelKey: "right.monitor",
    renderIcon: (cls = "h-[1.15rem] w-[1.15rem]") => <Activity className={cls} />,
  },
  portForward: {
    id: "portForward",
    labelKey: "right.portForward",
    renderIcon: (cls = "h-[1.15rem] w-[1.15rem]") => <Network className={cls} />,
  },
  dbSchema: {
    id: "dbSchema",
    labelKey: "right.dbSchema",
    renderIcon: (cls = "h-[1.15rem] w-[1.15rem]") => <TableProperties className={cls} />,
  },
  dbHistory: {
    id: "dbHistory",
    labelKey: "right.dbHistory",
    renderIcon: (cls = "h-[1.15rem] w-[1.15rem]") => <History className={cls} />,
  },
  dbInfo: {
    id: "dbInfo",
    labelKey: "right.dbInfo",
    renderIcon: (cls = "h-[1.15rem] w-[1.15rem]") => <Info className={cls} />,
  },
};

function renderPanelContent(id: AnyRightPanelId): React.ReactNode {
  switch (id) {
    case "sftp":
      return <SftpPanel />;
    case "history":
      return <CommandHistoryPanel />;
    case "connectionInfo":
      return <ConnectionInfoPanel />;
    case "monitor":
      return <ServerMonitorPanel />;
    case "portForward":
      return <PortForwardPanel />;
    case "dbSchema":
      return <DbSchemaSidePanel />;
    case "dbHistory":
      return <DbHistorySidePanel />;
    case "dbInfo":
      return <DbInfoSidePanel />;
  }
}

interface RailDragState {
  id: AnyRightPanelId;
  clientY: number;
  dropZone: RightRailZone;
  dropIndex: number;
}

export const RightPanel: React.FC = () => {
  const { t } = useI18n();
  const asideRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const topZoneRef = useRef<HTMLDivElement>(null);
  const bottomZoneRef = useRef<HTMLDivElement>(null);
  const dividerRef = useRef<HTMLDivElement>(null);

  const activeTab = useAppStore((s) => s.getActiveTab());
  const activePane = useAppStore((s) => s.getActivePane());
  const rightPanelWidth = useAppStore((s) => s.rightPanelWidth);
  const setRightPanelWidth = useAppStore((s) => s.setRightPanelWidth);

  const sshTopItems = useAppStore((s) => s.sshRightTopItems);
  const sshBottomItems = useAppStore((s) => s.sshRightBottomItems);
  const sshActiveTop = useAppStore((s) => s.sshRightActiveTop);
  const sshActiveBottom = useAppStore((s) => s.sshRightActiveBottom);

  const dbTopItems = useAppStore((s) => s.dbRightTopItems);
  const dbBottomItems = useAppStore((s) => s.dbRightBottomItems);
  const dbActiveTop = useAppStore((s) => s.dbRightActiveTop);
  const dbActiveBottom = useAppStore((s) => s.dbRightActiveBottom);

  const toggleRightRailItem = useAppStore((s) => s.toggleRightRailItem);
  const closeRightZone = useAppStore((s) => s.closeRightZone);
  const moveRightRailItem = useAppStore((s) => s.moveRightRailItem);

  const transfers = useAppStore((s) => s.transfers);
  const portForwardsByConn = useAppStore((s) => s.portForwardsByConn);

  const [resizingWidth, setResizingWidth] = useState(false);
  const [topRatio, setTopRatio] = useState(55);
  const [dragState, setDragState] = useState<RailDragState | null>(null);

  const isDbActive = activeTab?.kind === "database";
  const mode: "ssh" | "db" = isDbActive ? "db" : "ssh";

  const topItems: AnyRightPanelId[] = isDbActive ? dbTopItems : sshTopItems;
  const bottomItems: AnyRightPanelId[] = isDbActive ? dbBottomItems : sshBottomItems;
  const activeTop: AnyRightPanelId | null = isDbActive ? dbActiveTop : sshActiveTop;
  const activeBottom: AnyRightPanelId | null = isDbActive ? dbActiveBottom : sshActiveBottom;

  const isDrawerOpen = activeTop !== null || activeBottom !== null;
  const bothOpen = activeTop !== null && activeBottom !== null;

  const runningTransfersCount = useMemo(
    () => transfers.filter((x) => x.status === "running").length,
    [transfers]
  );

  const activeForwardsCount = useMemo(() => {
    if (!activePane || activePane.isLocal) return 0;
    const list = portForwardsByConn[activePane.connectionId] ?? [];
    return list.filter((f) => f.status === "listening").length;
  }, [activePane, portForwardsByConn]);

  const handleWidthDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setResizingWidth(true);
    const startX = e.clientX;
    const startW = rightPanelWidth;
    document.body.style.cursor = "col-resize";

    const onMouseMove = (moveEvent: MouseEvent) => {
      setRightPanelWidth(startW - (moveEvent.clientX - startX));
    };

    const onMouseUp = () => {
      setResizingWidth(false);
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
      const pct = Math.min(82, Math.max(18, (offsetY / rect.height) * 100));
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

  const computeDropTarget = (
    clientY: number,
    draggedId: AnyRightPanelId
  ): { dropZone: RightRailZone; dropIndex: number } => {
    const dividerEl = dividerRef.current;
    const dividerMidY = dividerEl
      ? dividerEl.getBoundingClientRect().top + dividerEl.getBoundingClientRect().height / 2
      : window.innerHeight / 2;
    const dropZone: RightRailZone = clientY >= dividerMidY ? "bottom" : "top";
    const zoneEl = dropZone === "top" ? topZoneRef.current : bottomZoneRef.current;
    if (!zoneEl) return { dropZone, dropIndex: 0 };

    const btns = Array.from(zoneEl.querySelectorAll<HTMLElement>("[data-rail-item]")).filter(
      (el) => el.dataset.railItem !== draggedId
    );
    let dropIndex = btns.length;
    for (let i = 0; i < btns.length; i++) {
      const r = btns[i]!.getBoundingClientRect();
      if (clientY < r.top + r.height / 2) {
        dropIndex = i;
        break;
      }
    }
    return { dropZone, dropIndex };
  };

  const handleRailItemMouseDown = (
    e: React.MouseEvent,
    id: AnyRightPanelId,
    zone: RightRailZone
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    let isDragging = false;
    let latestTarget: { dropZone: RightRailZone; dropIndex: number } = {
      dropZone: zone,
      dropIndex: 0,
    };

    const onMouseMove = (moveEvent: MouseEvent) => {
      const dist = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
      if (!isDragging && dist >= 5) {
        isDragging = true;
        document.body.style.cursor = "grabbing";
      }
      if (isDragging) {
        latestTarget = computeDropTarget(moveEvent.clientY, id);
        setDragState({
          id,
          clientY: moveEvent.clientY,
          dropZone: latestTarget.dropZone,
          dropIndex: latestTarget.dropIndex,
        });
      }
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "";
      if (isDragging) {
        setDragState(null);
        moveRightRailItem(mode, id, latestTarget.dropZone, latestTarget.dropIndex);
      } else {
        toggleRightRailItem(mode, id);
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const renderBadge = (id: AnyRightPanelId) => {
    if (id === "sftp" && runningTransfersCount > 0) {
      return (
        <span className="absolute bottom-1 right-1 flex h-3.5 min-w-[0.875rem] items-center justify-center rounded-full bg-accent px-0.5 font-mono text-[0.55rem] font-bold leading-none text-white shadow-sm">
          {runningTransfersCount}
        </span>
      );
    }
    if (id === "portForward" && activeForwardsCount > 0) {
      return (
        <span className="absolute bottom-1 right-1 flex h-3.5 min-w-[0.875rem] items-center justify-center rounded-full bg-success px-0.5 font-mono text-[0.55rem] font-bold leading-none text-app shadow-sm">
          {activeForwardsCount}
        </span>
      );
    }
    return null;
  };

  const renderRailZone = (zone: RightRailZone, items: AnyRightPanelId[], activeId: AnyRightPanelId | null) => {
    const isDropZone = dragState?.dropZone === zone;
    const filteredForDrop = dragState ? items.filter((x) => x !== dragState.id) : items;

    return (
      <div
        ref={zone === "top" ? topZoneRef : bottomZoneRef}
        className={`relative flex min-h-0 flex-1 flex-col items-center gap-1.5 px-1 py-2 transition-colors ${
          isDropZone ? "bg-accent/10" : ""
        }`}
      >
        {dragState && (
          <span className="pointer-events-none mb-0.5 rounded-sm bg-panel/90 px-1 py-0.5 text-[0.5625rem] font-medium text-text-muted">
            {zone === "top" ? t("right.topZone") : t("right.bottomZone")}
          </span>
        )}

        {items.length === 0 && (
          <div
            className={`flex h-9 w-9 items-center justify-center rounded-md border border-dashed text-[0.5625rem] text-text-muted transition-colors ${
              isDropZone ? "border-accent bg-accent/15 text-accent" : "border-border/60 opacity-50"
            }`}
            title={t("right.dragHint")}
          >
            {zone === "top" ? t("right.topZoneShort") : t("right.bottomZoneShort")}
          </div>
        )}

        {items.map((id) => {
          const meta = RAIL_META[id];
          const label = t(meta.labelKey);
          const isActive = activeId === id;
          const isBeingDragged = dragState?.id === id;
          const idxInFiltered = filteredForDrop.indexOf(id);
          const showInsertBefore =
            isDropZone && !isBeingDragged && dragState?.dropIndex === idxInFiltered;

          return (
            <React.Fragment key={id}>
              {showInsertBefore && (
                <div className="h-[2px] w-7 rounded-full bg-accent shadow-sm" />
              )}
              <button
                type="button"
                data-rail-item={id}
                title={`${label} · ${t("right.dragHint")}`}
                onMouseDown={(e) => handleRailItemMouseDown(e, id, zone)}
                className={`group relative flex h-9 w-9 shrink-0 items-center justify-center rounded-[7px] transition-all ${
                  isBeingDragged
                    ? "scale-90 opacity-35"
                    : isActive
                      ? "bg-panel text-text-primary shadow-sm ring-1 ring-border/80"
                      : "text-text-muted hover:bg-hover/70 hover:text-text-primary"
                }`}
              >
                {isActive && !isBeingDragged && (
                  <span className="absolute bottom-1.5 right-0 top-1.5 w-[2.5px] rounded-l-full bg-accent" />
                )}
                {meta.renderIcon(
                  `h-[1.15rem] w-[1.15rem] transition-colors ${
                    isActive ? "text-accent" : "group-hover:text-text-primary"
                  }`
                )}
                {renderBadge(id)}
              </button>
            </React.Fragment>
          );
        })}

        {isDropZone && dragState && dragState.dropIndex >= filteredForDrop.length && (
          <div className="h-[2px] w-7 rounded-full bg-accent shadow-sm" />
        )}
      </div>
    );
  };

  const renderPanelHeader = (id: AnyRightPanelId, zone: RightRailZone) => {
    const meta = RAIL_META[id];
    const label = t(meta.labelKey);
    return (
      <div className="flex min-h-[2.25rem] shrink-0 items-center justify-between gap-1.5 border-b border-border bg-sidebar px-2.5 py-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-accent">{meta.renderIcon("h-[0.95rem] w-[0.95rem]")}</span>
          <span className="truncate text-xs font-semibold text-text-primary">{label}</span>
        </div>
        <button
          type="button"
          title={t("right.collapse")}
          onClick={() => closeRightZone(mode, zone)}
          className="shrink-0 rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
        >
          <X className="h-[0.9rem] w-[0.9rem]" />
        </button>
      </div>
    );
  };

  return (
    <div className="flex h-full shrink-0">
      {/* Resizable Sliding Drawer (0, 1, or 2 stacked panels) */}
      <div
        style={{ width: isDrawerOpen ? rightPanelWidth : 0, opacity: isDrawerOpen ? 1 : 0 }}
        className={`relative flex h-full shrink-0 overflow-hidden ${
          resizingWidth ? "anim-no-transition" : "anim-panel-x"
        } ${isDrawerOpen ? "border-l border-border" : "pointer-events-none"}`}
      >
        {isDrawerOpen && (
          <div
            role="separator"
            aria-orientation="vertical"
            title={t("right.resizeWidth")}
            onMouseDown={handleWidthDrag}
            className={`absolute bottom-0 left-0 top-0 z-20 w-1.5 cursor-col-resize hover:bg-accent/50 ${
              resizingWidth ? "bg-accent" : "bg-transparent"
            }`}
          />
        )}

        <aside
          ref={asideRef}
          style={{ width: rightPanelWidth }}
          className="flex h-full shrink-0 flex-col bg-panel"
        >
          {activeTop !== null && (
            <div
              style={{ height: bothOpen ? `${topRatio}%` : "100%" }}
              className="flex min-h-0 flex-col overflow-hidden"
            >
              {renderPanelHeader(activeTop, "top")}
              <div className="min-h-0 flex-1 overflow-hidden">{renderPanelContent(activeTop)}</div>
            </div>
          )}

          {bothOpen && (
            <div
              role="separator"
              aria-orientation="horizontal"
              title={t("right.resizeSplit")}
              onMouseDown={handleVerticalSplitDrag}
              className="group relative h-1.5 shrink-0 cursor-row-resize border-y border-border bg-sidebar hover:bg-accent/30"
            >
              <div className="mx-auto mt-[1px] h-0.5 w-8 rounded-full bg-text-muted/40 group-hover:bg-accent" />
            </div>
          )}

          {activeBottom !== null && (
            <div
              style={{ height: bothOpen ? `${100 - topRatio}%` : "100%" }}
              className="flex min-h-0 flex-col overflow-hidden"
            >
              {renderPanelHeader(activeBottom, "bottom")}
              <div className="min-h-0 flex-1 overflow-hidden">
                {renderPanelContent(activeBottom)}
              </div>
            </div>
          )}
        </aside>
      </div>

      {/* VS Code-style Vertical Activity Rail (Top Zone + Divider + Bottom Zone) */}
      <nav
        ref={railRef}
        aria-label={t("right.activityRail")}
        className="relative flex w-[2.75rem] shrink-0 select-none flex-col border-l border-border bg-sidebar"
      >
        {renderRailZone("top", topItems, activeTop)}

        <div
          ref={dividerRef}
          className="mx-2 my-0.5 flex shrink-0 items-center justify-center py-1"
          title={t("right.dragHint")}
        >
          <div
            className={`h-px w-full transition-colors ${
              dragState ? "bg-accent/70" : "bg-border"
            }`}
          />
        </div>

        {renderRailZone("bottom", bottomItems, activeBottom)}

        {/* Floating drag ghost */}
        {dragState && railRef.current && (
          <div
            style={{
              top: Math.max(
                4,
                Math.min(
                  railRef.current.clientHeight - 40,
                  dragState.clientY - railRef.current.getBoundingClientRect().top - 18
                )
              ),
            }}
            className="pointer-events-none absolute left-1 z-30 flex h-9 w-9 items-center justify-center rounded-[7px] border border-accent bg-panel text-accent shadow-lg"
          >
            {RAIL_META[dragState.id].renderIcon("h-[1.15rem] w-[1.15rem]")}
          </div>
        )}
      </nav>
    </div>
  );
};
