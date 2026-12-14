import React, { useEffect, useState } from "react";
import { Clock, Copy, Play, RefreshCw, Search, Trash2 } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { useAppStore } from "../../store/useAppStore";

export const CommandHistoryPanel: React.FC = () => {
  const { t } = useI18n();
  const history = useAppStore((s) => s.history);
  const activePane = useAppStore((s) => s.getActivePane());
  const refreshHistory = useAppStore((s) => s.refreshHistory);
  const deleteHistoryEntry = useAppStore((s) => s.deleteHistoryEntry);
  const clearHistory = useAppStore((s) => s.clearHistory);
  const sendCommandToActiveTarget = useAppStore((s) => s.sendCommandToActiveTarget);
  const pushToast = useAppStore((s) => s.pushToast);

  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"global" | "session">("global");

  useEffect(() => {
    const sid = scope === "session" ? activePane?.sessionId ?? null : null;
    const timer = setTimeout(() => {
      void refreshHistory(sid, query);
    }, 120);
    return () => clearTimeout(timer);
  }, [query, scope, activePane?.sessionId, refreshHistory]);

  const handleCopy = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      pushToast("info", t("history.copied"));
    } catch {
      pushToast("warning", t("history.copied"));
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden text-xs">
      {/* Stacked vertical-friendly filter bar for RightPanel */}
      <div className="shrink-0 space-y-2 border-b border-border p-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("history.searchPlaceholder")}
            className="w-full rounded-sm border border-border bg-app py-1 pl-7 pr-2 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
          />
        </div>

        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-0.5 rounded-sm border border-border bg-app p-0.5 text-[0.6875rem]">
            <button
              type="button"
              onClick={() => setScope("global")}
              className={`rounded-sm px-2 py-0.5 ${
                scope === "global"
                  ? "bg-hover font-medium text-text-primary"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              {t("history.scopeAll")}
            </button>
            <button
              type="button"
              onClick={() => setScope("session")}
              className={`rounded-sm px-2 py-0.5 ${
                scope === "session"
                  ? "bg-hover font-medium text-text-primary"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              {t("history.scopeCurrent")}
            </button>
          </div>

          <div className="flex items-center gap-1">
            <span className="font-mono text-[0.625rem] text-text-muted">{history.length}</span>
            <button
              type="button"
              title={t("common.refresh")}
              onClick={() =>
                void refreshHistory(
                  scope === "session" ? activePane?.sessionId ?? null : null,
                  query
                )
              }
              className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
            {history.length > 0 && (
              <button
                type="button"
                title={t("common.clear")}
                onClick={() =>
                  void clearHistory(scope === "session" ? activePane?.sessionId ?? null : null)
                }
                className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[0.6875rem] text-text-muted hover:bg-hover hover:text-error"
              >
                <Trash2 className="h-3 w-3" />
                <span>{t("common.clear")}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Vertical history cards */}
      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2.5">
        {history.map((item) => (
          <div
            key={item.id}
            onDoubleClick={() => void sendCommandToActiveTarget(item.command, true)}
            className="group cursor-pointer space-y-1.5 rounded-md border border-border bg-app p-2 hover:border-accent/50"
          >
            <div className="select-text break-all rounded-sm bg-panel px-2 py-1 font-mono text-[0.6875rem] text-text-primary">
              {item.command}
            </div>
            <div className="flex items-center justify-between gap-1 text-[0.625rem]">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate rounded-sm bg-panel px-1.5 py-0.5 text-text-secondary">
                  {item.sessionName}
                </span>
                <span className="shrink-0 font-mono text-text-muted">
                  {new Date(item.executedAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  })}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  title={t("history.copyCommand")}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleCopy(item.command);
                  }}
                  className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-accent"
                >
                  <Copy className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  title={t("history.runInTerminal")}
                  onClick={(e) => {
                    e.stopPropagation();
                    void sendCommandToActiveTarget(item.command, true);
                  }}
                  className="rounded-sm p-1 text-success hover:bg-hover"
                >
                  <Play className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  title={t("common.delete")}
                  onClick={(e) => {
                    e.stopPropagation();
                    void deleteHistoryEntry(item.id);
                  }}
                  className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-error"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </div>
          </div>
        ))}

        {history.length === 0 && (
          <div className="flex flex-col items-center justify-center py-10 text-center text-text-muted">
            <Clock className="mb-2 h-5 w-5 opacity-40" />
            <span>{t("history.empty")}</span>
          </div>
        )}
      </div>
    </div>
  );
};
