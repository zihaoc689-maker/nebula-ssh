import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Layers, Plus, Search, Server, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { useAppStore } from "../../store/useAppStore";
import type { WorkspaceTab } from "../../types";
import { ConnectionDot } from "./TerminalPane";

interface SplitPickerPaneProps {
  tab: WorkspaceTab;
}

export const SplitPickerPane: React.FC<SplitPickerPaneProps> = ({ tab }) => {
  const { t } = useI18n();
  const tabs = useAppStore((s) => s.tabs);
  const sessions = useAppStore((s) => s.sessions);
  const assignTabToPendingSplit = useAppStore((s) => s.assignTabToPendingSplit);
  const assignSessionToPendingSplit = useAppStore((s) => s.assignSessionToPendingSplit);
  const cancelPendingSplit = useAppStore((s) => s.cancelPendingSplit);
  const openSessionModal = useAppStore((s) => s.openSessionModal);

  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const preferredTabId = tab.pendingSplit?.preferredTabId ?? null;
  const maxAddable = Math.max(0, 4 - tab.panes.length);
  const q = query.trim().toLowerCase();

  const candidateTabs = useMemo(() => {
    const eligible = tabs.filter(
      (t) =>
        t.id !== tab.id &&
        !t.closing &&
        t.kind !== "database" &&
        t.panes.length > 0 &&
        t.panes.length <= maxAddable
    );
    const sorted = [...eligible].sort((a, b) => {
      if (a.id === preferredTabId) return -1;
      if (b.id === preferredTabId) return 1;
      return 0;
    });
    if (!q) return sorted;
    return sorted.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.panes.some(
          (p) =>
            p.host.toLowerCase().includes(q) ||
            p.username.toLowerCase().includes(q) ||
            p.title.toLowerCase().includes(q)
        )
    );
  }, [tabs, tab.id, maxAddable, preferredTabId, q]);

  const candidateSessions = useMemo(() => {
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.username.toLowerCase().includes(q)
    );
  }, [sessions, q]);

  return (
    <div
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          cancelPendingSplit(tab.id);
        }
      }}
      className="anim-pane-enter flex h-full w-full flex-col overflow-hidden bg-app"
    >
      {/* Header */}
      <div className="flex h-7 shrink-0 items-center justify-between border-b border-border bg-sidebar px-2.5 text-xs">
        <div className="flex items-center gap-1.5 font-medium text-accent">
          <Layers className="h-3.5 w-3.5" />
          <span>{t("splitPicker.title")}</span>
        </div>
        <button
          type="button"
          title={t("splitPicker.cancelSplit")}
          onClick={() => cancelPendingSplit(tab.id)}
          className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Body */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
        <div className="mx-auto flex min-h-0 w-full max-w-md flex-1 flex-col gap-3">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-text-primary">
              {t("splitPicker.title")}
            </h3>
            <p className="text-xs text-text-muted">
              {t("splitPicker.subtitle")}
            </p>
          </div>

          {/* Search input */}
          <div className="flex shrink-0 items-center rounded-md border border-border bg-panel px-2.5 focus-within:border-accent">
            <Search className="mr-2 h-3.5 w-3.5 text-text-muted" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("sidebar.searchSessions")}
              className="h-8 w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
            />
          </div>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
            {/* Open Tabs Section */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                <span>{t("splitPicker.openTabs", { count: candidateTabs.length })}</span>
              </div>

              {candidateTabs.length > 0 ? (
                <div className="space-y-1">
                  {candidateTabs.map((otherTab) => {
                    const lead =
                      otherTab.panes.find((p) => p.id === otherTab.activePaneId) ??
                      otherTab.panes[0]!;
                    const isPreferred = otherTab.id === preferredTabId;
                    return (
                      <button
                        key={otherTab.id}
                        type="button"
                        onClick={() => assignTabToPendingSplit(tab.id, otherTab.id)}
                        className={`group flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs ${
                          isPreferred
                            ? "border-accent/60 bg-accent/10 hover:bg-accent/15"
                            : "border-border bg-panel hover:border-accent/50 hover:bg-hover"
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <ConnectionDot
                            state={lead.state}
                            hasError={lead.state === "disconnected" && Boolean(lead.statusMessage)}
                          />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-text-primary">
                                {otherTab.title}
                              </span>
                              {otherTab.panes.length > 1 && (
                                <span className="rounded-sm bg-hover px-1 text-[10px] text-text-muted">
                                  {t("splitPicker.paneCount", { count: otherTab.panes.length })}
                                </span>
                              )}
                              {isPreferred && (
                                <span className="rounded-sm bg-accent/20 px-1.5 py-0.5 text-[10px] text-accent">
                                  原当前屏
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono text-[11px] text-text-muted">
                              {lead.username}@{lead.host}:{lead.port}
                            </div>
                          </div>
                        </div>
                        <ArrowRight className="h-3.5 w-3.5 shrink-0 text-text-muted group-hover:text-accent" />
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-md border border-dashed border-border px-3 py-3 text-center text-xs text-text-muted">
                  {t("splitPicker.emptyHint")}
                </div>
              )}
            </div>

            {/* Saved Sessions Section */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                <span>{t("splitPicker.savedSessions", { count: candidateSessions.length })}</span>
              </div>

              {candidateSessions.length > 0 ? (
                <div className="space-y-1">
                  {candidateSessions.map((session) => (
                    <button
                      key={session.id}
                      type="button"
                      onClick={() => void assignSessionToPendingSplit(tab.id, session)}
                      className="group flex w-full items-center justify-between gap-2 rounded-md border border-border bg-panel px-3 py-2 text-left text-xs hover:border-accent/50 hover:bg-hover"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <Server className="h-3.5 w-3.5 shrink-0 text-text-muted group-hover:text-accent" />
                        <div className="min-w-0">
                          <div className="truncate font-medium text-text-primary">
                            {session.name}
                          </div>
                          <div className="truncate font-mono text-[11px] text-text-muted">
                            {session.username}@{session.host}:{session.port}
                          </div>
                        </div>
                      </div>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-text-muted group-hover:text-accent" />
                    </button>
                  ))}
                </div>
              ) : (
                <div className="rounded-md border border-dashed border-border px-3 py-3 text-center text-xs text-text-muted">
                  暂无匹配的已保存会话
                </div>
              )}
            </div>
          </div>

          {/* Footer actions */}
          <div className="flex shrink-0 items-center justify-between border-t border-border pt-2.5 text-xs">
            <button
              type="button"
              onClick={() => openSessionModal(null)}
              className="inline-flex items-center gap-1 rounded-sm px-2 py-1 text-text-secondary hover:bg-hover hover:text-text-primary"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("topbar.newSession")}</span>
            </button>
            <button
              type="button"
              onClick={() => cancelPendingSplit(tab.id)}
              className="rounded-md border border-border bg-panel px-3 py-1 text-text-secondary hover:bg-hover hover:text-text-primary"
            >
              {t("splitPicker.cancelSplit")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
