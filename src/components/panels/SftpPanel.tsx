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
import {
  analyzeTransferBatchConflicts,
  generateUniqueTransferName,
  isCaseInsensitiveLocalPath,
  normalizeTransferTargetKey,
  resolveTransferBatchWithStrategy,
} from "../../lib/sftpConflict";
import {
  canOperateOnRemoteEntry,
  canStartLocalDownload,
  createAsyncListenerBinding,
  shouldAcceptLocalListing,
  shouldAcceptRemoteListing,
  shouldRunDeferredRefresh,
  shouldRunLocalDeferredRefresh,
} from "../../lib/sftpGuard";
import {
  joinLocalPath,
  joinRemotePath,
  parentLocalPath,
  parentRemotePath,
} from "../../lib/sftpPaths";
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

export const SftpPanel: React.FC = () => {
  const { t } = useI18n();
  const activePane = useAppStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    if (!tab) return null;
    return tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0] ?? null;
  });
  const transfers = useAppStore((s) => s.transfers);
  const transfersRef = useRef(transfers);
  transfersRef.current = transfers;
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
  const [loadingLocal, setLoadingLocal] = useState(true);
  const [localLoadError, setLocalLoadError] = useState<string | null>(null);
  const localPathRef = useRef<string>("");
  localPathRef.current = localPath;
  const loadingLocalRef = useRef<boolean>(true);
  loadingLocalRef.current = loadingLocal;
  const localLoadErrorRef = useRef<string | null>(null);
  localLoadErrorRef.current = localLoadError;
  const pendingLocalNavPathRef = useRef<string | null>(null);
  const localReqSeqRef = useRef(0);
  const completedTransferIdsRef = useRef<Set<string>>(new Set());
  const [remotePath, setRemotePath] = useState(".");
  const [remotePathInput, setRemotePathInput] = useState("");
  const [remoteEntries, setRemoteEntries] = useState<SftpEntry[]>([]);
  const [remoteLoadedConnId, setRemoteLoadedConnId] = useState<string | null>(null);
  const remoteEntriesRef = useRef<SftpEntry[]>([]);
  remoteEntriesRef.current = remoteEntries;
  const remotePathRef = useRef<string>(".");
  remotePathRef.current = remotePath;
  const pendingRemoteNavRef = useRef<{ connId: string; path: string } | null>(null);
  const remoteLoadedConnIdRef = useRef<string | null>(null);
  remoteLoadedConnIdRef.current = remoteLoadedConnId;
  const remoteHomeByConnRef = useRef<Record<string, string>>({});
  const lastLoadedRef = useRef<{ connId: string | null; path: string | null }>({
    connId: null,
    path: null,
  });
  const reqSeqRef = useRef(0);
  const remoteRefreshTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const localRefreshTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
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
  const activeConnIdRef = useRef<string | null>(connId);
  activeConnIdRef.current = connId;
  const isConnectedRef = useRef<boolean>(isConnected);
  isConnectedRef.current = isConnected;

  const clearRemoteRefreshTimers = useCallback(() => {
    for (const timer of remoteRefreshTimersRef.current) {
      clearTimeout(timer);
    }
    remoteRefreshTimersRef.current.clear();
  }, []);

  const clearLocalRefreshTimers = useCallback(() => {
    for (const timer of localRefreshTimersRef.current) {
      clearTimeout(timer);
    }
    localRefreshTimersRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      clearRemoteRefreshTimers();
      clearLocalRefreshTimers();
    };
  }, [clearRemoteRefreshTimers, clearLocalRefreshTimers]);

  const loadLocal = useCallback(
    async (targetPath?: string, expectedActiveLocalPath?: string) => {
      const isBackgroundRefresh = expectedActiveLocalPath !== undefined;
      if (
        isBackgroundRefresh &&
        !shouldRunLocalDeferredRefresh(
          expectedActiveLocalPath,
          localPathRef.current,
          pendingLocalNavPathRef.current
        )
      ) {
        return;
      }
      if (!isBackgroundRefresh) {
        // Explicit user navigation cancels any stale download refresh timers and blocks background refreshes (#11/#12)
        clearLocalRefreshTimers();
        pendingLocalNavPathRef.current = targetPath ?? "";
        loadingLocalRef.current = true;
        setLoadingLocal(true);
        localLoadErrorRef.current = null;
        setLocalLoadError(null);
      }
      const seq = ++localReqSeqRef.current;
      try {
        const res = await api.sftpListLocal(targetPath);
        if (!shouldAcceptLocalListing(seq, localReqSeqRef.current)) return;
        if (
          isBackgroundRefresh &&
          !shouldRunLocalDeferredRefresh(
            expectedActiveLocalPath,
            localPathRef.current,
            pendingLocalNavPathRef.current
          )
        ) {
          return;
        }
        localPathRef.current = res.path;
        localLoadErrorRef.current = null;
        setLocalLoadError(null);
        setLocalPath(res.path);
        setLocalPathInput(res.path);
        setLocalEntries(res.entries);
      } catch (err) {
        if (!shouldAcceptLocalListing(seq, localReqSeqRef.current)) return;
        const errMsg = String(err);
        if (!isBackgroundRefresh) {
          localLoadErrorRef.current = errMsg;
          setLocalLoadError(errMsg);
        }
        pushToast("error", t("sftp.opFailed", { err: errMsg }));
      } finally {
        if (!isBackgroundRefresh && localReqSeqRef.current === seq) {
          pendingLocalNavPathRef.current = null;
          loadingLocalRef.current = false;
          setLoadingLocal(false);
        }
      }
    },
    [pushToast, t, clearLocalRefreshTimers]
  );

  const scheduleLocalRefresh = useCallback(
    (originLocalPath: string, delayMs: number) => {
      const handle = setTimeout(() => {
        localRefreshTimersRef.current.delete(handle);
        if (
          !shouldRunLocalDeferredRefresh(
            originLocalPath,
            localPathRef.current,
            pendingLocalNavPathRef.current
          )
        ) {
          return;
        }
        void loadLocal(originLocalPath, originLocalPath);
      }, delayMs);
      localRefreshTimersRef.current.add(handle);
    },
    [loadLocal]
  );

  const loadRemote = useCallback(
    async (
      targetPath: string,
      silentError = false,
      overrideConnId?: string,
      expectedActiveRemotePath?: string
    ) => {
      const requestConnId = overrideConnId ?? activeConnIdRef.current;
      // Reject stale callbacks targeting a host that is no longer active BEFORE touching reqSeqRef
      if (
        !requestConnId ||
        !isConnectedRef.current ||
        requestConnId !== activeConnIdRef.current
      ) {
        return;
      }
      const isBackgroundRefresh = expectedActiveRemotePath !== undefined;
      if (
        isBackgroundRefresh &&
        !shouldRunDeferredRefresh(
          requestConnId,
          expectedActiveRemotePath,
          activeConnIdRef.current,
          remotePathRef.current,
          pendingRemoteNavRef.current
        )
      ) {
        return;
      }
      if (!isBackgroundRefresh) {
        clearRemoteRefreshTimers();
        pendingRemoteNavRef.current = { connId: requestConnId, path: targetPath };
      }
      const seq = ++reqSeqRef.current;
      setLoadingRemote(true);
      try {
        const res = await api.sftpListRemote(requestConnId, targetPath);
        if (!shouldAcceptRemoteListing(seq, reqSeqRef.current, requestConnId, activeConnIdRef.current)) {
          return;
        }
        if (
          isBackgroundRefresh &&
          !shouldRunDeferredRefresh(
            requestConnId,
            expectedActiveRemotePath,
            activeConnIdRef.current,
            remotePathRef.current,
            pendingRemoteNavRef.current
          )
        ) {
          return;
        }
        if (targetPath === "." && res.path) {
          remoteHomeByConnRef.current[requestConnId] = res.path;
        }
        lastLoadedRef.current = { connId: requestConnId, path: res.path };
        remoteLoadedConnIdRef.current = requestConnId;
        remotePathRef.current = res.path;
        setRemoteLoadedConnId(requestConnId);
        setRemotePath(res.path);
        setRemotePathInput(res.path);
        setRemoteEntries(res.entries);
      } catch (err) {
        if (!shouldAcceptRemoteListing(seq, reqSeqRef.current, requestConnId, activeConnIdRef.current)) {
          return;
        }
        if (!silentError) {
          pushToast("error", t("sftp.opFailed", { err: String(err) }));
        }
      } finally {
        if (!isBackgroundRefresh && reqSeqRef.current === seq) {
          pendingRemoteNavRef.current = null;
        }
        if (shouldAcceptRemoteListing(seq, reqSeqRef.current, requestConnId, activeConnIdRef.current)) {
          setLoadingRemote(false);
        }
      }
    },
    [pushToast, t, clearRemoteRefreshTimers]
  );

  const scheduleRemoteRefresh = useCallback(
    (originConnId: string, originPath: string, delayMs: number) => {
      const handle = setTimeout(() => {
        remoteRefreshTimersRef.current.delete(handle);
        if (
          !isConnectedRef.current ||
          !shouldRunDeferredRefresh(
            originConnId,
            originPath,
            activeConnIdRef.current,
            remotePathRef.current,
            pendingRemoteNavRef.current
          )
        ) {
          return;
        }
        void loadRemote(originPath, true, originConnId, originPath);
      }, delayMs);
      remoteRefreshTimersRef.current.add(handle);
    },
    [loadRemote]
  );

  useEffect(() => {
    void loadLocal();
  }, [loadLocal]);

  // Prefer transfer completion events to refresh the current directory only when still viewing it
  // and no explicit user navigation is currently in flight (#11)
  useEffect(() => {
    for (const task of transfers) {
      if (task.status !== "completed") continue;
      if (completedTransferIdsRef.current.has(task.id)) continue;
      completedTransferIdsRef.current.add(task.id);
      if (task.direction === "download") {
        const destDir = parentLocalPath(task.localPath);
        if (
          shouldRunLocalDeferredRefresh(
            destDir,
            localPathRef.current,
            pendingLocalNavPathRef.current
          )
        ) {
          void loadLocal(destDir, destDir);
        }
      } else if (task.direction === "upload") {
        const destDir = parentRemotePath(task.remotePath);
        if (
          shouldRunDeferredRefresh(
            task.connectionId,
            destDir,
            activeConnIdRef.current,
            remotePathRef.current,
            pendingRemoteNavRef.current
          )
        ) {
          void loadRemote(destDir, true, task.connectionId, destDir);
        }
      }
    }
  }, [transfers, loadLocal, loadRemote]);

  // Clear pending timers, remote selection, and stale directory entries immediately on host switch
  useEffect(() => {
    clearRemoteRefreshTimers();
    pendingRemoteNavRef.current = null;
    reqSeqRef.current += 1;
    setSelectedRemotePaths([]);
    setRenamingKey(null);
    setCreatingDir(false);
    setNewDirName("");
    setRemoteFilter("");
    remoteLoadedConnIdRef.current = null;
    setRemoteLoadedConnId(null);
    setRemoteEntries([]);
    setRemotePath(".");
    setRemotePathInput("");
    setLoadingRemote(false);
    lastLoadedRef.current = { connId: null, path: null };
  }, [connId, clearRemoteRefreshTimers]);

  // Unified atomic effect for connection switch + follow-terminal sync (eliminates race between loadRemote(".") and loadRemote(activeCwd))
  const activeCwd = isSshPane ? activePane?.currentCwd ?? null : null;
  useEffect(() => {
    if (!connId || !isConnected) {
      clearRemoteRefreshTimers();
      reqSeqRef.current += 1;
      lastLoadedRef.current = { connId: null, path: null };
      remoteLoadedConnIdRef.current = null;
      setRemoteLoadedConnId(null);
      setRemoteEntries([]);
      setRemotePathInput("");
      setSelectedRemotePaths([]);
      setLoadingRemote(false);
      return;
    }

    let cancelled = false;
    const targetConnId = connId;
    const syncRemote = async () => {
      const switchedConn = lastLoadedRef.current.connId !== targetConnId;

      if (!sftpFollowTerminal) {
        if (switchedConn) {
          await loadRemote(".", false, targetConnId);
        }
        return;
      }

      // Follow-terminal mode: determine exact path for the currently focused pane
      let target = activeCwd ?? ".";
      if (target === "~" || target.startsWith("~/")) {
        let home = remoteHomeByConnRef.current[targetConnId];
        if (!home) {
          const seq = ++reqSeqRef.current;
          try {
            const homeRes = await api.sftpListRemote(targetConnId, ".");
            if (
              cancelled ||
              !shouldAcceptRemoteListing(seq, reqSeqRef.current, targetConnId, activeConnIdRef.current)
            ) {
              return;
            }
            home = homeRes.path;
            remoteHomeByConnRef.current[targetConnId] = home;
            if (target === "~") {
              lastLoadedRef.current = { connId: targetConnId, path: homeRes.path };
              remoteLoadedConnIdRef.current = targetConnId;
              remotePathRef.current = homeRes.path;
              setRemoteLoadedConnId(targetConnId);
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
        lastLoadedRef.current.connId === targetConnId &&
        lastLoadedRef.current.path === target
      ) {
        return;
      }

      await loadRemote(target, Boolean(activeCwd), targetConnId);
    };

    void syncRemote();
    return () => {
      cancelled = true;
    };
  }, [connId, isConnected, sftpFollowTerminal, activeCwd, loadRemote, clearRemoteRefreshTimers]);

  const runUpload = async (
    entry: SftpEntry,
    opConnId = connId,
    opRemotePath = remotePath,
    destOverride?: string
  ) => {
    if (!opConnId || !isConnectedRef.current) return;
    if (activeConnIdRef.current !== opConnId) {
      pushToast("warning", "活动主机已切换，已取消先前的上传操作。");
      return;
    }
    const dest = destOverride ?? joinRemotePath(opRemotePath || "/", entry.name);
    try {
      if (entry.isDir) {
        const count = await api.sftpUploadDir(opConnId, entry.path, dest);
        pushToast("success", t("sftp.dirUploadDone", { name: entry.name, count }));
        if (
          shouldRunDeferredRefresh(
            opConnId,
            opRemotePath,
            activeConnIdRef.current,
            remotePathRef.current,
            pendingRemoteNavRef.current
          )
        ) {
          void loadRemote(opRemotePath, true, opConnId, opRemotePath);
        }
      } else {
        await api.sftpUpload(opConnId, entry.path, dest);
        pushToast("info", t("sftp.uploadStarted", { name: entry.name }));
        scheduleRemoteRefresh(opConnId, opRemotePath, 800);
      }
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const handleUpload = (entry: SftpEntry) => {
    if (!connId || !isConnected || !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)) {
      return;
    }
    const opConnId = connId;
    const opRemotePath = remotePath;
    const existingRemote = remoteEntries.find((r) => r.name === entry.name);
    if (existingRemote) {
      if (existingRemote.isDir !== entry.isDir) {
        const occupied = new Set(
          remoteEntries.map((r) =>
            normalizeTransferTargetKey(joinRemotePath(opRemotePath || "/", r.name), false)
          )
        );
        const renamed = generateUniqueTransferName(
          entry.name,
          opRemotePath || "/",
          occupied,
          joinRemotePath,
          false
        );
        openConfirmDialog({
          title: "检测到远程同名类型冲突（禁止覆盖目录）",
          message: existingRemote.isDir
            ? `远程目录已存在同名文件夹 “${entry.name}”，禁止用普通文件覆盖目录。是否自动重命名为 “${renamed.name}” 后上传？`
            : `远程目录已存在同名文件 “${entry.name}”，禁止用文件夹直接覆盖文件。是否自动重命名为 “${renamed.name}” 后上传？`,
          detail: renamed.destPath,
          confirmLabel: "自动重命名并上传",
          tone: "warning",
          onConfirm: async () => {
            await runUpload(entry, opConnId, opRemotePath, renamed.destPath);
          },
        });
        return;
      }
      openConfirmDialog({
        title: "确认覆盖远程文件？",
        message: `远程目录已存在同名项 “${entry.name}”，上传将覆盖目标内容（写入临时文件并校验后再替换）。`,
        detail: joinRemotePath(opRemotePath || "/", entry.name),
        confirmLabel: "覆盖上传",
        tone: "warning",
        onConfirm: async () => {
          await runUpload(entry, opConnId, opRemotePath);
        },
      });
      return;
    }
    void runUpload(entry, opConnId, opRemotePath);
  };

  const executeDirDownload = async (
    entry: SftpEntry,
    opConnId: string,
    opLocalPath: string,
    dest: string,
    strategy: "rename" | "skip" | "overwrite"
  ) => {
    if (activeConnIdRef.current !== opConnId || !isConnectedRef.current) {
      pushToast("warning", "活动主机已切换，已取消先前的下载操作。");
      return;
    }
    try {
      const count = await api.sftpDownloadDir(opConnId, entry.path, dest, strategy);
      pushToast("success", t("sftp.dirDownloadDone", { name: entry.name, count }));
      void loadLocal(opLocalPath, opLocalPath);
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const runDownload = async (
    entry: SftpEntry,
    opConnId = connId,
    opLocalPath = localPath,
    destOverride?: string
  ) => {
    if (!opConnId || !isConnectedRef.current) return;
    if (activeConnIdRef.current !== opConnId) {
      pushToast("warning", "活动主机已切换，已取消先前的下载操作。");
      return;
    }
    if (!opLocalPath.trim()) {
      pushToast("warning", "本地目录尚未就绪，已取消下载。");
      return;
    }
    const dest = destOverride ?? joinLocalPath(opLocalPath, entry.name);
    try {
      if (entry.isDir) {
        const report = await api.sftpInspectDirDownloadConflicts(opConnId, entry.path, dest);
        if (activeConnIdRef.current !== opConnId || !isConnectedRef.current) {
          return;
        }
        if (report.conflicts.length > 0) {
          const hasHardDirConflict = report.conflicts.some(
            (c) => c.kind === "case_collision" || c.kind === "type_mismatch"
          );
          const detailLines = report.conflicts
            .slice(0, 6)
            .map((c) => {
              const tag =
                c.kind === "case_collision"
                  ? "[大小写重名]"
                  : c.kind === "type_mismatch"
                    ? "[文件/目录类型冲突]"
                    : "[本地已存在]";
              return `${tag} ${c.remotePath} → ${c.localPath}`;
            })
            .join("\n");
          openConfirmDialog({
            title: hasHardDirConflict
              ? "检测到文件夹下载重名冲突"
              : "确认覆盖本地文件夹内的同名文件？",
            message: hasHardDirConflict
              ? `远程目录 “${entry.name}” 内发现 ${report.conflicts.length} 处冲突（含目录内大小写重名或文件/目录类型冲突），为防止互相覆盖请选择处理方式：`
              : `远程目录 “${entry.name}” 与本地目录存在 ${report.conflicts.length} 个同名文件，请选择直接覆盖或自动重命名保留原文件：`,
            detail: detailLines,
            confirmLabel: hasHardDirConflict ? "自动重命名并下载" : "覆盖已有文件",
            secondaryLabel: hasHardDirConflict ? "跳过冲突项" : "自动重命名并下载",
            secondaryTone: "neutral",
            tone: "warning",
            onConfirm: async () => {
              await executeDirDownload(
                entry,
                opConnId,
                opLocalPath,
                dest,
                hasHardDirConflict ? "rename" : "overwrite"
              );
            },
            onSecondary: async () => {
              await executeDirDownload(
                entry,
                opConnId,
                opLocalPath,
                dest,
                hasHardDirConflict ? "skip" : "rename"
              );
            },
          });
          return;
        }
        await executeDirDownload(entry, opConnId, opLocalPath, dest, "rename");
      } else {
        await api.sftpDownload(opConnId, entry.path, dest);
        pushToast("info", t("sftp.downloadStarted", { name: entry.name }));
        scheduleLocalRefresh(opLocalPath, 800);
      }
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const handleDownload = (entry: SftpEntry) => {
    if (!connId || !isConnected || !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)) {
      return;
    }
    const localGuard = canStartLocalDownload({
      localPath: localPathRef.current,
      loadingLocal: loadingLocalRef.current,
      localLoadError: localLoadErrorRef.current,
      pendingLocalNavPath: pendingLocalNavPathRef.current,
    });
    if (!localGuard.ok) {
      pushToast("warning", localGuard.reason ?? "本地目录尚未就绪，无法下载。");
      return;
    }
    const opConnId = connId;
    const opLocalPath = localPathRef.current;
    const caseInsensitive = isCaseInsensitiveLocalPath(opLocalPath);
    const existingLocal = localEntries.find((l) =>
      caseInsensitive
        ? l.name.toLowerCase() === entry.name.toLowerCase()
        : l.name === entry.name
    );
    if (existingLocal) {
      if (existingLocal.isDir !== entry.isDir) {
        const occupied = new Set(
          localEntries.map((l) =>
            normalizeTransferTargetKey(joinLocalPath(opLocalPath, l.name), caseInsensitive)
          )
        );
        const renamed = generateUniqueTransferName(
          entry.name,
          opLocalPath,
          occupied,
          joinLocalPath,
          caseInsensitive
        );
        openConfirmDialog({
          title: "检测到本地同名类型冲突（禁止覆盖目录）",
          message: existingLocal.isDir
            ? `本地目录已存在同名文件夹 “${existingLocal.name}”，禁止用普通文件覆盖目录。是否自动重命名为 “${renamed.name}” 后下载？`
            : `本地目录已存在同名文件 “${existingLocal.name}”，禁止用文件夹直接覆盖文件。是否自动重命名为 “${renamed.name}” 后下载？`,
          detail: renamed.destPath,
          confirmLabel: "自动重命名并下载",
          tone: "warning",
          onConfirm: async () => {
            await runDownload(entry, opConnId, opLocalPath, renamed.destPath);
          },
        });
        return;
      }
      if (entry.isDir) {
        // Same-name local directory already exists: go directly into conflict inspection so the
        // user gets ONE authoritative folder conflict dialog instead of two stacked dialogs (#9).
        void runDownload(entry, opConnId, opLocalPath);
        return;
      }
      openConfirmDialog({
        title: "确认覆盖本地文件？",
        message: `本地目录已存在同名项 “${entry.name}”，下载将覆盖目标内容（写入临时文件并校验后再替换）。`,
        detail: joinLocalPath(opLocalPath, entry.name),
        confirmLabel: "覆盖下载",
        tone: "warning",
        onConfirm: async () => {
          await runDownload(entry, opConnId, opLocalPath);
        },
      });
      return;
    }
    void runDownload(entry, opConnId, opLocalPath);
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

  const runBatchDownload = async (
    planned: { item: SftpEntry; name: string; destPath: string }[],
    opConnId = connId,
    opLocalPath = localPath,
    dirStrategy: "rename" | "skip" | "overwrite" = "rename"
  ) => {
    if (!opConnId || !isConnectedRef.current || planned.length === 0) return;
    if (activeConnIdRef.current !== opConnId) {
      pushToast("warning", "活动主机已切换，已取消先前的批量下载。");
      return;
    }
    setBatchBusy(true);
    try {
      for (const { item: entry, destPath: dest } of planned) {
        if (entry.isDir) {
          await api.sftpDownloadDir(opConnId, entry.path, dest, dirStrategy);
        } else {
          await api.sftpDownload(opConnId, entry.path, dest);
        }
      }
      pushToast("success", t("sftp.batchDownloadDone", { count: planned.length }));
      if (activeConnIdRef.current === opConnId) {
        setSelectedRemotePaths([]);
      }
      scheduleLocalRefresh(opLocalPath, 600);
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchDownload = () => {
    if (
      !connId ||
      !isConnected ||
      selectedRemotePaths.length === 0 ||
      !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)
    ) {
      return;
    }
    const localGuard = canStartLocalDownload({
      localPath: localPathRef.current,
      loadingLocal: loadingLocalRef.current,
      localLoadError: localLoadErrorRef.current,
      pendingLocalNavPath: pendingLocalNavPathRef.current,
    });
    if (!localGuard.ok) {
      pushToast("warning", localGuard.reason ?? "本地目录尚未就绪，无法批量下载。");
      return;
    }
    const opConnId = connId;
    const opLocalPath = localPathRef.current;
    const targets = remoteEntries.filter((e) => selectedRemotePaths.includes(e.path));
    const items = targets.map((entry) => ({
      item: entry,
      name: entry.name,
      destPath: joinLocalPath(opLocalPath, entry.name),
      isDir: entry.isDir,
    }));
    const caseInsensitive = isCaseInsensitiveLocalPath(opLocalPath);
    const activeTargets = transfersRef.current
      .filter(
        (tr) =>
          tr.direction === "download" &&
          (tr.status === "queued" || tr.status === "running" || tr.status === "paused")
      )
      .map((tr) => tr.localPath);
    const existingLocalEntries = localEntries.map((l) => ({ name: l.name, isDir: l.isDir }));
    const analysis = analyzeTransferBatchConflicts({
      items,
      destDir: opLocalPath,
      existingEntries: existingLocalEntries,
      activeTransferTargetPaths: activeTargets,
      joinDest: joinLocalPath,
      caseInsensitive,
    });
    if (analysis.hasConflicts) {
      const hasHardConflict =
        analysis.typeMismatches.length > 0 ||
        analysis.batchDuplicates.length > 0 ||
        analysis.inFlightConflicts.length > 0;
      const detailLines = analysis.allConflicts
        .slice(0, 6)
        .map((c) => {
          const tag =
            c.kind === "type_mismatch"
              ? "[文件/目录类型冲突]"
              : c.kind === "duplicate_in_batch"
                ? "[批内重名]"
                : c.kind === "in_flight"
                  ? "[正在传输]"
                  : "[已存在]";
          return `${tag} ${c.destPath}`;
        })
        .join("\n");
      openConfirmDialog({
        title: hasHardConflict ? "检测到批量下载目标冲突" : "确认覆盖本地同名文件？",
        message: hasHardConflict
          ? `本次批量下载存在 ${analysis.typeMismatches.length} 处文件/目录类型冲突、${analysis.batchDuplicates.length} 处批内重名与 ${analysis.inFlightConflicts.length} 处正在写入的任务冲突（禁止用文件覆盖目录），请选择自动重命名或跳过冲突项：`
          : `本次批量下载中有 ${analysis.existingConflicts.length} 个项目在本地目录已存在同名项，请选择处理方式：`,
        detail: detailLines,
        confirmLabel: hasHardConflict ? "自动重命名并下载" : "覆盖下载",
        secondaryLabel: hasHardConflict ? "跳过冲突项" : "自动重命名",
        secondaryTone: "neutral",
        tone: "warning",
        onConfirm: async () => {
          const resolved = resolveTransferBatchWithStrategy({
            items,
            strategy: hasHardConflict ? "rename" : "overwrite",
            destDir: opLocalPath,
            existingEntries: existingLocalEntries,
            activeTransferTargetPaths: activeTargets,
            joinDest: joinLocalPath,
            caseInsensitive,
          });
          await runBatchDownload(
            resolved,
            opConnId,
            opLocalPath,
            hasHardConflict ? "rename" : "overwrite"
          );
        },
        onSecondary: async () => {
          const resolved = resolveTransferBatchWithStrategy({
            items,
            strategy: hasHardConflict ? "skip" : "rename",
            destDir: opLocalPath,
            existingEntries: existingLocalEntries,
            activeTransferTargetPaths: activeTargets,
            joinDest: joinLocalPath,
            caseInsensitive,
          });
          await runBatchDownload(
            resolved,
            opConnId,
            opLocalPath,
            hasHardConflict ? "skip" : "rename"
          );
        },
      });
      return;
    }
    void runBatchDownload(items, opConnId, opLocalPath);
  };

  const handleBatchDeleteRemote = () => {
    if (
      !connId ||
      selectedRemotePaths.length === 0 ||
      !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)
    ) {
      return;
    }
    const opConnId = connId;
    const opRemotePath = remotePath;
    const targets = remoteEntries.filter((e) => selectedRemotePaths.includes(e.path));
    openConfirmDialog({
      title: t("sftp.batchDeleteTitle"),
      message: t("sftp.batchDeleteConfirm", { count: targets.length }),
      detail: targets.map((x) => x.name).slice(0, 6).join(", "),
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        if (activeConnIdRef.current !== opConnId || !isConnectedRef.current) {
          pushToast("warning", "活动主机已切换，已取消先前的批量删除操作。");
          return;
        }
        setBatchBusy(true);
        try {
          for (const entry of targets) {
            await api.sftpDeleteRemoteRecursive(opConnId, entry.path, entry.isDir);
          }
          if (activeConnIdRef.current === opConnId) {
            setSelectedRemotePaths([]);
          }
          if (
            shouldRunDeferredRefresh(
              opConnId,
              opRemotePath,
              activeConnIdRef.current,
              remotePathRef.current,
              pendingRemoteNavRef.current
            )
          ) {
            await loadRemote(opRemotePath, true, opConnId, opRemotePath);
          }
          pushToast("success", t("sftp.batchDeleteDone", { count: targets.length }));
        } catch (err) {
          pushToast("error", t("sftp.opFailed", { err: String(err) }));
        } finally {
          setBatchBusy(false);
        }
      },
    });
  };

  const runBatchUpload = async (
    targets: SftpEntry[],
    opConnId = connId,
    opRemotePath = remotePath
  ) => {
    if (!opConnId || !isConnectedRef.current || targets.length === 0) return;
    if (activeConnIdRef.current !== opConnId) {
      pushToast("warning", "活动主机已切换，已取消先前的批量上传。");
      return;
    }
    setBatchBusy(true);
    try {
      for (const entry of targets) {
        const dest = joinRemotePath(opRemotePath || "/", entry.name);
        if (entry.isDir) {
          await api.sftpUploadDir(opConnId, entry.path, dest);
        } else {
          await api.sftpUpload(opConnId, entry.path, dest);
        }
      }
      pushToast("success", t("sftp.batchUploadDone", { count: targets.length }));
      setSelectedLocalPaths([]);
      scheduleRemoteRefresh(opConnId, opRemotePath, 600);
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchUpload = () => {
    if (
      !connId ||
      !isConnected ||
      selectedLocalPaths.length === 0 ||
      !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)
    ) {
      return;
    }
    const opConnId = connId;
    const opRemotePath = remotePath;
    const targets = localEntries.filter((e) => selectedLocalPaths.includes(e.path));
    const items = targets.map((entry) => ({
      item: entry,
      name: entry.name,
      destPath: joinRemotePath(opRemotePath, entry.name),
      isDir: entry.isDir,
    }));
    const activeTargets = transfersRef.current
      .filter(
        (tr) =>
          tr.direction === "upload" &&
          tr.connectionId === opConnId &&
          (tr.status === "queued" || tr.status === "running" || tr.status === "paused")
      )
      .map((tr) => tr.remotePath);
    const existingRemoteEntries = remoteEntries.map((r) => ({ name: r.name, isDir: r.isDir }));
    const analysis = analyzeTransferBatchConflicts({
      items,
      destDir: opRemotePath,
      existingEntries: existingRemoteEntries,
      activeTransferTargetPaths: activeTargets,
      joinDest: joinRemotePath,
      caseInsensitive: false,
    });
    const runPlannedUpload = async (planned: { item: SftpEntry; name: string; destPath: string }[]) => {
      if (planned.length === 0) return;
      const renamedTargets = planned.map((p) => ({ ...p.item, name: p.name }));
      await runBatchUpload(renamedTargets, opConnId, opRemotePath);
    };
    if (analysis.hasConflicts) {
      const hasHardConflict =
        analysis.typeMismatches.length > 0 ||
        analysis.batchDuplicates.length > 0 ||
        analysis.inFlightConflicts.length > 0;
      openConfirmDialog({
        title: hasHardConflict ? "检测到批量上传目标冲突" : "确认覆盖远程同名文件？",
        message: hasHardConflict
          ? `本次批量上传存在 ${analysis.typeMismatches.length} 处文件/目录类型冲突、${analysis.batchDuplicates.length} 处批内重名与 ${analysis.inFlightConflicts.length} 处正在传输的任务冲突（禁止用文件覆盖目录），请选择自动重命名或跳过冲突项：`
          : `本次批量上传中有 ${analysis.existingConflicts.length} 个项目在远程目录已存在同名项，请选择处理方式：`,
        detail: analysis.allConflicts
          .slice(0, 6)
          .map((c) => `${c.kind === "type_mismatch" ? "[文件/目录类型冲突] " : ""}${c.destPath}`)
          .join("\n"),
        confirmLabel: hasHardConflict ? "自动重命名并上传" : "覆盖上传",
        secondaryLabel: hasHardConflict ? "跳过冲突项" : "自动重命名",
        secondaryTone: "neutral",
        tone: "warning",
        onConfirm: async () => {
          const resolved = resolveTransferBatchWithStrategy({
            items,
            strategy: hasHardConflict ? "rename" : "overwrite",
            destDir: opRemotePath,
            existingEntries: existingRemoteEntries,
            activeTransferTargetPaths: activeTargets,
            joinDest: joinRemotePath,
            caseInsensitive: false,
          });
          await runPlannedUpload(resolved);
        },
        onSecondary: async () => {
          const resolved = resolveTransferBatchWithStrategy({
            items,
            strategy: hasHardConflict ? "skip" : "rename",
            destDir: opRemotePath,
            existingEntries: existingRemoteEntries,
            activeTransferTargetPaths: activeTargets,
            joinDest: joinRemotePath,
            caseInsensitive: false,
          });
          await runPlannedUpload(resolved);
        },
      });
      return;
    }
    void runBatchUpload(targets, opConnId, opRemotePath);
  };

  const handleEditRemote = async (entry: SftpEntry) => {
    if (
      !connId ||
      entry.isDir ||
      !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)
    ) {
      return;
    }
    const opConnId = connId;
    try {
      const file = await api.sftpReadText(opConnId, entry.path);
      if (activeConnIdRef.current !== opConnId) return;
      setRemoteEditor({
        connectionId: opConnId,
        remotePath: entry.path,
        fileName: entry.name,
        content: file.content,
        readOnly: file.readOnly,
        truncated: file.truncated,
        invalidUtf8: file.invalidUtf8,
        sizeBytes: file.sizeBytes,
        maxBytes: file.maxBytes,
        readOnlyReason: file.reason ?? null,
      });
      if (file.readOnly) {
        pushToast(
          "warning",
          file.reason ||
            "文件过大或含非 UTF-8 字节，已以只读模式打开以防覆盖截断。"
        );
      }
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const handleDeleteRemote = (entry: SftpEntry) => {
    if (!connId || !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)) return;
    const opConnId = connId;
    const opRemotePath = remotePath;
    openConfirmDialog({
      title: t("sftp.deleteTitle"),
      message: t("sftp.deleteConfirm", { name: entry.name }),
      detail: entry.path,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        if (activeConnIdRef.current !== opConnId || !isConnectedRef.current) {
          pushToast("warning", "活动主机已切换，已取消先前的删除操作。");
          return;
        }
        try {
          await api.sftpDeleteRemoteRecursive(opConnId, entry.path, entry.isDir);
          if (
            shouldRunDeferredRefresh(
              opConnId,
              opRemotePath,
              activeConnIdRef.current,
              remotePathRef.current,
              pendingRemoteNavRef.current
            )
          ) {
            await loadRemote(opRemotePath, true, opConnId, opRemotePath);
          }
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
    if (
      !connId ||
      !nextName ||
      nextName === entry.name ||
      !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)
    ) {
      return;
    }
    const opConnId = connId;
    const opRemotePath = remotePath;
    try {
      const newPath = joinRemotePath(parentRemotePath(entry.path), nextName);
      await api.sftpRenameRemote(opConnId, entry.path, newPath);
      if (
        shouldRunDeferredRefresh(
          opConnId,
          opRemotePath,
          activeConnIdRef.current,
          remotePathRef.current,
          pendingRemoteNavRef.current
        )
      ) {
        await loadRemote(opRemotePath, true, opConnId, opRemotePath);
      }
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const handleCreateRemoteDir = async () => {
    const name = newDirName.trim();
    setCreatingDir(false);
    setNewDirName("");
    if (
      !connId ||
      !name ||
      !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)
    ) {
      return;
    }
    const opConnId = connId;
    const opRemotePath = remotePath;
    try {
      await api.sftpMkdirRemote(opConnId, joinRemotePath(opRemotePath, name));
      if (
        shouldRunDeferredRefresh(
          opConnId,
          opRemotePath,
          activeConnIdRef.current,
          remotePathRef.current,
          pendingRemoteNavRef.current
        )
      ) {
        await loadRemote(opRemotePath, true, opConnId, opRemotePath);
      }
    } catch (err) {
      pushToast("error", t("sftp.opFailed", { err: String(err) }));
    }
  };

  const handleDeleteLocal = (entry: SftpEntry) => {
    const opLocalPath = localPath;
    openConfirmDialog({
      title: t("sftp.deleteTitle"),
      message: t("sftp.deleteConfirm", { name: entry.name }),
      detail: entry.path,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await api.sftpDeleteLocal(entry.path, entry.isDir);
          await loadLocal(opLocalPath, opLocalPath);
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

  // Native OS file drag-and-drop upload directly into the SFTP Remote pane (#3/#4)
  useEffect(() => {
    if (!isTauriRuntime() || !isConnected || !connId) {
      setOsDragOverRemote(false);
      return;
    }
    const binding = createAsyncListenerBinding();
    const win = getCurrentWindow();
    void win
      .onDragDropEvent((ev) => {
        if (binding.isDisposed()) return;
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

          // Always read LIVE active connection and remote directory at drop time (never stale closure) (#3)
          const opConnId = activeConnIdRef.current;
          const opRemotePath = remotePathRef.current;
          if (!opConnId || !isConnectedRef.current || opConnId !== connId) return;
          if (pendingRemoteNavRef.current !== null) {
            pushToast("warning", "远程目录正在切换中，请等待目录加载完成后再拖放上传。");
            return;
          }
          if (!canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, opConnId)) return;

          const dropItems = payload.paths
            .map((localFile) => {
              const name = localFile.split(/[\\/]/).pop();
              if (!name) return null;
              return { item: localFile, name, destPath: joinRemotePath(opRemotePath, name) };
            })
            .filter((x): x is { item: string; name: string; destPath: string } => Boolean(x));
          if (dropItems.length === 0) return;

          const existingRemoteEntries = remoteEntriesRef.current.map((e) => ({
            name: e.name,
            isDir: e.isDir,
          }));
          const activeTargets = transfersRef.current
            .filter(
              (tr) =>
                tr.direction === "upload" &&
                tr.connectionId === opConnId &&
                (tr.status === "queued" || tr.status === "running" || tr.status === "paused")
            )
            .map((tr) => tr.remotePath);

          const analysis = analyzeTransferBatchConflicts({
            items: dropItems.map((d) => ({ ...d, isDir: false })),
            destDir: opRemotePath,
            existingEntries: existingRemoteEntries,
            activeTransferTargetPaths: activeTargets,
            joinDest: joinRemotePath,
            caseInsensitive: false,
          });

          const executeDropUpload = async (
            planned: { item: string; name: string; destPath: string }[]
          ) => {
            if (planned.length === 0) return;
            if (activeConnIdRef.current !== opConnId || !isConnectedRef.current) {
              pushToast("warning", "活动主机已切换，已取消先前的拖放上传。");
              return;
            }
            let queued = 0;
            let failed = 0;
            for (const entry of planned) {
              try {
                await api.sftpUpload(opConnId, entry.item, entry.destPath);
                queued++;
              } catch (err) {
                failed++;
                pushToast("error", t("sftp.opFailed", { err: String(err) }));
              }
            }
            if (queued > 0) {
              pushToast(
                failed > 0 ? "warning" : "success",
                failed > 0
                  ? `${t("sftp.dropUploadQueued", { count: queued })}（${failed} 个失败）`
                  : t("sftp.dropUploadQueued", { count: queued })
              );
              void refreshTransfers();
              scheduleRemoteRefresh(opConnId, opRemotePath, 1200);
            }
          };

          if (analysis.hasConflicts) {
            const hasHardConflict =
              analysis.typeMismatches.length > 0 ||
              analysis.batchDuplicates.length > 0 ||
              analysis.inFlightConflicts.length > 0;
            const detailLines = analysis.allConflicts
              .slice(0, 6)
              .map((c) => {
                const tag =
                  c.kind === "type_mismatch"
                    ? "[文件/目录类型冲突]"
                    : c.kind === "duplicate_in_batch"
                      ? "[批内重名]"
                      : c.kind === "in_flight"
                        ? "[正在传输]"
                        : "[已存在]";
                return `${tag} ${c.destPath}`;
              })
              .join("\n");
            openConfirmDialog({
              title: hasHardConflict ? "检测到拖放上传目标冲突" : "确认覆盖远端文件",
              message: hasHardConflict
                ? `本次拖放包含 ${analysis.typeMismatches.length} 处文件/目录类型冲突、${analysis.batchDuplicates.length} 处批内同名文件与 ${analysis.inFlightConflicts.length} 处正在传输的任务冲突（禁止用文件覆盖目录），请选择自动重命名或跳过冲突项：`
                : analysis.existingConflicts.length === 1
                  ? `远端目录已存在同名文件 "${analysis.existingConflicts[0]!.name}"，请选择覆盖或自动重命名：`
                  : `远端目录已存在 ${analysis.existingConflicts.length} 个同名文件，请选择覆盖或自动重命名：`,
              detail: detailLines,
              confirmLabel: hasHardConflict ? "自动重命名并上传" : "覆盖上传",
              secondaryLabel: hasHardConflict ? "跳过冲突项" : "自动重命名",
              secondaryTone: "neutral",
              tone: "warning",
              onConfirm: () => {
                const resolved = resolveTransferBatchWithStrategy({
                  items: dropItems.map((d) => ({ ...d, isDir: false })),
                  strategy: hasHardConflict ? "rename" : "overwrite",
                  destDir: opRemotePath,
                  existingEntries: existingRemoteEntries,
                  activeTransferTargetPaths: activeTargets,
                  joinDest: joinRemotePath,
                  caseInsensitive: false,
                });
                void executeDropUpload(resolved);
              },
              onSecondary: () => {
                const resolved = resolveTransferBatchWithStrategy({
                  items: dropItems.map((d) => ({ ...d, isDir: false })),
                  strategy: hasHardConflict ? "skip" : "rename",
                  destDir: opRemotePath,
                  existingEntries: existingRemoteEntries,
                  activeTransferTargetPaths: activeTargets,
                  joinDest: joinRemotePath,
                  caseInsensitive: false,
                });
                void executeDropUpload(resolved);
              },
            });
          } else {
            void executeDropUpload(dropItems);
          }
        }
      })
      .then((fn) => {
        binding.attach(fn);
      })
      .catch(() => {});
    return () => {
      binding.dispose();
    };
  }, [isConnected, connId, openConfirmDialog, pushToast, refreshTransfers, scheduleRemoteRefresh, t]);

  const localDownloadGuard = canStartLocalDownload({
    localPath,
    loadingLocal,
    localLoadError,
    pendingLocalNavPath: pendingLocalNavPathRef.current,
  });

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
                disabled={batchBusy || !localDownloadGuard.ok}
                title={localDownloadGuard.ok ? t("sftp.batchDownload") : localDownloadGuard.reason ?? undefined}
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

        {localLoadError && (
          <div className="shrink-0 border-b border-error/40 bg-error/10 px-2 py-1 text-[0.6562rem] text-error">
            本地目录加载失败：{localLoadError}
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
                    disabled={!localDownloadGuard.ok}
                    title={localDownloadGuard.ok ? t("sftp.downloadToLocal") : localDownloadGuard.reason ?? undefined}
                    onClick={() => void handleDownload(entry)}
                    className="rounded-sm p-0.5 text-text-secondary hover:bg-panel hover:text-success disabled:opacity-40"
                  >
                    <Download className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title={t("sftp.chmod")}
                    onClick={() => {
                      if (!connId || !canOperateOnRemoteEntry(remoteLoadedConnIdRef.current, connId)) {
                        return;
                      }
                      setChmodModal({
                        connectionId: connId,
                        remotePath: entry.path,
                        fileName: entry.name,
                        currentMode: entry.permissions,
                      });
                    }}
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
        {localLoadError && (
          <div className="shrink-0 border-b border-error/40 bg-error/10 px-2 py-1 text-[0.6562rem] text-error">
            本地目录加载失败：{localLoadError}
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
