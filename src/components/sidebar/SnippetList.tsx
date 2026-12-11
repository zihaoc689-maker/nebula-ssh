import React, { useMemo, useState } from "react";
import {
  Code2,
  CornerDownLeft,
  Database,
  Globe,
  Pencil,
  Play,
  Plus,
  Search,
  Server,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { getDbEngineMeta } from "../../lib/dbEngines";
import { buildDbQuickTemplates } from "../../lib/dbQuickTemplates";
import { extractTemplateParams } from "../../lib/shortcuts";
import { useAppStore } from "../../store/useAppStore";
import type { Snippet } from "../../types";

export const SnippetList: React.FC = () => {
  const { t } = useI18n();
  const snippets = useAppStore((s) => s.snippets);
  const activeTab = useAppStore((s) => s.getActiveTab());
  const activePane = useAppStore((s) => s.getActivePane());
  const dbCtx = useAppStore((s) => (activeTab ? s.dbWorkspaceCtxByTab[activeTab.id] : undefined));
  const openSnippetModal = useAppStore((s) => s.openSnippetModal);
  const setSnippetParamModal = useAppStore((s) => s.setSnippetParamModal);
  const deleteSnippet = useAppStore((s) => s.deleteSnippet);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);
  const sendCommandToActiveTarget = useAppStore((s) => s.sendCommandToActiveTarget);
  const dispatchDbQueryToTab = useAppStore((s) => s.dispatchDbQueryToTab);

  const [filter, setFilter] = useState("");
  const [sshScopeTab, setSshScopeTab] = useState<"all" | "global" | "session">("all");
  const [dbScopeTab, setDbScopeTab] = useState<"all" | "templates" | "custom">("all");

  const isDbActive = activeTab?.kind === "database" && Boolean(activeTab.dbTab);
  const dbTab = isDbActive ? activeTab!.dbTab! : null;
  const dbMeta = dbTab ? getDbEngineMeta(dbTab.engine) : null;

  // SSH snippets (exclude db:* snippets)
  const visibleSshSnippets = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return snippets.filter((sn) => {
      if (sn.sessionId?.startsWith("db:")) return false;
      if (sshScopeTab === "global" && sn.scope !== "global") return false;
      if (sshScopeTab === "session") {
        if (sn.scope !== "session") return false;
        if (activePane?.sessionId && sn.sessionId !== activePane.sessionId) return false;
      } else if (sshScopeTab === "all" && sn.scope === "session") {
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
  }, [snippets, filter, sshScopeTab, activePane?.sessionId]);

  // Built-in dynamic DB quick templates (adapts to engine + selected table/key)
  const visibleDbTemplates = useMemo(() => {
    if (!dbTab) return [];
    if (dbScopeTab === "custom") return [];
    const all = buildDbQuickTemplates(dbTab, dbCtx);
    const q = filter.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (tpl) => tpl.label.toLowerCase().includes(q) || tpl.query.toLowerCase().includes(q)
    );
  }, [dbTab, dbCtx, dbScopeTab, filter]);

  // User-saved custom DB snippets (sessionId === "db:*" or "db:<dbId>")
  const visibleDbCustomSnippets = useMemo(() => {
    if (!dbTab) return [];
    if (dbScopeTab === "templates") return [];
    const q = filter.trim().toLowerCase();
    const targetKey = `db:${dbTab.dbId}`;
    return snippets.filter((sn) => {
      if (sn.sessionId !== "db:*" && sn.sessionId !== targetKey) return false;
      if (!q) return true;
      return (
        sn.name.toLowerCase().includes(q) ||
        sn.command.toLowerCase().includes(q) ||
        (sn.description?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [snippets, dbTab, dbScopeTab, filter]);

  const handleDeleteSnippet = (sn: Snippet) => {
    openConfirmDialog({
      title: t("snippet.deleteTitle"),
      message: t("snippet.deleteConfirm", { name: sn.name }),
      detail: sn.command,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        await deleteSnippet(sn.id);
      },
    });
  };

  const handleRunSnippet = (snippet: Snippet, runImmediately = true) => {
    const params = extractTemplateParams(snippet.command);
    if (params.length > 0) {
      setSnippetParamModal(snippet);
      return;
    }
    if (isDbActive && activeTab) {
      dispatchDbQueryToTab(activeTab.id, snippet.command, runImmediately);
    } else {
      void sendCommandToActiveTarget(snippet.command, true);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {/* Header with automatic SSH / Database context badge */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-1 border-b border-border px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[11px] font-semibold uppercase tracking-wider text-text-muted">
            {t("snippet.title")}
          </span>
          {dbMeta ? (
            <span
              className="inline-flex shrink-0 items-center rounded-sm px-1.5 py-0.5 text-[9.5px] font-bold leading-none text-white"
              style={{ backgroundColor: dbMeta.badgeColor }}
            >
              {dbMeta.shortName}
            </span>
          ) : activePane ? (
            <span
              className="inline-flex shrink-0 items-center rounded-sm px-1.5 py-0.5 text-[9.5px] font-semibold leading-none text-accent"
              style={{ backgroundColor: "color-mix(in srgb, var(--accent) 16%, transparent)" }}
            >
              SSH
            </span>
          ) : null}
        </div>
        <button
          type="button"
          title={t("snippet.new")}
          onClick={() => openSnippetModal(null)}
          className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Search & Scope Tabs */}
      <div className="flex shrink-0 flex-col gap-1.5 p-2">
        <div className="flex items-center rounded-sm border border-border bg-app px-2">
          <Search className="mr-1.5 h-3.5 w-3.5 text-text-muted" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={
              isDbActive ? t("snippet.searchDbPlaceholder") : t("snippet.searchPlaceholder")
            }
            className="h-6 w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
          />
        </div>

        {isDbActive ? (
          <div className="grid grid-cols-3 gap-1 rounded-sm bg-app p-0.5 text-[11px]">
            {(
              [
                ["all", t("common.all")],
                ["templates", t("snippet.dbTemplates")],
                ["custom", t("snippet.dbCustom")],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setDbScopeTab(id)}
                className={`rounded-sm py-0.5 font-medium ${
                  dbScopeTab === id
                    ? "bg-hover text-text-primary"
                    : "text-text-muted hover:text-text-primary"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        ) : (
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
                onClick={() => setSshScopeTab(id)}
                className={`rounded-sm py-0.5 font-medium ${
                  sshScopeTab === id
                    ? "bg-hover text-text-primary"
                    : "text-text-muted hover:text-text-primary"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Content List: Automatically switches between Database Quick Commands and SSH Snippets */}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {isDbActive && activeTab && dbTab ? (
          <>
            {/* Built-in context-aware DB templates */}
            {visibleDbTemplates.map((tpl) => (
              <div
                key={tpl.id}
                onClick={() => dispatchDbQueryToTab(activeTab.id, tpl.query, false)}
                onDoubleClick={() => dispatchDbQueryToTab(activeTab.id, tpl.query, true)}
                title={tpl.query}
                className="group mb-1 flex cursor-pointer items-start justify-between gap-1.5 rounded-sm px-2 py-1.5 hover:bg-hover"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    {dbTab.engine === "redis" ? (
                      <Terminal className="h-3 w-3 shrink-0 text-accent" />
                    ) : (
                      <Code2 className="h-3 w-3 shrink-0 text-accent" />
                    )}
                    <span className="truncate font-mono text-xs font-medium text-text-primary">
                      {tpl.label}
                    </span>
                    <Sparkles className="h-2.5 w-2.5 shrink-0 text-accent/70" />
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10.5px] text-text-muted">
                    {tpl.query.replace(/\s+/g, " ")}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100">
                  <button
                    type="button"
                    title={t("snippet.fillTip")}
                    onClick={(e) => {
                      e.stopPropagation();
                      dispatchDbQueryToTab(activeTab.id, tpl.query, false);
                    }}
                    className="hidden rounded-sm p-1 text-text-muted hover:bg-panel hover:text-text-primary group-hover:inline-flex"
                  >
                    <CornerDownLeft className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title={t("dbPanel.runNow")}
                    onClick={(e) => {
                      e.stopPropagation();
                      dispatchDbQueryToTab(activeTab.id, tpl.query, true);
                    }}
                    className="rounded-sm p-1 text-success hover:bg-panel"
                  >
                    <Play className="h-3 w-3" />
                  </button>
                </div>
              </div>
            ))}

            {/* User-saved custom DB snippets */}
            {visibleDbCustomSnippets.map((sn) => {
              const hasParams = extractTemplateParams(sn.command).length > 0;
              const isAllDb = sn.sessionId === "db:*";
              return (
                <div
                  key={sn.id}
                  onClick={() => handleRunSnippet(sn, false)}
                  onDoubleClick={() => handleRunSnippet(sn, true)}
                  className="group mb-1 flex cursor-pointer items-start justify-between gap-1.5 rounded-sm px-2 py-1.5 hover:bg-hover"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {isAllDb ? (
                        <Globe className="h-3 w-3 shrink-0 text-accent" />
                      ) : (
                        <Database className="h-3 w-3 shrink-0 text-success" />
                      )}
                      <span className="truncate text-xs font-medium text-text-primary">
                        {sn.name}
                      </span>
                      {hasParams && (
                        <span
                          className="rounded-sm px-1 text-[10px] text-accent"
                          style={{
                            backgroundColor: "color-mix(in srgb, var(--accent) 16%, transparent)",
                          }}
                        >
                          {t("snippet.paramBadge")}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10.5px] text-text-muted">
                      {sn.command.replace(/\s+/g, " ")}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100">
                    <button
                      type="button"
                      title={t("common.edit")}
                      onClick={(e) => {
                        e.stopPropagation();
                        openSnippetModal(sn);
                      }}
                      className="hidden rounded-sm p-1 text-text-muted hover:bg-panel hover:text-text-primary group-hover:inline-flex"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title={t("common.delete")}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteSnippet(sn);
                      }}
                      className="hidden rounded-sm p-1 text-text-muted hover:bg-panel hover:text-error group-hover:inline-flex"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                    <span className="mx-0.5 hidden h-3 w-px bg-border group-hover:inline-block" />
                    <button
                      type="button"
                      title={t("dbPanel.runNow")}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRunSnippet(sn, true);
                      }}
                      className="rounded-sm p-1 text-success hover:bg-panel"
                    >
                      <Play className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              );
            })}

            {visibleDbTemplates.length === 0 && visibleDbCustomSnippets.length === 0 && (
              <div className="px-2 py-5 text-center text-xs text-text-muted">
                {t("snippet.empty")}
              </div>
            )}
          </>
        ) : (
          <>
            {visibleSshSnippets.map((sn) => {
              const hasParams = extractTemplateParams(sn.command).length > 0;
              return (
                <div
                  key={sn.id}
                  onDoubleClick={() => handleRunSnippet(sn, true)}
                  className="group mb-1 flex cursor-pointer items-start justify-between gap-1.5 rounded-sm px-2 py-1.5 hover:bg-hover"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {sn.scope === "global" ? (
                        <Globe className="h-3 w-3 shrink-0 text-accent" />
                      ) : (
                        <Server className="h-3 w-3 shrink-0 text-success" />
                      )}
                      <span className="truncate text-xs font-medium text-text-primary">
                        {sn.name}
                      </span>
                      {hasParams && (
                        <span
                          className="rounded-sm px-1 text-[10px] text-accent"
                          style={{
                            backgroundColor: "color-mix(in srgb, var(--accent) 16%, transparent)",
                          }}
                        >
                          {t("snippet.paramBadge")}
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
                      title={t("common.edit")}
                      onClick={(e) => {
                        e.stopPropagation();
                        openSnippetModal(sn);
                      }}
                      className="hidden rounded-sm p-1 text-text-muted hover:bg-panel hover:text-text-primary group-hover:inline-flex"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title={t("common.delete")}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDeleteSnippet(sn);
                      }}
                      className="hidden rounded-sm p-1 text-text-muted hover:bg-panel hover:text-error group-hover:inline-flex"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                    <span className="mx-0.5 hidden h-3 w-px bg-border group-hover:inline-block" />
                    <button
                      type="button"
                      title={t("snippet.runTip")}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRunSnippet(sn, true);
                      }}
                      className="rounded-sm p-1 text-success hover:bg-panel"
                    >
                      <Play className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              );
            })}

            {visibleSshSnippets.length === 0 && (
              <div className="px-2 py-5 text-center text-xs text-text-muted">
                {t("snippet.empty")}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
