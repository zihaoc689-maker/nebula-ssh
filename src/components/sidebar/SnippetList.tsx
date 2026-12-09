import React, { useMemo, useState } from "react";
import { Globe, Pencil, Play, Plus, Search, Server, Trash2 } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { extractTemplateParams } from "../../lib/shortcuts";
import { useAppStore } from "../../store/useAppStore";
import type { Snippet } from "../../types";

export const SnippetList: React.FC = () => {
  const { t } = useI18n();
  const snippets = useAppStore((s) => s.snippets);
  const activePane = useAppStore((s) => s.getActivePane());
  const openSnippetModal = useAppStore((s) => s.openSnippetModal);
  const setSnippetParamModal = useAppStore((s) => s.setSnippetParamModal);
  const deleteSnippet = useAppStore((s) => s.deleteSnippet);
  const sendCommandToActiveTarget = useAppStore((s) => s.sendCommandToActiveTarget);

  const [filter, setFilter] = useState("");
  const [scopeTab, setScopeTab] = useState<"all" | "global" | "session">("all");

  const visibleSnippets = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return snippets.filter((sn) => {
      if (scopeTab === "global" && sn.scope !== "global") return false;
      if (scopeTab === "session") {
        if (sn.scope !== "session") return false;
        if (activePane?.sessionId && sn.sessionId !== activePane.sessionId) return false;
      } else if (scopeTab === "all" && sn.scope === "session") {
        if (activePane?.sessionId && sn.sessionId && sn.sessionId !== activePane.sessionId) {
          return false;
        }
      }
      if (!q) return true;
      return (
        sn.name.toLowerCase().includes(q) ||
        sn.command.toLowerCase().includes(q) ||
        (sn.description?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [snippets, filter, scopeTab, activePane?.sessionId]);

  const handleRunSnippet = (snippet: Snippet) => {
    const params = extractTemplateParams(snippet.command);
    if (params.length > 0) {
      setSnippetParamModal(snippet);
    } else {
      void sendCommandToActiveTarget(snippet.command, true);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
          {t("snippet.title")}
        </span>
        <button
          type="button"
          title={t("snippet.new")}
          onClick={() => openSnippetModal(null)}
          className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex shrink-0 flex-col gap-1.5 p-2">
        <div className="flex items-center rounded-sm border border-border bg-app px-2">
          <Search className="mr-1.5 h-3.5 w-3.5 text-text-muted" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t("snippet.searchPlaceholder")}
            className="h-6 w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
          />
        </div>
        <div className="grid grid-cols-3 gap-1 rounded-sm bg-app p-0.5 text-[11px]">
          {(
            [
              ["all", t("common.all")],
              ["global", t("snippet.global")],
              ["session", t("snippet.sessionScope")],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setScopeTab(id)}
              className={`rounded-sm py-0.5 font-medium ${
                scopeTab === id
                  ? "bg-hover text-text-primary"
                  : "text-text-muted hover:text-text-primary"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {visibleSnippets.map((sn) => {
          const hasParams = extractTemplateParams(sn.command).length > 0;
          return (
            <div
              key={sn.id}
              onDoubleClick={() => handleRunSnippet(sn)}
              className="group mb-1 flex cursor-pointer items-start justify-between gap-1.5 rounded-sm px-2 py-1.5 hover:bg-hover"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  {sn.scope === "global" ? (
                    <Globe className="h-3 w-3 shrink-0 text-accent" />
                  ) : (
                    <Server className="h-3 w-3 shrink-0 text-success" />
                  )}
                  <span className="truncate text-xs font-medium text-text-primary">{sn.name}</span>
                  {hasParams && (
                    <span className="rounded-sm bg-accent/15 px-1 text-[10px] text-accent">
                      参数
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-text-muted">
                  {sn.command}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100">
                <button
                  type="button"
                  title={t("snippet.runTip")}
                  onClick={() => handleRunSnippet(sn)}
                  className="rounded-sm p-1 text-success hover:bg-panel"
                >
                  <Play className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  title={t("common.edit")}
                  onClick={() => openSnippetModal(sn)}
                  className="hidden rounded-sm p-1 text-text-muted hover:bg-panel hover:text-text-primary group-hover:inline-flex"
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  title={t("common.delete")}
                  onClick={() => void deleteSnippet(sn.id)}
                  className="hidden rounded-sm p-1 text-text-muted hover:bg-panel hover:text-error group-hover:inline-flex"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </div>
          );
        })}

        {visibleSnippets.length === 0 && (
          <div className="px-2 py-5 text-center text-xs text-text-muted">
            {t("snippet.empty")}
          </div>
        )}
      </div>
    </div>
  );
};
