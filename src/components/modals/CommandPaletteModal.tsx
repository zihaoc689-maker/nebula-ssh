import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Columns2,
  FileCode2,
  FolderSync,
  Moon,
  Network,
  Play,
  Plus,
  Radio,
  Rows2,
  Search,
  Server,
  Settings,
  Sun,
} from "lucide-react";
import { extractTemplateParams } from "../../lib/shortcuts";
import { getCounterpartThemeId, getUiTheme, isLightUiTheme } from "../../lib/themes";
import { useAppStore } from "../../store/useAppStore";
import { AnimatedModal } from "./AnimatedModal";

interface PaletteItem {
  id: string;
  label: string;
  sublabel?: string;
  category: string;
  icon: React.ReactNode;
  run: () => void;
}

export const CommandPaletteModal: React.FC = () => {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const sessions = useAppStore((s) => s.sessions);
  const snippets = useAppStore((s) => s.snippets);
  const settings = useAppStore((s) => s.settings);
  const openSessionInTab = useAppStore((s) => s.openSessionInTab);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const splitActiveTab = useAppStore((s) => s.splitActiveTab);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const toggleBroadcast = useAppStore((s) => s.toggleBroadcast);
  const setRightPanel = useAppStore((s) => s.setRightPanel);
  const setBottomPanel = useAppStore((s) => s.setBottomPanel);
  const setSettingsModalOpen = useAppStore((s) => s.setSettingsModalOpen);
  const setSshConfigImportOpen = useAppStore((s) => s.setSshConfigImportOpen);
  const setSnippetParamModal = useAppStore((s) => s.setSnippetParamModal);
  const sendCommandToActiveTarget = useAppStore((s) => s.sendCommandToActiveTarget);
  const toggleThemeMode = useAppStore((s) => s.toggleThemeMode);

  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const actions: PaletteItem[] = [
      {
        id: "act:new-session",
        label: "新建 SSH 会话",
        sublabel: "Ctrl/Cmd+N",
        category: "操作",
        icon: <Plus className="h-3.5 w-3.5 text-accent" />,
        run: () => openSessionModal(null),
      },
      {
        id: "act:split-v",
        label: "垂直分屏",
        sublabel: "Ctrl/Cmd+D",
        category: "布局",
        icon: <Columns2 className="h-3.5 w-3.5 text-accent" />,
        run: () => void splitActiveTab("vertical"),
      },
      {
        id: "act:split-h",
        label: "水平分屏",
        sublabel: "Ctrl/Cmd+Shift+D",
        category: "布局",
        icon: <Rows2 className="h-3.5 w-3.5 text-accent" />,
        run: () => void splitActiveTab("horizontal"),
      },
      {
        id: "act:broadcast",
        label: "切换当前标签页广播输入",
        category: "布局",
        icon: <Radio className="h-3.5 w-3.5 text-warning" />,
        run: () => toggleBroadcast(),
      },
      {
        id: "act:sidebar",
        label: "折叠 / 展开左侧栏",
        sublabel: "Ctrl/Cmd+B",
        category: "布局",
        icon: <Columns2 className="h-3.5 w-3.5 text-text-secondary" />,
        run: () => toggleSidebar(),
      },
      {
        id: "act:sftp",
        label: "打开 SFTP 双栏文件面板",
        category: "面板",
        icon: <FolderSync className="h-3.5 w-3.5 text-accent" />,
        run: () => setRightPanel(true, "sftp"),
      },
      {
        id: "act:pf",
        label: "打开端口转发面板",
        category: "面板",
        icon: <Network className="h-3.5 w-3.5 text-accent" />,
        run: () => setRightPanel(true, "portForward"),
      },
      {
        id: "act:history",
        label: "打开命令历史面板",
        category: "面板",
        icon: <Search className="h-3.5 w-3.5 text-accent" />,
        run: () => setBottomPanel(true, "history"),
      },
      {
        id: "act:import-ssh",
        label: "从 ~/.ssh/config 导入会话",
        category: "会话",
        icon: <FileCode2 className="h-3.5 w-3.5 text-accent" />,
        run: () => setSshConfigImportOpen(true),
      },
      {
        id: "act:theme",
        label: `切换到对应${isLightUiTheme(settings.theme) ? "暗色" : "亮色"}主题 (${
          getUiTheme(getCounterpartThemeId(settings.theme)).name
        })`,
        category: "外观",
        icon: isLightUiTheme(settings.theme) ? (
          <Moon className="h-3.5 w-3.5 text-accent" />
        ) : (
          <Sun className="h-3.5 w-3.5 text-warning" />
        ),
        run: () => void toggleThemeMode(),
      },
      {
        id: "act:settings",
        label: "打开外观与终端设置",
        category: "外观",
        icon: <Settings className="h-3.5 w-3.5 text-text-secondary" />,
        run: () => setSettingsModalOpen(true),
      },
    ];

    const sessionItems: PaletteItem[] = sessions.map((s) => ({
      id: `sess:${s.id}`,
      label: `连接: ${s.name}`,
      sublabel: `${s.username}@${s.host}:${s.port}`,
      category: "会话",
      icon: <Server className="h-3.5 w-3.5 text-success" />,
      run: () => void openSessionInTab(s),
    }));

    const snippetItems: PaletteItem[] = snippets.map((sn) => ({
      id: `snip:${sn.id}`,
      label: `执行: ${sn.name}`,
      sublabel: sn.command,
      category: "快捷命令",
      icon: <Play className="h-3.5 w-3.5 text-accent" />,
      run: () => {
        if (extractTemplateParams(sn.command).length > 0) {
          setSnippetParamModal(sn);
        } else {
          void sendCommandToActiveTarget(sn.command, true);
        }
      },
    }));

    const all = [...sessionItems, ...snippetItems, ...actions];
    const q = query.trim().toLowerCase();
    if (!q) return all.slice(0, 20);
    return all.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.sublabel?.toLowerCase().includes(q) ?? false) ||
        item.category.toLowerCase().includes(q)
    );
  }, [
    query,
    sessions,
    snippets,
    settings.theme,
    openSessionInTab,
    openSessionModal,
    splitActiveTab,
    toggleSidebar,
    toggleBroadcast,
    setRightPanel,
    setBottomPanel,
    setSettingsModalOpen,
    setSshConfigImportOpen,
    setSnippetParamModal,
    sendCommandToActiveTarget,
    toggleThemeMode,
  ]);

  const executeItem = (item: PaletteItem) => {
    setOpen(false);
    item.run();
  };

  return (
    <AnimatedModal open={open} align="top" onBackdropClick={() => setOpen(false)}>
      <div className="w-full max-w-xl overflow-hidden rounded-lg border border-border bg-panel shadow-2xl">
        <div className="flex items-center border-b border-border px-3 py-2.5">
          <Search className="mr-2 h-4 w-4 text-accent" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setOpen(false);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(items.length - 1, i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter" && items[selectedIdx]) {
                e.preventDefault();
                executeItem(items[selectedIdx]!);
              }
            }}
            placeholder="搜索会话、快捷命令或操作..."
            className="w-full bg-transparent text-sm text-text-primary placeholder:text-text-muted focus:outline-none"
          />
        </div>

        <div className="max-h-80 overflow-y-auto py-1">
          {items.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              onMouseEnter={() => setSelectedIdx(idx)}
              onClick={() => executeItem(item)}
              className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs ${
                idx === selectedIdx
                  ? "bg-hover text-text-primary"
                  : "text-text-secondary hover:bg-hover/60"
              }`}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                {item.icon}
                <div className="min-w-0">
                  <div className="truncate font-medium text-text-primary">{item.label}</div>
                  {item.sublabel && (
                    <div className="truncate font-mono text-[11px] text-text-muted">
                      {item.sublabel}
                    </div>
                  )}
                </div>
              </div>
              <span className="shrink-0 rounded-sm bg-app px-1.5 py-0.5 text-[10px] text-text-muted">
                {item.category}
              </span>
            </button>
          ))}

          {items.length === 0 && (
            <div className="py-8 text-center text-xs text-text-muted">无匹配项</div>
          )}
        </div>
      </div>
    </AnimatedModal>
  );
};
