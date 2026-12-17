import React, { useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileCode2,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  Play,
  Plus,
  Search,
  Server,
  Trash2,
  Upload,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { getEnvMeta } from "../../lib/safety";
import { api } from "../../lib/tauri";
import {
  applyTreeDrop,
  isGroupDescendant,
  type TreeDragItem,
  type TreeDropTarget,
} from "../../lib/treeReorder";
import { useAppStore } from "../../store/useAppStore";
import type { Session, SessionGroup } from "../../types";

interface ActiveDragState {
  item: TreeDragItem;
  label: string;
  x: number;
  y: number;
}

export const SessionTree: React.FC = () => {
  const { t } = useI18n();
  const groups = useAppStore((s) => s.groups);
  const sessions = useAppStore((s) => s.sessions);
  const saveGroup = useAppStore((s) => s.saveGroup);
  const deleteGroup = useAppStore((s) => s.deleteGroup);
  const deleteSession = useAppStore((s) => s.deleteSession);
  const toggleGroupCollapsed = useAppStore((s) => s.toggleGroupCollapsed);
  const reorderTree = useAppStore((s) => s.reorderTree);
  const openSessionInTab = useAppStore((s) => s.openSessionInTab);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const setSshConfigImportOpen = useAppStore((s) => s.setSshConfigImportOpen);
  const setSessionsAndGroups = useAppStore((s) => s.setSessionsAndGroups);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);
  const pushToast = useAppStore((s) => s.pushToast);

  const [filter, setFilter] = useState("");
  const [creatingGroupParent, setCreatingGroupParent] = useState<string | null | undefined>(
    undefined
  );
  const [newGroupName, setNewGroupName] = useState("");
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renamingGroupName, setRenamingGroupName] = useState("");
  const [activeDrag, setActiveDrag] = useState<ActiveDragState | null>(null);
  const [dropTarget, setDropTarget] = useState<TreeDropTarget | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const treeScrollRef = useRef<HTMLDivElement>(null);
  const suppressNextClickRef = useRef(false);

  const filteredSessions = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.username.toLowerCase().includes(q)
    );
  }, [sessions, filter]);

  const startPointerDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    item: TreeDragItem,
    label: string
  ) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest("button, input, textarea, select")) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let started = false;
    let latestDrop: TreeDropTarget | null = null;

    const resolveDropTarget = (clientX: number, clientY: number): TreeDropTarget | null => {
      const container = treeScrollRef.current;
      if (!container) return null;
      const cRect = container.getBoundingClientRect();
      if (
        clientX < cRect.left ||
        clientX > cRect.right ||
        clientY < cRect.top ||
        clientY > cRect.bottom
      ) {
        return null;
      }

      // Gentle auto-scroll near top/bottom edges
      if (clientY - cRect.top < 24) {
        container.scrollTop -= 8;
      } else if (cRect.bottom - clientY < 24) {
        container.scrollTop += 8;
      }

      const elements = document.elementsFromPoint(clientX, clientY);
      const currentGroups = useAppStore.getState().groups;

      for (const el of elements) {
        if (!(el instanceof HTMLElement)) continue;
        if (!container.contains(el)) continue;
        const kind = el.dataset.treeDropKind;
        const id = el.dataset.treeDropId;
        if (!kind || !id) continue;

        const rect = el.getBoundingClientRect();
        if (kind === "item") {
          if (item.kind === "item" && item.id === id) return null;
          const pos = clientY < rect.top + rect.height / 2 ? "before" : "after";
          return { kind: "item", id, position: pos };
        }
        if (kind === "group") {
          if (item.kind === "group") {
            if (item.id === id || isGroupDescendant(currentGroups, id, item.id)) {
              return null;
            }
            const rel = (clientY - rect.top) / Math.max(1, rect.height);
            const pos = rel < 0.25 ? "before" : rel > 0.75 ? "after" : "inside";
            return { kind: "group", id, position: pos };
          }
          return { kind: "group", id, position: "inside" };
        }
      }

      return { kind: "root" };
    };

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!started) {
        if (Math.hypot(dx, dy) < 5) return;
        started = true;
        suppressNextClickRef.current = true;
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
      }
      latestDrop = resolveDropTarget(moveEvent.clientX, moveEvent.clientY);
      setActiveDrag({ item, label, x: moveEvent.clientX, y: moveEvent.clientY });
      setDropTarget(latestDrop);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setActiveDrag(null);
      setDropTarget(null);
      if (started) {
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 80);
      }
    };

    const onUp = () => {
      const drop = latestDrop;
      const didStart = started;
      cleanup();
      if (!didStart || !drop) return;
      const state = useAppStore.getState();
      const result = applyTreeDrop(state.groups, state.sessions, item, drop);
      if (result.changed) {
        void reorderTree(result.groups, result.items);
      }
    };

    const onCancel = () => {
      cleanup();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const handleCreateGroup = async (parentId: string | null) => {
    const name = newGroupName.trim();
    if (!name) {
      setCreatingGroupParent(undefined);
      return;
    }
    await saveGroup({
      id: "",
      name,
      parentId,
      sortOrder: groups.filter((g) => g.parentId === parentId).length,
      collapsed: false,
    });
    setNewGroupName("");
    setCreatingGroupParent(undefined);
  };

  const handleRenameGroup = async (group: SessionGroup) => {
    const name = renamingGroupName.trim();
    if (name && name !== group.name) {
      await saveGroup({ ...group, name });
    }
    setRenamingGroupId(null);
  };

  const handleExportJson = async () => {
    try {
      const defaultName = `nebula-ssh-sessions-${new Date().toISOString().slice(0, 10)}.json`;
      const pickedPath = await api.pickSavePath(t("sidebar.exportJson"), defaultName);
      if (pickedPath === null) return;
      const savedPath = await api.exportSessionsToFile(pickedPath);
      pushToast("success", t("sidebar.exportSuccess"), {
        detail: savedPath,
        actionLabel: t("sidebar.openFileLocation"),
        durationMs: 9000,
        onClick: () => {
          void api.revealInFolder(savedPath).catch((e) => {
            pushToast("error", t("sidebar.openFolderFailed", { err: String(e) }));
          });
        },
      });
    } catch (err) {
      pushToast("error", t("sidebar.exportFailed", { err: String(err) }));
    }
  };

  const handleImportJsonFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      const res = await api.importSessionsJson(content);
      setSessionsAndGroups(res.groups, res.sessions);
      pushToast(
        "success",
        t("sidebar.importSuccess", { sessions: res.sessions.length, groups: res.groups.length })
      );
    } catch (err) {
      pushToast("error", t("sidebar.importFailed", { err: String(err) }));
    } finally {
      e.target.value = "";
    }
  };

  const renderGroupNode = (group: SessionGroup, depth: number) => {
    const childGroups = groups
      .filter((g) => g.parentId === group.id)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const childSessions = filteredSessions
      .filter((s) => s.groupId === group.id)
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const isDraggingThis = activeDrag?.item.kind === "group" && activeDrag.item.id === group.id;
    const isDropInside =
      dropTarget?.kind === "group" &&
      dropTarget.id === group.id &&
      dropTarget.position === "inside";
    const isDropBefore =
      dropTarget?.kind === "group" &&
      dropTarget.id === group.id &&
      dropTarget.position === "before";
    const isDropAfter =
      dropTarget?.kind === "group" &&
      dropTarget.id === group.id &&
      dropTarget.position === "after";

    return (
      <div key={group.id}>
        <div
          data-tree-drop-kind="group"
          data-tree-drop-id={group.id}
          onPointerDown={(e) => startPointerDrag(e, { kind: "group", id: group.id }, group.name)}
          style={{ paddingLeft: 8 + depth * 14 }}
          className={`group relative flex h-7 cursor-pointer select-none items-center gap-1 pr-1.5 text-xs ${
            isDraggingThis ? "opacity-40" : ""
          } ${
            isDropInside
              ? "bg-accent/20 text-text-primary ring-1 ring-inset ring-accent"
              : "text-text-secondary hover:bg-hover"
          }`}
          onClick={() => {
            if (suppressNextClickRef.current) return;
            void toggleGroupCollapsed(group.id);
          }}
        >
          {isDropBefore && (
            <div className="pointer-events-none absolute left-2 right-2 top-0 z-10 h-0.5 bg-accent">
              <span className="absolute -left-1 -top-[3px] h-2 w-2 rounded-full bg-accent" />
            </div>
          )}
          {isDropAfter && (
            <div className="pointer-events-none absolute bottom-0 left-2 right-2 z-10 h-0.5 bg-accent">
              <span className="absolute -left-1 -top-[3px] h-2 w-2 rounded-full bg-accent" />
            </div>
          )}
          {group.collapsed ? (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          )}
          {group.collapsed ? (
            <Folder className="h-3.5 w-3.5 shrink-0 text-accent" />
          ) : (
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-accent" />
          )}
          {renamingGroupId === group.id ? (
            <input
              autoFocus
              value={renamingGroupName}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setRenamingGroupName(e.target.value)}
              onBlur={() => void handleRenameGroup(group)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleRenameGroup(group);
                if (e.key === "Escape") setRenamingGroupId(null);
              }}
              className="min-w-0 flex-1 rounded-sm border border-accent bg-app px-1 py-0.5 text-xs text-text-primary"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate font-medium text-text-primary">
              {group.name}
            </span>
          )}

          <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
            <button
              type="button"
              title={t("sidebar.newSessionInGroup")}
              onClick={(e) => {
                e.stopPropagation();
                openSessionModal(null, group.id);
              }}
              className="rounded-sm p-0.5 text-text-muted hover:bg-panel hover:text-text-primary"
            >
              <Plus className="h-3 w-3" />
            </button>
            <button
              type="button"
              title={t("sidebar.newSubgroup")}
              onClick={(e) => {
                e.stopPropagation();
                setCreatingGroupParent(group.id);
                setNewGroupName("");
              }}
              className="rounded-sm p-0.5 text-text-muted hover:bg-panel hover:text-text-primary"
            >
              <FolderPlus className="h-3 w-3" />
            </button>
            <button
              type="button"
              title={t("common.rename")}
              onClick={(e) => {
                e.stopPropagation();
                setRenamingGroupId(group.id);
                setRenamingGroupName(group.name);
              }}
              className="rounded-sm p-0.5 text-text-muted hover:bg-panel hover:text-text-primary"
            >
              <Pencil className="h-3 w-3" />
            </button>
            <button
              type="button"
              title={t("sidebar.deleteGroup")}
              onClick={(e) => {
                e.stopPropagation();
                openConfirmDialog({
                  title: t("sidebar.deleteGroup"),
                  message: t("sidebar.deleteGroupConfirm", { name: group.name }),
                  confirmLabel: t("common.delete"),
                  tone: "danger",
                  onConfirm: async () => {
                    await deleteGroup(group.id);
                  },
                });
              }}
              className="rounded-sm p-0.5 text-text-muted hover:bg-panel hover:text-error"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        </div>

        {creatingGroupParent === group.id && (
          <div style={{ paddingLeft: 24 + depth * 14 }} className="py-1 pr-2">
            <input
              autoFocus
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              onBlur={() => void handleCreateGroup(group.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCreateGroup(group.id);
                if (e.key === "Escape") setCreatingGroupParent(undefined);
              }}
              placeholder={t("sidebar.groupNamePlaceholder")}
              className="w-full rounded-sm border border-accent bg-app px-2 py-0.5 text-xs text-text-primary"
            />
          </div>
        )}

        {!group.collapsed && (
          <div>
            {childGroups.map((cg) => renderGroupNode(cg, depth + 1))}
            {childSessions.map((s) => renderSessionNode(s, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const renderSessionNode = (session: Session, depth: number) => {
    const isDraggingThis = activeDrag?.item.kind === "item" && activeDrag.item.id === session.id;
    const isDropBefore =
      dropTarget?.kind === "item" &&
      dropTarget.id === session.id &&
      dropTarget.position === "before";
    const isDropAfter =
      dropTarget?.kind === "item" &&
      dropTarget.id === session.id &&
      dropTarget.position === "after";
    return (
      <div
        key={session.id}
        data-tree-drop-kind="item"
        data-tree-drop-id={session.id}
        onPointerDown={(e) => startPointerDrag(e, { kind: "item", id: session.id }, session.name)}
        onDoubleClick={() => {
          if (suppressNextClickRef.current) return;
          void openSessionInTab(session);
        }}
        style={{ paddingLeft: 12 + depth * 14 }}
        className={`group relative flex h-8 cursor-pointer select-none items-center gap-2 pr-1.5 text-xs hover:bg-hover ${
          isDraggingThis ? "opacity-40" : ""
        }`}
      >
        {isDropBefore && (
          <div className="pointer-events-none absolute left-2 right-2 top-0 z-10 h-0.5 bg-accent">
            <span className="absolute -left-1 -top-[3px] h-2 w-2 rounded-full bg-accent" />
          </div>
        )}
        {isDropAfter && (
          <div className="pointer-events-none absolute bottom-0 left-2 right-2 z-10 h-0.5 bg-accent">
            <span className="absolute -left-1 -top-[3px] h-2 w-2 rounded-full bg-accent" />
          </div>
        )}
        <Server className="h-3.5 w-3.5 shrink-0 text-text-muted group-hover:text-accent" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate font-medium text-text-primary">{session.name}</span>
            {(() => {
              const env = getEnvMeta(session.environment);
              return env ? (
                <span
                  className="shrink-0 rounded-sm px-1 py-0.2 text-[9px] font-bold leading-tight text-white"
                  style={{ backgroundColor: env.color }}
                >
                  {env.shortLabel}
                </span>
              ) : null;
            })()}
          </div>
          <div className="truncate text-[10px] text-text-muted">
            {session.username}@{session.host}:{session.port}
          </div>
        </div>
        <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
          <button
            type="button"
            title={t("common.connect")}
            onClick={(e) => {
              e.stopPropagation();
              void openSessionInTab(session);
            }}
            className="rounded-sm p-1 text-success hover:bg-panel"
          >
            <Play className="h-3 w-3" />
          </button>
          <button
            type="button"
            title={t("sidebar.editSession")}
            onClick={(e) => {
              e.stopPropagation();
              openSessionModal(session);
            }}
            className="rounded-sm p-1 text-text-muted hover:bg-panel hover:text-text-primary"
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            type="button"
            title={t("sidebar.deleteSession")}
            onClick={(e) => {
              e.stopPropagation();
              openConfirmDialog({
                title: t("sidebar.deleteSession"),
                message: t("sidebar.deleteSessionConfirm", { name: session.name }),
                detail: `${session.username}@${session.host}:${session.port}`,
                confirmLabel: t("common.delete"),
                tone: "danger",
                onConfirm: async () => {
                  try {
                    await deleteSession(session.id);
                    pushToast("success", t("sidebar.sessionDeleted"));
                  } catch (err) {
                    pushToast("error", String(err));
                  }
                },
              });
            }}
            className="rounded-sm p-1 text-text-muted hover:bg-panel hover:text-error"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      </div>
    );
  };

  const rootGroups = groups
    .filter((g) => !g.parentId)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const rootSessions = filteredSessions
    .filter((s) => !s.groupId)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
          {t("sidebar.sessions")}
        </span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title={t("topbar.newSessionTip")}
            onClick={() => openSessionModal(null)}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t("sidebar.newGroup")}
            onClick={() => {
              setCreatingGroupParent(null);
              setNewGroupName("");
            }}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t("sidebar.importSshConfig")}
            onClick={() => setSshConfigImportOpen(true)}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <FileCode2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t("sidebar.importJson")}
            onClick={() => fileInputRef.current?.click()}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Upload className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t("sidebar.exportJson")}
            onClick={() => void handleExportJson()}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Download className="h-3.5 w-3.5" />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={(e) => void handleImportJsonFile(e)}
            className="hidden"
          />
        </div>
      </div>

      {/* Filter */}
      <div className="shrink-0 p-2">
        <div className="flex items-center rounded-sm border border-border bg-app px-2">
          <Search className="mr-1.5 h-3.5 w-3.5 text-text-muted" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t("sidebar.searchSessions")}
            className="h-6 w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
          />
        </div>
      </div>

      {/* Tree area (root drop target) */}
      <div
        ref={treeScrollRef}
        className={`min-h-0 flex-1 overflow-y-auto pb-4 ${
          dropTarget?.kind === "root" ? "bg-accent/5 ring-1 ring-inset ring-accent/50" : ""
        }`}
      >
        {creatingGroupParent === null && (
          <div className="px-2 pb-1">
            <input
              autoFocus
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              onBlur={() => void handleCreateGroup(null)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCreateGroup(null);
                if (e.key === "Escape") setCreatingGroupParent(undefined);
              }}
              placeholder={t("sidebar.groupNamePlaceholder")}
              className="w-full rounded-sm border border-accent bg-app px-2 py-1 text-xs text-text-primary"
            />
          </div>
        )}

        {rootGroups.map((g) => renderGroupNode(g, 0))}
        {rootSessions.map((s) => renderSessionNode(s, 0))}

        {rootGroups.length === 0 && rootSessions.length === 0 && (
          <div className="px-3 py-6 text-center text-xs text-text-muted">
            {t("sidebar.emptySessions")}
          </div>
        )}
      </div>

      {/* Floating drag preview pill */}
      {activeDrag && (
        <div
          style={{ left: activeDrag.x + 12, top: activeDrag.y + 12 }}
          className="pointer-events-none fixed z-[9999] flex max-w-[220px] items-center gap-1.5 rounded-md border border-accent/70 bg-panel/95 px-2.5 py-1 text-xs font-medium text-text-primary shadow-xl backdrop-blur-sm"
        >
          {activeDrag.item.kind === "group" ? (
            <Folder className="h-3.5 w-3.5 shrink-0 text-accent" />
          ) : (
            <Server className="h-3.5 w-3.5 shrink-0 text-accent" />
          )}
          <span className="truncate">{activeDrag.label}</span>
        </div>
      )}
    </div>
  );
};
