import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpCircle,
  Columns2,
  Database,
  FileCode2,
  FolderSync,
  KeyRound,
  Lock,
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
  Terminal,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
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
  const { t } = useI18n();
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const sessions = useAppStore((s) => s.sessions);
  const dbConnections = useAppStore((s) => s.dbConnections);
  const localShells = useAppStore((s) => s.localShells);
  const snippets = useAppStore((s) => s.snippets);
  const settings = useAppStore((s) => s.settings);
  const openSessionInTab = useAppStore((s) => s.openSessionInTab);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const openDbInTab = useAppStore((s) => s.openDbInTab);
  const openDbModal = useAppStore((s) => s.openDbModal);
  const openLocalTerminalInTab = useAppStore((s) => s.openLocalTerminalInTab);
  const setKeyManagerModalOpen = useAppStore((s) => s.setKeyManagerModalOpen);
  const setBatchExecModalOpen = useAppStore((s) => s.setBatchExecModalOpen);
  const appLockHasPassword = useAppStore((s) => s.appLockHasPassword);
  const setAppLocked = useAppStore((s) => s.setAppLocked);
  const splitActiveTab = useAppStore((s) => s.splitActiveTab);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const toggleBroadcast = useAppStore((s) => s.toggleBroadcast);
  const setRightPanel = useAppStore((s) => s.setRightPanel);
  const setRightBottomPanel = useAppStore((s) => s.setRightBottomPanel);
  const setDbRightPanel = useAppStore((s) => s.setDbRightPanel);
  const setSettingsModalOpen = useAppStore((s) => s.setSettingsModalOpen);
  const setUpdateModalOpen = useAppStore((s) => s.setUpdateModalOpen);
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
        label: t("palette.actNewSession"),
        sublabel: "Ctrl/Cmd+N",
        category: t("palette.catAction"),
        icon: <Plus className="h-3.5 w-3.5 text-accent" />,
        run: () => openSessionModal(null),
      },
      {
        id: "act:new-db",
        label: t("db.paletteNewDb"),
        category: t("db.paletteCat"),
        icon: <Database className="h-3.5 w-3.5 text-accent" />,
        run: () => openDbModal(null),
      },
      {
        id: "act:split-v",
        label: t("palette.actSplitV"),
        sublabel: "Ctrl/Cmd+D",
        category: t("palette.catAction"),
        icon: <Columns2 className="h-3.5 w-3.5 text-accent" />,
        run: () => void splitActiveTab("vertical"),
      },
      {
        id: "act:split-h",
        label: t("palette.actSplitH"),
        sublabel: "Ctrl/Cmd+Shift+D",
        category: t("palette.catAction"),
        icon: <Rows2 className="h-3.5 w-3.5 text-accent" />,
        run: () => void splitActiveTab("horizontal"),
      },
      {
        id: "act:broadcast",
        label: t("palette.actToggleBroadcast"),
        category: t("palette.catAction"),
        icon: <Radio className="h-3.5 w-3.5 text-warning" />,
        run: () => toggleBroadcast(),
      },
      {
        id: "act:batch-exec",
        label: t("batch.title"),
        category: t("palette.catAction"),
        icon: <Terminal className="h-3.5 w-3.5 text-accent" />,
        run: () => setBatchExecModalOpen(true),
      },
      ...(appLockHasPassword
        ? [
            {
              id: "act:lock-app",
              label: t("lock.lockNow"),
              sublabel: "Ctrl/Cmd+Shift+L",
              category: t("palette.catAction"),
              icon: <Lock className="h-3.5 w-3.5 text-warning" />,
              run: () => setAppLocked(true),
            },
          ]
        : []),
      {
        id: "act:sidebar",
        label: t("palette.actToggleSidebar"),
        sublabel: "Ctrl/Cmd+B",
        category: t("palette.catAction"),
        icon: <Columns2 className="h-3.5 w-3.5 text-text-secondary" />,
        run: () => toggleSidebar(),
      },
      {
        id: "act:sftp",
        label: t("palette.actToggleSftp"),
        category: t("palette.catAction"),
        icon: <FolderSync className="h-3.5 w-3.5 text-accent" />,
        run: () => setRightPanel(true, "sftp"),
      },
      {
        id: "act:pf",
        label: t("palette.actTogglePf"),
        category: t("palette.catAction"),
        icon: <Network className="h-3.5 w-3.5 text-accent" />,
        run: () => setRightBottomPanel(true, "portForward"),
      },
      {
        id: "act:history",
        label: t("palette.actToggleHistory"),
        category: t("palette.catAction"),
        icon: <Search className="h-3.5 w-3.5 text-accent" />,
        run: () => {
          const active = useAppStore.getState().getActiveTab();
          if (active?.kind === "database") {
            setDbRightPanel(true, "dbHistory");
          } else {
            setRightPanel(true, "history");
          }
        },
      },
      {
        id: "act:import-ssh",
        label: t("palette.actImportSsh"),
        category: t("palette.catSession"),
        icon: <FileCode2 className="h-3.5 w-3.5 text-accent" />,
        run: () => setSshConfigImportOpen(true),
      },
      {
        id: "act:theme",
        label: `${t("palette.actToggleTheme")} (${
          getUiTheme(getCounterpartThemeId(settings.theme)).name
        })`,
        category: t("palette.catAction"),
        icon: isLightUiTheme(settings.theme) ? (
          <Moon className="h-3.5 w-3.5 text-accent" />
        ) : (
          <Sun className="h-3.5 w-3.5 text-warning" />
        ),
        run: () => void toggleThemeMode(),
      },
      {
        id: "act:check-update",
        label: t("palette.actCheckUpdate"),
        category: t("palette.catAction"),
        icon: <ArrowUpCircle className="h-3.5 w-3.5 text-accent" />,
        run: () => setUpdateModalOpen(true),
      },
      {
        id: "act:key-manager",
        label: t("keys.title"),
        category: t("palette.catAction"),
        icon: <KeyRound className="h-3.5 w-3.5 text-accent" />,
        run: () => setKeyManagerModalOpen(true),
      },
      {
        id: "act:settings",
        label: t("palette.actSettings"),
        category: t("palette.catAction"),
        icon: <Settings className="h-3.5 w-3.5 text-text-secondary" />,
        run: () => setSettingsModalOpen(true),
      },
    ];

    const sessionItems: PaletteItem[] = sessions.map((s) => ({
      id: `sess:${s.id}`,
      label: `${t("common.connect")}: ${s.name}`,
      sublabel: `${s.username}@${s.host}:${s.port}`,
      category: t("palette.catSession"),
      icon: <Server className="h-3.5 w-3.5 text-success" />,
      run: () => void openSessionInTab(s),
    }));

    const snippetItems: PaletteItem[] = snippets.map((sn) => ({
      id: `snip:${sn.id}`,
      label: sn.name,
      sublabel: sn.command,
      category: t("palette.catSnippet"),
      icon: <Play className="h-3.5 w-3.5 text-accent" />,
      run: () => {
        if (extractTemplateParams(sn.command).length > 0) {
          setSnippetParamModal(sn);
        } else {
          void sendCommandToActiveTarget(sn.command, true);
        }
      },
    }));

    const dbItems: PaletteItem[] = dbConnections.map((d) => ({
      id: `db:${d.id}`,
      label: `${t("common.connect")}: ${d.name}`,
      sublabel: d.engine === "sqlite" ? d.filePath || d.database : `${d.engine} · ${d.host}:${d.port}`,
      category: t("db.paletteCat"),
      icon: <Database className="h-3.5 w-3.5 text-accent" />,
      run: () => void openDbInTab(d),
    }));

    const localItems: PaletteItem[] = localShells.map((sh) => ({
      id: `local:${sh.id}`,
      label: `${t("local.terminal")}: ${sh.name}`,
      sublabel: sh.program,
      category: t("local.terminal"),
      icon: <Terminal className="h-3.5 w-3.5 text-success" />,
      run: () => void openLocalTerminalInTab(sh.id),
    }));

    const all = [...sessionItems, ...dbItems, ...localItems, ...snippetItems, ...actions];
    const q = query.trim().toLowerCase();
    if (!q) return all.slice(0, 24);
    const tokens = q.split(/\s+/).filter(Boolean);
    return all.filter((item) => {
      const hay = `${item.label} ${item.sublabel ?? ""} ${item.category}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [
    t,
    query,
    sessions,
    dbConnections,
    localShells,
    snippets,
    settings.theme,
    openSessionInTab,
    openSessionModal,
    openDbInTab,
    openDbModal,
    openLocalTerminalInTab,
    setKeyManagerModalOpen,
    splitActiveTab,
    toggleSidebar,
    toggleBroadcast,
    setRightPanel,
    setRightBottomPanel,
    setDbRightPanel,
    setSettingsModalOpen,
    setUpdateModalOpen,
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
            placeholder={t("palette.placeholder")}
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
            <div className="py-8 text-center text-xs text-text-muted">{t("palette.empty")}</div>
          )}
        </div>
      </div>
    </AnimatedModal>
  );
};
