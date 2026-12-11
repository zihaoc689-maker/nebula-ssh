import React, { Suspense, lazy, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ArrowUpRight,
  Columns2,
  Database,
  Plus,
  Radio,
  Rows2,
  Server,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { getDbEngineMeta } from "../../lib/dbEngines";
import { getEnvMeta } from "../../lib/safety";
import { NebulaLogo } from "../common/NebulaLogo";
import { useAppStore } from "../../store/useAppStore";
import type { TerminalPaneModel, WorkspaceTab } from "../../types";
import { ConnectionDot, TerminalPane } from "../terminal/TerminalPane";
import { SplitPickerPane } from "../terminal/SplitPickerPane";

const DatabaseWorkbench = lazy(() =>
  import("../database/DatabaseWorkbench").then((m) => ({ default: m.DatabaseWorkbench }))
);

interface SplitDropPreview {
  mode: "pick" | "merge" | "self";
  targetTabId: string;
  preferredTabId: string | null;
  placement: "right" | "bottom" | "left";
  exceedsLimit: boolean;
}

interface PaneDragState {
  tabId: string;
  paneId: string;
  title: string;
  x: number;
  y: number;
  swapTargetPaneId: string | null;
  rearrangePlacement: "left" | "right" | "top" | "bottom" | null;
  detachToTabIndex: number | null;
}

export const Workspace: React.FC = () => {
  const { t } = useI18n();
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const closeTab = useAppStore((s) => s.closeTab);
  const reorderTabs = useAppStore((s) => s.reorderTabs);
  const mergeTabIntoSplit = useAppStore((s) => s.mergeTabIntoSplit);
  const splitTabWithSelf = useAppStore((s) => s.splitTabWithSelf);
  const startPendingSplitFromTab = useAppStore((s) => s.startPendingSplitFromTab);
  const swapPanes = useAppStore((s) => s.swapPanes);
  const rearrangeTwoPaneSplit = useAppStore((s) => s.rearrangeTwoPaneSplit);
  const detachPaneToTab = useAppStore((s) => s.detachPaneToTab);
  const toggleBroadcast = useAppStore((s) => s.toggleBroadcast);
  const setNewConnectionModalOpen = useAppStore((s) => s.setNewConnectionModalOpen);
  const setSshConfigImportOpen = useAppStore((s) => s.setSshConfigImportOpen);

  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [dragPointer, setDragPointer] = useState<{ x: number; y: number } | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    tabId: string;
    position: "before" | "after";
  } | null>(null);
  const [splitPreview, setSplitPreview] = useState<SplitDropPreview | null>(null);
  const [paneDrag, setPaneDrag] = useState<PaneDragState | null>(null);

  const tabBarRef = useRef<HTMLDivElement>(null);
  const tabElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const paneElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const workspaceBodyRef = useRef<HTMLDivElement>(null);
  const suppressNextClickRef = useRef(false);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const draggingTab = draggingTabId ? tabs.find((t) => t.id === draggingTabId) ?? null : null;

  const handlePaneHeaderPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    tabId: string,
    pane: TerminalPaneModel
  ) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let startedDrag = false;
    let latestState: PaneDragState | null = null;

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!startedDrag) {
        if (Math.hypot(dx, dy) < 6) return;
        startedDrag = true;
        document.body.style.cursor = "grabbing";
      }

      const currentTabs = useAppStore.getState().tabs;
      const currentTab = currentTabs.find((t) => t.id === tabId);
      const tabBarRect = tabBarRef.current?.getBoundingClientRect();

      let detachToTabIndex: number | null = null;
      let swapTargetPaneId: string | null = null;
      let rearrangePlacement: "left" | "right" | "top" | "bottom" | null = null;

      // 1) Check if pointer is over the top tab bar -> detach back into a standalone tab
      if (
        tabBarRect &&
        moveEvent.clientY >= tabBarRect.top - 12 &&
        moveEvent.clientY <= tabBarRect.bottom + 14 &&
        moveEvent.clientX >= tabBarRect.left - 12 &&
        moveEvent.clientX <= tabBarRect.right + 12
      ) {
        detachToTabIndex = currentTabs.length;
        for (let i = 0; i < currentTabs.length; i++) {
          const el = tabElementsRef.current.get(currentTabs[i]!.id);
          if (!el) continue;
          const rect = el.getBoundingClientRect();
          if (moveEvent.clientX < rect.left + rect.width / 2) {
            detachToTabIndex = i;
            break;
          }
        }
      } else if (currentTab) {
        // 2) For a 2-pane split, dragging toward left/right (when horizontal) or top/bottom (when vertical) converts orientation!
        const bodyRect = workspaceBodyRef.current?.getBoundingClientRect();
        if (
          currentTab.panes.length === 2 &&
          bodyRect &&
          moveEvent.clientX >= bodyRect.left &&
          moveEvent.clientX <= bodyRect.right &&
          moveEvent.clientY >= bodyRect.top &&
          moveEvent.clientY <= bodyRect.bottom
        ) {
          const relX = (moveEvent.clientX - bodyRect.left) / Math.max(1, bodyRect.width);
          const relY = (moveEvent.clientY - bodyRect.top) / Math.max(1, bodyRect.height);

          if (currentTab.splitDirection === "horizontal") {
            if (relX < 0.28) {
              rearrangePlacement = "left";
            } else if (relX > 0.72) {
              rearrangePlacement = "right";
            }
          } else {
            if (relY < 0.28) {
              rearrangePlacement = "top";
            } else if (relY > 0.72) {
              rearrangePlacement = "bottom";
            }
          }
        }

        // 3) Otherwise check if pointer is over another sibling split pane -> swap positions
        if (!rearrangePlacement) {
          for (const sibling of currentTab.panes) {
            if (sibling.id === pane.id) continue;
            const el = paneElementsRef.current.get(sibling.id);
            if (!el) continue;
            const rect = el.getBoundingClientRect();
            if (
              moveEvent.clientX >= rect.left &&
              moveEvent.clientX <= rect.right &&
              moveEvent.clientY >= rect.top &&
              moveEvent.clientY <= rect.bottom
            ) {
              swapTargetPaneId = sibling.id;
              break;
            }
          }
        }
      }

      const next: PaneDragState = {
        tabId,
        paneId: pane.id,
        title: pane.title,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
        swapTargetPaneId,
        rearrangePlacement,
        detachToTabIndex,
      };
      latestState = next;
      setPaneDrag(next);
    };

    const onPointerUp = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      document.body.style.cursor = "";

      if (startedDrag && latestState) {
        if (latestState.detachToTabIndex !== null) {
          detachPaneToTab(latestState.tabId, latestState.paneId, latestState.detachToTabIndex);
        } else if (latestState.rearrangePlacement) {
          rearrangeTwoPaneSplit(
            latestState.tabId,
            latestState.paneId,
            latestState.rearrangePlacement
          );
        } else if (latestState.swapTargetPaneId) {
          swapPanes(latestState.tabId, latestState.paneId, latestState.swapTargetPaneId);
        }
      }
      setPaneDrag(null);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
  };

  const handleTabPointerDown = (e: React.PointerEvent<HTMLDivElement>, tabId: string) => {
    if (e.button !== 0) return;
    const targetEl = e.target as HTMLElement;
    if (targetEl.closest("button")) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let startedDrag = false;
    let latestTabTarget: { tabId: string; position: "before" | "after" } | null = null;
    let latestSplitTarget: SplitDropPreview | null = null;

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!startedDrag) {
        if (Math.hypot(dx, dy) < 6) return;
        startedDrag = true;
        suppressNextClickRef.current = true;
        setDraggingTabId(tabId);
        document.body.style.cursor = "grabbing";
      }

      setDragOffsetX(dx);
      setDragPointer({ x: moveEvent.clientX, y: moveEvent.clientY });

      const state = useAppStore.getState();
      const currentTabs = state.tabs;
      const bodyRect = workspaceBodyRef.current?.getBoundingClientRect();

      // Check if pointer has entered the workspace area below the tab bar for drag-to-split
      if (
        bodyRect &&
        moveEvent.clientY >= bodyRect.top + 8 &&
        moveEvent.clientY <= bodyRect.bottom &&
        moveEvent.clientX >= bodyRect.left &&
        moveEvent.clientX <= bodyRect.right
      ) {
        const sourceTab = currentTabs.find((t) => t.id === tabId);
        const currentActive = state.activeTabId
          ? currentTabs.find((t) => t.id === state.activeTabId) ?? null
          : null;

        if (sourceTab && sourceTab.kind !== "database") {
          const relX = (moveEvent.clientX - bodyRect.left) / Math.max(1, bodyRect.width);
          const relY = (moveEvent.clientY - bodyRect.top) / Math.max(1, bodyRect.height);

          let placement: "right" | "bottom" | "left";
          if (relY >= 0.62 && 1 - relY <= 1 - relX + 0.08) {
            placement = "bottom";
          } else if (relX < 0.28) {
            placement = "left";
          } else if (relX >= 0.5) {
            placement = "right";
          } else if (relY >= 0.5) {
            placement = "bottom";
          } else {
            placement = "right";
          }

          // Direct split/merge when:
          // (a) only 1 SSH tab exists -> directly split with itself (no terminal picker popup),
          // (b) exactly 2 SSH tabs exist -> directly merge them (unambiguous), OR
          // (c) dragging an inactive SSH tab onto an ALREADY multi-pane screen.
          const sshTabs = currentTabs.filter((t) => t.kind !== "database" && t.panes.length > 0);
          const otherTabWhenTwo =
            sshTabs.length === 2 ? sshTabs.find((t) => t.id !== sourceTab.id) ?? null : null;
          const directTarget =
            otherTabWhenTwo ??
            (currentActive &&
            currentActive.kind !== "database" &&
            currentActive.id !== sourceTab.id &&
            currentActive.panes.length >= 2
              ? currentActive
              : null);

          const preview: SplitDropPreview =
            sshTabs.length === 1
              ? {
                  mode: "self",
                  targetTabId: sourceTab.id,
                  preferredTabId: null,
                  placement,
                  exceedsLimit: sourceTab.panes.length >= 4,
                }
              : directTarget
                ? {
                    mode: "merge",
                    targetTabId: directTarget.id,
                    preferredTabId: null,
                    placement,
                    exceedsLimit: sourceTab.panes.length + directTarget.panes.length > 4,
                  }
                : {
                    mode: "pick",
                    targetTabId: sourceTab.id,
                    preferredTabId:
                      currentActive &&
                      currentActive.kind !== "database" &&
                      currentActive.id !== sourceTab.id
                        ? currentActive.id
                        : sshTabs.find((t) => t.id !== sourceTab.id)?.id ?? null,
                    placement,
                    exceedsLimit: sourceTab.panes.length >= 4,
                  };
          latestSplitTarget = preview;
          latestTabTarget = null;
          setSplitPreview(preview);
          setDropTarget(null);
          return;
        }
      }

      // Otherwise handle horizontal tab-bar reordering
      latestSplitTarget = null;
      setSplitPreview(null);

      let found: { tabId: string; position: "before" | "after" } | null = null;
      for (const candidate of currentTabs) {
        if (candidate.id === tabId) continue;
        const el = tabElementsRef.current.get(candidate.id);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (moveEvent.clientX >= rect.left && moveEvent.clientX <= rect.right) {
          const pos = moveEvent.clientX < rect.left + rect.width / 2 ? "before" : "after";
          found = { tabId: candidate.id, position: pos };
          break;
        }
      }

      if (!found && currentTabs.length > 1) {
        const others = currentTabs.filter((t) => t.id !== tabId);
        const firstEl = others[0] ? tabElementsRef.current.get(others[0].id) : null;
        const lastEl = others[others.length - 1]
          ? tabElementsRef.current.get(others[others.length - 1]!.id)
          : null;
        if (firstEl && moveEvent.clientX < firstEl.getBoundingClientRect().left) {
          found = { tabId: others[0]!.id, position: "before" };
        } else if (lastEl && moveEvent.clientX > lastEl.getBoundingClientRect().right) {
          found = { tabId: others[others.length - 1]!.id, position: "after" };
        }
      }

      latestTabTarget = found;
      setDropTarget(found);
    };

    const onPointerUp = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      document.body.style.cursor = "";

      if (startedDrag) {
        if (latestSplitTarget && !latestSplitTarget.exceedsLimit) {
          if (latestSplitTarget.mode === "self") {
            void splitTabWithSelf(tabId, latestSplitTarget.placement);
          } else if (latestSplitTarget.mode === "merge") {
            mergeTabIntoSplit(tabId, latestSplitTarget.targetTabId, latestSplitTarget.placement);
          } else {
            startPendingSplitFromTab(
              tabId,
              latestSplitTarget.placement,
              latestSplitTarget.preferredTabId
            );
          }
        } else if (latestTabTarget && latestTabTarget.tabId !== tabId) {
          reorderTabs(tabId, latestTabTarget.tabId, latestTabTarget.position);
        }
        setDraggingTabId(null);
        setDragOffsetX(0);
        setDragPointer(null);
        setDropTarget(null);
        setSplitPreview(null);
        setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 0);
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
  };

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-app">
      {/* Tab bar */}
      <div
        ref={tabBarRef}
        className={`flex h-9 shrink-0 items-center overflow-x-auto border-b px-1 transition-colors ${
          paneDrag && paneDrag.detachToTabIndex !== null
            ? "border-accent bg-accent/15"
            : "border-border bg-sidebar"
        }`}
      >
        {tabs.map((tab, tabIdx) => {
          const isCurrent = tab.id === activeTabId;
          const isDbTab = tab.kind === "database" && Boolean(tab.dbTab);
          const leadPane = !isDbTab
            ? tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]
            : undefined;
          const hasError =
            leadPane?.state === "disconnected" && Boolean(leadPane.statusMessage);
          const dbMeta = isDbTab && tab.dbTab ? getDbEngineMeta(tab.dbTab.engine) : null;
          const isDragging = draggingTabId === tab.id;
          const isDropBefore =
            (dropTarget?.tabId === tab.id && dropTarget.position === "before" && !isDragging) ||
            (paneDrag !== null && paneDrag.detachToTabIndex === tabIdx);
          const isDropAfter =
            (dropTarget?.tabId === tab.id && dropTarget.position === "after" && !isDragging) ||
            (paneDrag !== null &&
              paneDrag.detachToTabIndex === tabs.length &&
              tabIdx === tabs.length - 1);
          return (
            <div
              key={tab.id}
              ref={(el) => {
                if (el) {
                  tabElementsRef.current.set(tab.id, el);
                } else {
                  tabElementsRef.current.delete(tab.id);
                }
              }}
              onPointerDown={(e) => handleTabPointerDown(e, tab.id)}
              onClick={() => {
                if (suppressNextClickRef.current) return;
                setActiveTab(tab.id);
              }}
              style={
                isDragging && !splitPreview
                  ? {
                      transform: `translateX(${dragOffsetX}px)`,
                      zIndex: 30,
                      transition: "none",
                    }
                  : undefined
              }
              className={`group relative flex h-full max-w-[210px] shrink-0 select-none items-center gap-2 border-r border-border px-3 text-xs ${
                tab.closing ? "anim-pane-exit" : "anim-tab-enter"
              } ${
                isDragging
                  ? "cursor-grabbing opacity-90 shadow-lg ring-1 ring-accent"
                  : "cursor-pointer"
              } ${
                isCurrent
                  ? "bg-app text-text-primary"
                  : "bg-sidebar text-text-secondary hover:bg-hover/60 hover:text-text-primary"
              }`}
            >
              {isDropBefore && (
                <span className="pointer-events-none absolute bottom-1 left-0 top-1 z-20 w-[2px] rounded-full bg-accent" />
              )}
              {isDropAfter && (
                <span className="pointer-events-none absolute bottom-1 right-0 top-1 z-20 w-[2px] rounded-full bg-accent" />
              )}
              {isCurrent && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-accent" />
              )}
              {(() => {
                const tabEnv = getEnvMeta(isDbTab ? tab.dbTab?.environment : leadPane?.environment);
                return tabEnv && (tabEnv.id === "prod" || tabEnv.id === "staging") ? (
                  <span
                    className="pointer-events-none absolute left-0 right-0 top-0 h-[2px]"
                    style={{ backgroundColor: tabEnv.color }}
                  />
                ) : null;
              })()}
              {isDbTab && dbMeta ? (
                <Database className="h-3.5 w-3.5 shrink-0" style={{ color: dbMeta.badgeColor }} />
              ) : leadPane ? (
                <ConnectionDot state={leadPane.state} hasError={hasError} />
              ) : null}
              <span className="truncate font-medium">{tab.title}</span>
              {tab.panes.length > 1 && (
                <span className="rounded-sm bg-hover px-1 text-[10px] text-text-muted">
                  {tab.panes.length}
                </span>
              )}
              {tab.broadcastEnabled && (
                <Radio className="h-3 w-3 shrink-0 text-warning" />
              )}
              <button
                type="button"
                title={t("workspace.closeTab")}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(tab.id);
                }}
                className="ml-auto rounded-sm p-0.5 text-text-muted opacity-70 hover:bg-hover hover:text-text-primary hover:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}

        <button
          type="button"
          title={t("workspace.newConnectionTab")}
          onClick={() => setNewConnectionModalOpen(true)}
          className="ml-1 rounded-sm p-1.5 text-text-muted hover:bg-hover hover:text-text-primary"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Broadcast Orange Banner when active tab has broadcast enabled */}
      {activeTab && activeTab.broadcastEnabled && (
        <div
          className="anim-popover-enter flex h-7 shrink-0 items-center justify-between px-3 text-xs font-medium text-[#1a1b26]"
          style={{ backgroundColor: "var(--warning)" }}
        >
          <div className="flex items-center gap-2">
            <Radio className="h-3.5 w-3.5" />
            <span>
              {t("workspace.broadcastBanner", {
                count: activeTab.broadcastPaneIds.length,
                total: activeTab.panes.length,
              })}
            </span>
          </div>
          <button
            type="button"
            onClick={() => toggleBroadcast(activeTab.id)}
            className="rounded-sm bg-black/15 px-2 py-0.5 text-[11px] font-semibold hover:bg-black/25"
          >
            {t("workspace.turnOffBroadcast")}
          </button>
        </div>
      )}

      {/* Workspace Body: keep mounted tabs hidden via CSS to preserve xterm buffers */}
      <div ref={workspaceBodyRef} className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.length === 0 ? (
          <div className="anim-pane-enter flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
            <NebulaLogo className="h-16 w-16 drop-shadow-lg" />
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-text-primary">Nebula SSH</h2>
              <p className="max-w-md text-xs text-text-secondary">
                {t("workspace.welcomeSubtitle")}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setNewConnectionModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("topbar.newConnection")}
              </button>
              <button
                type="button"
                onClick={() => setSshConfigImportOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-hover"
              >
                <Server className="h-3.5 w-3.5 text-accent" />
                {t("workspace.importSshConfig")}
              </button>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-1.5 text-[11px] text-text-muted">
              <span>{t("workspace.shortcutNew")}</span>
              <span>{t("workspace.shortcutPalette")}</span>
              <span>{t("workspace.shortcutSplit")}</span>
              <span>{t("workspace.shortcutSidebar")}</span>
            </div>
          </div>
        ) : (
          tabs.map((tab) =>
            tab.kind === "database" && tab.dbTab ? (
              <div
                key={tab.id}
                className={tab.id === activeTabId ? "h-full w-full" : "hidden"}
              >
                <Suspense
                  fallback={
                    <div className="flex h-full items-center justify-center text-xs text-text-muted">
                      {t("common.loading")}
                    </div>
                  }
                >
                  <DatabaseWorkbench tabId={tab.id} dbTab={tab.dbTab} />
                </Suspense>
              </div>
            ) : (
              <ResizableTabPanes
                key={tab.id}
                tab={tab}
                visible={tab.id === activeTabId}
                paneElementsRef={paneElementsRef}
                paneDrag={paneDrag}
                onPaneHeaderPointerDown={handlePaneHeaderPointerDown}
              />
            )
          )
        )}

        {/* Drag-to-Split Visual Drop Zone Overlay */}
        {splitPreview && draggingTab && (
          <div className="pointer-events-none absolute inset-0 z-30">
            <div
              className={`anim-popover-enter absolute flex items-center justify-center rounded-md border-2 border-dashed backdrop-blur-[2px] transition-all duration-150 ${
                splitPreview.exceedsLimit
                  ? "border-error bg-error/15 text-error"
                  : "border-accent bg-accent/15 text-text-primary"
              } ${
                splitPreview.placement === "right"
                  ? "bottom-2 right-2 top-2 left-1/2"
                  : splitPreview.placement === "left"
                    ? "bottom-2 left-2 top-2 right-1/2"
                    : "bottom-2 left-2 right-2 top-1/2"
              }`}
            >
              <div className="flex items-center gap-2 rounded-md border border-border bg-panel/95 px-3.5 py-2 text-xs font-medium shadow-xl">
                {splitPreview.placement === "bottom" ? (
                  <Rows2 className="h-4 w-4 text-accent" />
                ) : (
                  <Columns2 className="h-4 w-4 text-accent" />
                )}
                <span>
                  {splitPreview.exceedsLimit
                    ? t("toast.maxSplitsScreen")
                    : splitPreview.placement === "right"
                      ? t("workspace.dropSplitRight")
                      : splitPreview.placement === "left"
                        ? t("workspace.dropSplitLeft")
                        : t("workspace.dropSplitBottom")}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Drag-to-Rearrange 2-Pane Orientation Overlay (Horizontal <-> Vertical) */}
        {paneDrag && paneDrag.rearrangePlacement && (
          <div className="pointer-events-none absolute inset-0 z-30">
            <div
              className={`anim-popover-enter absolute flex items-center justify-center rounded-md border-2 border-dashed border-accent bg-accent/15 text-text-primary backdrop-blur-[2px] transition-all duration-150 ${
                paneDrag.rearrangePlacement === "left"
                  ? "bottom-2 left-2 right-1/2 top-2"
                  : paneDrag.rearrangePlacement === "right"
                    ? "bottom-2 left-1/2 right-2 top-2"
                    : paneDrag.rearrangePlacement === "top"
                      ? "bottom-1/2 left-2 right-2 top-2"
                      : "bottom-2 left-2 right-2 top-1/2"
              }`}
            >
              <div className="flex items-center gap-2 rounded-md border border-border bg-panel/95 px-3.5 py-2 text-xs font-medium shadow-xl">
                {paneDrag.rearrangePlacement === "left" ||
                paneDrag.rearrangePlacement === "right" ? (
                  <Columns2 className="h-4 w-4 text-accent" />
                ) : (
                  <Rows2 className="h-4 w-4 text-accent" />
                )}
                <span>
                  {paneDrag.rearrangePlacement === "left"
                    ? t("workspace.dropMoveToLeft")
                    : paneDrag.rearrangePlacement === "right"
                      ? t("workspace.dropMoveToRight")
                      : paneDrag.rearrangePlacement === "top"
                        ? t("workspace.dropMoveToTop")
                        : t("workspace.dropMoveToBottom")}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Floating Tab Drag Ghost Pill when dragging down into workspace */}
      {splitPreview && draggingTab && dragPointer && (
        <div
          style={{ left: dragPointer.x + 12, top: dragPointer.y + 12 }}
          className="pointer-events-none fixed z-[80] flex items-center gap-1.5 rounded-md border border-accent bg-panel/95 px-2.5 py-1 text-xs font-medium text-text-primary shadow-2xl"
        >
          {splitPreview.placement === "bottom" ? (
            <Rows2 className="h-3.5 w-3.5 text-accent" />
          ) : (
            <Columns2 className="h-3.5 w-3.5 text-accent" />
          )}
          <span>{draggingTab.title}</span>
        </div>
      )}
      {/* Floating Pane Drag Ghost Pill when dragging a split pane header */}
      {paneDrag && (
        <div
          style={{ left: paneDrag.x + 12, top: paneDrag.y + 12 }}
          className="pointer-events-none fixed z-[80] flex items-center gap-1.5 rounded-md border border-accent bg-panel/95 px-2.5 py-1 text-xs font-medium text-text-primary shadow-2xl"
        >
          {paneDrag.detachToTabIndex !== null ? (
            <>
              <ArrowUpRight className="h-3.5 w-3.5 text-accent" />
              <span>{t("workspace.dropDetachToTab")}: {paneDrag.title}</span>
            </>
          ) : paneDrag.rearrangePlacement ? (
            <>
              {paneDrag.rearrangePlacement === "left" ||
              paneDrag.rearrangePlacement === "right" ? (
                <Columns2 className="h-3.5 w-3.5 text-accent" />
              ) : (
                <Rows2 className="h-3.5 w-3.5 text-accent" />
              )}
              <span>
                {paneDrag.rearrangePlacement === "left"
                  ? t("workspace.dragToLeft")
                  : paneDrag.rearrangePlacement === "right"
                    ? t("workspace.dragToRight")
                    : paneDrag.rearrangePlacement === "top"
                      ? t("workspace.dragToTop")
                      : t("workspace.dragToBottom")}
              </span>
            </>
          ) : paneDrag.swapTargetPaneId ? (
            <>
              <ArrowLeftRight className="h-3.5 w-3.5 text-accent" />
              <span>{t("workspace.dropSwapPane")}: {paneDrag.title}</span>
            </>
          ) : (
            <>
              <Columns2 className="h-3.5 w-3.5 text-accent" />
              <span>{t("workspace.dragSwap")} / {t("workspace.dragDetach")}</span>
            </>
          )}
        </div>
      )}
    </main>
  );
};

