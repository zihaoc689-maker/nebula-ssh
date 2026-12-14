import React, { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowUp,
  CornerDownLeft,
  Download,
  File,
  FileEdit,
  Folder,
  FolderPlus,
  Link2,
  Link2Off,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Shield,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { formatBytes, formatOctal } from "../../lib/shortcuts";
import { api, isTauriRuntime } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { SftpEntry } from "../../types";

const SFTP_BOOKMARKS_KEY = "nebula-ssh:sftp-bookmarks";

function loadSftpBookmarks(): string[] {
  try {
    const raw = localStorage.getItem(SFTP_BOOKMARKS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveSftpBookmarks(paths: string[]) {
  try {
    localStorage.setItem(SFTP_BOOKMARKS_KEY, JSON.stringify(paths.slice(0, 24)));
  } catch {
    // ignore storage errors
  }
}

function joinLocalPath(base: string, name: string): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return base.endsWith(sep) ? `${base}${name}` : `${base}${sep}${name}`;
}

function parentLocalPath(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const sepIdx = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  if (sepIdx <= 0) return path;
  const parent = normalized.slice(0, sepIdx);
  return parent.endsWith(":") ? `${parent}\\` : parent;
}

function joinRemotePath(base: string, name: string): string {
  if (base === "/") return `/${name}`;
  return `${base.replace(/\/+$/, "")}/${name}`;
}

function parentRemotePath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

export const SftpPanel: React.FC = () => {
  const { t } = useI18n();
  const activePane = useAppStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    if (!tab) return null;
    return tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0] ?? null;
  });
  const transfers = useAppStore((s) => s.transfers);
  const sftpFollowTerminal = useAppStore((s) => s.sftpFollowTerminal);
  const setSftpFollowTerminal = useAppStore((s) => s.setSftpFollowTerminal);
  const setRemoteEditor = useAppStore((s) => s.setRemoteEditor);
  const setChmodModal = useAppStore((s) => s.setChmodModal);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);
  const pushToast = useAppStore((s) => s.pushToast);
  const refreshTransfers = useAppStore((s) => s.refreshTransfers);

  const remotePaneRef = useRef<HTMLDivElement>(null);
  const [osDragOverRemote, setOsDragOverRemote] = useState(false);
  const [bookmarks, setBookmarks] = useState<string[]>(() => loadSftpBookmarks());

  const [localPath, setLocalPath] = useState("");
  const [localPathInput, setLocalPathInput] = useState("");
  const [localEntries, setLocalEntries] = useState<SftpEntry[]>([]);
  const [remotePath, setRemotePath] = useState(".");
  const [remotePathInput, setRemotePathInput] = useState("");
  const [remoteEntries, setRemoteEntries] = useState<SftpEntry[]>([]);
  const remoteHomeByConnRef = useRef<Record<string, string>>({});
  const lastLoadedRef = useRef<{ connId: string | null; path: string | null }>({
    connId: null,
    path: null,
  });
  const reqSeqRef = useRef(0);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [creatingDir, setCreatingDir] = useState(false);
  const [newDirName, setNewDirName] = useState("");
  const [remoteFilter, setRemoteFilter] = useState("");
  const [selectedRemotePaths, setSelectedRemotePaths] = useState<string[]>([]);
  const [selectedLocalPaths, setSelectedLocalPaths] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);

  const isSshPane = Boolean(activePane && !activePane.isLocal);
  const connId = isSshPane ? activePane!.connectionId : null;
  const isConnected = isSshPane && activePane!.state === "connected";

  const loadLocal = useCallback(
    async (targetPath?: string) => {
      try {
        const res = await api.sftpListLocal(targetPath);
        setLocalPath(res.path);
        setLocalPathInput(res.path);
        setLocalEntries(res.entries);
      } catch (err) {
        pushToast("error", t("sftp.opFailed", { err: String(err) }));
      }
    },
    [pushToast, t]
  );

  const loadRemote = useCallback(
    async (targetPath: string, silentError = false, overrideConnId?: string) => {
      const activeConnId = overrideConnId ?? connId;
      if (!activeConnId || !isConnected) return;
      const seq = ++reqSeqRef.current;
      setLoadingRemote(true);
      try {
        const res = await api.sftpListRemote(activeConnId, targetPath);
        if (seq !== reqSeqRef.current) return; // Discard stale response after pane switch
        if (targetPath === "." && res.path) {
          remoteHomeByConnRef.current[activeConnId] = res.path;
        }
        lastLoadedRef.current = { connId: activeConnId, path: res.path };
        setRemotePath(res.path);
        setRemotePathInput(res.path);
        setRemoteEntries(res.entries);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        if (!silentError) {
          pushToast("error", t("sftp.opFailed", { err: String(err) }));
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setLoadingRemote(false);
        }
      }
    },
    [connId, isConnected, pushToast, t]
  );

  useEffect(() => {
    void loadLocal();
  }, [loadLocal]);

  // Unified atomic effect for connection switch + follow-terminal sync (eliminates race between loadRemote(".") and loadRemote(activeCwd))
  const activeCwd = isSshPane ? activePane?.currentCwd ?? null : null;
  useEffect(() => {
    if (!connId || !isConnected) {
      reqSeqRef.current += 1;
      lastLoadedRef.current = { connId: null, path: null };
      setRemoteEntries([]);
      setRemotePathInput("");
      return;
    }

    let cancelled = false;
    const syncRemote = async () => {
      const switchedConn = lastLoadedRef.current.connId !== connId;

      if (!sftpFollowTerminal) {
        if (switchedConn) {
          await loadRemote(".", false, connId);
        }
        return;
      }

      // Follow-terminal mode: determine exact path for the currently focused pane
      let target = activeCwd ?? ".";
      if (target === "~" || target.startsWith("~/")) {
        let home = remoteHomeByConnRef.current[connId];
        if (!home) {
          const seq = ++reqSeqRef.current;
          try {
            const homeRes = await api.sftpListRemote(connId, ".");
            if (cancelled || seq !== reqSeqRef.current) return;
            home = homeRes.path;
            remoteHomeByConnRef.current[connId] = home;
            if (target === "~") {
              lastLoadedRef.current = { connId, path: homeRes.path };
              setRemotePath(homeRes.path);
              setRemotePathInput(homeRes.path);
              setRemoteEntries(homeRes.entries);
              return;
            }
          } catch {
            return;
          }
        }
        target = target === "~" ? home : `${home.replace(/\/+$/, "")}/${target.slice(2)}`;
      }

      if (
        !switchedConn &&
        lastLoadedRef.current.connId === connId &&
        lastLoadedRef.current.path === target
      ) {
        return;
      }

      await loadRemote(target, Boolean(activeCwd), connId);
    };

    void syncRemote();
    return () => {
      cancelled = true;
    };
  }, [connId, isConnected, sftpFollowTerminal, activeCwd, loadRemote]);

  const handleUpload = async (entry: SftpEntry) => {
    if (!connId || !isConnected) return;
    const dest = joinRemotePath(remotePath || "/", entry.name);
    try {
      if (entry.isDir) {
        const count = await api.sftpUploadDir(connId, entry.path, dest);
        pushToast("success", t("sftp.dirUploadDone", { name: entry.name, count }));
        void loadRemote(remotePath);
      } else {
        await api.sftpUpload(connId, entry.path, dest);
        pushToast("info", t("sftp.uploadStarted", { name: entry.name }));
        setTimeout(() => void loadRemote(remotePath), 800);
      }
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const handleDownload = async (entry: SftpEntry) => {
    if (!connId || !isConnected) return;
    const dest = joinLocalPath(localPath, entry.name);
    try {
      if (entry.isDir) {
        const count = await api.sftpDownloadDir(connId, entry.path, dest);
        pushToast("success", t("sftp.dirDownloadDone", { name: entry.name, count }));
        void loadLocal(localPath);
      } else {
        await api.sftpDownload(connId, entry.path, dest);
        pushToast("info", t("sftp.downloadStarted", { name: entry.name }));
        setTimeout(() => void loadLocal(localPath), 800);
      }
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const toggleRemoteSelect = (path: string) => {
    setSelectedRemotePaths((prev) =>
      prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]
    );
  };

  const toggleLocalSelect = (path: string) => {
    setSelectedLocalPaths((prev) =>
      prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]
    );
  };

  const handleBatchDownload = async () => {
    if (!connId || !isConnected || selectedRemotePaths.length === 0) return;
    const targets = remoteEntries.filter((e) => selectedRemotePaths.includes(e.path));
    setBatchBusy(true);
    try {
      for (const entry of targets) {
        const dest = joinLocalPath(localPath, entry.name);
        if (entry.isDir) {
          await api.sftpDownloadDir(connId, entry.path, dest);
        } else {
          await api.sftpDownload(connId, entry.path, dest);
        }
      }
      pushToast("success", t("sftp.batchDownloadDone", { count: targets.length }));
      setSelectedRemotePaths([]);
      setTimeout(() => void loadLocal(localPath), 600);
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchDeleteRemote = () => {
    if (!connId || selectedRemotePaths.length === 0) return;
    const targets = remoteEntries.filter((e) => selectedRemotePaths.includes(e.path));
    openConfirmDialog({
      title: t("sftp.batchDeleteTitle"),
      message: t("sftp.batchDeleteConfirm", { count: targets.length }),
      detail: targets.map((x) => x.name).slice(0, 6).join(", "),
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        setBatchBusy(true);
        try {
          for (const entry of targets) {
            await api.sftpDeleteRemoteRecursive(connId, entry.path, entry.isDir);
          }
          setSelectedRemotePaths([]);
          await loadRemote(remotePath);
          pushToast("success", t("sftp.batchDeleteDone", { count: targets.length }));
        } catch (err) {
          pushToast("error", t("sftp.opFailed", { err: String(err) }));
        } finally {
          setBatchBusy(false);
        }
      },
    });
  };

  const handleBatchUpload = async () => {
    if (!connId || !isConnected || selectedLocalPaths.length === 0) return;
    const targets = localEntries.filter((e) => selectedLocalPaths.includes(e.path));
    setBatchBusy(true);
    try {
      for (const entry of targets) {
        const dest = joinRemotePath(remotePath || "/", entry.name);
        if (entry.isDir) {
          await api.sftpUploadDir(connId, entry.path, dest);
        } else {
          await api.sftpUpload(connId, entry.path, dest);
        }
      }
      pushToast("success", t("sftp.batchUploadDone", { count: targets.length }));
      setSelectedLocalPaths([]);
      setTimeout(() => void loadRemote(remotePath), 600);
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleEditRemote = async (entry: SftpEntry) => {
    if (!connId || entry.isDir) return;
    try {
      const content = await api.sftpReadText(connId, entry.path);
      setRemoteEditor({
        connectionId: connId,
        remotePath: entry.path,
        fileName: entry.name,
        content,
      });
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const handleDeleteRemote = (entry: SftpEntry) => {
    if (!connId) return;
    openConfirmDialog({
      title: t("sftp.deleteTitle"),
      message: t("sftp.deleteConfirm", { name: entry.name }),
      detail: entry.path,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await api.sftpDeleteRemoteRecursive(connId, entry.path, entry.isDir);
          await loadRemote(remotePath);
          pushToast("success", t("sftp.deleted", { name: entry.name }));
        } catch (err) {
          pushToast("error", t("sftp.opFailed", { err: String(err) }));
        }
      },
    });
  };

  const handleCommitRenameRemote = async (entry: SftpEntry) => {
    const nextName = renameValue.trim();
    setRenamingKey(null);
    if (!connId || !nextName || nextName === entry.name) return;
    try {
      const newPath = joinRemotePath(parentRemotePath(entry.path), nextName);
      await api.sftpRenameRemote(connId, entry.path, newPath);
      await loadRemote(remotePath);
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const handleCreateRemoteDir = async () => {
    const name = newDirName.trim();
    setCreatingDir(false);
    setNewDirName("");
    if (!connId || !name) return;
    try {
      await api.sftpMkdirRemote(connId, joinRemotePath(remotePath, name));
      await loadRemote(remotePath);
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const handleDeleteLocal = (entry: SftpEntry) => {
    openConfirmDialog({
      title: t("sftp.deleteTitle"),
      message: t("sftp.deleteConfirm", { name: entry.name }),
      detail: entry.path,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await api.sftpDeleteLocal(entry.path, entry.isDir);
          await loadLocal(localPath);
          pushToast("success", t("sftp.deleted", { name: entry.name }));
        } catch (err) {
          pushToast("error", t("sftp.opFailed", { err: String(err) }));
        }
      },
    });
  };

  const isBookmarked = bookmarks.includes(remotePath);
  const toggleBookmark = () => {
    const next = isBookmarked
      ? bookmarks.filter((b) => b !== remotePath)
      : [remotePath, ...bookmarks.filter((b) => b !== remotePath)];
    setBookmarks(next);
    saveSftpBookmarks(next);
  };

  // Native OS file drag-and-drop upload directly into the SFTP Remote pane
  useEffect(() => {
    if (!isTauriRuntime() || !isConnected || !connId) {
      setOsDragOverRemote(false);
      return;
    }
    let unlisten: (() => void) | null = null;
    const win = getCurrentWindow();
    void win
      .onDragDropEvent((ev) => {
        const payload = ev.payload;
        if (payload.type === "over" || payload.type === "enter") {
          const rect = remotePaneRef.current?.getBoundingClientRect();
          if (rect && payload.position) {
            const dpr = window.devicePixelRatio || 1;
            const x = payload.position.x / dpr;
            const y = payload.position.y / dpr;
            const inside =
              x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
            setOsDragOverRemote(inside);
          }
        } else if (payload.type === "leave") {
          setOsDragOverRemote(false);
        } else if (payload.type === "drop") {
          const rect = remotePaneRef.current?.getBoundingClientRect();
          let inside = true;
          if (rect && payload.position) {
            const dpr = window.devicePixelRatio || 1;
            const x = payload.position.x / dpr;
            const y = payload.position.y / dpr;
            inside = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
          }
          setOsDragOverRemote(false);
          if (!inside || !payload.paths || payload.paths.length === 0) return;
          void (async () => {
            let queued = 0;
            for (const localFile of payload.paths) {
              const name = localFile.split(/[\\/]/).pop();
              if (!name) continue;
              const targetRemote = joinRemotePath(remotePath, name);
              await api.sftpUpload(connId, localFile, targetRemote).catch((err) => {
                pushToast("error", t("sftp.opFailed", { err: String(err) }));
              });
              queued++;
            }
            if (queued > 0) {
              pushToast("success", t("sftp.dropUploadQueued", { count: queued }));
              void refreshTransfers();
              setTimeout(() => void loadRemote(remotePath), 1200);
            }
          })();
        }
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => {
      unlisten?.();
    };
  }, [isConnected, connId, remotePath, pushToast, refreshTransfers, loadRemote, t]);

  return (
    <div className="flex h-full flex-col divide-y divide-border overflow-hidden text-xs">
      {/* Remote Pane */}
      <div ref={remotePaneRef} className="relative flex min-h-0 flex-1 flex-col">
        {osDragOverRemote && (
          <div className="pointer-events-none absolute inset-1 z-30 flex flex-col items-center justify-center gap-1.5 rounded-md border-2 border-dashed border-accent bg-panel/90 text-center shadow-lg backdrop-blur-sm">
            <Upload className="h-5 w-5 text-accent" />
            <span className="font-semibold text-accent">{t("sftp.dropUploadTitle")}</span>
            <span className="max-w-[90%] truncate font-mono text-[0.6562rem] text-text-secondary">
              {remotePath}
            </span>
          </div>
        )}
        <div className="flex h-7 shrink-0 items-center justify-between gap-1 bg-sidebar px-2">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-accent">{t("sftp.remote")}</span>
            <button
              type="button"
              title={t("sftp.followTerminalTip")}
              onClick={() => setSftpFollowTerminal(!sftpFollowTerminal)}
              className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[0.625rem] font-medium ${
                sftpFollowTerminal
                  ? "bg-accent/20 text-accent ring-1 ring-accent/40"
                  : "bg-app text-text-muted hover:bg-hover hover:text-text-primary"
              }`}
            >
              {sftpFollowTerminal ? (
                <Link2 className="h-2.5 w-2.5" />
              ) : (
                <Link2Off className="h-2.5 w-2.5" />
              )}
              <span>{t("sftp.followTerminal")}</span>
            </button>
          </div>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              disabled={!isConnected}
              title={t("sftp.upDir")}
              onClick={() => void loadRemote(parentRemotePath(remotePath))}
              className="rounded-sm p-1 text-text-secondary hover:bg-hover disabled:opacity-40"
            >
              <ArrowUp className="h-3 w-3" />
            </button>
            <button
              type="button"
              disabled={!isConnected}
              title={t("sftp.newFolder")}
              onClick={() => setCreatingDir((v) => !v)}
              className="rounded-sm p-1 text-text-secondary hover:bg-hover disabled:opacity-40"
            >
              <FolderPlus className="h-3 w-3" />
            </button>
            <button
              type="button"
              disabled={!isConnected}
              title={t("common.refresh")}
              onClick={() => void loadRemote(remotePath)}
              className="rounded-sm p-1 text-text-secondary hover:bg-hover disabled:opacity-40"
            >
              <RefreshCw className={`h-3 w-3 ${loadingRemote ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const target = remotePathInput.trim();
            if (isConnected && target) {
              void loadRemote(target);
            }
          }}
          className="flex shrink-0 items-center gap-1 border-b border-border bg-app px-1.5 py-1"
        >
          <input
            type="text"
            disabled={!isConnected}
            value={isConnected ? remotePathInput : ""}
            onChange={(e) => setRemotePathInput(e.target.value)}
            placeholder={isConnected ? t("sftp.goPath") : t("sftp.noConnection")}
            className="h-6 min-w-0 flex-1 rounded-sm border border-border bg-panel px-2 font-mono text-[0.6875rem] text-text-primary placeholder:font-sans placeholder:text-text-muted focus:border-accent disabled:opacity-50"
          />
          <button
            type="button"
            disabled={!isConnected}
            title={isBookmarked ? t("sftp.removeBookmark") : t("sftp.addBookmark")}
            onClick={toggleBookmark}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-sm border border-border bg-panel disabled:opacity-40 ${
              isBookmarked ? "text-warning" : "text-text-muted hover:bg-hover hover:text-text-primary"
            }`}
          >
            <Star className={`h-3 w-3 ${isBookmarked ? "fill-warning" : ""}`} />
          </button>
          <button
            type="submit"
            disabled={!isConnected}
            title={t("sftp.goPath")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm border border-border bg-panel text-text-secondary hover:bg-hover hover:text-accent disabled:opacity-40"
          >
            <CornerDownLeft className="h-3 w-3" />
          </button>
        </form>

        {/* Directory Bookmarks Bar */}
        {isConnected && bookmarks.length > 0 && (
          <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-sidebar/60 px-1.5 py-1">
            {bookmarks.map((bm) => (
              <div
                key={bm}
                className={`group flex shrink-0 items-center gap-1 rounded-sm border px-1.5 py-0.5 font-mono text-[0.625rem] ${
                  bm === remotePath
                    ? "border-accent/60 bg-panel text-accent"
                    : "border-border bg-app text-text-secondary hover:border-text-muted hover:text-text-primary"
                }`}
              >
                <button
                  type="button"
                  title={bm}
                  onClick={() => void loadRemote(bm)}
                  className="max-w-[110px] truncate"
                >
                  {bm}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = bookmarks.filter((x) => x !== bm);
                    setBookmarks(next);
                    saveSftpBookmarks(next);
                  }}
                  className="hidden text-text-muted hover:text-error group-hover:inline"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {creatingDir && (
          <div className="flex items-center gap-1 border-b border-border bg-app px-2 py-1">
            <input
              autoFocus
              value={newDirName}
              onChange={(e) => setNewDirName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCreateRemoteDir();
                if (e.key === "Escape") setCreatingDir(false);
              }}
              placeholder={t("sftp.newFolder")}
              className="min-w-0 flex-1 rounded-sm border border-accent bg-panel px-1.5 py-0.5 text-xs"
            />
            <button
              type="button"
              onClick={() => void handleCreateRemoteDir()}
              className="rounded-sm bg-accent px-2 py-0.5 text-[0.6875rem] text-white"
            >
              {t("common.create")}
            </button>
          </div>
        )}

        {/* Remote quick filter + batch selection bar */}
        {isConnected && (
          <div className="flex shrink-0 items-center gap-1 border-b border-border/60 bg-sidebar/60 px-2 py-1">
            <Search className="h-3 w-3 shrink-0 text-text-muted" />
            <input
              type="text"
              value={remoteFilter}
              onChange={(e) => setRemoteFilter(e.target.value)}
              placeholder={t("sftp.filterPlaceholder")}
              className="min-w-0 flex-1 bg-transparent text-[0.6875rem] text-text-primary placeholder:text-text-muted focus:outline-none"
            />
            {remoteFilter && (
              <button
                type="button"
                onClick={() => setRemoteFilter("")}
                className="text-text-muted hover:text-text-primary"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        )}

        {selectedRemotePaths.length > 0 && isConnected && (
          <div className="flex shrink-0 items-center justify-between gap-1 border-b border-accent/40 bg-accent/10 px-2 py-1 text-[0.6562rem]">
            <span className="font-medium text-accent">
              {t("sftp.selectedCount", { count: selectedRemotePaths.length })}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatchDownload()}
                className="inline-flex items-center gap-0.5 rounded-sm bg-panel px-1.5 py-0.5 text-success hover:bg-hover disabled:opacity-40"
              >
                <Download className="h-2.5 w-2.5" />
                <span>{t("sftp.batchDownload")}</span>
              </button>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => handleBatchDeleteRemote()}
                className="inline-flex items-center gap-0.5 rounded-sm bg-panel px-1.5 py-0.5 text-error hover:bg-hover disabled:opacity-40"
              >
                <Trash2 className="h-2.5 w-2.5" />
                <span>{t("common.delete")}</span>
              </button>
              <button
                type="button"
                onClick={() => setSelectedRemotePaths([])}
                className="rounded-sm p-0.5 text-text-muted hover:text-text-primary"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto">
          {!isConnected ? (
            <div className="p-4 text-center text-text-muted">{t("sftp.noConnection")}</div>
          ) : (
            remoteEntries
              .filter((e) =>
                remoteFilter.trim()
                  ? e.name.toLowerCase().includes(remoteFilter.trim().toLowerCase())
                  : true
              )
              .map((entry) => {
                const isSelected = selectedRemotePaths.includes(entry.path);
                return (
              <div
                key={entry.path}
                draggable
                title={t("sftp.dragToTerminalTip")}
                onDragStart={(e) => {
                  e.dataTransfer.setData("application/x-nebula-sftp-path", entry.path);
                  e.dataTransfer.effectAllowed = "copy";
                }}
                onDoubleClick={() => {
                  if (entry.isDir) {
                    setSelectedRemotePaths([]);
                    void loadRemote(entry.path);
                  } else {
                    void handleEditRemote(entry);
                  }
                }}
                className={`group flex h-7 cursor-pointer items-center gap-1.5 px-2 hover:bg-hover ${
                  isSelected ? "bg-accent/10" : ""
                }`}
              >
                <input
                  type="checkbox"
                  checked={isSelected}
                  onClick={(e) => e.stopPropagation()}
                  onChange={() => toggleRemoteSelect(entry.path)}
                  className="h-3 w-3 shrink-0 accent-accent opacity-60 group-hover:opacity-100"
                />
                {entry.isDir ? (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-accent" />
                ) : (
                  <File className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                )}
                {renamingKey === entry.path ? (
                  <input
                    autoFocus
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onBlur={() => void handleCommitRenameRemote(entry)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleCommitRenameRemote(entry);
                      if (e.key === "Escape") setRenamingKey(null);
                    }}
                    className="min-w-0 flex-1 rounded-sm border border-accent bg-app px-1 py-0.5 text-xs"
                  />
                ) : (
                  <span className="min-w-0 flex-1 truncate text-text-primary">{entry.name}</span>
                )}
                <span className="shrink-0 font-mono text-[0.625rem] text-text-muted group-hover:hidden">
                  {entry.isDir ? formatOctal(entry.permissions) : formatBytes(entry.size)}
                </span>
                <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                  {!entry.isDir && (
                    <button
                      type="button"
                      title={t("sftp.editText")}
                      onClick={() => void handleEditRemote(entry)}
                      className="rounded-sm p-0.5 text-text-secondary hover:bg-panel hover:text-accent"
                    >
                      <FileEdit className="h-3 w-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    title={t("sftp.downloadToLocal")}
                    onClick={() => void handleDownload(entry)}
                    className="rounded-sm p-0.5 text-text-secondary hover:bg-panel hover:text-success"
                  >
                    <Download className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title={t("sftp.chmod")}
                    onClick={() =>
                      connId &&
                      setChmodModal({
                        connectionId: connId,
                        remotePath: entry.path,
                        fileName: entry.name,
                        currentMode: entry.permissions,
                      })
                    }
                    className="rounded-sm p-0.5 text-text-secondary hover:bg-panel hover:text-warning"
                  >
                    <Shield className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title={t("common.rename")}
                    onClick={() => {
                      setRenamingKey(entry.path);
                      setRenameValue(entry.name);
                    }}
                    className="rounded-sm p-0.5 text-text-secondary hover:bg-panel hover:text-text-primary"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title={t("common.delete")}
                    onClick={() => void handleDeleteRemote(entry)}
                    className="rounded-sm p-0.5 text-text-secondary hover:bg-panel hover:text-error"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </div>
                );
              })
          )}
        </div>
      </div>

      {/* Local Pane */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-7 shrink-0 items-center justify-between bg-sidebar px-2">
          <span className="font-semibold text-text-primary">{t("sftp.local")}</span>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              title={t("sftp.upDir")}
              onClick={() => void loadLocal(parentLocalPath(localPath))}
              className="rounded-sm p-1 text-text-secondary hover:bg-hover"
            >
              <ArrowUp className="h-3 w-3" />
            </button>
            <button
              type="button"
              title={t("common.refresh")}
              onClick={() => void loadLocal(localPath)}
              className="rounded-sm p-1 text-text-secondary hover:bg-hover"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          </div>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const target = localPathInput.trim();
            if (target) {
              void loadLocal(target);
            }
          }}
          className="flex shrink-0 items-center gap-1 border-b border-border bg-app px-1.5 py-1"
        >
          <input
            type="text"
            value={localPathInput}
            onChange={(e) => setLocalPathInput(e.target.value)}
            placeholder={t("sftp.goPath")}
            className="h-6 min-w-0 flex-1 rounded-sm border border-border bg-panel px-2 font-mono text-[0.6875rem] text-text-primary placeholder:font-sans placeholder:text-text-muted focus:border-accent"
          />
          <button
            type="submit"
            title={t("sftp.goPath")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm border border-border bg-panel text-text-secondary hover:bg-hover hover:text-accent"
          >
            <CornerDownLeft className="h-3 w-3" />
          </button>
        </form>
        {selectedLocalPaths.length > 0 && isConnected && (
          <div className="flex shrink-0 items-center justify-between gap-1 border-b border-accent/40 bg-accent/10 px-2 py-1 text-[0.6562rem]">
            <span className="font-medium text-accent">
              {t("sftp.selectedCount", { count: selectedLocalPaths.length })}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => void handleBatchUpload()}
                className="inline-flex items-center gap-0.5 rounded-sm bg-panel px-1.5 py-0.5 text-accent hover:bg-hover disabled:opacity-40"
              >
                <Upload className="h-2.5 w-2.5" />
                <span>{t("sftp.batchUpload")}</span>
              </button>
              <button
                type="button"
                onClick={() => setSelectedLocalPaths([])}
                className="rounded-sm p-0.5 text-text-muted hover:text-text-primary"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {localEntries.map((entry) => {
            const isSelected = selectedLocalPaths.includes(entry.path);
            return (
            <div
              key={entry.path}
              onDoubleClick={() => {
                if (entry.isDir) {
                  setSelectedLocalPaths([]);
                  void loadLocal(entry.path);
                }
              }}
              className={`group flex h-7 cursor-pointer items-center gap-1.5 px-2 hover:bg-hover ${
                isSelected ? "bg-accent/10" : ""
              }`}
            >
              <input
                type="checkbox"
                checked={isSelected}
                onClick={(e) => e.stopPropagation()}
                onChange={() => toggleLocalSelect(entry.path)}
                className="h-3 w-3 shrink-0 accent-accent opacity-60 group-hover:opacity-100"
              />
              {entry.isDir ? (
                <Folder className="h-3.5 w-3.5 shrink-0 text-warning" />
              ) : (
                <File className="h-3.5 w-3.5 shrink-0 text-text-muted" />
              )}
              <span className="min-w-0 flex-1 truncate text-text-primary">{entry.name}</span>
              <span className="shrink-0 font-mono text-[0.625rem] text-text-muted group-hover:hidden">
                {entry.isDir ? "DIR" : formatBytes(entry.size)}
              </span>
              <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                {isConnected && (
                  <button
                    type="button"
                    title={t("sftp.uploadToRemote")}
                    onClick={() => void handleUpload(entry)}
                    className="rounded-sm p-0.5 text-text-secondary hover:bg-panel hover:text-accent"
                  >
                    <Upload className="h-3 w-3" />
                  </button>
                )}
                <button
                  type="button"
                  title={t("common.delete")}
                  onClick={() => void handleDeleteLocal(entry)}
                  className="rounded-sm p-0.5 text-text-secondary hover:bg-panel hover:text-error"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </div>
            );
          })}
        </div>
      </div>

      {/* Transfer Queue */}
      <div className="flex h-36 shrink-0 flex-col bg-sidebar">
        <div className="flex h-6 shrink-0 items-center justify-between border-b border-border px-2">
          <span className="text-[0.6875rem] font-semibold text-text-muted">
            {t("sftp.transfersTitle", { count: transfers.length })}
          </span>
          {transfers.length > 0 && (
            <button
              type="button"
              onClick={async () => {
                await api.sftpClearFinishedTransfers().catch(() => {});
                await refreshTransfers();
              }}
              className="text-[0.625rem] text-text-muted hover:text-text-primary"
            >
              {t("sftp.clearFinished")}
            </button>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5 space-y-1.5">
          {transfers.map((tr) => {
            const pct =
              tr.totalBytes > 0
                ? Math.min(100, Math.round((tr.transferredBytes / tr.totalBytes) * 100))
                : tr.status === "completed"
                  ? 100
                  : 0;
            return (
              <div
                key={tr.id}
                className="rounded-sm border border-border bg-panel p-1.5 text-[0.6875rem]"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate font-medium text-text-primary">
                    {tr.direction === "upload" ? "↑" : "↓"} {tr.fileName}
                  </span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {tr.status === "running" && (
                      <button
                        type="button"
                        title={t("sftp.pause")}
                        onClick={() => void api.sftpPauseTransfer(tr.id)}
                        className="rounded-sm p-0.5 text-text-secondary hover:bg-hover"
                      >
                        <Pause className="h-3 w-3" />
                      </button>
                    )}
                    {tr.status === "paused" && (
                      <button
                        type="button"
                        title={t("sftp.resume")}
                        onClick={() => void api.sftpResumeTransfer(tr.id)}
                        className="rounded-sm p-0.5 text-success hover:bg-hover"
                      >
                        <Play className="h-3 w-3" />
                      </button>
                    )}
                    {(tr.status === "running" || tr.status === "paused") && (
                      <button
                        type="button"
                        title={t("sftp.cancel")}
                        onClick={() => void api.sftpCancelTransfer(tr.id)}
                        className="rounded-sm p-0.5 text-error hover:bg-hover"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
                <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-app">
                  <div
                    className={`h-full transition-all ${
                      tr.status === "failed"
                        ? "bg-error"
                        : tr.status === "completed"
                          ? "bg-success"
                          : "bg-accent"
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div className="mt-1 flex items-center justify-between text-[0.625rem] text-text-muted">
                  <span>
                    {formatBytes(tr.transferredBytes)} / {formatBytes(tr.totalBytes)} ({pct}%)
                  </span>
                  <span>
                    {tr.status === "running"
                      ? `${formatBytes(tr.speedBytesPerSec)}/s`
                      : tr.status === "paused"
                        ? t("sftp.status.paused")
                        : tr.status === "completed"
                          ? t("sftp.status.completed")
                          : tr.status === "cancelled"
                            ? t("sftp.status.cancelled")
                            : t("sftp.status.failed")}
                  </span>
                </div>
              </div>
            );
          })}
          {transfers.length === 0 && (
            <div className="py-4 text-center text-[0.6875rem] text-text-muted">{t("common.none")}</div>
          )}
        </div>
      </div>
    </div>
  );
};
