import type { DbTabDirtyGuard } from "./dbTabGuards.ts";
import type { WorkspaceTab } from "../types";

export interface RemoteEditorDirtySnapshot {
  dirty: boolean;
  saving: boolean;
  fileName: string;
  remotePath: string;
}

export interface DirtyGridTabSummary {
  tabId: string;
  title: string;
  tableName: string;
  count: number;
  editedCount: number;
  insertedCount: number;
  deletedCount: number;
}

export interface ActiveTxTabSummary {
  tabId: string;
  title: string;
  runtimeId: string;
}

export interface AppExitBlockers {
  hasBlockers: boolean;
  remoteEditorSaving: boolean;
  dirtyGridTabs: DirtyGridTabSummary[];
  activeTxTabs: ActiveTxTabSummary[];
  dirtyRemoteEditor: RemoteEditorDirtySnapshot | null;
  summaryLines: string[];
}

type RemoteEditorProbe = () => RemoteEditorDirtySnapshot | null;
let remoteEditorProbe: RemoteEditorProbe | null = null;
const sqlDraftFlushers = new Set<() => void>();

export function registerRemoteEditorDirtyProbe(probe: RemoteEditorProbe): void {
  remoteEditorProbe = probe;
}

export function unregisterRemoteEditorDirtyProbe(probe?: RemoteEditorProbe): void {
  if (!probe || remoteEditorProbe === probe) {
    remoteEditorProbe = null;
  }
}

export function probeRemoteEditorDirtyState(): RemoteEditorDirtySnapshot | null {
  return remoteEditorProbe ? remoteEditorProbe() : null;
}

export function registerSqlDraftFlusher(flusher: () => void): void {
  sqlDraftFlushers.add(flusher);
}

export function unregisterSqlDraftFlusher(flusher: () => void): void {
  sqlDraftFlushers.delete(flusher);
}

export function flushAllRegisteredSqlDrafts(): void {
  for (const fn of sqlDraftFlushers) {
    try {
      fn();
    } catch {
      // ignore flush errors during exit
    }
  }
}

/**
 * Inspect all open database tabs, active manual transactions, and remote text editor
 * state to produce a unified exit-confirmation summary for both window close and tray quit (#5).
 */
export function collectAppExitBlockers(input: {
  tabs: WorkspaceTab[];
  getDbGuard: (tabId: string) => DbTabDirtyGuard | undefined;
  remoteEditorState?: RemoteEditorDirtySnapshot | null;
}): AppExitBlockers {
  const dirtyGridTabs: DirtyGridTabSummary[] = [];
  const activeTxTabs: ActiveTxTabSummary[] = [];
  const summaryLines: string[] = [];

  for (const tab of input.tabs) {
    if (tab.closing || tab.kind !== "database" || !tab.dbTab) continue;
    const guard = input.getDbGuard(tab.id);
    const pending = guard?.getPendingSummary();
    if (pending && pending.count > 0) {
      dirtyGridTabs.push({
        tabId: tab.id,
        title: tab.title,
        tableName: pending.tableName,
        count: pending.count,
        editedCount: pending.editedCount,
        insertedCount: pending.insertedCount,
        deletedCount: pending.deletedCount,
      });
      summaryLines.push(
        `• 数据库表格未保存：${tab.title} / ${pending.tableName || "当前表"}（修改 ${pending.editedCount} 格、新增 ${pending.insertedCount} 行、待删 ${pending.deletedCount} 行）`
      );
    }
    if (tab.dbTab.txActive) {
      activeTxTabs.push({
        tabId: tab.id,
        title: tab.title,
        runtimeId: tab.dbTab.runtimeId,
      });
      summaryLines.push(`• 存在未提交手动事务：${tab.title}`);
    }
  }

  const editor = input.remoteEditorState ?? null;
  const dirtyRemoteEditor = editor && (editor.dirty || editor.saving) ? editor : null;
  const remoteEditorSaving = Boolean(editor?.saving);
  if (dirtyRemoteEditor) {
    summaryLines.push(
      `• 远程编辑器未保存：${dirtyRemoteEditor.fileName} (${dirtyRemoteEditor.remotePath})${
        dirtyRemoteEditor.saving ? " [正在保存]" : ""
      }`
    );
  }

  return {
    hasBlockers:
      dirtyGridTabs.length > 0 || activeTxTabs.length > 0 || dirtyRemoteEditor !== null,
    remoteEditorSaving,
    dirtyGridTabs,
    activeTxTabs,
    dirtyRemoteEditor,
    summaryLines,
  };
}