const ResizableTabPanes: React.FC<{
  tab: WorkspaceTab;
  visible: boolean;
  paneElementsRef: React.MutableRefObject<Map<string, HTMLDivElement>>;
  paneDrag: PaneDragState | null;
  onPaneHeaderPointerDown: (
    e: React.PointerEvent<HTMLDivElement>,
    tabId: string,
    pane: TerminalPaneModel
  ) => void;
}> = ({ tab, visible, paneElementsRef, paneDrag, onPaneHeaderPointerDown }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const setTabSplitRatios = useAppStore((s) => s.setTabSplitRatios);
  const [draggingAxis, setDraggingAxis] = useState<"col" | "row" | null>(null);

  const startResize = (axis: "col" | "row") => (e: React.MouseEvent) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    setDraggingAxis(axis);
    document.body.style.cursor = axis === "col" ? "col-resize" : "row-resize";

    const onMouseMove = (ev: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      if (axis === "col" && rect.width > 0) {
        const pct = ((ev.clientX - rect.left) / rect.width) * 100;
        setTabSplitRatios(tab.id, { colRatio: pct });
      } else if (axis === "row" && rect.height > 0) {
        const pct = ((ev.clientY - rect.top) / rect.height) * 100;
        setTabSplitRatios(tab.id, { rowRatio: pct });
      }
    };

    const onMouseUp = () => {
      setDraggingAxis(null);
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const renderPane = (pane: TerminalPaneModel) => (
    <div
      key={pane.id}
      ref={(el) => {
        if (el) {
          paneElementsRef.current.set(pane.id, el);
        } else {
          paneElementsRef.current.delete(pane.id);
        }
      }}
      className={`h-full min-h-0 w-full min-w-0 overflow-hidden bg-terminal ${
        pane.closing ? "anim-pane-exit" : "anim-pane-enter"
      }`}
    >
      <TerminalPane
        tabId={tab.id}
        pane={pane}
        isActive={visible && tab.activePaneId === pane.id}
        isBroadcastParticipant={tab.broadcastEnabled && tab.broadcastPaneIds.includes(pane.id)}
        isTabVisible={visible}
        canClosePane={tab.panes.length > 1}
        isDraggingSelf={paneDrag?.tabId === tab.id && paneDrag.paneId === pane.id}
        isSwapTarget={paneDrag?.tabId === tab.id && paneDrag.swapTargetPaneId === pane.id}
        onHeaderPointerDown={(e, p) => onPaneHeaderPointerDown(e, tab.id, p)}
      />
    </div>
  );

  const count = tab.panes.length;
  const colPct = tab.colRatio ?? 50;
  const rowPct = tab.rowRatio ?? 50;
  const pending = tab.pendingSplit ?? null;

  const renderExistingPanes = () => {
    if (count === 1) return renderPane(tab.panes[0]!);
    if (count === 2 && tab.splitDirection === "vertical") {
      return (
        <div className="flex h-full w-full">
          <div style={{ width: `${colPct}%` }} className="h-full min-w-0">
            {renderPane(tab.panes[0]!)}
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            title="拖拽调整分屏宽度"
            onMouseDown={startResize("col")}
            className={`w-[3px] shrink-0 cursor-col-resize transition-colors ${
              draggingAxis === "col" ? "bg-accent" : "bg-border hover:bg-accent/70"
            }`}
          />
          <div className="h-full min-w-0 flex-1">{renderPane(tab.panes[1]!)}</div>
        </div>
      );
    }
    if (count === 2 && tab.splitDirection === "horizontal") {
      return (
        <div className="flex h-full w-full flex-col">
          <div style={{ height: `${rowPct}%` }} className="min-h-0 w-full">
            {renderPane(tab.panes[0]!)}
          </div>
          <div
            role="separator"
            aria-orientation="horizontal"
            title="拖拽调整分屏高度"
            onMouseDown={startResize("row")}
            className={`h-[3px] shrink-0 cursor-row-resize transition-colors ${
              draggingAxis === "row" ? "bg-accent" : "bg-border hover:bg-accent/70"
            }`}
          />
          <div className="min-h-0 w-full flex-1">{renderPane(tab.panes[1]!)}</div>
        </div>
      );
    }
    return (
      <div className="flex h-full w-full flex-col">
        {/* Top row (2 panes) */}
        <div style={{ height: `${rowPct}%` }} className="flex min-h-0 w-full">
          <div style={{ width: `${colPct}%` }} className="h-full min-w-0">
            {renderPane(tab.panes[0]!)}
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            title="拖拽调整分屏宽度"
            onMouseDown={startResize("col")}
            className={`w-[3px] shrink-0 cursor-col-resize transition-colors ${
              draggingAxis === "col" ? "bg-accent" : "bg-border hover:bg-accent/70"
            }`}
          />
          <div className="h-full min-w-0 flex-1">{renderPane(tab.panes[1]!)}</div>
        </div>

        {/* Horizontal splitter */}
        <div
          role="separator"
          aria-orientation="horizontal"
          title="拖拽调整上下分屏高度"
          onMouseDown={startResize("row")}
          className={`h-[3px] shrink-0 cursor-row-resize transition-colors ${
            draggingAxis === "row" ? "bg-accent" : "bg-border hover:bg-accent/70"
          }`}
        />

        {/* Bottom row (1 or 2 panes) */}
        <div className="flex min-h-0 w-full flex-1">
          {count === 3 ? (
            renderPane(tab.panes[2]!)
          ) : (
            <>
              <div style={{ width: `${colPct}%` }} className="h-full min-w-0">
                {renderPane(tab.panes[2]!)}
              </div>
              <div
                role="separator"
                aria-orientation="vertical"
                title="拖拽调整分屏宽度"
                onMouseDown={startResize("col")}
                className={`w-[3px] shrink-0 cursor-col-resize transition-colors ${
                  draggingAxis === "col" ? "bg-accent" : "bg-border hover:bg-accent/70"
                }`}
              />
              <div className="h-full min-w-0 flex-1">{renderPane(tab.panes[3]!)}</div>
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      ref={containerRef}
      className={`absolute inset-0 flex overflow-hidden bg-border ${
        visible ? "visible z-10" : "invisible pointer-events-none z-0"
      }`}
    >
      {pending ? (
        pending.direction === "vertical" ? (
          <div className="flex h-full w-full">
            <div style={{ width: `${colPct}%` }} className="h-full min-w-0">
              {pending.side === "left" ? <SplitPickerPane tab={tab} /> : renderExistingPanes()}
            </div>
            <div
              role="separator"
              aria-orientation="vertical"
              title="拖拽调整分屏宽度"
              onMouseDown={startResize("col")}
              className={`w-[3px] shrink-0 cursor-col-resize transition-colors ${
                draggingAxis === "col" ? "bg-accent" : "bg-border hover:bg-accent/70"
              }`}
            />
            <div className="h-full min-w-0 flex-1">
              {pending.side === "right" ? <SplitPickerPane tab={tab} /> : renderExistingPanes()}
            </div>
          </div>
        ) : (
          <div className="flex h-full w-full flex-col">
            <div style={{ height: `${rowPct}%` }} className="min-h-0 w-full">
              {pending.side === "top" ? <SplitPickerPane tab={tab} /> : renderExistingPanes()}
            </div>
            <div
              role="separator"
              aria-orientation="horizontal"
              title="拖拽调整分屏高度"
              onMouseDown={startResize("row")}
              className={`h-[3px] shrink-0 cursor-row-resize transition-colors ${
                draggingAxis === "row" ? "bg-accent" : "bg-border hover:bg-accent/70"
              }`}
            />
            <div className="min-h-0 w-full flex-1">
              {pending.side === "bottom" ? <SplitPickerPane tab={tab} /> : renderExistingPanes()}
            </div>
          </div>
        )
      ) : (
        renderExistingPanes()
      )}
    </div>
  );
};
