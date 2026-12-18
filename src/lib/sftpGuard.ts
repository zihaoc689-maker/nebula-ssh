export function normalizeRemoteDirPath(path: string | null | undefined): string {
  const trimmed = (path ?? "").trim();
  if (!trimmed || trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "") || "/";
}

export function normalizeLocalDirPath(path: string | null | undefined): string {
  const trimmed = (path ?? "").trim();
  if (!trimmed) return "";
  let normalized = trimmed.replace(/\\/g, "/");
  const isUnc = normalized.startsWith("//");
  normalized = (isUnc ? "//" : "") + normalized.slice(isUnc ? 2 : 0).replace(/\/+/g, "/");
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  if (/^[A-Za-z]:\//.test(normalized) || /^[A-Za-z]:$/.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export function shouldAcceptLocalListing(reqSeq: number, currentSeq: number): boolean {
  return reqSeq === currentSeq;
}

/**
 * Guard SFTP downloads so a download can NEVER start while the local directory is still
 * loading, failed to load, or has an empty path (which would write into a relative CWD path) (#12).
 */
export function canStartLocalDownload(input: {
  localPath: string;
  loadingLocal: boolean;
  localLoadError: string | null;
  pendingLocalNavPath?: string | null;
}): { ok: boolean; reason: string | null } {
  if (
    input.loadingLocal ||
    (input.pendingLocalNavPath !== undefined && input.pendingLocalNavPath !== null)
  ) {
    return { ok: false, reason: "本地目录正在加载中，请等待加载完成后再下载。" };
  }
  if (input.localLoadError) {
    return {
      ok: false,
      reason: `本地目录加载失败（${input.localLoadError}），请先切换到有效的本地目录后再下载。`,
    };
  }
  if (!input.localPath.trim()) {
    return { ok: false, reason: "本地目录尚未就绪，请先选择或刷新本地目录后再下载。" };
  }
  return { ok: true, reason: null };
}

/**
 * Guard deferred post-download / post-mutation local refreshes so a timer or transfer completion
 * targeting D:/A can never jump the local browser back after the user navigated (or started navigating) to D:/B.
 */
export function shouldRunLocalDeferredRefresh(
  originLocalPath: string | null | undefined,
  activeLocalPath: string | null | undefined,
  pendingLocalNavPath?: string | null
): boolean {
  if (pendingLocalNavPath !== undefined && pendingLocalNavPath !== null) {
    return false;
  }
  const a = normalizeLocalDirPath(originLocalPath);
  const b = normalizeLocalDirPath(activeLocalPath);
  if (!a || !b) return false;
  return a === b;
}

/**
 * Guard against stale SFTP directory listings overwriting a newly switched host.
 * Both the monotonic sequence token AND the connection ID must match the active pane.
 */
export function shouldAcceptRemoteListing(
  reqSeq: number,
  currentSeq: number,
  reqConnId: string | null,
  activeConnId: string | null
): boolean {
  return (
    reqSeq === currentSeq &&
    reqConnId !== null &&
    activeConnId !== null &&
    reqConnId === activeConnId
  );
}

/**
 * Guard deferred post-upload / post-mutation refreshes so a timer or transfer completion started on
 * host A (or in dir X) can NEVER refresh or overwrite the remote file listing after switching to
 * host B, navigating to dir Y, or while an explicit remote navigation is currently in flight.
 */
export function shouldRunDeferredRefresh(
  originConnId: string | null,
  originPath: string | null,
  activeConnId: string | null,
  activePath: string | null,
  pendingRemoteNav?: { connId: string; path: string } | null
): boolean {
  if (pendingRemoteNav !== undefined && pendingRemoteNav !== null) {
    return false;
  }
  if (!originConnId || !activeConnId) return false;
  if (originConnId !== activeConnId) return false;
  return normalizeRemoteDirPath(originPath) === normalizeRemoteDirPath(activePath);
}

/**
 * Guard remote file operations (edit, download, rename, chmod, delete) so entries loaded from
 * host A can never be executed against host B's connection.
 */
export function canOperateOnRemoteEntry(
  loadedConnId: string | null,
  activeConnId: string | null
): boolean {
  return loadedConnId !== null && activeConnId !== null && loadedConnId === activeConnId;
}

export interface AsyncListenerBinding {
  attach(unlisten: () => void): void;
  dispose(): void;
  isDisposed(): boolean;
}

/**
 * Guards async event-listener registrations (e.g. Tauri `window.onDragDropEvent`) so if
 * React cleans up the effect BEFORE the registration Promise resolves, the late-arriving
 * `unlisten` callback is invoked immediately instead of leaking a duplicate listener (#3).
 */
export function createAsyncListenerBinding(): AsyncListenerBinding {
  let disposed = false;
  let unlistenFn: (() => void) | null = null;
  return {
    attach(unlisten) {
      if (disposed) {
        unlisten();
        return;
      }
      unlistenFn = unlisten;
    },
    dispose() {
      disposed = true;
      if (unlistenFn) {
        const fn = unlistenFn;
        unlistenFn = null;
        fn();
      }
    },
    isDisposed() {
      return disposed;
    },
  };
}
