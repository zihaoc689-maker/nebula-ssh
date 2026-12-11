import React, { useEffect, useMemo, useState } from "react";
import { ArrowRight, Database, Monitor, Search, Server, Terminal, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { getDbEngineMeta } from "../../lib/dbEngines";
import { getEnvMeta } from "../../lib/safety";
import { useAppStore } from "../../store/useAppStore";
import { AnimatedModal } from "./AnimatedModal";

export const NewConnectionModal: React.FC = () => {
  const open = useAppStore((s) => s.newConnectionModalOpen);
  const setOpen = useAppStore((s) => s.setNewConnectionModalOpen);

  return (
    <AnimatedModal open={open} onBackdropClick={() => setOpen(false)}>
      <NewConnectionModalInner onClose={() => setOpen(false)} />
    </AnimatedModal>
  );
};

const NewConnectionModalInner: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t } = useI18n();
  const sessions = useAppStore((s) => s.sessions);
  const dbConnections = useAppStore((s) => s.dbConnections);
  const localShells = useAppStore((s) => s.localShells);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const openDbModal = useAppStore((s) => s.openDbModal);
  const openSessionInTab = useAppStore((s) => s.openSessionInTab);
  const openDbInTab = useAppStore((s) => s.openDbInTab);
  const openLocalTerminalInTab = useAppStore((s) => s.openLocalTerminalInTab);
  const setSidebarMode = useAppStore((s) => s.setSidebarMode);

  const [filter, setFilter] = useState("");
  const [quickTab, setQuickTab] = useState<"all" | "ssh" | "database">("all");

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleChooseSsh = () => {
    onClose();
    setSidebarMode("ssh");
    openSessionModal(null);
  };

  const handleChooseDatabase = () => {
    onClose();
    setSidebarMode("database");
    openDbModal(null);
  };

  const handleOpenLocal = (shellId?: string | null) => {
    onClose();
    void openLocalTerminalInTab(shellId ?? null);
  };

  const savedItems = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list: Array<
      | {
          kind: "ssh";
          id: string;
          name: string;
          subtitle: string;
          env?: string | null;
          onOpen: () => void;
        }
      | {
          kind: "database";
          id: string;
          name: string;
          subtitle: string;
          badge: string;
          badgeColor: string;
          env?: string | null;
          onOpen: () => void;
        }
    > = [];

    if (quickTab === "all" || quickTab === "ssh") {
      for (const s of sessions) {
        const sub = `${s.username}@${s.host}:${s.port}`;
        if (q && !s.name.toLowerCase().includes(q) && !sub.toLowerCase().includes(q)) continue;
        list.push({
          kind: "ssh",
          id: `ssh-${s.id}`,
          name: s.name,
          subtitle: sub,
          env: s.environment,
          onOpen: () => {
            onClose();
            void openSessionInTab(s);
          },
        });
      }
    }

    if (quickTab === "all" || quickTab === "database") {
      for (const db of dbConnections) {
        const meta = getDbEngineMeta(db.engine);
        const sub = db.engine === "sqlite" ? db.filePath || "SQLite" : `${db.host}:${db.port}`;
        if (
          q &&
          !db.name.toLowerCase().includes(q) &&
          !sub.toLowerCase().includes(q) &&
          !meta.name.toLowerCase().includes(q)
        ) {
          continue;
        }
        list.push({
          kind: "database",
          id: `db-${db.id}`,
          name: db.name,
          subtitle: sub,
          badge: meta.shortName,
          badgeColor: meta.badgeColor,
          env: db.environment,
          onOpen: () => {
            onClose();
            void openDbInTab(db);
          },
        });
      }
    }

    return list;
  }, [sessions, dbConnections, filter, quickTab, onClose, openSessionInTab, openDbInTab]);

  const hasSaved = sessions.length > 0 || dbConnections.length > 0;

  return (
    <div className="flex max-h-[84vh] w-full max-w-xl flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-text-primary">{t("newConn.title")}</h3>
          <p className="mt-0.5 text-[11px] text-text-muted">{t("newConn.subtitle")}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Primary Type Selection Cards (SSH / Database / Local Terminal) */}
      <div className="grid grid-cols-3 gap-2.5 p-4">
        <button
          type="button"
          onClick={handleChooseSsh}
          className="group flex flex-col items-start gap-2 rounded-lg border border-border bg-app p-3.5 text-left transition-colors hover:border-accent hover:bg-hover/60"
        >
          <div
            className="flex h-9 w-9 items-center justify-center rounded-md text-accent"
            style={{ backgroundColor: "color-mix(in srgb, var(--accent) 16%, transparent)" }}
          >
            <Terminal className="h-4 w-4" />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-1 text-xs font-semibold text-text-primary group-hover:text-accent">
              <span>{t("newConn.sshTitle")}</span>
              <ArrowRight className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100" />
            </div>
            <p className="text-[10.5px] leading-relaxed text-text-muted">{t("newConn.sshDesc")}</p>
          </div>
        </button>

        <button
          type="button"
          onClick={handleChooseDatabase}
          className="group flex flex-col items-start gap-2 rounded-lg border border-border bg-app p-3.5 text-left transition-colors hover:border-accent hover:bg-hover/60"
        >
          <div
            className="flex h-9 w-9 items-center justify-center rounded-md text-accent"
            style={{ backgroundColor: "color-mix(in srgb, var(--accent) 16%, transparent)" }}
          >
            <Database className="h-4 w-4" />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-1 text-xs font-semibold text-text-primary group-hover:text-accent">
              <span>{t("newConn.dbTitle")}</span>
              <ArrowRight className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100" />
            </div>
            <p className="text-[10.5px] leading-relaxed text-text-muted">{t("newConn.dbDesc")}</p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => handleOpenLocal(localShells[0]?.id ?? null)}
          className="group flex flex-col items-start gap-2 rounded-lg border border-border bg-app p-3.5 text-left transition-colors hover:border-accent hover:bg-hover/60"
        >
          <div
            className="flex h-9 w-9 items-center justify-center rounded-md text-success"
            style={{ backgroundColor: "color-mix(in srgb, var(--success) 16%, transparent)" }}
          >
            <Monitor className="h-4 w-4" />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-1 text-xs font-semibold text-text-primary group-hover:text-accent">
              <span>{t("newConn.localTitle")}</span>
              <ArrowRight className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-100" />
            </div>
            <p className="text-[10.5px] leading-relaxed text-text-muted">
              {t("newConn.localDesc")}
            </p>
          </div>
        </button>
      </div>

      {/* Quick Local Shell Picker Chips */}
      {localShells.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 bg-app/50 px-4 py-2 text-[11px]">
          <span className="text-text-muted">{t("local.quickLaunch")}:</span>
          {localShells.map((sh) => (
            <button
              key={sh.id}
              type="button"
              onClick={() => handleOpenLocal(sh.id)}
              className="rounded-sm border border-border bg-panel px-2 py-0.5 font-mono text-[10.5px] text-text-secondary hover:border-accent hover:text-accent"
            >
              {sh.name}
            </button>
          ))}
        </div>
      )}

      {/* Optional Quick Open Existing Connections */}
      {hasSaved && (
        <div className="flex min-h-0 flex-1 flex-col border-t border-border bg-sidebar/50 px-4 py-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-text-secondary">
              {t("newConn.quickOpen")}
            </span>
            <div className="flex items-center gap-0.5 rounded-sm border border-border bg-app p-0.5 text-[10.5px]">
              {(
                [
                  ["all", t("common.all")],
                  ["ssh", t("db.tabSsh")],
                  ["database", t("db.tabDatabase")],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setQuickTab(k)}
                  className={`rounded-sm px-2 py-0.5 ${
                    quickTab === k
                      ? "bg-hover font-medium text-text-primary"
                      : "text-text-muted hover:text-text-primary"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="relative mb-2">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={t("newConn.searchSaved")}
              className="w-full rounded-sm border border-border bg-app py-1.5 pl-8 pr-2.5 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
            />
          </div>

          <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
            {savedItems.length === 0 ? (
              <div className="py-4 text-center text-[11px] text-text-muted">
                {t("newConn.noMatches")}
              </div>
            ) : (
              savedItems.map((item) => {
                const env = getEnvMeta(item.env);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={item.onOpen}
                    className="flex w-full items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs hover:bg-hover"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {item.kind === "ssh" ? (
                        <Server className="h-3.5 w-3.5 shrink-0 text-accent" />
                      ) : (
                        <span
                          className="inline-flex h-4 shrink-0 items-center rounded-sm px-1 text-[9.5px] font-bold text-white"
                          style={{ backgroundColor: item.badgeColor }}
                        >
                          {item.badge}
                        </span>
                      )}
                      <span className="truncate font-medium text-text-primary">{item.name}</span>
                      {env && (
                        <span
                          className="shrink-0 rounded-sm px-1 py-0.2 text-[8.5px] font-bold text-white"
                          style={{ backgroundColor: env.color }}
                        >
                          {env.shortLabel}
                        </span>
                      )}
                    </div>
                    <span className="max-w-[180px] shrink-0 truncate font-mono text-[11px] text-text-muted">
                      {item.subtitle}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};
