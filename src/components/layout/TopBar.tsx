import React, { useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowRight,
  ArrowUpCircle,
  ChevronDown,
  Columns2,
  Command,
  Copy,
  Database,
  FolderOpen,
  History,
  KeyRound,
  Lock,
  Minus,
  Moon,
  PanelLeft,
  PanelRight,
  Plus,
  Rows2,
  Settings,
  Square,
  Sun,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { NebulaLogo } from "../common/NebulaLogo";
import {
  buildQuickDbConnection,
  DB_ENGINES,
  getDbEngineMeta,
  parseDbConnectionUri,
} from "../../lib/dbEngines";
import { api, isTauriRuntime } from "../../lib/tauri";
import { getCounterpartThemeId, getUiTheme, isLightUiTheme } from "../../lib/themes";
import { useAppStore } from "../../store/useAppStore";
import type { AuthMethod, DbEngine, DbSslMode, QuickConnectHistoryItem } from "../../types";
import { AnimatedPopover } from "../modals/AnimatedModal";

type QuickProtocol = "ssh" | DbEngine;

const QUICK_HISTORY_KEY = "nebula-ssh:quick-connect-history-v1";

function sanitizeTargetForHistory(raw: string): string {
  // Never store inline passwords in localStorage history
  return raw.replace(/(^|:\/\/)([^:@/\s]+):[^@/\s]+@/, "$1$2@");
}

function loadQuickHistory(): QuickConnectHistoryItem[] {
  try {
    const raw = localStorage.getItem(QUICK_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QuickConnectHistoryItem[]) : [];
  } catch {
    return [];
  }
}

function saveQuickHistory(items: QuickConnectHistoryItem[]): void {
  try {
    localStorage.setItem(QUICK_HISTORY_KEY, JSON.stringify(items.slice(0, 15)));
  } catch {
    // ignore
  }
}

export const TopBar: React.FC = () => {
  const { t } = useI18n();
  const [quickProtocol, setQuickProtocol] = useState<QuickProtocol>("ssh");
  const [quickProtoOpen, setQuickProtoOpen] = useState(false);
  const [quickHistoryOpen, setQuickHistoryOpen] = useState(false);
  const [quickHistory, setQuickHistory] = useState<QuickConnectHistoryItem[]>(() => loadQuickHistory());
  const [quickTarget, setQuickTarget] = useState("");
  const [quickAuthOpen, setQuickAuthOpen] = useState(false);
  const [quickAuthMethod, setQuickAuthMethod] = useState<AuthMethod>("agent");
  const [quickPassword, setQuickPassword] = useState("");
  const [quickDbSslMode, setQuickDbSslMode] = useState<DbSslMode>("disabled");
  const [isMaximized, setIsMaximized] = useState(false);
  const quickFormRef = useRef<HTMLFormElement>(null);

  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const activeTab = useAppStore((s) => s.getActiveTab());
  const sshRightActiveTop = useAppStore((s) => s.sshRightActiveTop);
  const sshRightActiveBottom = useAppStore((s) => s.sshRightActiveBottom);
  const dbRightActiveTop = useAppStore((s) => s.dbRightActiveTop);
  const dbRightActiveBottom = useAppStore((s) => s.dbRightActiveBottom);
  const isCurrentRightOpen =
    activeTab?.kind === "database"
      ? dbRightActiveTop !== null || dbRightActiveBottom !== null
      : sshRightActiveTop !== null || sshRightActiveBottom !== null;
  const isHistoryOpen =
    activeTab?.kind === "database"
      ? dbRightActiveTop === "dbHistory" || dbRightActiveBottom === "dbHistory"
      : sshRightActiveTop === "history" || sshRightActiveBottom === "history";
  const settings = useAppStore((s) => s.settings);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const setRightPanel = useAppStore((s) => s.setRightPanel);
  const toggleRightRailItem = useAppStore((s) => s.toggleRightRailItem);
  const openQuickConnect = useAppStore((s) => s.openQuickConnect);
  const openQuickDbConnect = useAppStore((s) => s.openQuickDbConnect);
  const setKeyManagerModalOpen = useAppStore((s) => s.setKeyManagerModalOpen);
  const setBatchExecModalOpen = useAppStore((s) => s.setBatchExecModalOpen);
  const appLockHasPassword = useAppStore((s) => s.appLockHasPassword);
  const setAppLocked = useAppStore((s) => s.setAppLocked);
  const setNewConnectionModalOpen = useAppStore((s) => s.setNewConnectionModalOpen);
  const splitActiveTab = useAppStore((s) => s.splitActiveTab);
  const setSettingsModalOpen = useAppStore((s) => s.setSettingsModalOpen);
  const setUpdateModalOpen = useAppStore((s) => s.setUpdateModalOpen);
  const updateInfo = useAppStore((s) => s.updateInfo);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const toggleThemeMode = useAppStore((s) => s.toggleThemeMode);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const win = getCurrentWindow();
    void win.isMaximized().then(setIsMaximized).catch(() => {});
    let unlisten: (() => void) | null = null;
    void win
      .onResized(() => {
        void win.isMaximized().then(setIsMaximized).catch(() => {});
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => {
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!quickProtoOpen && !quickAuthOpen && !quickHistoryOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (quickFormRef.current && !quickFormRef.current.contains(e.target as Node)) {
        setQuickProtoOpen(false);
        setQuickAuthOpen(false);
        setQuickHistoryOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setQuickProtoOpen(false);
        setQuickAuthOpen(false);
        setQuickHistoryOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [quickProtoOpen, quickAuthOpen, quickHistoryOpen]);

  // Auto-detect DB URI prefix if user pastes mysql://, postgres://, redis://, etc.
  const detectedUriEngine = useMemo<DbEngine | null>(() => {
    const parsed = parseDbConnectionUri(quickTarget);
    return parsed?.engine ?? null;
  }, [quickTarget]);

  const effectiveProtocol: QuickProtocol = detectedUriEngine ?? quickProtocol;
  const isDbProtocol = effectiveProtocol !== "ssh";
  const activeDbMeta = isDbProtocol ? getDbEngineMeta(effectiveProtocol) : null;

  const quickPlaceholder = useMemo(() => {
    if (!isDbProtocol) return t("topbar.quickConnectPlaceholder");
    if (effectiveProtocol === "sqlite") return t("topbar.quickSqlitePlaceholder");
    if (effectiveProtocol === "redis") return "[:pass@]127.0.0.1:6379/0";
    if (effectiveProtocol === "elasticsearch") return "user[:pass]@127.0.0.1:9200";
    const meta = getDbEngineMeta(effectiveProtocol);
    return `${meta.defaultUser || "user"}[:pass]@127.0.0.1:${meta.defaultPort}${meta.defaultDb ? `/${meta.defaultDb}` : "/db"}`;
  }, [isDbProtocol, effectiveProtocol, t]);

  const recordQuickHistory = (proto: QuickProtocol, rawTarget: string) => {
    const safeTarget = sanitizeTargetForHistory(rawTarget.trim());
    if (!safeTarget) return;
    const label =
      proto === "ssh"
        ? safeTarget
        : `${getDbEngineMeta(proto).shortName} · ${safeTarget}`;
    const nextItem: QuickConnectHistoryItem = {
      id: `${proto}:${safeTarget}`,
      protocol: proto,
      target: safeTarget,
      label,
      usedAt: new Date().toISOString(),
    };
    setQuickHistory((prev) => {
      const next = [nextItem, ...prev.filter((x) => x.id !== nextItem.id)].slice(0, 15);
      saveQuickHistory(next);
      return next;
    });
  };

  const handleQuickSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = quickTarget.trim();
    if (!target) return;
    const pw = quickPassword;
    setQuickPassword("");
    setQuickAuthOpen(false);
    setQuickProtoOpen(false);
    setQuickHistoryOpen(false);
    recordQuickHistory(effectiveProtocol, target);

    if (isDbProtocol) {
      const { connection, password } = buildQuickDbConnection(target, effectiveProtocol, {
        password: pw,
        sslMode: quickDbSslMode,
      });
      await openQuickDbConnect(connection, password);
      return;
    }

    const sshTarget = target.replace(/^ssh:\/\//i, "");
    await openQuickConnect(sshTarget, {
      authMethod: quickAuthMethod,
      password: quickAuthMethod === "password" ? pw : undefined,
    });
  };

  const handleStartDrag = (e: React.MouseEvent) => {
    if (!isTauriRuntime() || e.button !== 0) return;
    const el = e.target as HTMLElement;
    if (el.closest("button, input, select, a, [data-no-drag='true']")) return;
    if (e.detail === 2) {
      void getCurrentWindow().toggleMaximize().catch(() => {});
    } else {
      void getCurrentWindow().startDragging().catch(() => {});
    }
  };

  const handleMinimize = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow().minimize().catch(() => {});
  };

  const handleToggleMaximize = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow().toggleMaximize().catch(() => {});
  };

  const handleClose = () => {
    if (!isTauriRuntime()) return;
    if (useAppStore.getState().settings.minimizeToTray) {
      void getCurrentWindow().close().catch(() => {});
      return;
    }
    void useAppStore.getState().requestAppExit();
  };

  return (
    <header
      data-tauri-drag-region
      onMouseDown={handleStartDrag}
      className="relative flex h-11 shrink-0 select-none items-center justify-between gap-3 border-b border-border bg-sidebar pl-3 pr-0"
    >
      {/* Left: Brand Identity + Sidebar Toggle + Primary Action */}
      <div className="flex shrink-0 items-center gap-2">
        <div
          data-tauri-drag-region
          className="flex items-center gap-2 pr-1"
        >
          <NebulaLogo className="h-6 w-6 shrink-0 drop-shadow-sm" />
          <span className="text-xs font-semibold tracking-wide text-text-primary">
            Nebula SSH
          </span>
        </div>

        <div className="h-4 w-px bg-border" />

        <button
          type="button"
          title={t("topbar.toggleSidebar")}
          onClick={toggleSidebar}
          className={`flex h-7 w-7 items-center justify-center rounded-md ${
            sidebarOpen
              ? "bg-hover text-text-primary"
              : "text-text-secondary hover:bg-hover hover:text-text-primary"
          }`}
        >
          <PanelLeft className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          title={t("topbar.newConnectionTip")}
          onClick={() => setNewConnectionModalOpen(true)}
          className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-xs font-medium text-white shadow-sm hover:bg-accent-hover"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{t("topbar.newConnection")}</span>
        </button>
      </div>

      {/* Center: Modern Unified Quick Connect Pill (surrounded by draggable space) */}
      <div
        data-tauri-drag-region
        className="flex min-w-0 flex-1 items-center justify-center px-2"
      >
        <form
          ref={quickFormRef}
          data-no-drag="true"
          onSubmit={(e) => void handleQuickSubmit(e)}
          className="relative flex w-full max-w-lg items-center"
        >
          <div className="flex h-7 w-full items-center rounded-md border border-border bg-app pl-1 pr-1 shadow-inner focus-within:border-accent focus-within:ring-1 focus-within:ring-accent/30">
            {/* Protocol Selector Pill (SSH / DB Engines) */}
            <button
              type="button"
              title={t("topbar.quickProtocolTip")}
              onClick={() => {
                setQuickProtoOpen((v) => !v);
                setQuickAuthOpen(false);
              }}
              className="mr-1.5 inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-panel px-1.5 text-[11px] font-medium text-text-primary ring-1 ring-border/80 hover:bg-hover"
            >
              {isDbProtocol && activeDbMeta ? (
                <>
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: activeDbMeta.badgeColor }}
                  />
                  <span>{activeDbMeta.shortName}</span>
                </>
              ) : (
                <>
                  <Zap className="h-3 w-3 text-accent" />
                  <span>SSH</span>
                </>
              )}
              <ChevronDown
                className={`h-2.5 w-2.5 text-text-muted transition-transform ${
                  quickProtoOpen ? "rotate-180" : ""
                }`}
              />
            </button>

            <input
              type="text"
              value={quickTarget}
              onFocus={() => {
                if (quickHistory.length > 0 && !quickProtoOpen && !quickAuthOpen) {
                  setQuickHistoryOpen(true);
                }
              }}
              onChange={(e) => setQuickTarget(e.target.value)}
              placeholder={quickPlaceholder}
              className="h-full min-w-0 flex-1 bg-transparent font-mono text-xs text-text-primary placeholder:font-sans placeholder:text-text-muted focus:outline-none"
            />

            {effectiveProtocol === "sqlite" ? (
              <button
                type="button"
                title={t("topbar.quickPickSqlite")}
                onClick={async () => {
                  const picked = await api.pickFile(t("topbar.quickPickSqlite"));
                  if (picked) setQuickTarget(picked);
                }}
                className="mr-1 flex h-5 items-center gap-1 rounded-sm px-1.5 text-[11px] text-text-muted hover:bg-hover hover:text-text-primary"
              >
                <FolderOpen className="h-3 w-3" />
              </button>
            ) : (
              <button
                type="button"
                title={t("topbar.quickAuthTip")}
                onClick={() => {
                  setQuickAuthOpen((v) => !v);
                  setQuickProtoOpen(false);
                }}
                className={`mr-1 flex h-5 items-center gap-1 rounded-sm px-1.5 text-[11px] ${
                  quickAuthOpen || (isDbProtocol && quickPassword)
                    ? "bg-accent/15 text-accent"
                    : "text-text-muted hover:bg-hover hover:text-text-primary"
                }`}
              >
                <KeyRound className="h-3 w-3" />
                <span className="hidden md:inline">
                  {isDbProtocol
                    ? quickPassword
                      ? "••••"
                      : t("auth.passwordShort")
                    : quickAuthMethod === "agent"
                      ? "Agent"
                      : quickAuthMethod === "password"
                        ? t("auth.passwordShort")
                        : t("auth.publicKeyShort")}
                </span>
              </button>
            )}

            <button
              type="submit"
              title={t("topbar.quickConnectBtn")}
              className="inline-flex h-5 items-center gap-1 rounded-sm bg-panel px-2 text-[11px] font-medium text-text-primary ring-1 ring-border hover:bg-accent hover:text-white hover:ring-accent"
            >
              <span>{t("topbar.quickConnectBtn")}</span>
              <ArrowRight className="h-3 w-3" />
            </button>
          </div>

          {/* Protocol Dropdown */}
          <AnimatedPopover
            open={quickProtoOpen}
            className="absolute left-0 top-9 z-40 w-52"
          >
            <div className="rounded-lg border border-border bg-panel p-1.5 shadow-2xl">
              <button
                type="button"
                onClick={() => {
                  setQuickProtocol("ssh");
                  setQuickProtoOpen(false);
                }}
                className={`flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs ${
                  effectiveProtocol === "ssh"
                    ? "bg-accent/15 font-medium text-accent"
                    : "text-text-primary hover:bg-hover"
                }`}
              >
                <Zap className="h-3.5 w-3.5 text-accent" />
                <span>SSH Terminal</span>
              </button>
              <div className="my-1 border-t border-border/70" />
              <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                <span className="inline-flex items-center gap-1">
                  <Database className="h-2.5 w-2.5" />
                  {t("newConn.dbTitle")}
                </span>
              </div>
              {DB_ENGINES.map((eng) => (
                <button
                  key={eng.id}
                  type="button"
                  onClick={() => {
                    setQuickProtocol(eng.id);
                    setQuickProtoOpen(false);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1 text-left text-xs ${
                    effectiveProtocol === eng.id
                      ? "bg-accent/15 font-medium text-accent"
                      : "text-text-primary hover:bg-hover"
                  }`}
                >
                  <span className="inline-flex items-center gap-2">
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: eng.badgeColor }}
                    />
                    <span>{eng.name}</span>
                  </span>
                  {eng.defaultPort > 0 && (
                    <span className="font-mono text-[10px] text-text-muted">:{eng.defaultPort}</span>
                  )}
                </button>
              ))}
            </div>
          </AnimatedPopover>

          {/* Recent Quick Connect History Dropdown */}
          <AnimatedPopover
            open={quickHistoryOpen && !quickProtoOpen && !quickAuthOpen && quickHistory.length > 0}
            className="absolute left-0 top-9 z-40 w-full"
          >
            <div className="rounded-lg border border-border bg-panel p-1.5 shadow-2xl">
              <div className="flex items-center justify-between px-2 py-1 text-[10.5px] font-semibold text-text-muted">
                <span>{t("topbar.recentQuickConnect")}</span>
                <button
                  type="button"
                  onClick={() => {
                    setQuickHistory([]);
                    saveQuickHistory([]);
                    setQuickHistoryOpen(false);
                  }}
                  className="text-[10px] font-normal hover:text-error"
                >
                  {t("common.clear")}
                </button>
              </div>
              <div className="max-h-52 space-y-0.5 overflow-y-auto">
                {quickHistory
                  .filter((h) =>
                    quickTarget.trim()
                      ? h.target.toLowerCase().includes(quickTarget.trim().toLowerCase()) ||
                        h.label.toLowerCase().includes(quickTarget.trim().toLowerCase())
                      : true
                  )
                  .map((h) => {
                    const dbMeta = h.protocol !== "ssh" ? getDbEngineMeta(h.protocol) : null;
                    return (
                      <div
                        key={h.id}
                        className="group flex items-center justify-between gap-1.5 rounded-sm px-2 py-1 hover:bg-hover"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setQuickProtocol(h.protocol);
                            setQuickTarget(h.target);
                            setQuickHistoryOpen(false);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs"
                        >
                          {dbMeta ? (
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: dbMeta.badgeColor }}
                            />
                          ) : (
                            <Zap className="h-3 w-3 shrink-0 text-accent" />
                          )}
                          <span className="truncate font-mono text-text-primary">{h.target}</span>
                          {dbMeta && (
                            <span className="shrink-0 rounded-sm bg-app px-1 py-0.5 text-[9.5px] text-text-muted">
                              {dbMeta.shortName}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const next = quickHistory.filter((x) => x.id !== h.id);
                            setQuickHistory(next);
                            saveQuickHistory(next);
                          }}
                          className="hidden rounded-sm p-0.5 text-text-muted hover:text-error group-hover:block"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
              </div>
            </div>
          </AnimatedPopover>

          {/* Auth / Credentials Popover */}
          <AnimatedPopover
            open={quickAuthOpen}
            className="absolute left-0 top-9 z-40 w-full"
          >
            <div className="w-full rounded-lg border border-border bg-panel p-3 shadow-2xl">
              {isDbProtocol ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs font-medium text-text-primary">
                    <span>
                      {activeDbMeta?.name} · {t("topbar.quickDbAuth")}
                    </span>
                    <label className="inline-flex items-center gap-1.5 text-[11px] font-normal text-text-secondary">
                      <span>TLS:</span>
                      <select
                        value={quickDbSslMode}
                        onChange={(e) => setQuickDbSslMode(e.target.value as DbSslMode)}
                        className="rounded-sm border border-border bg-app px-1.5 py-0.5 text-[11px] text-text-primary"
                      >
                        <option value="disabled">{t("db.sslDisabledShort")}</option>
                        <option value="preferred">{t("db.sslPreferredShort")}</option>
                        <option value="required">{t("db.sslRequiredShort")}</option>
                      </select>
                    </label>
                  </div>
                  <input
                    type="password"
                    value={quickPassword}
                    onChange={(e) => setQuickPassword(e.target.value)}
                    placeholder={t("topbar.quickDbPasswordPlaceholder")}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                  />
                </div>
              ) : (
                <>
                  <div className="mb-2 flex items-center justify-between text-xs font-medium text-text-primary">
                    <span>{t("topbar.quickAuthMethod")}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      value={quickAuthMethod}
                      onChange={(e) => setQuickAuthMethod(e.target.value as AuthMethod)}
                      className="rounded-sm border border-border bg-app px-2 py-1 text-xs text-text-primary"
                    >
                      <option value="agent">{t("auth.agent")}</option>
                      <option value="password">{t("auth.password")}</option>
                      <option value="publicKey">{t("auth.publicKey")}</option>
                    </select>
                    {quickAuthMethod === "password" && (
                      <input
                        type="password"
                        value={quickPassword}
                        onChange={(e) => setQuickPassword(e.target.value)}
                        placeholder={t("topbar.quickPasswordPlaceholder")}
                        className="flex-1 rounded-sm border border-border bg-app px-2 py-1 text-xs text-text-primary placeholder:text-text-muted"
                      />
                    )}
                  </div>
                </>
              )}
            </div>
          </AnimatedPopover>
        </form>
      </div>

      {/* Right: Cleanly Grouped Toolbar + Right Panel Toggle + Integrated Window Controls */}
      <div className="flex h-full shrink-0 items-center">
        <div className="flex items-center gap-1.5">
          {/* Group 1: Split Layout */}
          <div className="flex items-center gap-0.5 rounded-md border border-border/75 bg-app/70 p-0.5">
            <button
              type="button"
              title={t("topbar.splitVertical")}
              onClick={() => void splitActiveTab("vertical")}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary transition-colors hover:bg-hover hover:text-text-primary"
            >
              <Columns2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={t("topbar.splitHorizontal")}
              onClick={() => void splitActiveTab("horizontal")}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary transition-colors hover:bg-hover hover:text-text-primary"
            >
              <Rows2 className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Group 2: Workspace Tools */}
          <div className="flex items-center gap-0.5 rounded-md border border-border/75 bg-app/70 p-0.5">
            <button
              type="button"
              title={t("topbar.commandPaletteTip")}
              onClick={() => setCommandPaletteOpen(true)}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary transition-colors hover:bg-hover hover:text-accent"
            >
              <Command className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={activeTab?.kind === "database" ? t("right.dbHistory") : t("right.history")}
              onClick={() => {
                if (activeTab?.kind === "database") {
                  toggleRightRailItem("db", "dbHistory");
                } else {
                  toggleRightRailItem("ssh", "history");
                }
              }}
              className={`flex h-6 w-6 items-center justify-center rounded-sm transition-colors ${
                isHistoryOpen
                  ? "bg-hover text-accent"
                  : "text-text-secondary hover:bg-hover hover:text-text-primary"
              }`}
            >
              <History className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={t("batch.title")}
              onClick={() => setBatchExecModalOpen(true)}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary transition-colors hover:bg-hover hover:text-accent"
            >
              <Terminal className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={t("keys.title")}
              onClick={() => setKeyManagerModalOpen(true)}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary transition-colors hover:bg-hover hover:text-accent"
            >
              <KeyRound className="h-3.5 w-3.5" />
            </button>
            {appLockHasPassword && (
              <button
                type="button"
                title={t("lock.lockNowTip")}
                onClick={() => setAppLocked(true)}
                className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary transition-colors hover:bg-hover hover:text-warning"
              >
                <Lock className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Group 3: App Preferences */}
          <div className="flex items-center gap-0.5 rounded-md border border-border/75 bg-app/70 p-0.5">
            <button
              type="button"
              title={
                updateInfo?.hasUpdate
                  ? t("topbar.updateAvailableTip", { version: updateInfo.latestVersion })
                  : t("topbar.checkUpdate")
              }
              onClick={() => setUpdateModalOpen(true)}
              className={`relative flex h-6 w-6 items-center justify-center rounded-sm transition-colors ${
                updateInfo?.hasUpdate
                  ? "text-accent hover:bg-hover"
                  : "text-text-secondary hover:bg-hover hover:text-text-primary"
              }`}
            >
              <ArrowUpCircle className="h-3.5 w-3.5" />
              {updateInfo?.hasUpdate && (
                <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-accent ring-1 ring-app" />
              )}
            </button>
            <button
              type="button"
              title={`${t("topbar.toggleTheme")} (${
                getUiTheme(getCounterpartThemeId(settings.theme)).name
              })`}
              onClick={() => void toggleThemeMode()}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary transition-colors hover:bg-hover hover:text-text-primary"
            >
              {isLightUiTheme(settings.theme) ? (
                <Moon className="h-3.5 w-3.5" />
              ) : (
                <Sun className="h-3.5 w-3.5" />
              )}
            </button>
            <button
              type="button"
              title={t("topbar.settings")}
              onClick={() => setSettingsModalOpen(true)}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary transition-colors hover:bg-hover hover:text-text-primary"
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Standalone Right Panel Toggle (symmetrical with left sidebar toggle) */}
          <button
            type="button"
            title={t("topbar.toggleRightPanel")}
            onClick={() => setRightPanel(!isCurrentRightOpen)}
            className={`flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
              isCurrentRightOpen
                ? "border-accent/40 bg-hover text-accent"
                : "border-border/75 bg-app/70 text-text-secondary hover:bg-hover hover:text-text-primary"
            }`}
          >
            <PanelRight className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Native-aligned frameless window controls */}
        <div className="ml-2 flex h-full items-center border-l border-border/60">
          <button
            type="button"
            title={t("topbar.minimize")}
            onClick={handleMinimize}
            className="flex h-full w-10 items-center justify-center text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={isMaximized ? t("topbar.restore") : t("topbar.maximize")}
            onClick={handleToggleMaximize}
            className="flex h-full w-10 items-center justify-center text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            {isMaximized ? (
              <Copy className="h-3 w-3" />
            ) : (
              <Square className="h-3 w-3" />
            )}
          </button>
          <button
            type="button"
            title={t("topbar.closeWindow")}
            onClick={handleClose}
            className="flex h-full w-10 items-center justify-center text-text-secondary hover:bg-error hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    </header>
  );
};
