import React, { useEffect, useState } from "react";
import { Copy, Play, RefreshCw, Search, Trash2 } from "lucide-react";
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
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-app px-3 py-1.5">
        <div className="flex max-w-sm flex-1 items-center rounded-sm border border-border bg-panel px-2">
          <Search className="mr-1.5 h-3.5 w-3.5 text-text-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("history.searchPlaceholder")}
            className="h-6 w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
          />
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] text-text-muted">{history.length}</span>
          <div className="flex rounded-sm border border-border bg-panel p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setScope("global")}
              className={`rounded-sm px-2 py-0.5 ${
                scope === "global"
                  ? "bg-hover text-text-primary"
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
                  ? "bg-hover text-text-primary"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              {t("history.scopeCurrent")}
            </button>
          </div>
          <button
            type="button"
            title={t("common.refresh")}
            onClick={() =>
              void refreshHistory(
                scope === "session" ? activePane?.sessionId ?? null : null,
                query
              )
            }
            className="rounded-sm border border-border bg-panel p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() =>
              void clearHistory(scope === "session" ? activePane?.sessionId ?? null : null)
            }
            className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2 py-1 text-[11px] text-text-secondary hover:bg-hover hover:text-error"
          >
            <Trash2 className="h-3 w-3" />
            {t("common.clear")}
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {history.map((item) => (
          <div
            key={item.id}
            onDoubleClick={() => void sendCommandToActiveTarget(item.command, true)}
            className="group flex h-7 cursor-pointer items-center justify-between gap-3 border-b border-border/40 px-3 hover:bg-hover"
          >
            <span className="min-w-0 flex-1 truncate font-mono text-text-primary">
              {item.command}
            </span>
            <span className="shrink-0 rounded-sm bg-app px-1.5 py-0.5 text-[10px] text-text-secondary">
              {item.sessionName}
            </span>
            <span className="shrink-0 text-[10px] text-text-muted">
              {new Date(item.executedAt).toLocaleString()}
            </span>
            <div className="flex shrink-0 items-center gap-0.5 opacity-75 group-hover:opacity-100">
              <button
                type="button"
                title={t("history.copyCommand")}
                onClick={() => void handleCopy(item.command)}
                className="rounded-sm p-1 text-text-secondary hover:bg-panel hover:text-accent"
              >
                <Copy className="h-3 w-3" />
              </button>
              <button
                type="button"
                title={t("history.runInTerminal")}
                onClick={() => void sendCommandToActiveTarget(item.command, true)}
                className="rounded-sm p-1 text-success hover:bg-panel"
              >
                <Play className="h-3 w-3" />
              </button>
              <button
                type="button"
                title={t("common.delete")}
                onClick={() => void deleteHistoryEntry(item.id)}
                className="rounded-sm p-1 text-text-muted hover:bg-panel hover:text-error"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          </div>
        ))}
        {history.length === 0 && (
          <div className="py-8 text-center text-text-muted">
            {t("history.empty")}
          </div>
        )}
      </div>
    </div>
  );
};
