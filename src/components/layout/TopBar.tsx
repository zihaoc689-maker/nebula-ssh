import React, { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowRight,
  Columns2,
  Command,
  Copy,
  History,
  KeyRound,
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
import { isTauriRuntime } from "../../lib/tauri";
import { isLightUiTheme } from "../../lib/themes";
import { useAppStore } from "../../store/useAppStore";
import type { AuthMethod } from "../../types";
import { AnimatedPopover } from "../modals/AnimatedModal";

export const TopBar: React.FC = () => {
  const [quickTarget, setQuickTarget] = useState("");
  const [quickAuthOpen, setQuickAuthOpen] = useState(false);
  const [quickAuthMethod, setQuickAuthMethod] = useState<AuthMethod>("agent");
  const [quickPassword, setQuickPassword] = useState("");
  const [isMaximized, setIsMaximized] = useState(false);

  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const bottomPanelOpen = useAppStore((s) => s.bottomPanelOpen);
  const bottomPanelTab = useAppStore((s) => s.bottomPanelTab);
  const settings = useAppStore((s) => s.settings);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const setRightPanel = useAppStore((s) => s.setRightPanel);
  const setBottomPanel = useAppStore((s) => s.setBottomPanel);
  const openQuickConnect = useAppStore((s) => s.openQuickConnect);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const splitActiveTab = useAppStore((s) => s.splitActiveTab);
  const setSettingsModalOpen = useAppStore((s) => s.setSettingsModalOpen);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const updateSettings = useAppStore((s) => s.updateSettings);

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

  const handleQuickSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = quickTarget.trim();
    if (!target) return;
    const pw = quickPassword;
    setQuickPassword("");
    setQuickAuthOpen(false);
    await openQuickConnect(target, {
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
    void getCurrentWindow().close().catch(() => {});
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
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-accent/15 text-accent ring-1 ring-accent/25">
            <Terminal className="h-3.5 w-3.5" />
          </div>
          <span className="text-xs font-semibold tracking-wide text-text-primary">
            Nebula SSH
          </span>
        </div>

        <div className="h-4 w-px bg-border" />

        <button
          type="button"
          title="切换侧栏 (Ctrl/Cmd+B)"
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
          title="新建会话 (Ctrl/Cmd+N)"
          onClick={() => openSessionModal(null)}
          className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-xs font-medium text-white shadow-sm hover:bg-accent-hover"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>新建会话</span>
        </button>
      </div>

      {/* Center: Modern Unified Quick Connect Pill (surrounded by draggable space) */}
      <div
        data-tauri-drag-region
        className="flex min-w-0 flex-1 items-center justify-center px-2"
      >
        <form
          data-no-drag="true"
          onSubmit={(e) => void handleQuickSubmit(e)}
          className="relative flex w-full max-w-md items-center"
        >
          <div className="flex h-7 w-full items-center rounded-md border border-border bg-app pl-2.5 pr-1 shadow-inner focus-within:border-accent focus-within:ring-1 focus-within:ring-accent/30">
            <Zap className="mr-1.5 h-3.5 w-3.5 shrink-0 text-accent" />
            <input
              type="text"
              value={quickTarget}
              onChange={(e) => setQuickTarget(e.target.value)}
              placeholder="快速连接: user@host:port"
              className="h-full min-w-0 flex-1 bg-transparent font-mono text-xs text-text-primary placeholder:font-sans placeholder:text-text-muted focus:outline-none"
            />
            <button
              type="button"
              title="快速连接认证选项"
              onClick={() => setQuickAuthOpen((v) => !v)}
              className={`mr-1 flex h-5 items-center gap-1 rounded-sm px-1.5 text-[11px] ${
                quickAuthOpen
                  ? "bg-accent/15 text-accent"
                  : "text-text-muted hover:bg-hover hover:text-text-primary"
              }`}
            >
              <KeyRound className="h-3 w-3" />
              <span className="hidden md:inline">
                {quickAuthMethod === "agent"
                  ? "Agent"
                  : quickAuthMethod === "password"
                    ? "密码"
                    : "公钥"}
              </span>
            </button>
            <button
              type="submit"
              title="立即连接"
              className="inline-flex h-5 items-center gap-1 rounded-sm bg-panel px-2 text-[11px] font-medium text-text-primary ring-1 ring-border hover:bg-accent hover:text-white hover:ring-accent"
            >
              <span>连接</span>
              <ArrowRight className="h-3 w-3" />
            </button>
          </div>

          <AnimatedPopover
            open={quickAuthOpen}
            className="absolute left-0 top-9 z-40 w-full"
          >
            <div className="w-full rounded-lg border border-border bg-panel p-3 shadow-2xl">
              <div className="mb-2 flex items-center justify-between text-xs font-medium text-text-primary">
                <span>快速连接认证方式</span>
                <span className="text-[11px] text-text-muted">仅内存使用，不保存明文</span>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={quickAuthMethod}
                  onChange={(e) => setQuickAuthMethod(e.target.value as AuthMethod)}
                  className="rounded-sm border border-border bg-app px-2 py-1 text-xs text-text-primary"
                >
                  <option value="agent">SSH Agent</option>
                  <option value="password">密码</option>
                  <option value="publicKey">默认公钥</option>
                </select>
                {quickAuthMethod === "password" && (
                  <input
                    type="password"
                    value={quickPassword}
                    onChange={(e) => setQuickPassword(e.target.value)}
                    placeholder="输入临时密码"
                    className="flex-1 rounded-sm border border-border bg-app px-2 py-1 text-xs text-text-primary placeholder:text-text-muted"
                  />
                )}
              </div>
            </div>
          </AnimatedPopover>
        </form>
      </div>

      {/* Right: Grouped Tool Controls + Custom Integrated Window Controls */}
      <div className="flex h-full shrink-0 items-center">
        <div className="flex items-center gap-0.5 rounded-md border border-border/80 bg-app/70 p-0.5">
          <button
            type="button"
            title="垂直分屏 (Ctrl/Cmd+D)"
            onClick={() => void splitActiveTab("vertical")}
            className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Columns2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="水平分屏 (Ctrl/Cmd+Shift+D)"
            onClick={() => void splitActiveTab("horizontal")}
            className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Rows2 className="h-3.5 w-3.5" />
          </button>
          <div className="mx-0.5 h-3.5 w-px bg-border" />
          <button
            type="button"
            title="历史命令记录"
            onClick={() =>
              setBottomPanel(!(bottomPanelOpen && bottomPanelTab === "history"), "history")
            }
            className={`inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-xs ${
              bottomPanelOpen && bottomPanelTab === "history"
                ? "bg-hover text-accent"
                : "text-text-secondary hover:bg-hover hover:text-text-primary"
            }`}
          >
            <History className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">历史命令</span>
          </button>
          <button
            type="button"
            title="命令面板 (Ctrl/Cmd+K)"
            onClick={() => setCommandPaletteOpen(true)}
            className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-xs text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Command className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">命令面板</span>
          </button>
          <button
            type="button"
            title={isLightUiTheme(settings.theme) ? "切换到暗色主题" : "切换到亮色主题"}
            onClick={() =>
              void updateSettings({ theme: isLightUiTheme(settings.theme) ? "dark" : "light" })
            }
            className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            {isLightUiTheme(settings.theme) ? (
              <Moon className="h-3.5 w-3.5" />
            ) : (
              <Sun className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            title="外观与字体设置"
            onClick={() => setSettingsModalOpen(true)}
            className="flex h-6 w-6 items-center justify-center rounded-sm text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="切换右侧面板 (SFTP / 端口转发 / 连接信息)"
            onClick={() => setRightPanel(!rightPanelOpen)}
            className={`flex h-6 w-6 items-center justify-center rounded-sm ${
              rightPanelOpen
                ? "bg-hover text-accent"
                : "text-text-secondary hover:bg-hover hover:text-text-primary"
            }`}
          >
            <PanelRight className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Native-aligned frameless window controls */}
        <div className="ml-2 flex h-full items-center border-l border-border/60">
          <button
            type="button"
            title="最小化"
            onClick={handleMinimize}
            className="flex h-full w-10 items-center justify-center text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={isMaximized ? "还原窗口" : "最大化"}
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
            title="关闭窗口"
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
