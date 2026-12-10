import React, { useMemo, useState } from "react";
import { Database, Pencil, Play, Plus, Search, Trash2 } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { getDbEngineMeta } from "../../lib/dbEngines";
import { useAppStore } from "../../store/useAppStore";

export const DatabaseTree: React.FC = () => {
  const { t } = useI18n();
  const dbConnections = useAppStore((s) => s.dbConnections);
  const openDbModal = useAppStore((s) => s.openDbModal);
  const deleteDbConnection = useAppStore((s) => s.deleteDbConnection);
  const openDbInTab = useAppStore((s) => s.openDbInTab);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);
  const pushToast = useAppStore((s) => s.pushToast);

  const [filter, setFilter] = useState("");
  const [catFilter, setCatFilter] = useState<"all" | "sql" | "nosql">("all");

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

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
          {t("db.tabDatabase")}
        </span>
        <button
          type="button"
          title={t("db.newConnection")}
          onClick={() => openDbModal(null)}
          className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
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

      {/* Connection List */}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {filtered.map((conn) => {
          const meta = getDbEngineMeta(conn.engine);
          const subtitle =
            conn.engine === "sqlite"
              ? conn.filePath || conn.database
              : `${conn.host}:${conn.port}${conn.database ? ` / ${conn.database}` : ""}`;
          return (
            <div
              key={conn.id}
              onDoubleClick={() => void openDbInTab(conn)}
              className="group mb-1 flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-xs hover:bg-hover"
            >
              <span
                className="flex h-5 w-11 shrink-0 items-center justify-center rounded-sm text-[10px] font-bold tracking-tight text-white shadow-sm"
                style={{ backgroundColor: meta.badgeColor }}
              >
                {meta.shortName}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-text-primary">{conn.name}</div>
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
        })}

        {filtered.length === 0 && (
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
    </div>
  );
};
