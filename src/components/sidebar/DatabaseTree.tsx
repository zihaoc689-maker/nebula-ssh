import React, { useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Database,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  Play,
  Plus,
  Route,
  Search,
  Trash2,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { getDbEngineMeta } from "../../lib/dbEngines";
import { getEnvMeta } from "../../lib/safety";
import {
  applyTreeDrop,
  isGroupDescendant,
  type TreeDragItem,
  type TreeDropTarget,
} from "../../lib/treeReorder";
import { useAppStore } from "../../store/useAppStore";
import type { DbConnection, DbGroup } from "../../types";

interface ActiveDragState {
  item: TreeDragItem;
  label: string;
  x: number;
  y: number;
}

export const DatabaseTree: React.FC = () => {
  const { t } = useI18n();
  const dbGroups = useAppStore((s) => s.dbGroups);
  const dbConnections = useAppStore((s) => s.dbConnections);
  const saveDbGroup = useAppStore((s) => s.saveDbGroup);
  const deleteDbGroup = useAppStore((s) => s.deleteDbGroup);
  const toggleDbGroupCollapsed = useAppStore((s) => s.toggleDbGroupCollapsed);
  const reorderDbTree = useAppStore((s) => s.reorderDbTree);
  const openDbModal = useAppStore((s) => s.openDbModal);
  const deleteDbConnection = useAppStore((s) => s.deleteDbConnection);
  const openDbInTab = useAppStore((s) => s.openDbInTab);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);
  const pushToast = useAppStore((s) => s.pushToast);

  const [filter, setFilter] = useState("");
  const [catFilter, setCatFilter] = useState<"all" | "sql" | "nosql">("all");
  const [creatingGroupParent, setCreatingGroupParent] = useState<string | null | undefined>(
    undefined
  );
  const [newGroupName, setNewGroupName] = useState("");
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renamingGroupName, setRenamingGroupName] = useState("");
  const [activeDrag, setActiveDrag] = useState<ActiveDragState | null>(null);
  const [dropTarget, setDropTarget] = useState<TreeDropTarget | null>(null);
  const treeScrollRef = useRef<HTMLDivElement>(null);
  const suppressNextClickRef = useRef(false);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return dbConnections.filter((conn) => {
      const meta = getDbEngineMeta(conn.engine);
      if (catFilter !== "all" && meta.category !== catFilter) return false;
      if (!q) return true;
      return (
        conn.name.toLowerCase().includes(q) ||
        conn.host.toLowerCase().includes(q) ||
        conn.database.toLowerCase().includes(q) ||
        meta.name.toLowerCase().includes(q)
      );
    });
  }, [dbConnections, filter, catFilter]);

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

      if (clientY - cRect.top < 24) {
        container.scrollTop -= 8;
      } else if (cRect.bottom - clientY < 24) {
        container.scrollTop += 8;
      }

      const elements = document.elementsFromPoint(clientX, clientY);
      const currentGroups = useAppStore.getState().dbGroups;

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
      const result = applyTreeDrop(state.dbGroups, state.dbConnections, item, drop);
      if (result.changed) {
        void reorderDbTree(result.groups, result.items);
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
    await saveDbGroup({
      id: "",
      name,
      parentId,
      sortOrder: dbGroups.filter((g) => g.parentId === parentId).length,
      collapsed: false,
    });
    setNewGroupName("");
    setCreatingGroupParent(undefined);
  };

  const handleRenameGroup = async (group: DbGroup) => {
    const name = renamingGroupName.trim();
    if (name && name !== group.name) {
      await saveDbGroup({ ...group, name });
    }
    setRenamingGroupId(null);
  };

  const handleDelete = (id: string, name: string, detail: string) => {
    openConfirmDialog({
      title: t("db.deleteTitle"),
      message: t("db.deleteConfirm", { name }),
      detail,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await deleteDbConnection(id);
          pushToast("success", t("db.deleted"));
        } catch (err) {
          pushToast("error", String(err));
        }
      },
    });
  };

  const renderDbNode = (conn: DbConnection, depth: number) => {
    const meta = getDbEngineMeta(conn.engine);
    const env = getEnvMeta(conn.environment);
    const subtitle =
      conn.engine === "sqlite"
        ? conn.filePath || conn.database
        : `${conn.host}:${conn.port}${conn.database ? ` / ${conn.database}` : ""}`;
    const isDraggingThis = activeDrag?.item.kind === "item" && activeDrag.item.id === conn.id;
    const isDropBefore =
      dropTarget?.kind === "item" &&
      dropTarget.id === conn.id &&
      dropTarget.position === "before";
    const isDropAfter =
      dropTarget?.kind === "item" &&
      dropTarget.id === conn.id &&
      dropTarget.position === "after";

    return (
      <div
        key={conn.id}
        data-tree-drop-kind="item"
        data-tree-drop-id={conn.id}
        onPointerDown={(e) => startPointerDrag(e, { kind: "item", id: conn.id }, conn.name)}
        onDoubleClick={() => {
          if (suppressNextClickRef.current) return;
          void openDbInTab(conn);
        }}
        style={{ paddingLeft: 8 + depth * 14 }}
        className={`group relative mb-0.5 flex cursor-pointer select-none items-center gap-2 rounded-sm py-1.5 pr-1.5 text-xs hover:bg-hover ${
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
        <span
          className="flex h-5 w-10 shrink-0 items-center justify-center rounded-sm text-[9.5px] font-bold tracking-tight text-white shadow-sm"
          style={{ backgroundColor: meta.badgeColor }}
        >
          {meta.shortName}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <span className="truncate font-medium text-text-primary">{conn.name}</span>
            {env && (
              <span
                className="shrink-0 rounded-sm px-1 py-0.2 text-[8.5px] font-bold leading-tight text-white"
                style={{ backgroundColor: env.color }}
              >
                {env.shortLabel}
              </span>
            )}
            {conn.sshTunnelSessionId && (
              <span title={t("db.sshTunnelActive")} className="shrink-0 text-accent">
                <Route className="h-3 w-3" />
              </span>
            )}
          </div>
          <div className="truncate font-mono text-[10px] text-text-muted">{subtitle}</div>
        </div>
        <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
          <button
            type="button"
            title={t("common.connect")}
            onClick={(e) => {
              e.stopPropagation();
              void openDbInTab(conn);
            }}
            className="rounded-sm p-1 text-success hover:bg-panel"
          >
            <Play className="h-3 w-3" />
          </button>
          <button
            type="button"
            title={t("common.edit")}
            onClick={(e) => {
              e.stopPropagation();
              openDbModal(conn);
            }}
            className="rounded-sm p-1 text-text-muted hover:bg-panel hover:text-text-primary"
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            type="button"
            title={t("common.delete")}
            onClick={(e) => {
              e.stopPropagation();
              handleDelete(conn.id, conn.name, `${meta.name} · ${subtitle}`);
            }}
            className="rounded-sm p-1 text-text-muted hover:bg-panel hover:text-error"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      </div>
    );
  };

  const renderGroupNode = (group: DbGroup, depth: number) => {
    const childGroups = dbGroups
      .filter((g) => g.parentId === group.id)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const childDbs = filtered
      .filter((d) => (d.groupId ?? null) === group.id)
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
          style={{ paddingLeft: 6 + depth * 14 }}
          className={`group relative flex h-7 cursor-pointer select-none items-center gap-1 rounded-sm pr-1.5 text-xs ${
            isDraggingThis ? "opacity-40" : ""
          } ${
            isDropInside
              ? "bg-accent/20 text-text-primary ring-1 ring-inset ring-accent"
              : "text-text-secondary hover:bg-hover"
          }`}
          onClick={() => {
            if (suppressNextClickRef.current) return;
            void toggleDbGroupCollapsed(group.id);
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
              title={t("db.newConnection")}
              onClick={(e) => {
                e.stopPropagation();
                openDbModal(null, group.id);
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
                    await deleteDbGroup(group.id);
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
          <div style={{ paddingLeft: 22 + depth * 14 }} className="py-1 pr-2">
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
            {childDbs.map((d) => renderDbNode(d, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const rootGroups = dbGroups
    .filter((g) => !g.parentId)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const rootDbs = filtered
    .filter((d) => !d.groupId)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
          {t("db.tabDatabase")}
        </span>
        <div className="flex items-center gap-0.5">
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
            title={t("db.newConnection")}
            onClick={() => openDbModal(null)}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Filter & Category Tabs */}
      <div className="flex shrink-0 flex-col gap-1.5 p-2">
        <div className="flex items-center rounded-sm border border-border bg-app px-2">
          <Search className="mr-1.5 h-3.5 w-3.5 text-text-muted" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t("db.searchPlaceholder")}
            className="h-6 w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
          />
        </div>
        <div className="grid grid-cols-3 gap-1 rounded-sm bg-app p-0.5 text-[11px]">
          {(
            [
              ["all", t("common.all")],
              ["sql", "SQL"],
              ["nosql", "NoSQL"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setCatFilter(id)}
              className={`rounded-sm py-0.5 font-medium ${
                catFilter === id
                  ? "bg-hover text-text-primary"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Nested Group & Connection Tree */}
      <div
        ref={treeScrollRef}
        className={`min-h-0 flex-1 overflow-y-auto px-1.5 pb-4 ${
          dropTarget?.kind === "root" ? "bg-accent/5 ring-1 ring-inset ring-accent/50" : ""
        }`}
      >
        {creatingGroupParent === null && (
          <div className="px-1 py-1">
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
              className="w-full rounded-sm border border-accent bg-app px-2 py-0.5 text-xs text-text-primary"
            />
          </div>
        )}

        {rootGroups.map((g) => renderGroupNode(g, 0))}
        {rootDbs.map((conn) => renderDbNode(conn, 0))}

        {rootGroups.length === 0 && filtered.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-xs text-text-muted">
            <Database className="h-6 w-6 opacity-40" />
            <span>{t("db.emptyList")}</span>
            <button
              type="button"
              onClick={() => openDbModal(null)}
              className="mt-1 rounded-sm bg-accent/15 px-2.5 py-1 text-[11px] font-medium text-accent hover:bg-accent hover:text-white"
            >
              + {t("db.newConnection")}
            </button>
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
            <Database className="h-3.5 w-3.5 shrink-0 text-accent" />
          )}
          <span className="truncate">{activeDrag.label}</span>
        </div>
      )}
    </div>
  );
};
