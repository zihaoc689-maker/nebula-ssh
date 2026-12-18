export interface DbPendingGridSummary {
  count: number;
  tableName: string;
  editedCount: number;
  insertedCount: number;
  deletedCount: number;
  statements: string[];
}

export interface DbTabDirtyGuard {
  getPendingSummary: () => DbPendingGridSummary;
  commitPending: () => Promise<boolean>;
  discardPending: () => void;
}

const dbTabDirtyGuards = new Map<string, DbTabDirtyGuard>();

export function registerDbTabDirtyGuard(tabId: string, guard: DbTabDirtyGuard): void {
  dbTabDirtyGuards.set(tabId, guard);
}

export function unregisterDbTabDirtyGuard(tabId: string, guard?: DbTabDirtyGuard): void {
  if (!guard || dbTabDirtyGuards.get(tabId) === guard) {
    dbTabDirtyGuards.delete(tabId);
  }
}

export function getDbTabDirtyGuard(tabId: string): DbTabDirtyGuard | undefined {
  return dbTabDirtyGuards.get(tabId);
}

export function clearAllDbTabDirtyGuards(): void {
  dbTabDirtyGuards.clear();
}

export type DbGuardDecision = "proceed" | "confirm_grid_edits" | "confirm_tx_rollback";

export function evaluateDbTabLifecycleGuard(opts: {
  hasPendingGridEdits: boolean;
  txActive: boolean;
  force?: boolean;
}): DbGuardDecision {
  if (opts.force) return "proceed";
  if (opts.hasPendingGridEdits) return "confirm_grid_edits";
  if (opts.txActive) return "confirm_tx_rollback";
  return "proceed";
}

export interface KeyedAsyncQueue {
  run<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

/**
 * Per-tab async serialization queue so concurrent `reconnectDbTab` and `closeTab` calls
 * on the same database tab execute sequentially, always re-reading the latest runtimeId
 * and live dirty-edit guard state after every await (#9).
 */
export function createKeyedAsyncQueue(): KeyedAsyncQueue {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      const next = prev.then(
        () => fn(),
        () => fn()
      );
      const marker = next.then(
        () => {
          if (tails.get(key) === marker) {
            tails.delete(key);
          }
        },
        () => {
          if (tails.get(key) === marker) {
            tails.delete(key);
          }
        }
      );
      tails.set(key, marker);
      return next;
    },
  };
}

// Remote Editor close request bridge so global Ctrl+W routes to RemoteEditorModal's unsaved guard
let remoteEditorCloseHandler: (() => void) | null = null;

export function registerRemoteEditorCloseHandler(handler: () => void): void {
  remoteEditorCloseHandler = handler;
}

export function unregisterRemoteEditorCloseHandler(handler: () => void): void {
  if (remoteEditorCloseHandler === handler) {
    remoteEditorCloseHandler = null;
  }
}

export function triggerRemoteEditorClose(): boolean {
  if (!remoteEditorCloseHandler) return false;
  remoteEditorCloseHandler();
  return true;
}

export interface GlobalShortcutModalContext {
  appLocked: boolean;
  hasConfirmDialog: boolean;
  hasRemoteEditor: boolean;
  hasCommandPalette: boolean;
  hasOtherModalOpen: boolean;
}

export type GlobalShortcutDisposition = "ignore" | "close_remote_editor" | "handle_workspace";

/**
 * Decide whether a global Ctrl/Cmd+<key> shortcut should execute workspace actions,
 * route to the active RemoteEditorModal, or be suppressed because a modal is open.
 */
export function resolveGlobalShortcutDisposition(
  ctx: GlobalShortcutModalContext,
  key: string
): GlobalShortcutDisposition {
  if (ctx.appLocked) return "ignore";
  if (ctx.hasConfirmDialog) return "ignore";
  if (ctx.hasRemoteEditor) {
    return key.toLowerCase() === "w" ? "close_remote_editor" : "ignore";
  }
  if (ctx.hasCommandPalette) {
    return key.toLowerCase() === "k" ? "handle_workspace" : "ignore";
  }
  if (ctx.hasOtherModalOpen) {
    return "ignore";
  }
  return "handle_workspace";
}
