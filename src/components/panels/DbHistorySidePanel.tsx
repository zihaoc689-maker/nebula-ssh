import React, { useMemo, useState } from "react";
import {
  AlertCircle,
  Clock,
  Copy,
  CornerDownLeft,
  Play,
  Search,
  Trash2,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { getDbEngineMeta } from "../../lib/dbEngines";
import { useAppStore } from "../../store/useAppStore";

export const DbHistorySidePanel: React.FC = () => {
  const { t } = useI18n();
  const activeTab = useAppStore((s) => s.getActiveTab());
  const dbQueryHistory = useAppStore((s) => s.dbQueryHistory);
  const deleteDbQueryHistory = useAppStore((s) => s.deleteDbQueryHistory);
  const clearDbQueryHistory = useAppStore((s) => s.clearDbQueryHistory);
  const dispatchDbQueryToTab = useAppStore((s) => s.dispatchDbQueryToTab);
  const pushToast = useAppStore((s) => s.pushToast);

  const [search, setSearch] = useState("");
  const [scope, setScope] = useState<"current" | "all">("current");

  const dbTab = activeTab?.kind === "database" ? activeTab.dbTab : null;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return dbQueryHistory.filter((item) => {
      if (scope === "current" && dbTab && item.dbId !== dbTab.dbId) return false;
      if (!q) return true;
      return (
        item.query.toLowerCase().includes(q) ||
        item.dbName.toLowerCase().includes(q) ||
        item.namespace.toLowerCase().includes(q)
      );
    });
  }, [dbQueryHistory, scope, dbTab, search]);

  return (
    <div className="flex h-full flex-col overflow-hidden text-xs">
      {/* Filter Toolbar */}
      <div className="space-y-2 border-b border-border p-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("dbPanel.searchHistory")}
            className="w-full rounded-sm border border-border bg-app py-1 pl-7 pr-2 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-0.5 rounded-sm border border-border bg-app p-0.5 text-[0.6875rem]">
            <button
              type="button"
              onClick={() => setScope("current")}
              className={`rounded-sm px-2 py-0.5 ${
                scope === "current"
                  ? "bg-hover font-medium text-text-primary"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              {t("dbPanel.scopeCurrent")}
            </button>
            <button
              type="button"
              onClick={() => setScope("all")}
              className={`rounded-sm px-2 py-0.5 ${
                scope === "all"
                  ? "bg-hover font-medium text-text-primary"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              {t("common.all")}
            </button>
          </div>
          {filtered.length > 0 && (
            <button
              type="button"
              onClick={() => clearDbQueryHistory(scope === "current" && dbTab ? dbTab.dbId : null)}
              className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[0.6875rem] text-text-muted hover:bg-hover hover:text-error"
            >
              <Trash2 className="h-3 w-3" />
              {t("common.clear")}
            </button>
          )}
        </div>
      </div>

      {/* History List */}
      <div className="min-h-0 flex-1 overflow-y-auto p-2.5 space-y-2">
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center text-text-muted">
            <Clock className="mb-2 h-5 w-5 opacity-40" />
            <span>{t("dbPanel.emptyHistory")}</span>
          </div>
        ) : (
          filtered.map((item) => {
            const meta = getDbEngineMeta(item.engine);
            return (
              <div
                key={item.id}
                className="group rounded-md border border-border bg-app p-2 space-y-1.5 hover:border-accent/50"
              >
                <div className="flex items-center justify-between gap-1 text-[0.625rem]">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="rounded-sm px-1 py-0.2 font-bold text-white"
                      style={{ backgroundColor: meta.badgeColor }}
                    >
                      {meta.shortName}
                    </span>
                    <span className="truncate font-medium text-text-secondary">{item.dbName}</span>
                    {item.namespace && (
                      <span className="truncate font-mono text-text-muted">/ {item.namespace}</span>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-text-muted">
                    {new Date(item.executedAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                    })}
                  </span>
                </div>

                <pre className="select-text max-h-20 overflow-hidden whitespace-pre-wrap break-all rounded-sm bg-panel px-2 py-1 font-mono text-[0.6875rem] text-text-primary">
                  {item.query}
                </pre>

                <div className="flex items-center justify-between gap-1 pt-0.5">
                  <div className="flex items-center gap-2 text-[0.625rem] text-text-muted">
                    {item.error ? (
                      <span className="inline-flex items-center gap-1 text-error" title={item.error}>
                        <AlertCircle className="h-3 w-3" />
                        {t("dbPanel.failed")}
                      </span>
                    ) : (
                      <>
                        <span>{item.executionMs}ms</span>
                        <span>
                          {item.rowCount > 0
                            ? t("db.rowsCount", { count: item.rowCount })
                            : t("db.affectedRows", { count: item.affectedRows })}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    {activeTab?.kind === "database" && (
                      <>
                        <button
                          type="button"
                          onClick={() => dispatchDbQueryToTab(activeTab.id, item.query, false)}
                          title={t("dbPanel.loadToEditor")}
                          className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
                        >
                          <CornerDownLeft className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => dispatchDbQueryToTab(activeTab.id, item.query, true)}
                          title={t("dbPanel.runNow")}
                          className="rounded-sm p-1 text-accent hover:bg-accent/15"
                        >
                          <Play className="h-3 w-3" />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(item.query).then(() => {
                          pushToast("success", t("common.copied"));
                        });
                      }}
                      title={t("common.copy")}
                      className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteDbQueryHistory(item.id)}
                      title={t("common.delete")}
                      className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-error"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
