import type { TerminalPaneModel, WorkspaceTab } from "../types";

/**
 * Locate a live (non-closing) pane across ALL non-closing workspace tabs by `(paneId, connectionId)`.
 * Works even if the pane was detached into a new tab or merged into another split tab while
 * its local PTY / SSH session was still starting up.
 */
export function findLivePaneLocation(
  tabs: WorkspaceTab[],
  paneId: string,
  connectionId: string
): { tabId: string; pane: TerminalPaneModel } | null {
  for (const tab of tabs) {
    if (tab.closing) continue;
    for (const pane of tab.panes) {
      if (!pane.closing && pane.id === paneId && pane.connectionId === connectionId) {
        return { tabId: tab.id, pane };
      }
    }
  }
  return null;
}

export function isLivePanePresent(
  tabs: WorkspaceTab[],
  paneId: string,
  connectionId: string
): boolean {
  return findLivePaneLocation(tabs, paneId, connectionId) !== null;
}

/**
 * Apply a metadata patch (such as resolved local shell name/id) to a live pane wherever it
 * currently resides across all tabs. If it now lives alone in a single-pane tab (e.g. after
 * detaching during startup), also synchronize the tab's title.
 */
export function updateLivePaneAcrossTabs(
  tabs: WorkspaceTab[],
  paneId: string,
  connectionId: string,
  patch: Partial<TerminalPaneModel>
): WorkspaceTab[] {
  return tabs.map((tab) => {
    if (tab.closing) return tab;
    const hasMatch = tab.panes.some(
      (p) => !p.closing && p.id === paneId && p.connectionId === connectionId
    );
    if (!hasMatch) return tab;
    const nextPanes = tab.panes.map((p) =>
      !p.closing && p.id === paneId && p.connectionId === connectionId
        ? { ...p, ...patch }
        : p
    );
    const nextTitle =
      nextPanes.length === 1 && typeof patch.title === "string" && patch.title
        ? patch.title
        : tab.title;
    return {
      ...tab,
      title: nextTitle,
      panes: nextPanes,
    };
  });
}

/**
 * Determine whether closing `paneId` leaves zero live (non-closing) panes in `tab`,
 * in which case the entire tab should be closed instead of leaving an empty tab (#10).
 */
export function shouldCloseWholeTabForPaneClose(
  tab: WorkspaceTab,
  paneId: string
): boolean {
  const remainingLive = tab.panes.filter((p) => !p.closing && p.id !== paneId);
  return remainingLive.length === 0;
}

/**
 * Safely remove `paneId` from `tabId`, removing the tab altogether (and updating `activeTabId`)
 * if concurrent pane closes emptied `panes` so we never read `nextPanes[nextPanes.length - 1]!.id`
 * on an empty array (#10).
 */
export function removePaneFromTabsSafely(
  tabs: WorkspaceTab[],
  activeTabId: string | null,
  tabId: string,
  paneId: string
): { tabs: WorkspaceTab[]; activeTabId: string | null } {
  let removedEmptyTab = false;
  const nextTabs: WorkspaceTab[] = [];
  for (const t of tabs) {
    if (t.id !== tabId) {
      nextTabs.push(t);
      continue;
    }
    const nextPanes = t.panes.filter((p) => p.id !== paneId);
    if (nextPanes.length === 0) {
      removedEmptyTab = true;
      continue;
    }
    const liveFallback =
      [...nextPanes].reverse().find((p) => !p.closing) ?? nextPanes[nextPanes.length - 1]!;
    nextTabs.push({
      ...t,
      panes: nextPanes,
      activePaneId: t.activePaneId === paneId ? liveFallback.id : t.activePaneId,
      broadcastPaneIds: t.broadcastPaneIds.filter((id) => id !== paneId),
    });
  }
  const nextActiveTabId =
    removedEmptyTab && activeTabId === tabId
      ? nextTabs[nextTabs.length - 1]?.id ?? null
      : activeTabId;
  return {
    tabs: nextTabs,
    activeTabId: nextActiveTabId,
  };
}
