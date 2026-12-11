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
import { useAppStore } from "../../store/useAppStore";
import type { Session, SessionGroup } from "../../types";

interface DragPayload {
  kind: "group" | "session";
  id: string;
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
  const [dragItem, setDragItem] = useState<DragPayload | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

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

  const isDescendant = (potentialChildId: string, ancestorId: string): boolean => {
    let curr = groups.find((g) => g.id === potentialChildId);
    while (curr?.parentId) {
      if (curr.parentId === ancestorId) return true;
      curr = groups.find((g) => g.id === curr!.parentId);
    }
    return false;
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

  const handleDropIntoGroup = async (targetGroupId: string | null) => {
    if (!dragItem) return;
    setDragOverTarget(null);
    if (dragItem.kind === "session") {
      const nextSessions = sessions.map((s) =>
        s.id === dragItem.id
          ? {
              ...s,
              groupId: targetGroupId,
              sortOrder: sessions.filter((x) => x.groupId === targetGroupId).length,
            }
          : s
      );
      await reorderTree(groups, nextSessions);
    } else if (dragItem.kind === "group") {
      if (dragItem.id === targetGroupId) return;
      if (targetGroupId && isDescendant(targetGroupId, dragItem.id)) return;
      const nextGroups = groups.map((g) =>
        g.id === dragItem.id
          ? {
              ...g,
              parentId: targetGroupId,
              sortOrder: groups.filter((x) => x.parentId === targetGroupId).length,
            }
          : g
      );
      await reorderTree(nextGroups, sessions);
    }
    setDragItem(null);
  };

  const handleDropOnSession = async (targetSession: Session) => {
    if (!dragItem || dragItem.kind !== "session" || dragItem.id === targetSession.id) return;
    setDragOverTarget(null);
    const dragged = sessions.find((s) => s.id === dragItem.id);
    if (!dragged) return;

    const siblings = sessions
      .filter((s) => s.groupId === targetSession.groupId && s.id !== dragged.id)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const targetIdx = siblings.findIndex((s) => s.id === targetSession.id);
    siblings.splice(targetIdx < 0 ? siblings.length : targetIdx, 0, {
      ...dragged,
      groupId: targetSession.groupId,
    });

    const updatedOrder = new Map<string, { groupId: string | null; sortOrder: number }>();
    siblings.forEach((s, i) =>
      updatedOrder.set(s.id, { groupId: targetSession.groupId, sortOrder: i })
    );

    const nextSessions = sessions.map((s) => {
      const u = updatedOrder.get(s.id);
      return u ? { ...s, groupId: u.groupId, sortOrder: u.sortOrder } : s;
    });
    await reorderTree(groups, nextSessions);
    setDragItem(null);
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

    const isOver = dragOverTarget === `group:${group.id}`;

    return (
      <div key={group.id}>
        <div
          draggable
          onDragStart={() => setDragItem({ kind: "group", id: group.id })}
          onDragEnd={() => {
            setDragItem(null);
            setDragOverTarget(null);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOverTarget(`group:${group.id}`);
          }}
          onDragLeave={() => setDragOverTarget(null)}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void handleDropIntoGroup(group.id);
          }}
          style={{ paddingLeft: 8 + depth * 14 }}
          className={`group flex h-7 cursor-pointer items-center gap-1 pr-1.5 text-xs ${
            isOver ? "bg-accent/20 text-text-primary" : "hover:bg-hover text-text-secondary"
          }`}
          onClick={() => void toggleGroupCollapsed(group.id)}
        >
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
    const isOver = dragOverTarget === `session:${session.id}`;
    return (
      <div
        key={session.id}
        draggable
        onDragStart={() => setDragItem({ kind: "session", id: session.id })}
        onDragEnd={() => {
          setDragItem(null);
          setDragOverTarget(null);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOverTarget(`session:${session.id}`);
        }}
        onDragLeave={() => setDragOverTarget(null)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void handleDropOnSession(session);
        }}
        onDoubleClick={() => void openSessionInTab(session)}
        style={{ paddingLeft: 12 + depth * 14 }}
        className={`group flex h-8 cursor-pointer items-center gap-2 pr-1.5 text-xs ${
          isOver ? "border-t-2 border-accent bg-hover" : "hover:bg-hover"
        }`}
      >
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
        className={`min-h-0 flex-1 overflow-y-auto pb-2 ${
          dragOverTarget === "root" ? "bg-accent/10" : ""
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOverTarget("root");
        }}
        onDragLeave={() => setDragOverTarget(null)}
        onDrop={(e) => {
          e.preventDefault();
          void handleDropIntoGroup(null);
        }}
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
    </div>
  );
};
