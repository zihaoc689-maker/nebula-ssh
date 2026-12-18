import type { SplitDirection, WorkspaceTab } from "../types";

export const WORKSPACE_SNAPSHOT_KEY = "nebula-ssh:workspace-snapshot-v1";
export const MAX_WORKSPACE_SNAPSHOT_TABS = 12;

export interface WorkspacePaneSnapshot {
  kind: "ssh" | "local";
  sessionId?: string;
  shellId?: string | null;
}

export interface WorkspaceTabSnapshot {
  kind: "ssh" | "database" | "local";
  sessionId?: string;
  dbId?: string;
  draftSlot?: number;
  shellId?: string | null;
  panes?: WorkspacePaneSnapshot[];
  splitDirection?: SplitDirection;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function buildWorkspaceSnapshot(tabs: WorkspaceTab[]): WorkspaceTabSnapshot[] {
  const items: WorkspaceTabSnapshot[] = [];
  for (const t of tabs) {
    if (t.kind === "database" && t.dbTab && !t.dbTab.dbId.startsWith("quick-")) {
      const slot =
        typeof t.dbTab.draftSlot === "number" &&
        Number.isInteger(t.dbTab.draftSlot) &&
        t.dbTab.draftSlot >= 1
          ? t.dbTab.draftSlot
          : 1;
      items.push({ kind: "database", dbId: t.dbTab.dbId, draftSlot: slot });
    } else if (t.panes.length > 0) {
      // Collect every recoverable pane (saved SSH session or local shell), skipping unsaved quick SSH panes
      const recoverable: WorkspacePaneSnapshot[] = [];
      for (const pane of t.panes) {
        if (pane.isLocal) {
          recoverable.push({ kind: "local", shellId: pane.localShellId ?? null });
        } else if (pane.sessionId) {
          recoverable.push({ kind: "ssh", sessionId: pane.sessionId });
        }
      }
      if (recoverable.length > 0) {
        const first = recoverable[0]!;
        const entry: WorkspaceTabSnapshot =
          first.kind === "local"
            ? { kind: "local", shellId: first.shellId ?? null }
            : { kind: "ssh", sessionId: first.sessionId };
        if (recoverable.length > 1) {
          entry.panes = recoverable;
          entry.splitDirection = t.splitDirection;
        }
        items.push(entry);
      }
    }
    if (items.length >= MAX_WORKSPACE_SNAPSHOT_TABS) break;
  }
  return items;
}

export function loadWorkspaceSnapshot(storage?: StorageLike | null): WorkspaceTabSnapshot[] {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!store) return [];
  try {
    const raw = store.getItem(WORKSPACE_SNAPSHOT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as WorkspaceTabSnapshot[])
      .slice(0, MAX_WORKSPACE_SNAPSHOT_TABS)
      .map((item) => {
        if (item.kind !== "database") return item;
        const normalizedSlot =
          typeof item.draftSlot === "number" &&
          Number.isInteger(item.draftSlot) &&
          item.draftSlot >= 1
            ? item.draftSlot
            : undefined;
        return normalizedSlot !== undefined
          ? { ...item, draftSlot: normalizedSlot }
          : { kind: "database" as const, dbId: item.dbId };
      });
  } catch {
    return [];
  }
}

export function saveWorkspaceSnapshot(
  tabs: WorkspaceTab[],
  hydrated: boolean,
  storage?: StorageLike | null
): boolean {
  // Never overwrite the persisted snapshot before startup bootstrap finishes hydrating tabs.
  if (!hydrated) return false;
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  if (!store) return false;
  try {
    const items = buildWorkspaceSnapshot(tabs);
    store.setItem(WORKSPACE_SNAPSHOT_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

export type PlannedWorkspaceRestoreItem =
  | { kind: "database"; dbId: string; draftSlot?: number }
  | { kind: "terminal"; splitDirection: SplitDirection; panes: WorkspacePaneSnapshot[] };

/**
 * Group workspace snapshot entries strictly by original tab (capped at MAX_WORKSPACE_SNAPSHOT_TABS)
 * so restoring a 12-tab workspace with split panes never explodes into 13+ tabs and never drops
 * trailing tabs on subsequent saves (#12).
 */
export function planWorkspaceRestoreTabs(
  snapshot: WorkspaceTabSnapshot[],
  availableSessionIds: ReadonlySet<string>,
  availableDbIds: ReadonlySet<string>
): PlannedWorkspaceRestoreItem[] {
  const planned: PlannedWorkspaceRestoreItem[] = [];
  for (const item of snapshot.slice(0, MAX_WORKSPACE_SNAPSHOT_TABS)) {
    if (item.kind === "database" && item.dbId) {
      if (availableDbIds.has(item.dbId)) {
        planned.push({ kind: "database", dbId: item.dbId, draftSlot: item.draftSlot });
      }
      continue;
    }
    const rawPanes: WorkspacePaneSnapshot[] =
      item.panes && item.panes.length > 0
        ? item.panes
        : item.kind === "local"
          ? [{ kind: "local", shellId: item.shellId ?? null }]
          : item.sessionId
            ? [{ kind: "ssh", sessionId: item.sessionId }]
            : [];
    const validPanes = rawPanes.filter(
      (p) => p.kind === "local" || (p.kind === "ssh" && Boolean(p.sessionId && availableSessionIds.has(p.sessionId)))
    );
    if (validPanes.length > 0) {
      planned.push({
        kind: "terminal",
        splitDirection: item.splitDirection ?? "vertical",
        panes: validPanes.slice(0, 4),
      });
    }
    if (planned.length >= MAX_WORKSPACE_SNAPSHOT_TABS) break;
  }
  return planned;
}
