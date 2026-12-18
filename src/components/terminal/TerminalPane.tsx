import React, { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import {
  ArrowLeftRight,
  ArrowUpRight,
  BookmarkPlus,
  Circle,
  ClipboardPaste,
  Copy,
  Eraser,
  FileDown,
  GripVertical,
  History,
  Loader2,
  Moon,
  Radio,
  RefreshCw,
  Search,
  Sun,
  Unplug,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { highlightLogOutputChunk, shellQuotePath } from "../../lib/logHighlighter";
import { getEnvMeta } from "../../lib/safety";
import { formatSshHostForTarget } from "../../lib/sshTargetParser";
import { api } from "../../lib/tauri";
import { recordTerminalSize, subscribeTerminalOutput } from "../../lib/terminalBuffer";
import {
  getTerminalLogContent,
  isTerminalRecording,
  startTerminalRecording,
  stopTerminalRecording,
} from "../../lib/terminalLogger";
import { getTerminalScheme, resolvePaneTerminalScheme } from "../../lib/themes";
import { useAppStore } from "../../store/useAppStore";
import type { TerminalPaneModel } from "../../types";
import { AnimatedPopover } from "../modals/AnimatedModal";
import { TerminalSearchBar } from "./TerminalSearchBar";

interface TerminalPaneProps {
  tabId: string;
  pane: TerminalPaneModel;
  isActive: boolean;
  isBroadcastParticipant: boolean;
  isTabVisible: boolean;
  canClosePane: boolean;
  isDraggingSelf?: boolean;
  isSwapTarget?: boolean;
  onHeaderPointerDown?: (e: React.PointerEvent<HTMLDivElement>, pane: TerminalPaneModel) => void;
}

export const TerminalPane: React.FC<TerminalPaneProps> = ({
  tabId,
  pane,
  isActive,
  isBroadcastParticipant,
  isTabVisible,
  canClosePane,
  isDraggingSelf = false,
  isSwapTarget = false,
  onHeaderPointerDown,
}) => {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const promptAnchorRef = useRef<{ row: number; col: number } | null>(null);
  const prevCwdRef = useRef<string>("~");
  const promptScanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [zoomDelta, setZoomDelta] = useState(0);
  const [zoomToastVisible, setZoomToastVisible] = useState(false);
  const [recording, setRecording] = useState(() => isTerminalRecording(pane.connectionId));
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [sftpDragOver, setSftpDragOver] = useState(false);

  const settings = useAppStore((s) => s.settings);
  const setActivePane = useAppStore((s) => s.setActivePane);
  const closePane = useAppStore((s) => s.closePane);
  const detachPaneToTab = useAppStore((s) => s.detachPaneToTab);
  const togglePaneSearch = useAppStore((s) => s.togglePaneSearch);
  const togglePaneThemeMode = useAppStore((s) => s.togglePaneThemeMode);
  const updatePaneCwd = useAppStore((s) => s.updatePaneCwd);
  const setRightPanel = useAppStore((s) => s.setRightPanel);
  const reconnectPane = useAppStore((s) => s.reconnectPane);
  const disconnectPane = useAppStore((s) => s.disconnectPane);
  const recordCommandHistory = useAppStore((s) => s.recordCommandHistory);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const pushToast = useAppStore((s) => s.pushToast);

  // Initialize xterm instance once per pane (persists buffer across reconnects!)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const scheme = resolvePaneTerminalScheme(settings.terminalScheme, pane.themeOverride);
    const isWindowsHost =
      typeof navigator !== "undefined" && /windows|win32|win64/i.test(navigator.userAgent);
    const term = new Terminal({
      allowProposedApi: true,
      fontFamily: settings.fontFamily,
      fontSize: settings.fontSize,
      lineHeight: settings.lineHeight,
      cursorStyle: settings.cursorStyle,
      cursorBlink: settings.cursorBlink,
      scrollback: settings.scrollback,
      theme: scheme.theme,
      minimumContrastRatio: 4.5,
      convertEol: false,
      allowTransparency: settings.opacity < 1,
      ...(pane.isLocal && isWindowsHost ? { windowsPty: { backend: "conpty" as const } } : {}),
    });

    const fit = new FitAddon();
    const search = new SearchAddon();
    const unicode11 = new Unicode11Addon();
    const webLinks = new WebLinksAddon((event, uri) => {
      if (event.ctrlKey || event.metaKey) {
        void api.openExternalUrl(uri).catch(() => window.open(uri, "_blank"));
      }
    });

    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(unicode11);
    term.loadAddon(webLinks);
    term.unicode.activeVersion = "11";

    term.open(el);
    fit.fit();
    recordTerminalSize(pane.connectionId, term.cols, term.rows);

    if (settings.webglEnabled) {
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          webgl.dispose();
          webglRef.current = null;
        });
        term.loadAddon(webgl);
        webglRef.current = webgl;
      } catch {
        // Fallback to canvas/DOM renderer cleanly
      }
    }

    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    // 1) Track remote CWD via OSC 7 (file://host/path)
    const osc7Disp = term.parser.registerOscHandler(7, (data) => {
      const parsed = parseOsc7Path(data);
      if (parsed) {
        const prev = getCurrentPaneCwd(tabId, pane.id);
        if (prev && prev !== parsed) prevCwdRef.current = prev;
        updatePaneCwd(pane.connectionId, parsed);
      }
      return true;
    });

    // 2) Track remote CWD via OSC 0/2 window title (e.g. "root@host: /var/log")
    const titleDisp = term.onTitleChange((title) => {
      const extracted = extractPathFromTitleOrPrompt(title);
      if (extracted) {
        const prev = getCurrentPaneCwd(tabId, pane.id);
        if (prev && prev !== extracted) prevCwdRef.current = prev;
        updatePaneCwd(pane.connectionId, extracted);
      }
    });

    // Send initial terminal dimensions (only if backend session is already registered)
    if (pane.isLocal) {
      void api.resizeLocalTerminal(pane.connectionId, term.cols, term.rows).catch(() => {});
    } else {
      void api.resizeTerminal(pane.connectionId, term.cols, term.rows).catch(() => {});
    }

    // Handle keyboard input & broadcast fan-out (always read fresh pane state from store!)
    const onDataDisp = term.onData((data) => {
      const state = useAppStore.getState();
      const currentTab = state.tabs.find((t) => t.id === tabId);
      const livePane = currentTab?.panes.find((p) => p.id === pane.id);
      if (!livePane) return;

      // Capture exact prompt-end cursor anchor on the first keystroke of a new command line,
      // and extract the FULL rendered command from xterm's buffer on Enter (captures Tab completion,
      // Up-Arrow history recall, mid-line edits, etc., while skipping zsh autosuggestion ghost text)
      if (data === "\r" || data === "\n") {
        const executedCmd = extractExecutedCommandFromBuffer(term, promptAnchorRef.current);
        promptAnchorRef.current = null;
        if (executedCmd) {
          void recordCommandHistory(livePane.sessionId, livePane.title, executedCmd);
          const nextCwd = resolveCdCommand(
            executedCmd,
            livePane.currentCwd ?? "~",
            prevCwdRef.current
          );
          if (nextCwd) {
            if (livePane.currentCwd && livePane.currentCwd !== nextCwd) {
              prevCwdRef.current = livePane.currentCwd;
            }
            updatePaneCwd(livePane.connectionId, nextCwd);
          }
        }
      } else if (data === "\x03" || data === "\x15" || data === "\x0c") {
        // Ctrl+C / Ctrl+U / Ctrl+L resets current line anchor
        promptAnchorRef.current = null;
      } else if (promptAnchorRef.current === null && term.buffer.active.type === "normal") {
        const buf = term.buffer.active;
        promptAnchorRef.current = {
          row: buf.baseY + buf.cursorY,
          col: buf.cursorX,
        };
      }

      const targets =
        currentTab && currentTab.broadcastEnabled && currentTab.broadcastPaneIds.includes(livePane.id)
          ? currentTab.panes.filter((p) => currentTab.broadcastPaneIds.includes(p.id))
          : [livePane];

      for (const target of targets) {
        if (target.state === "connected") {
          if (target.isLocal) {
            void api.sendLocalInput(target.connectionId, data).catch(() => {});
          } else {
            void api.sendTerminalInput(target.connectionId, data).catch(() => {});
          }
        }
      }
    });

    // Copy on select
    const onSelDisp = term.onSelectionChange(() => {
      if (!useAppStore.getState().settings.copyOnSelect) return;
      const sel = term.getSelection();
      if (sel && sel.length > 0 && navigator.clipboard) {
        void navigator.clipboard.writeText(sel).catch(() => {});
      }
    });

    // Forward PTY SIGWINCH on resize
    const onResizeDisp = term.onResize(({ cols, rows }) => {
      recordTerminalSize(pane.connectionId, cols, rows);
      if (pane.isLocal) {
        void api.resizeLocalTerminal(pane.connectionId, cols, rows).catch(() => {});
      } else {
        void api.resizeTerminal(pane.connectionId, cols, rows).catch(() => {});
      }
    });

    let resizeRafId: number | null = null;
    const resizeObserver = new ResizeObserver(() => {
      if (el.offsetWidth <= 0 || el.offsetHeight <= 0) return;
      if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null;
        try {
          fit.fit();
          recordTerminalSize(pane.connectionId, term.cols, term.rows);
        } catch {
          // ignore fit race during teardown
        }
      });
    });
    resizeObserver.observe(el);

    // Subscribe to buffered SSH stdout stream for this connectionId (replays history cleanly on split/detach)
    const unsubscribeOutput = subscribeTerminalOutput(pane.connectionId, (bytes) => {
      const liveSettings = useAppStore.getState().settings;
      if (liveSettings.logHighlightEnabled) {
        const rendered = highlightLogOutputChunk(bytes, term.buffer.active.type === "alternate");
        term.write(rendered);
      } else {
        term.write(bytes);
      }
      // 3) Distro-specific prompt line scan (automatically disabled when Unified Terminal Style is enabled)
      if (liveSettings.unifiedTerminalStyle) return;
      if (promptScanTimerRef.current) clearTimeout(promptScanTimerRef.current);
      promptScanTimerRef.current = setTimeout(() => {
        if (useAppStore.getState().settings.unifiedTerminalStyle) return;
        try {
          const buf = term.buffer.active;
          const absY = buf.baseY + buf.cursorY;
          const currLine = buf.getLine(absY)?.translateToString(true) ?? "";
          const prevLine = absY > 0 ? buf.getLine(absY - 1)?.translateToString(true) ?? "" : "";
          const detected =
            extractPathFromPromptLine(currLine) ?? extractPathFromPromptLine(prevLine);
          if (detected) {
            const prev = getCurrentPaneCwd(tabId, pane.id);
            if (prev && prev !== detected) prevCwdRef.current = prev;
            updatePaneCwd(pane.connectionId, detected);
          }
        } catch {
          // ignore buffer race
        }
      }, 160);
    });

    return () => {
      unsubscribeOutput();
      if (promptScanTimerRef.current) clearTimeout(promptScanTimerRef.current);
      if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
      resizeObserver.disconnect();
      osc7Disp.dispose();
      titleDisp.dispose();
      onDataDisp.dispose();
      onSelDisp.dispose();
      onResizeDisp.dispose();
      webglRef.current?.dispose();
      webglRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
    // Intentionally mounted once per pane.connectionId to preserve buffer across reconnects
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.connectionId]);

  const effectiveFontSize = Math.min(32, Math.max(9, settings.fontSize + zoomDelta));
  const zoomPercent = Math.round((effectiveFontSize / Math.max(1, settings.fontSize)) * 100);

  const flashZoomBadge = useCallback(() => {
    setZoomToastVisible(true);
    if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = setTimeout(() => {
      setZoomToastVisible(false);
    }, 1500);
  }, []);

  // Reset local zoom offset when user applies a new base fontSize in Settings
  useEffect(() => {
    setZoomDelta(0);
  }, [settings.fontSize]);

  // Ctrl/Cmd + Mouse Wheel zoom on terminal viewport (prevent WebView2 browser zoom)
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      e.stopPropagation();
      const step = e.deltaY < 0 ? 1 : -1;
      const baseSize = useAppStore.getState().settings.fontSize;
      setZoomDelta((prev) => {
        const nextSize = Math.min(32, Math.max(9, baseSize + prev + step));
        return nextSize - baseSize;
      });
      flashZoomBadge();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "0") {
        e.preventDefault();
        setZoomDelta(0);
        flashZoomBadge();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false, capture: true });
    el.addEventListener("keydown", onKeyDown, true);
    return () => {
      el.removeEventListener("wheel", onWheel, true);
      el.removeEventListener("keydown", onKeyDown, true);
      if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    };
  }, [flashZoomBadge]);

  // Apply live appearance, per-pane dark/light override, zoom & WebGL updates without wiping terminal buffer
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const scheme = resolvePaneTerminalScheme(settings.terminalScheme, pane.themeOverride);
    term.options.theme = scheme.theme;
    term.options.fontFamily = settings.fontFamily;
    term.options.fontSize = effectiveFontSize;
    term.options.lineHeight = settings.lineHeight;
    term.options.cursorStyle = settings.cursorStyle;
    term.options.cursorBlink = settings.cursorBlink;
    term.options.scrollback = settings.scrollback;
    term.options.minimumContrastRatio = 4.5;
    term.options.allowTransparency = settings.opacity < 1;

    if (settings.webglEnabled && !webglRef.current) {
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          webgl.dispose();
          webglRef.current = null;
        });
        term.loadAddon(webgl);
        webglRef.current = webgl;
      } catch {
        // ignore if unsupported
      }
    } else if (!settings.webglEnabled && webglRef.current) {
      webglRef.current.dispose();
      webglRef.current = null;
    }

    try {
      fitRef.current?.fit();
      recordTerminalSize(pane.connectionId, term.cols, term.rows);
      if (pane.state === "connected") {
        if (pane.isLocal) {
          void api.resizeLocalTerminal(pane.connectionId, term.cols, term.rows).catch(() => {});
        } else {
          void api.resizeTerminal(pane.connectionId, term.cols, term.rows).catch(() => {});
        }
      }
    } catch {
      // ignore
    }
  }, [settings, pane.themeOverride, effectiveFontSize, pane.connectionId, pane.isLocal, pane.state]);

  // Re-fit, explicitly sync PTY dimensions, and focus when pane becomes active, connected, or visible
  useEffect(() => {
    if (!isTabVisible || !fitRef.current) return;
    const syncAndFit = (shouldFocus: boolean) => {
      const el = containerRef.current;
      const term = termRef.current;
      const fit = fitRef.current;
      if (!el || !term || !fit || el.offsetWidth <= 0 || el.offsetHeight <= 0) return;
      try {
        fit.fit();
        recordTerminalSize(pane.connectionId, term.cols, term.rows);
        if (pane.state === "connected") {
          if (pane.isLocal) {
            void api.resizeLocalTerminal(pane.connectionId, term.cols, term.rows).catch(() => {});
          } else {
            void api.resizeTerminal(pane.connectionId, term.cols, term.rows).catch(() => {});
          }
        }
        if (shouldFocus) {
          term.focus();
        }
      } catch {
        // ignore
      }
    };

    const rafId = requestAnimationFrame(() => syncAndFit(isActive));
    const settleTimer = setTimeout(() => syncAndFit(false), 180);
    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(settleTimer);
    };
  }, [isActive, isTabVisible, pane.state, pane.connectionId, pane.isLocal]);

  // Close terminal context menu on outside click / Escape
  useEffect(() => {
    if (!ctxMenu) return;
    const onClose = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    window.addEventListener("mousedown", onClose);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onClose);
      window.removeEventListener("keydown", onKey);
    };
  }, [ctxMenu]);

  const sendTextToTarget = useCallback(
    (text: string) => {
      if (!text) return;
      if (promptAnchorRef.current === null && termRef.current?.buffer.active.type === "normal") {
        const buf = termRef.current.buffer.active;
        promptAnchorRef.current = { row: buf.baseY + buf.cursorY, col: buf.cursorX };
      }
      const state = useAppStore.getState();
      const currentTab = state.tabs.find((t) => t.id === tabId);
      const livePane = currentTab?.panes.find((p) => p.id === pane.id);
      if (!livePane) return;
      const targets =
        currentTab && currentTab.broadcastEnabled && currentTab.broadcastPaneIds.includes(livePane.id)
          ? currentTab.panes.filter((p) => currentTab.broadcastPaneIds.includes(p.id))
          : [livePane];
      for (const target of targets) {
        if (target.state === "connected") {
          if (target.isLocal) {
            void api.sendLocalInput(target.connectionId, text).catch(() => {});
          } else {
            void api.sendTerminalInput(target.connectionId, text).catch(() => {});
          }
        }
      }
    },
    [pane.id, tabId]
  );

  const pasteClipboardToTerminal = useCallback(async () => {
    if (!navigator.clipboard) return;
    try {
      const text = await navigator.clipboard.readText();
      if (text) sendTextToTarget(text);
    } catch {
      pushToast("warning", "无法读取剪贴板内容");
    }
  }, [pushToast, sendTextToTarget]);

  // Right-click paste OR themed context menu (configurable in Settings)
  const handleContextMenu = async (e: React.MouseEvent) => {
    e.preventDefault();
    setActivePane(tabId, pane.id);
    termRef.current?.focus();
    if (useAppStore.getState().settings.rightClickAction === "menu") {
      const rect = viewportRef.current?.getBoundingClientRect();
      const x = rect ? Math.min(Math.max(8, e.clientX - rect.left), Math.max(8, rect.width - 180)) : 12;
      const y = rect ? Math.min(Math.max(8, e.clientY - rect.top), Math.max(8, rect.height - 220)) : 12;
      setCtxMenu({ x, y });
      return;
    }
    await pasteClipboardToTerminal();
  };

  const handleSaveQuickSession = () => {
    const now = new Date().toISOString();
    const formattedHost = formatSshHostForTarget(pane.host);
    const defaultName = pane.username.trim()
      ? `${pane.username.trim()}@${formattedHost}`
      : formattedHost;
    openSessionModal({
      id: "",
      name: defaultName,
      host: pane.host,
      port: pane.port,
      username: pane.username,
      authMethod: pane.authMethod,
      hasPassword: false,
      hasPassphrase: false,
      groupId: null,
      proxyJumps: [],
      portForwards: [],
      reconnectAttempts: settings.defaultReconnectAttempts,
      reconnectIntervalMs: settings.defaultReconnectIntervalMs,
      keepaliveIntervalSec: 30,
      sortOrder: 0,
      createdAt: now,
      updatedAt: now,
    });
  };

  const handleFindNext = useCallback(
    (term: string, opts: { regex: boolean; caseSensitive: boolean }) => {
      return (
        searchRef.current?.findNext(term, {
          regex: opts.regex,
          caseSensitive: opts.caseSensitive,
          decorations: {
            matchBackground: "#e0af6844",
            matchBorder: "#e0af68",
            matchOverviewRuler: "#e0af68",
            activeMatchBackground: "#7aa2f788",
            activeMatchBorder: "#7aa2f7",
            activeMatchColorOverviewRuler: "#7aa2f7",
          },
        }) ?? false
      );
    },
    []
  );

  const handleFindPrevious = useCallback(
    (term: string, opts: { regex: boolean; caseSensitive: boolean }) => {
      return (
        searchRef.current?.findPrevious(term, {
          regex: opts.regex,
          caseSensitive: opts.caseSensitive,
          decorations: {
            matchBackground: "#e0af6844",
            matchBorder: "#e0af68",
            matchOverviewRuler: "#e0af68",
            activeMatchBackground: "#7aa2f788",
            activeMatchBorder: "#7aa2f7",
            activeMatchColorOverviewRuler: "#7aa2f7",
          },
        }) ?? false
      );
    },
    []
  );

  const handleClearSearch = useCallback(() => {
    searchRef.current?.clearDecorations();
  }, []);

  const scheme = resolvePaneTerminalScheme(settings.terminalScheme, pane.themeOverride);
  const isTerminalLight = scheme.mode === "light";
  const counterpartTerminal = getTerminalScheme(scheme.counterpartId);
  const envMeta = getEnvMeta(pane.environment);

  const exportLogText = async (content: string) => {
    const safeTitle = pane.title.replace(/[^a-zA-Z0-9._-]+/g, "_");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const defaultName = `${safeTitle}-${stamp}.log`;
    try {
      const picked = await api.pickSavePath(t("terminal.exportLog"), defaultName);
      if (!picked) return;
      const savedPath = await api.saveTextFile(picked, content);
      pushToast("success", t("terminal.logSaved"), {
        detail: savedPath,
        actionLabel: t("common.openFolder"),
        durationMs: 7000,
        onClick: () => {
          void api.revealInFolder(savedPath);
        },
      });
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handleToggleRecording = () => {
    if (recording) {
      const content = stopTerminalRecording(pane.connectionId);
      setRecording(false);
      pushToast("info", t("terminal.recStopped"), {
        actionLabel: t("terminal.exportLog"),
        durationMs: 7000,
        onClick: () => {
          void exportLogText(content);
        },
      });
    } else {
      startTerminalRecording(pane.connectionId);
      setRecording(true);
      pushToast("info", t("terminal.recStarted"));
    }
  };

  const handleExportLog = () => {
    const recorded = getTerminalLogContent(pane.connectionId);
    if (recorded.trim().length > 0) {
      void exportLogText(recorded);
      return;
    }
    const term = termRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i)?.translateToString(true);
      if (line !== undefined) lines.push(line);
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const header = `# Nebula SSH Buffer Snapshot (${pane.title}) - ${new Date().toLocaleString()}\n`;
    void exportLogText(header + lines.join("\n") + "\n");
  };

  return (
    <div
      onMouseDown={() => setActivePane(tabId, pane.id)}
      className={`relative flex h-full w-full flex-col overflow-hidden bg-terminal ${
        isBroadcastParticipant ? "pane-broadcast-active" : ""
      } ${isDraggingSelf ? "opacity-55" : ""}`}
    >
      {/* Environment Top Strip (PROD / STAGING) */}
      {envMeta && (envMeta.id === "prod" || envMeta.id === "staging") && (
        <div
          className="h-[2.5px] w-full shrink-0"
          style={{ backgroundColor: envMeta.color }}
        />
      )}

      {/* Split pane header bar (subtle highlight on focused pane; draggable in split mode) */}
      <div
        onPointerDown={(e) => {
          if (!canClosePane) return;
          const targetEl = e.target as HTMLElement;
          if (targetEl.closest("button")) return;
          onHeaderPointerDown?.(e, pane);
        }}
        title={canClosePane ? t("terminal.dragTip") : undefined}
        className={`flex h-7 shrink-0 select-none items-center justify-between border-b border-border px-2.5 text-xs ${
          canClosePane ? "cursor-grab active:cursor-grabbing" : ""
        } ${isActive ? "bg-hover/80 text-text-primary" : "bg-sidebar text-text-secondary"}`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {canClosePane && <GripVertical className="h-3 w-3 shrink-0 text-text-muted/70" />}
          <ConnectionDot state={pane.state} hasError={!!pane.statusMessage && pane.state === "disconnected"} />
          {pane.isLocal && (
            <span
              className="shrink-0 rounded-sm px-1 py-0.2 text-[9px] font-bold text-success"
              style={{ backgroundColor: "color-mix(in srgb, var(--success) 16%, transparent)" }}
            >
              LOCAL
            </span>
          )}
          {envMeta && (
            <span
              className="shrink-0 rounded-sm px-1 py-0.2 text-[9px] font-bold text-white"
              style={{ backgroundColor: envMeta.color }}
            >
              {envMeta.shortLabel}
            </span>
          )}
          <span className="truncate font-medium">{pane.title}</span>
          {!pane.isLocal && (
            <span className="truncate text-[11px] text-text-muted">
              {pane.username}@{pane.host}:{pane.port}
            </span>
          )}
          {isBroadcastParticipant && (
            <span className="inline-flex items-center gap-1 rounded-sm bg-accent/20 px-1.5 py-0.5 text-[10px] font-medium text-accent">
              <Radio className="h-2.5 w-2.5" />
              {t("status.broadcastBtn")}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {!pane.isLocal && !pane.sessionId && (
            <button
              type="button"
              title={t("terminal.saveQuickSession")}
              onClick={(e) => {
                e.stopPropagation();
                handleSaveQuickSession();
              }}
              className="mr-0.5 inline-flex items-center gap-1 rounded-sm bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent hover:bg-accent hover:text-white"
            >
              <BookmarkPlus className="h-3 w-3" />
              <span className="hidden sm:inline">{t("common.save")}</span>
            </button>
          )}
          {zoomDelta !== 0 && (
            <button
              type="button"
              title={t("common.reset")}
              onClick={(e) => {
                e.stopPropagation();
                setZoomDelta(0);
                flashZoomBadge();
              }}
              className="mr-0.5 rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent hover:bg-accent hover:text-white"
            >
              {zoomPercent}%
            </button>
          )}
          <button
            type="button"
            title={`${
              isTerminalLight
                ? t("terminal.toggleThemeToDark")
                : t("terminal.toggleThemeToLight")
            } (${counterpartTerminal.name})`}
            onClick={(e) => {
              e.stopPropagation();
              togglePaneThemeMode(tabId, pane.id);
            }}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            {isTerminalLight ? <Moon className="h-3 w-3" /> : <Sun className="h-3 w-3" />}
          </button>
          <button
            type="button"
            title={recording ? t("terminal.stopRecTip") : t("terminal.startRecTip")}
            onClick={(e) => {
              e.stopPropagation();
              handleToggleRecording();
            }}
            className={`inline-flex items-center gap-1 rounded-sm px-1 py-0.5 text-[10px] ${
              recording
                ? "text-error hover:bg-hover"
                : "text-text-secondary hover:bg-hover hover:text-text-primary"
            }`}
          >
            <Circle className={`h-2.5 w-2.5 ${recording ? "animate-pulse fill-error" : ""}`} />
            {recording && <span className="font-mono font-bold">REC</span>}
          </button>
          <button
            type="button"
            title={t("terminal.exportLog")}
            onClick={(e) => {
              e.stopPropagation();
              handleExportLog();
            }}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <FileDown className="h-3 w-3" />
          </button>
          <button
            type="button"
            title={t("right.history")}
            onClick={(e) => {
              e.stopPropagation();
              setActivePane(tabId, pane.id);
              setRightPanel(true, "history");
            }}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <History className="h-3 w-3" />
          </button>
          <button
            type="button"
            title={t("terminal.searchTip")}
            onClick={(e) => {
              e.stopPropagation();
              togglePaneSearch(pane.id);
            }}
            className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Search className="h-3 w-3" />
          </button>
          {pane.state === "connected" ? (
            <button
              type="button"
              title={t("terminal.disconnectTip")}
              onClick={(e) => {
                e.stopPropagation();
                void disconnectPane(pane.id);
              }}
              className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-error"
            >
              <Unplug className="h-3 w-3" />
            </button>
          ) : (
            <button
              type="button"
              title={t("terminal.reconnectTip")}
              onClick={(e) => {
                e.stopPropagation();
                void reconnectPane(pane.id);
              }}
              className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-accent"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          )}
          {canClosePane && (
            <>
              <button
                type="button"
                title={t("workspace.dragDetach")}
                onClick={(e) => {
                  e.stopPropagation();
                  detachPaneToTab(tabId, pane.id);
                }}
                className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-accent"
              >
                <ArrowUpRight className="h-3 w-3" />
              </button>
              <button
                type="button"
                title={t("terminal.closePaneTip")}
                onClick={(e) => {
                  e.stopPropagation();
                  void closePane(tabId, pane.id);
                }}
                className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-error"
              >
                <X className="h-3 w-3" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Terminal viewport (supports SFTP drag-to-insert-path + configurable right-click menu) */}
      <div
        ref={viewportRef}
        className={`relative min-h-0 flex-1 overflow-hidden ${
          sftpDragOver ? "ring-2 ring-inset ring-accent" : ""
        }`}
        onMouseDown={() => {
          setActivePane(tabId, pane.id);
          setCtxMenu(null);
          requestAnimationFrame(() => termRef.current?.focus());
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("application/x-nebula-sftp-path")) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            setSftpDragOver(true);
          }
        }}
        onDragLeave={() => setSftpDragOver(false)}
        onDrop={(e) => {
          const remotePath = e.dataTransfer.getData("application/x-nebula-sftp-path");
          setSftpDragOver(false);
          if (remotePath) {
            e.preventDefault();
            e.stopPropagation();
            setActivePane(tabId, pane.id);
            sendTextToTarget(`${shellQuotePath(remotePath)} `);
            termRef.current?.focus();
          }
        }}
        onContextMenu={handleContextMenu}
        style={{
          backgroundColor: scheme.theme.background,
          opacity: settings.opacity,
          backdropFilter: settings.blur > 0 ? `blur(${settings.blur}px)` : undefined,
        }}
      >
        <div ref={containerRef} className="h-full w-full" />

        {/* Terminal Right-Click Context Menu */}
        {ctxMenu && (
          <div
            style={{ left: ctxMenu.x, top: ctxMenu.y }}
            onMouseDown={(e) => e.stopPropagation()}
            className="absolute z-30 min-w-[168px] rounded-md border border-border bg-panel p-1 text-xs shadow-2xl"
          >
            <button
              type="button"
              onClick={() => {
                const sel = termRef.current?.getSelection();
                if (sel && navigator.clipboard) {
                  void navigator.clipboard.writeText(sel).catch(() => {});
                }
                setCtxMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
            >
              <Copy className="h-3.5 w-3.5 text-text-muted" />
              <span>{t("terminal.ctxCopy")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                void pasteClipboardToTerminal();
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
            >
              <ClipboardPaste className="h-3.5 w-3.5 text-text-muted" />
              <span>{t("terminal.ctxPaste")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                termRef.current?.selectAll();
                setCtxMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
            >
              <Search className="h-3.5 w-3.5 text-text-muted" />
              <span>{t("db.selectAll")}</span>
            </button>
            <div className="my-1 border-t border-border/70" />
            <button
              type="button"
              onClick={() => {
                termRef.current?.clear();
                setCtxMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
            >
              <Eraser className="h-3.5 w-3.5 text-text-muted" />
              <span>{t("terminal.ctxClear")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                togglePaneSearch(pane.id);
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
            >
              <Search className="h-3.5 w-3.5 text-text-muted" />
              <span>{t("terminal.searchTip")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                handleToggleRecording();
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
            >
              <Circle
                className={`h-3.5 w-3.5 ${recording ? "fill-error text-error" : "text-text-muted"}`}
              />
              <span>{recording ? t("terminal.stopRecTip") : t("terminal.startRecTip")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                void handleExportLog();
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
            >
              <FileDown className="h-3.5 w-3.5 text-text-muted" />
              <span>{t("terminal.exportLog")}</span>
            </button>
          </div>
        )}

        {zoomToastVisible && (
          <div className="pointer-events-none absolute bottom-3 right-4 z-20 rounded-md border border-border bg-panel/95 px-2.5 py-1 font-mono text-[11px] font-medium text-text-primary shadow-lg">
            {effectiveFontSize}px ({zoomPercent}%)
          </div>
        )}

        <AnimatedPopover open={pane.searchOpen} className="absolute right-3 top-2 z-20">
          <TerminalSearchBar
            onFindNext={handleFindNext}
            onFindPrevious={handleFindPrevious}
            onClear={handleClearSearch}
            onClose={() => togglePaneSearch(pane.id)}
          />
        </AnimatedPopover>

        {/* Non-destructive overlay banner for connecting / reconnecting / disconnected */}
        {pane.state !== "connected" && (
          <div className="pointer-events-auto absolute bottom-3 left-3 right-3 z-10 flex items-center justify-between rounded-md border border-border bg-panel/95 px-3 py-2 text-xs shadow-md backdrop-blur-sm">
            <div className="flex min-w-0 items-center gap-2">
              {pane.state === "connecting" ||
              pane.state === "authenticating" ||
              pane.state === "reconnecting" ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
              ) : (
                <Unplug className="h-3.5 w-3.5 shrink-0 text-error" />
              )}
              <span className="truncate text-text-primary">
                {pane.state === "connecting" && `${t("conn.connecting")} ${pane.host}:${pane.port}...`}
                {pane.state === "authenticating" && `${t("conn.authenticating")} (${pane.username})...`}
                {pane.state === "reconnecting" &&
                  t("conn.reconnectingProgress", {
                    attempt: pane.reconnectAttempt ?? 1,
                    max: pane.reconnectMax ?? 3,
                  })}
                {pane.state === "disconnected" &&
                  (pane.statusMessage
                    ? `${t("conn.disconnected")}: ${pane.statusMessage}`
                    : t("conn.disconnected"))}
              </span>
            </div>
            {pane.state === "disconnected" && (
              <button
                type="button"
                onClick={() => void reconnectPane(pane.id)}
                className="ml-3 inline-flex shrink-0 items-center gap-1 rounded-sm bg-accent px-2.5 py-1 text-xs font-medium text-white hover:bg-accent-hover"
              >
                <RefreshCw className="h-3 w-3" />
                {t("common.reconnect")}
              </button>
            )}
          </div>
        )}

        {/* Swap target overlay when another split pane is dragged over this pane */}
        {isSwapTarget && (
          <div className="anim-popover-enter pointer-events-none absolute inset-1.5 z-30 flex items-center justify-center rounded-md border-2 border-dashed border-accent bg-accent/15 backdrop-blur-[1px]">
            <div className="flex items-center gap-2 rounded-md border border-border bg-panel/95 px-3 py-1.5 text-xs font-medium text-text-primary shadow-xl">
              <ArrowLeftRight className="h-3.5 w-3.5 text-accent" />
              <span>{t("workspace.dropSwapPane")}: {pane.title}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export const ConnectionDot: React.FC<{
  state: TerminalPaneModel["state"];
  hasError?: boolean;
}> = ({ state, hasError }) => {
  if (state === "connected") {
    return <span className="h-2 w-2 shrink-0 rounded-full bg-success" title="已连接" />;
  }
  if (state === "connecting" || state === "authenticating" || state === "reconnecting") {
    return (
      <Loader2
        className="h-3 w-3 shrink-0 animate-spin text-warning"
        aria-label="连接中"
      />
    );
  }
  if (hasError) {
    return <span className="h-2 w-2 shrink-0 rounded-full bg-error" title="连接错误" />;
  }
  return <span className="h-2 w-2 shrink-0 rounded-full bg-text-muted" title="已断开" />;
};

function getCurrentPaneCwd(tabId: string, paneId: string): string | null {
  const tab = useAppStore.getState().tabs.find((t) => t.id === tabId);
  return tab?.panes.find((p) => p.id === paneId)?.currentCwd ?? null;
}

/**
 * Extracts the exact executed shell command from xterm's rendered buffer right before Enter,
 * properly capturing Tab-completed paths, Up-Arrow recalled commands, wrapped multi-line commands,
 * while stripping prompt prefixes and ignoring dim/gray zsh-autosuggestions ghost text after the cursor.
 */
function extractExecutedCommandFromBuffer(
  term: Terminal,
  anchor: { row: number; col: number } | null
): string | null {
  try {
    const buf = term.buffer.active;
    // Skip fullscreen / alternate-screen TUI apps (vim, nano, htop, less, tmux)
    if (buf.type !== "normal") return null;

    const cursorAbsY = buf.baseY + buf.cursorY;
    const cursorX = buf.cursorX;

    let startY = cursorAbsY;
    while (startY > 0 && buf.getLine(startY)?.isWrapped) {
      startY -= 1;
    }
    let endY = cursorAbsY;
    while (endY + 1 < buf.length && buf.getLine(endY + 1)?.isWrapped) {
      endY += 1;
    }

    // Reconstruct logical line, stripping trailing zsh-autosuggestions ghost text (fg palette 8 / dim) past cursor
    const parts: string[] = [];
    for (let y = startY; y <= endY; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      if (y === cursorAbsY) {
        parts.push(readLineWithoutAutosuggestion(line, cursorX));
      } else if (y > cursorAbsY) {
        // Check if entire continuation row is ghost suggestion (fg=8 or dim)
        const firstCell = line.getCell(0);
        const isGhost =
          firstCell &&
          ((firstCell.isFgPalette() && firstCell.getFgColor() === 8) || Boolean(firstCell.isDim()));
        if (isGhost) break;
        parts.push(line.translateToString(true));
      } else {
        parts.push(line.translateToString(false));
      }
    }

    const fullLine = parts.join("").trimEnd();
    if (!fullLine) return null;

    // Never record password / passphrase prompts
    if (/(?:password|passphrase|enter pin|verification code)\b.*:\s*$/i.test(fullLine)) {
      return null;
    }

    let cmd: string;
    if (anchor && anchor.row === startY && anchor.col >= 0 && anchor.col <= fullLine.length) {
      cmd = fullLine.slice(anchor.col).trim();
    } else {
      cmd = stripPromptPrefix(fullLine);
    }

    // Ignore internal unified init script or empty strings
    if (!cmd || cmd.includes("__nebula_prompt") || cmd.includes("__nebula_precmd")) {
      return null;
    }
    return cmd;
  } catch {
    return null;
  }
}

function readLineWithoutAutosuggestion(
  line: NonNullable<ReturnType<Terminal["buffer"]["active"]["getLine"]>>,
  cursorX: number
): string {
  const len = line.length;
  let endCol = len;
  // Walk from cursorX to end: if remaining non-space cells are gray ghost text (palette 8 or dim), cut there
  for (let col = cursorX; col < len; col++) {
    const cell = line.getCell(col);
    if (!cell) continue;
    const ch = cell.getChars();
    if (!ch || ch === " ") continue;
    const isGhost =
      (cell.isFgPalette() && cell.getFgColor() === 8) || Boolean(cell.isDim());
    if (isGhost) {
      endCol = col;
    }
    break;
  }
  return line.translateToString(true, 0, endCol);
}

function stripPromptPrefix(line: string): string {
  const trimmed = line.trim();
  // Match unified prompt ("user@host /dir ❯ cmd"), Kali ("└─$ cmd" / "└─# cmd"),
  // Ubuntu ("user@host:/dir$ cmd"), CentOS ("[user@host dir]# cmd"), or generic ("$ cmd", "# cmd", "% cmd", "> cmd")
  const patterns = [
    /^.*?❯\s+(.+)$/,
    /^.*?└─[#$%]\s+(.+)$/,
    /^[^@\s]+@[^:\s]+:[^\s]*\s*[#$%>]\s+(.+)$/,
    /^\[[^\]]+\]\s*[#$%>]\s+(.+)$/,
    /^[#$%>]\s+(.+)$/,
  ];
  for (const re of patterns) {
    const m = trimmed.match(re);
    if (m?.[1]) return m[1].trim();
  }
  return "";
}

function parseOsc7Path(data: string): string | null {
  try {
    const trimmed = data.trim();
    if (trimmed.startsWith("file://")) {
      const url = new URL(trimmed);
      return decodeURIComponent(url.pathname) || "/";
    }
    if (trimmed.startsWith("/") || trimmed.startsWith("~")) {
      return trimmed;
    }
  } catch {
    // ignore malformed OSC 7
  }
  return null;
}

function extractPathFromTitleOrPrompt(text: string): string | null {
  const trimmed = text.trim();
  // Matches "user@host: /path/to/dir" or "user@host:~/dir"
  const colonMatch = trimmed.match(/:\s*(~(?:\/[^\s#$%>]*)?|\/[^\s#$%>]*)\s*$/);
  if (colonMatch?.[1]) {
    return colonMatch[1];
  }
  if (/^(~(\/[^\s]*)?|\/[^\s]*)$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function extractPathFromPromptLine(line: string): string | null {
  const trimmed = line.trimEnd();
  if (!trimmed) return null;
  // 1) Kali Linux 2-line prompt: "┌──(kali㉿kali)-[/var/log]" or "┌──(root💀kali)-[~]"
  const kaliMatch = trimmed.match(/-\[(~(?:\/[^\]\s]*)?|\/[^\]\s]*)\]\s*$/);
  if (kaliMatch?.[1]) {
    return kaliMatch[1];
  }
  // 2) Ubuntu / Debian prompt: "root@ubuntu:/var/log#" or "user@host:~/projects$"
  const ubuntuMatch = trimmed.match(
    /@[^:\s]+:\s*(~(?:\/[^\s#$%>\]\)]*)?|\/[^\s#$%>\]\)]*)\s*[#$%>]\s*$/
  );
  if (ubuntuMatch?.[1]) {
    return ubuntuMatch[1];
  }
  // 3) CentOS / Rocky / Tencent Cloud bracket prompt: "[root@VM-0-1 /var/log]#" or "[root@host ~]$"
  const centosMatch = trimmed.match(
    /\[[^\]]*@[^\s\]]+\s+(~(?:\/[^\]\s]*)?|\/[^\]\s]*)\]\s*[#$%>]\s*$/
  );
  if (centosMatch?.[1]) {
    return centosMatch[1];
  }
  return null;
}

function resolveCdCommand(cmd: string, currentCwd: string, prevCwd: string): string | null {
  // Handle chained commands by inspecting the last `cd` segment if present
  const segments = cmd.split(/&&|;/).map((s) => s.trim());
  let cwd = currentCwd || "~";
  let prev = prevCwd || "~";
  let changed = false;

  for (const seg of segments) {
    const match = seg.match(/^cd(?:\s+(.*))?$/);
    if (!match) continue;
    changed = true;
    const rawArg = (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
    if (!rawArg || rawArg === "~") {
      prev = cwd;
      cwd = "~";
    } else if (rawArg === "-") {
      const tmp = cwd;
      cwd = prev;
      prev = tmp;
    } else if (rawArg.startsWith("/") || rawArg.startsWith("~/")) {
      prev = cwd;
      cwd = normalizePosixPath(rawArg);
    } else {
      prev = cwd;
      const base = cwd.endsWith("/") ? cwd : `${cwd}/`;
      cwd = normalizePosixPath(`${base}${rawArg}`);
    }
  }

  return changed ? cwd : null;
}

function normalizePosixPath(path: string): string {
  const isTilde = path === "~" || path.startsWith("~/");
  const isAbs = path.startsWith("/");
  const stripped = isTilde ? path.slice(1) : path;
  const parts = stripped.split("/").filter((p) => p.length > 0 && p !== ".");
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  if (isTilde) {
    return stack.length === 0 ? "~" : `~/${stack.join("/")}`;
  }
  if (isAbs) {
    return `/${stack.join("/")}`;
  }
  return stack.join("/") || ".";
}
