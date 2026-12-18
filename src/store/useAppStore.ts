import { create } from "zustand";
import { normalizeLanguage, setActiveLanguage, translate } from "../lib/i18n";
import { syncAppIconToTheme } from "../lib/logoSvg";
import { detectDangerousSshCommand } from "../lib/safety";
import { api, isTauriRuntime } from "../lib/tauri";
import {
  collectAppExitBlockers,
  flushAllRegisteredSqlDrafts,
  probeRemoteEditorDirtyState,
} from "../lib/appExitGuard";
import { engineSupportsTransactions } from "../lib/dbEngines";
import { classifyDbTlsError } from "../lib/dbTls";
import {
  createKeyedAsyncQueue,
  evaluateDbTabLifecycleGuard,
  getDbTabDirtyGuard,
  unregisterDbTabDirtyGuard,
} from "../lib/dbTabGuards";
import {
  isLivePanePresent,
  removePaneFromTabsSafely,
  shouldCloseWholeTabForPaneClose,
  updateLivePaneAcrossTabs,
} from "../lib/paneLifecycle";
import {
  isPassphraseRequiredError,
  resolvePaneReconnectPlan,
  type QuickSshReconnectMeta,
} from "../lib/quickSshReconnect";
import {
  applyLatestDbConnectionToTab,
  applySavedSessionMetadataToPane,
  hasSavedSessionTargetChanged,
  resolveCommandSendTargets,
  toggleBroadcastKeepSelection,
  type CommandSendFailure,
  type CommandSendResult,
  type CommandSendSkipped,
} from "../lib/reconnectSync";
import { resolveRightPanelRestore } from "../lib/rightPanelState";
import {
  formatQuickSshTarget,
  formatQuickSshTitle,
  parseQuickSshTarget,
} from "../lib/sshTargetParser";
import { allocateDbDraftSlot } from "../lib/sqlTabsStorage";
import {
  clearTerminalBuffer,
  getTerminalSize,
  resetTerminalBufferOutput,
} from "../lib/terminalBuffer";
import { getCounterpartThemeId, getTerminalScheme, normalizeThemeId } from "../lib/themes";
import {
  loadWorkspaceSnapshot,
  MAX_WORKSPACE_SNAPSHOT_TABS,
  planWorkspaceRestoreTabs,
  saveWorkspaceSnapshot,
  type WorkspacePaneSnapshot,
} from "../lib/workspaceSnapshot";
import type {
  AppSettings,
  AuthMethod,
  BottomPanelTab,
  ChmodModalState,
  ConfirmDialogState,
  ConnectionStateEvent,
  DatabaseTabModel,
  DbConnection,
  DbGroup,
  DbQueryHistoryItem,
  DbRightPanelId,
  DbRightPanelTab,
  DbSecretInput,
  DbSslMode,
  DbWorkspaceContext,
  HistoryEntry,
  HostKeyPromptEvent,
  LocalShellInfo,
  PendingDbQuery,
  PortForwardState,
  RemoteEditorState,
  RightBottomPanelTab,
  RightPanelTab,
  RightRailZone,
  Session,
  SessionGroup,
  SessionSecretInput,
  Snippet,
  SplitDirection,
  SshRightPanelId,
  TerminalPaneModel,
  TransferTask,
  UpdateCheckResult,
  UpdateDownloadProgressEvent,
  WorkspaceTab,
} from "../types";

const DEFAULT_SETTINGS: AppSettings = {
  theme: "tokyo-night-dark",
  terminalScheme: "tokyo-night-dark",
  language: "zh-CN",
  autoCheckUpdates: true,
  uiFontFamily:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  uiFontSize: 13,
  fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, Consolas, monospace",
  fontSize: 14,
  lineHeight: 1.35,
  cursorStyle: "block",
  cursorBlink: true,
  scrollback: 10000,
  copyOnSelect: true,
  webglEnabled: false,
  opacity: 1,
  blur: 0,
  animationsEnabled: true,
  animationSpeed: 1.0,
  unifiedTerminalStyle: false,
  dbZoom: 1.0,
  dbFontFamily:
    "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, \"Microsoft YaHei\", monospace",
  rightClickAction: "paste",
  logHighlightEnabled: true,
  minimizeToTray: false,
  restoreWorkspaceOnStartup: true,
  appLockEnabled: false,
  autoLockMinutes: 0,
  defaultReconnectAttempts: 3,
  defaultReconnectIntervalMs: 2000,
};

const DB_HISTORY_STORAGE_KEY = "nebula-ssh:db-query-history";
const dbTabLifecycleQueue = createKeyedAsyncQueue();

function clampDbZoom(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 1.0;
  return Math.round(Math.min(1.8, Math.max(0.7, v)) * 100) / 100;
}

function loadDbQueryHistory(): DbQueryHistoryItem[] {
  try {
    const raw = localStorage.getItem(DB_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DbQueryHistoryItem[]).slice(0, 200) : [];
  } catch {
    return [];
  }
}

function saveDbQueryHistory(items: DbQueryHistoryItem[]) {
  try {
    localStorage.setItem(DB_HISTORY_STORAGE_KEY, JSON.stringify(items.slice(0, 200)));
  } catch {
    // ignore quota errors
  }
}

const quickDbConfigs = new Map<string, { conn: DbConnection; password?: string }>();
const quickSshMetas = new Map<string, QuickSshReconnectMeta>();
const manuallyDisconnectedConnections = new Set<string>();
let dbZoomPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDbQuerySeq = 0;

function waitTwoFrames(): Promise<void> {
  if (typeof requestAnimationFrame === "function") {
    return new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
  }
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function buildSplitPaneModel(
  activePane: TerminalPaneModel,
  sourceSession: Session | undefined,
  paneId: string,
  connectionId: string
): TerminalPaneModel {
  if (!sourceSession && activePane.isLocal) {
    return {
      id: paneId,
      connectionId,
      sessionId: null,
      isLocal: true,
      localShellId: activePane.localShellId ?? null,
      localShellName: activePane.localShellName ?? activePane.title,
      currentCwd: activePane.currentCwd ?? null,
      title: activePane.title,
      host: activePane.host || "localhost",
      port: 0,
      username: activePane.username || "local",
      authMethod: "agent",
      proxyJumps: [],
      state: "connecting",
      searchOpen: false,
    };
  }
  if (sourceSession) {
    return {
      id: paneId,
      connectionId,
      sessionId: sourceSession.id,
      title: sourceSession.name,
      host: sourceSession.host,
      port: sourceSession.port,
      username: sourceSession.username,
      authMethod: sourceSession.authMethod,
      proxyJumps: sourceSession.proxyJumps.map((j) => `${j.username}@${j.host}:${j.port}`),
      state: "connecting",
      searchOpen: false,
      environment: sourceSession.environment ?? null,
    };
  }
  return {
    id: paneId,
    connectionId,
    sessionId: null,
    title: activePane.title,
    host: activePane.host,
    port: activePane.port,
    username: activePane.username,
    authMethod: activePane.authMethod,
    proxyJumps: [],
    state: "connecting",
    searchOpen: false,
    environment: activePane.environment ?? null,
  };
}

function uid(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export interface ToastMessage {
  id: string;
  kind: "info" | "success" | "warning" | "error";
  text: string;
  detail?: string;
  actionLabel?: string;
  onClick?: () => void;
  closing?: boolean;
}

interface AppStoreState {
  // Persistent data
  groups: SessionGroup[];
  sessions: Session[];
  dbGroups: DbGroup[];
  dbConnections: DbConnection[];
  localShells: LocalShellInfo[];
  snippets: Snippet[];
  history: HistoryEntry[];
  settings: AppSettings;

  // Workspace tabs & splits
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  workspaceHydrated: boolean;

  // Live runtime state
  portForwardsByConn: Record<string, PortForwardState[]>;
  transfers: TransferTask[];
  hostKeyQueue: HostKeyPromptEvent[];
  toasts: ToastMessage[];

  // Layout panels & resizable dimensions
  sidebarOpen: boolean;
  sidebarMode: "ssh" | "database";
  sidebarWidth: number;
  rightPanelOpen: boolean;
  rightPanelWidth: number;
  rightPanelTab: RightPanelTab;
  rightBottomOpen: boolean;
  rightBottomTab: RightBottomPanelTab;
  dbRightPanelTab: DbRightPanelTab;
  sshRightTopItems: SshRightPanelId[];
  sshRightBottomItems: SshRightPanelId[];
  sshRightActiveTop: SshRightPanelId | null;
  sshRightActiveBottom: SshRightPanelId | null;
  sshRightLastTop: SshRightPanelId | null;
  sshRightLastBottom: SshRightPanelId | null;
  dbRightTopItems: DbRightPanelId[];
  dbRightBottomItems: DbRightPanelId[];
  dbRightActiveTop: DbRightPanelId | null;
  dbRightActiveBottom: DbRightPanelId | null;
  dbRightLastTop: DbRightPanelId | null;
  dbRightLastBottom: DbRightPanelId | null;
  bottomPanelOpen: boolean;
  bottomPanelHeight: number;
  bottomPanelTab: BottomPanelTab;
  sftpFollowTerminal: boolean;

  // Database studio runtime context & history
  dbWorkspaceCtxByTab: Record<string, DbWorkspaceContext>;
  dbQueryHistory: DbQueryHistoryItem[];
  pendingDbQuery: PendingDbQuery | null;

  // Modals
  newConnectionModalOpen: boolean;
  sessionModalOpen: boolean;
  editingSession: Session | null;
  defaultGroupIdForNewSession: string | null;
  dbModalOpen: boolean;
  editingDbConnection: DbConnection | null;
  defaultGroupIdForNewDb: string | null;
  snippetModalOpen: boolean;
  editingSnippet: Snippet | null;
  snippetParamModal: Snippet | null;
  settingsModalOpen: boolean;
  keyManagerModalOpen: boolean;
  batchExecModalOpen: boolean;
  appLocked: boolean;
  appLockHasPassword: boolean;
  updateModalOpen: boolean;
  commandPaletteOpen: boolean;
  sshConfigImportOpen: boolean;
  remoteEditor: RemoteEditorState | null;
  chmodModal: ChmodModalState | null;
  confirmDialog: ConfirmDialogState | null;

  // Software updates
  appVersion: string;
  checkingUpdate: boolean;
  updateInfo: UpdateCheckResult | null;
  updateError: string | null;
  updateProgress: UpdateDownloadProgressEvent | null;

  // Bootstrap & Events
  bootstrap: () => Promise<void>;
  pushToast: (
    kind: ToastMessage["kind"],
    text: string,
    opts?: { detail?: string; actionLabel?: string; onClick?: () => void; durationMs?: number }
  ) => void;
  dismissToast: (id: string) => void;

  // Sessions & Groups CRUD
  saveSession: (session: Session, secrets?: SessionSecretInput) => Promise<Session>;
  deleteSession: (sessionId: string) => Promise<void>;
  saveGroup: (group: SessionGroup) => Promise<SessionGroup>;
  deleteGroup: (groupId: string) => Promise<void>;
  toggleGroupCollapsed: (groupId: string) => Promise<void>;
  reorderTree: (groups: SessionGroup[], sessions: Session[]) => Promise<void>;
  setSessionsAndGroups: (groups: SessionGroup[], sessions: Session[]) => void;

  // Database Connections & Groups CRUD & Tabs
  saveDbConnection: (conn: DbConnection, secrets?: DbSecretInput) => Promise<DbConnection>;
  deleteDbConnection: (id: string) => Promise<void>;
  saveDbGroup: (group: DbGroup) => Promise<DbGroup>;
  deleteDbGroup: (groupId: string) => Promise<void>;
  toggleDbGroupCollapsed: (groupId: string) => Promise<void>;
  reorderDbTree: (groups: DbGroup[], connections: DbConnection[]) => Promise<void>;
  openDbInTab: (conn: DbConnection, opts?: { preferredDraftSlot?: number }) => Promise<void>;
  openQuickDbConnect: (conn: DbConnection, password?: string) => Promise<void>;
  reconnectDbTab: (
    tabId: string,
    opts?: { overrideSslMode?: DbSslMode | null; persistSslMode?: boolean; force?: boolean }
  ) => Promise<void>;
  setDbTabTxActive: (tabId: string, active: boolean) => void;
  setSidebarMode: (mode: "ssh" | "database") => void;
  openDbModal: (conn?: DbConnection | null, defaultGroupId?: string | null) => void;
  closeDbModal: () => void;

  // Local Terminal
  openLocalTerminalInTab: (shellId?: string | null) => Promise<void>;

  // Snippets & History
  saveSnippet: (snippet: Snippet) => Promise<void>;
  deleteSnippet: (snippetId: string) => Promise<void>;
  refreshHistory: (sessionId: string | null, query: string) => Promise<void>;
  recordCommandHistory: (
    sessionId: string | null,
    sessionName: string,
    command: string
  ) => Promise<void>;
  deleteHistoryEntry: (id: number) => Promise<void>;
  clearHistory: (sessionId: string | null) => Promise<void>;

  // Settings
  updateSettings: (partial: Partial<AppSettings>) => Promise<void>;
  setDbZoomLive: (zoom: number) => void;
  toggleThemeMode: () => Promise<void>;

  // Database right-panel & studio helpers
  setDbRightPanel: (open: boolean, tab?: DbRightPanelTab) => void;
  setDbWorkspaceCtx: (tabId: string, ctx: DbWorkspaceContext) => void;
  addDbQueryHistory: (item: Omit<DbQueryHistoryItem, "id" | "executedAt">) => void;
  deleteDbQueryHistory: (id: string) => void;
  clearDbQueryHistory: (dbId?: string | null) => void;
  dispatchDbQueryToTab: (tabId: string, query: string, run?: boolean) => void;
  clearPendingDbQuery: (seq?: number) => void;

  // Connections & Tabs/Splits
  openSessionInTab: (session: Session) => Promise<void>;
  openQuickConnect: (
    target: string,
    opts?: {
      authMethod?: AuthMethod;
      password?: string;
      privateKeyPath?: string;
      passphrase?: string;
    }
  ) => Promise<void>;
  splitActiveTab: (
    direction: SplitDirection,
    session?: Session,
    authOverride?: { password?: string; passphrase?: string }
  ) => Promise<void>;
  closeTab: (tabId: string, force?: boolean) => Promise<void>;
  reorderTabs: (fromTabId: string, toTabId: string, position: "before" | "after") => void;
  mergeTabIntoSplit: (
    sourceTabId: string,
    targetTabId: string,
    placement: "right" | "bottom" | "left"
  ) => void;
  splitTabWithSelf: (
    tabId: string,
    placement: "right" | "bottom" | "left",
    authOverride?: { password?: string; passphrase?: string }
  ) => Promise<void>;
  startPendingSplitFromTab: (
    tabId: string,
    placement: "right" | "bottom" | "left",
    preferredTabId?: string | null
  ) => void;
  assignTabToPendingSplit: (targetTabId: string, sourceTabId: string) => void;
  assignSessionToPendingSplit: (targetTabId: string, session: Session) => Promise<void>;
  cancelPendingSplit: (tabId: string) => void;
  swapPanes: (tabId: string, fromPaneId: string, toPaneId: string) => void;
  rearrangeTwoPaneSplit: (
    tabId: string,
    draggedPaneId: string,
    placement: "left" | "right" | "top" | "bottom"
  ) => void;
  detachPaneToTab: (tabId: string, paneId: string, insertIndex?: number) => void;
  closePane: (tabId: string, paneId: string) => Promise<void>;
  setActiveTab: (tabId: string) => void;
  setActivePane: (tabId: string, paneId: string) => void;
  cyclePaneFocus: (delta: 1 | -1) => void;
  togglePaneSearch: (paneId?: string) => void;
  togglePaneThemeMode: (tabId: string, paneId: string) => void;
  updatePaneCwd: (connectionId: string, cwd: string) => void;
  setTabSplitRatios: (tabId: string, ratios: { colRatio?: number; rowRatio?: number }) => void;
  reconnectPane: (
    paneId: string,
    authOverride?: { password?: string; passphrase?: string }
  ) => Promise<void>;
  disconnectPane: (paneId: string) => Promise<void>;
  sendCommandToActiveTarget: (
    command: string,
    appendNewline?: boolean,
    opts?: {
      broadcastOnly?: boolean;
      targetPaneIds?: string[];
      onResolved?: (res: CommandSendResult) => void;
    }
  ) => Promise<CommandSendResult>;

  // Broadcast
  toggleBroadcast: (tabId?: string) => void;
  togglePaneBroadcastMembership: (tabId: string, paneId: string) => void;

  // Runtime event handlers
  requestAppExit: () => Promise<void>;
  handleConnectionStateEvent: (event: ConnectionStateEvent) => void;
  enqueueHostKeyPrompt: (event: HostKeyPromptEvent) => void;
  resolveHostKeyPrompt: (requestId: string, accept: boolean) => Promise<void>;
  setPortForwards: (connectionId: string, forwards: PortForwardState[]) => void;
  upsertTransfer: (task: TransferTask) => void;
  refreshTransfers: () => Promise<void>;

  // Layout toggles & resizers
  toggleSidebar: () => void;
  setSidebarWidth: (width: number) => void;
  setRightPanel: (open: boolean, tab?: RightPanelTab) => void;
  setRightBottomPanel: (open: boolean, tab?: RightBottomPanelTab) => void;
  setRightPanelWidth: (width: number) => void;
  toggleRightRailItem: (mode: "ssh" | "db", id: SshRightPanelId | DbRightPanelId) => void;
  closeRightZone: (mode: "ssh" | "db", zone: RightRailZone) => void;
  moveRightRailItem: (
    mode: "ssh" | "db",
    id: SshRightPanelId | DbRightPanelId,
    targetZone: RightRailZone,
    targetIndex: number
  ) => void;
  setBottomPanel: (open: boolean, tab?: BottomPanelTab) => void;
  setBottomPanelHeight: (height: number) => void;
  setSftpFollowTerminal: (follow: boolean) => void;

  // Modal controls
  setNewConnectionModalOpen: (open: boolean) => void;
  openSessionModal: (session?: Session | null, defaultGroupId?: string | null) => void;
  closeSessionModal: () => void;
  openSnippetModal: (snippet?: Snippet | null) => void;
  closeSnippetModal: () => void;
  setSnippetParamModal: (snippet: Snippet | null) => void;
  setSettingsModalOpen: (open: boolean) => void;
  setKeyManagerModalOpen: (open: boolean) => void;
  setBatchExecModalOpen: (open: boolean) => void;
  setAppLocked: (locked: boolean) => void;
  refreshAppLockStatus: () => Promise<void>;
  setUpdateModalOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setSshConfigImportOpen: (open: boolean) => void;
  setRemoteEditor: (state: RemoteEditorState | null) => void;
  setChmodModal: (state: ChmodModalState | null) => void;
  openConfirmDialog: (dialog: ConfirmDialogState) => void;
  closeConfirmDialog: () => void;

  // Software update actions
  checkForUpdates: (silent?: boolean) => Promise<void>;
  downloadUpdate: (launchAfter: boolean) => Promise<void>;
  setUpdateProgress: (ev: UpdateDownloadProgressEvent | null) => void;

  // Selectors
  getActiveTab: () => WorkspaceTab | null;
  getActivePane: () => TerminalPaneModel | null;
}

const RIGHT_RAIL_LAYOUT_KEY = "nebula-ssh:right-rail-layout-v1";
const ALL_SSH_RIGHT_IDS: SshRightPanelId[] = [
  "sftp",
  "history",
  "connectionInfo",
  "monitor",
  "portForward",
];
const ALL_DB_RIGHT_IDS: DbRightPanelId[] = ["dbSchema", "dbHistory", "dbInfo"];

interface RightRailLayoutPersisted {
  sshRightTopItems: SshRightPanelId[];
  sshRightBottomItems: SshRightPanelId[];
  dbRightTopItems: DbRightPanelId[];
  dbRightBottomItems: DbRightPanelId[];
  sshRightLastTop?: SshRightPanelId | null;
  sshRightLastBottom?: SshRightPanelId | null;
  dbRightLastTop?: DbRightPanelId | null;
  dbRightLastBottom?: DbRightPanelId | null;
}

function normalizeRailZones<T extends string>(
  allIds: T[],
  topRaw: unknown,
  bottomRaw: unknown,
  defaultTop: T[],
  defaultBottom: T[]
): { top: T[]; bottom: T[] } {
  if (!Array.isArray(topRaw) || !Array.isArray(bottomRaw)) {
    return { top: [...defaultTop], bottom: [...defaultBottom] };
  }
  const allowed = new Set<string>(allIds);
  const seen = new Set<string>();
  const top: T[] = [];
  const bottom: T[] = [];
  for (const item of topRaw) {
    if (typeof item === "string" && allowed.has(item) && !seen.has(item)) {
      seen.add(item);
      top.push(item as T);
    }
  }
  for (const item of bottomRaw) {
    if (typeof item === "string" && allowed.has(item) && !seen.has(item)) {
      seen.add(item);
      bottom.push(item as T);
    }
  }
  // Ensure any newly introduced panel IDs are always present
  for (const id of allIds) {
    if (!seen.has(id)) {
      if (defaultBottom.includes(id)) bottom.push(id);
      else top.push(id);
    }
  }
  return { top, bottom };
}

function loadRightRailLayout(): RightRailLayoutPersisted {
  const defaultSshTop: SshRightPanelId[] = ["sftp", "history", "connectionInfo"];
  const defaultSshBottom: SshRightPanelId[] = ["monitor", "portForward"];
  const defaultDbTop: DbRightPanelId[] = ["dbSchema", "dbHistory"];
  const defaultDbBottom: DbRightPanelId[] = ["dbInfo"];
  try {
    const raw = localStorage.getItem(RIGHT_RAIL_LAYOUT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<RightRailLayoutPersisted>;
      const ssh = normalizeRailZones(
        ALL_SSH_RIGHT_IDS,
        parsed.sshRightTopItems,
        parsed.sshRightBottomItems,
        defaultSshTop,
        defaultSshBottom
      );
      const db = normalizeRailZones(
        ALL_DB_RIGHT_IDS,
        parsed.dbRightTopItems,
        parsed.dbRightBottomItems,
        defaultDbTop,
        defaultDbBottom
      );
      const validSsh = (v: unknown): SshRightPanelId | null =>
        typeof v === "string" && ALL_SSH_RIGHT_IDS.includes(v as SshRightPanelId)
          ? (v as SshRightPanelId)
          : null;
      const validDb = (v: unknown): DbRightPanelId | null =>
        typeof v === "string" && ALL_DB_RIGHT_IDS.includes(v as DbRightPanelId)
          ? (v as DbRightPanelId)
          : null;
      return {
        sshRightTopItems: ssh.top,
        sshRightBottomItems: ssh.bottom,
        dbRightTopItems: db.top,
        dbRightBottomItems: db.bottom,
        sshRightLastTop: validSsh(parsed.sshRightLastTop),
        sshRightLastBottom: validSsh(parsed.sshRightLastBottom),
        dbRightLastTop: validDb(parsed.dbRightLastTop),
        dbRightLastBottom: validDb(parsed.dbRightLastBottom),
      };
    }
  } catch {
    // ignore storage errors
  }
  return {
    sshRightTopItems: defaultSshTop,
    sshRightBottomItems: defaultSshBottom,
    dbRightTopItems: defaultDbTop,
    dbRightBottomItems: defaultDbBottom,
    sshRightLastTop: null,
    sshRightLastBottom: null,
    dbRightLastTop: null,
    dbRightLastBottom: null,
  };
}

function saveRightRailLayout(layout: RightRailLayoutPersisted) {
  try {
    localStorage.setItem(RIGHT_RAIL_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // ignore storage errors
  }
}

function getAnimDurationMs(settings: AppSettings): number {
  if (!settings.animationsEnabled) return 0;
  const speed = Math.min(2.5, Math.max(0.4, settings.animationSpeed || 1.0));
  return Math.round(260 / speed);
}

function getAnimExitMs(settings: AppSettings): number {
  if (!settings.animationsEnabled) return 0;
  const speed = Math.min(2.5, Math.max(0.4, settings.animationSpeed || 1.0));
  return Math.round(210 / speed);
}

function applyThemeToDom(settings: AppSettings) {
  const root = document.documentElement;
  const lang = normalizeLanguage(settings.language);
  setActiveLanguage(lang);
  root.lang = lang;
  root.setAttribute("data-theme", normalizeThemeId(settings.theme));
  root.setAttribute("data-animations", settings.animationsEnabled ? "on" : "off");
  const uiSize = Math.min(20, Math.max(11, settings.uiFontSize || 13));
  root.style.setProperty("--ui-font-family", settings.uiFontFamily || DEFAULT_SETTINGS.uiFontFamily);
  root.style.setProperty("--ui-font-size", `${uiSize}px`);
  root.style.setProperty("--db-font-family", settings.dbFontFamily || DEFAULT_SETTINGS.dbFontFamily);
  // Scale root rem proportionally so all Tailwind rem typography scales harmoniously across the whole UI
  root.style.fontSize = `${((uiSize / 13) * 16).toFixed(2)}px`;
  const animMs = getAnimDurationMs(settings);
  const exitMs = getAnimExitMs(settings);
  root.style.setProperty("--anim-duration", `${animMs}ms`);
  root.style.setProperty("--anim-duration-exit", `${exitMs}ms`);
  root.style.setProperty("--anim-duration-fast", `${Math.round(animMs * 0.72)}ms`);
  syncAppIconToTheme();
}

export const useAppStore = create<AppStoreState>((set, get) => ({
  groups: [],
  sessions: [],
  dbGroups: [],
  dbConnections: [],
  localShells: [],
  snippets: [],
  history: [],
  settings: DEFAULT_SETTINGS,

  tabs: [],
  activeTabId: null,
  workspaceHydrated: false,

  portForwardsByConn: {},
  transfers: [],
  hostKeyQueue: [],
  toasts: [],

  sidebarOpen: true,
  sidebarMode: "ssh",
  sidebarWidth: 260,
  rightPanelOpen: false,
  rightPanelWidth: 360,
  rightPanelTab: "sftp",
  rightBottomOpen: false,
  rightBottomTab: "monitor",
  dbRightPanelTab: "dbSchema",
  ...loadRightRailLayout(),
  sshRightActiveTop: null,
  sshRightActiveBottom: null,
  sshRightLastTop: loadRightRailLayout().sshRightLastTop ?? null,
  sshRightLastBottom: loadRightRailLayout().sshRightLastBottom ?? null,
  dbRightActiveTop: null,
  dbRightActiveBottom: null,
  dbRightLastTop: loadRightRailLayout().dbRightLastTop ?? null,
  dbRightLastBottom: loadRightRailLayout().dbRightLastBottom ?? null,
  bottomPanelOpen: false,
  bottomPanelHeight: 220,
  bottomPanelTab: "broadcast",
  sftpFollowTerminal: false,

  dbWorkspaceCtxByTab: {},
  dbQueryHistory: loadDbQueryHistory(),
  pendingDbQuery: null,

  newConnectionModalOpen: false,
  sessionModalOpen: false,
  editingSession: null,
  defaultGroupIdForNewSession: null,
  dbModalOpen: false,
  editingDbConnection: null,
  defaultGroupIdForNewDb: null,
  snippetModalOpen: false,
  editingSnippet: null,
  snippetParamModal: null,
  settingsModalOpen: false,
  keyManagerModalOpen: false,
  batchExecModalOpen: false,
  appLocked: false,
  appLockHasPassword: false,
  updateModalOpen: false,
  commandPaletteOpen: false,
  sshConfigImportOpen: false,
  remoteEditor: null,
  chmodModal: null,
  confirmDialog: null,

  appVersion: "0.3.0",
  checkingUpdate: false,
  updateInfo: null,
  updateError: null,
  updateProgress: null,

  bootstrap: async () => {
    if (!isTauriRuntime()) {
      applyThemeToDom(DEFAULT_SETTINGS);
      set({ workspaceHydrated: true });
      return;
    }
    try {
      const [
        sg,
        dbGroups,
        dbConnections,
        localShells,
        snippets,
        settings,
        history,
        transfers,
        appVersion,
        lockStatus,
      ] = await Promise.all([
        api.listSessionsAndGroups(),
        api.listDbGroups().catch(() => [] as DbGroup[]),
        api.listDbConnections().catch(() => [] as DbConnection[]),
        api.listLocalShells().catch(() => [] as LocalShellInfo[]),
        api.listSnippets(),
        api.getSettings(),
        api.searchHistory(null, "", 200),
        api.sftpListTransfers(),
        api.getAppVersion().catch(() => "0.3.0"),
        api
          .getAppLockStatus()
          .catch(() => ({ enabled: false, hasPassword: false, autoLockMinutes: 0 })),
      ]);
      const mergedSettings: AppSettings = {
        ...DEFAULT_SETTINGS,
        ...settings,
        theme: normalizeThemeId(settings.theme),
        terminalScheme: normalizeThemeId(settings.terminalScheme),
        language: normalizeLanguage(settings.language),
        autoCheckUpdates: settings.autoCheckUpdates ?? true,
        dbZoom: clampDbZoom(settings.dbZoom),
      };
      applyThemeToDom(mergedSettings);
      set({
        groups: sg.groups,
        sessions: sg.sessions,
        dbGroups,
        dbConnections,
        localShells,
        snippets,
        settings: mergedSettings,
        history,
        transfers,
        appVersion,
        appLockHasPassword: lockStatus.hasPassword,
        appLocked: lockStatus.enabled && lockStatus.hasPassword,
      });

      // Restore previous workspace tabs on startup BEFORE marking workspaceHydrated = true,
      // grouping split panes inside their original tab so 12 tabs stay 12 tabs across restarts (#12).
      if (mergedSettings.restoreWorkspaceOnStartup && get().tabs.length === 0) {
        const snap = loadWorkspaceSnapshot();
        const sessionMap = new Map(sg.sessions.map((s) => [s.id, s]));
        const dbMap = new Map(dbConnections.map((d) => [d.id, d]));
        const restorePlan = planWorkspaceRestoreTabs(
          snap,
          new Set(sessionMap.keys()),
          new Set(dbMap.keys())
        );

        const restoreGroupedTerminalTab = (
          paneSnaps: WorkspacePaneSnapshot[],
          splitDirection: SplitDirection
        ) => {
          const tabId = uid();
          const builtPanes: TerminalPaneModel[] = [];
          const launchOps: (() => void)[] = [];

          for (const ps of paneSnaps) {
            const paneId = uid();
            const connectionId = uid();
            if (ps.kind === "local") {
              const shellId = ps.shellId ?? null;
              const chosenMeta =
                get().localShells.find((s) => s.id === shellId) ?? get().localShells[0] ?? null;
              const title = chosenMeta ? chosenMeta.name : translate("local.terminal");
              builtPanes.push({
                id: paneId,
                connectionId,
                sessionId: null,
                title,
                host: "localhost",
                port: 0,
                username: "local",
                authMethod: "agent",
                proxyJumps: [],
                state: "connecting",
                searchOpen: false,
                isLocal: true,
                localShellId: shellId ?? chosenMeta?.id ?? null,
                localShellName: title,
              });
              launchOps.push(() => {
                void (async () => {
                  const isAlive = () => isLivePanePresent(get().tabs, paneId, connectionId);
                  try {
                    await waitTwoFrames();
                    if (!isAlive()) {
                      clearTerminalBuffer(connectionId);
                      return;
                    }
                    const measured = getTerminalSize(connectionId);
                    const info = await api.openLocalTerminal(
                      connectionId,
                      shellId,
                      null,
                      measured?.cols ?? 100,
                      measured?.rows ?? 32
                    );
                    if (!isAlive()) {
                      clearTerminalBuffer(connectionId);
                      void api.closeLocalTerminal(connectionId).catch(() => {});
                      return;
                    }
                    set((s) => ({
                      tabs: updateLivePaneAcrossTabs(s.tabs, paneId, connectionId, {
                        title: info.name,
                        localShellId: info.id,
                        localShellName: info.name,
                        state: "connected",
                      }),
                    }));
                  } catch (err) {
                    if (!isAlive()) {
                      clearTerminalBuffer(connectionId);
                      return;
                    }
                    set((s) => ({
                      tabs: updateLivePaneAcrossTabs(s.tabs, paneId, connectionId, {
                        state: "disconnected",
                        statusMessage: String(err),
                      }),
                    }));
                  }
                })();
              });
            } else if (ps.kind === "ssh" && ps.sessionId) {
              const sess = sessionMap.get(ps.sessionId);
              if (!sess) continue;
              builtPanes.push({
                id: paneId,
                connectionId,
                sessionId: sess.id,
                title: sess.name,
                host: sess.host,
                port: sess.port,
                username: sess.username,
                authMethod: sess.authMethod,
                proxyJumps: sess.proxyJumps.map((j) => `${j.username}@${j.host}:${j.port}`),
                state: "connecting",
                searchOpen: false,
                environment: sess.environment ?? null,
              });
              launchOps.push(() => {
                void (async () => {
                  try {
                    await api.connectSession(connectionId, sess.id, 100, 32);
                    if (!isLivePanePresent(get().tabs, paneId, connectionId)) {
                      quickSshMetas.delete(connectionId);
                      manuallyDisconnectedConnections.delete(connectionId);
                      clearTerminalBuffer(connectionId);
                      void api.disconnectConnection(connectionId).catch(() => {});
                    }
                  } catch (err) {
                    if (!isLivePanePresent(get().tabs, paneId, connectionId)) {
                      quickSshMetas.delete(connectionId);
                      manuallyDisconnectedConnections.delete(connectionId);
                      clearTerminalBuffer(connectionId);
                      void api.disconnectConnection(connectionId).catch(() => {});
                      return;
                    }
                    get().handleConnectionStateEvent({
                      connectionId,
                      state: "disconnected",
                      message: String(err),
                    });
                  }
                })();
              });
            }
          }

          if (builtPanes.length === 0) return;
          const firstPane = builtPanes[0]!;
          const groupedTab: WorkspaceTab = {
            id: tabId,
            kind: "ssh",
            title: firstPane.title,
            panes: builtPanes,
            splitDirection,
            activePaneId: firstPane.id,
            broadcastEnabled: false,
            broadcastPaneIds: builtPanes.map((p) => p.id),
            colRatio: 50,
            rowRatio: 50,
          };
          set((s) => ({
            tabs: [...s.tabs, groupedTab],
            activeTabId: tabId,
          }));
          for (const launch of launchOps) launch();
        };

        for (const planItem of restorePlan.slice(0, MAX_WORKSPACE_SNAPSHOT_TABS)) {
          if (planItem.kind === "database") {
            const db = dbMap.get(planItem.dbId);
            if (db) void get().openDbInTab(db, { preferredDraftSlot: planItem.draftSlot });
          } else if (planItem.panes.length > 1) {
            restoreGroupedTerminalTab(planItem.panes, planItem.splitDirection);
          } else if (planItem.panes[0]?.kind === "ssh" && planItem.panes[0].sessionId) {
            const sess = sessionMap.get(planItem.panes[0].sessionId);
            if (sess) void get().openSessionInTab(sess);
          } else if (planItem.panes[0]?.kind === "local") {
            void get().openLocalTerminalInTab(planItem.panes[0].shellId ?? null);
          }
        }
      }

      set({ workspaceHydrated: true });

      if (mergedSettings.autoCheckUpdates) {
        setTimeout(() => {
          void get().checkForUpdates(true);
        }, 2500);
      }
    } catch (err) {
      get().pushToast("error", translate("toast.initFailed", { err: String(err) }));
    }
  },

  pushToast: (kind, text, opts) => {
    const id = uid();
    set((s) => ({
      toasts: [
        ...s.toasts.slice(-3),
        {
          id,
          kind,
          text,
          detail: opts?.detail,
          actionLabel: opts?.actionLabel,
          onClick: opts?.onClick,
        },
      ],
    }));
    setTimeout(() => {
      get().dismissToast(id);
    }, opts?.durationMs ?? 3800);
  },

  dismissToast: (id) => {
    const existing = get().toasts.find((t) => t.id === id);
    if (!existing || existing.closing) return;
    const exitMs = getAnimExitMs(get().settings);
    if (exitMs <= 0) {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
      return;
    }
    set((s) => ({
      toasts: s.toasts.map((t) => (t.id === id ? { ...t, closing: true } : t)),
    }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, exitMs + 40);
  },

  saveSession: async (session, secrets) => {
    const saved = await api.saveSession(session, secrets);
    set((s) => {
      const exists = s.sessions.some((x) => x.id === saved.id);
      return {
        sessions: exists
          ? s.sessions.map((x) => (x.id === saved.id ? saved : x))
          : [...s.sessions, saved],
      };
    });
    return saved;
  },

  deleteSession: async (sessionId) => {
    await api.deleteSession(sessionId);
    set((s) => ({ sessions: s.sessions.filter((x) => x.id !== sessionId) }));
  },

  saveGroup: async (group) => {
    const saved = await api.saveGroup(group);
    set((s) => {
      const exists = s.groups.some((x) => x.id === saved.id);
      return {
        groups: exists
          ? s.groups.map((x) => (x.id === saved.id ? saved : x))
          : [...s.groups, saved],
      };
    });
    return saved;
  },

  deleteGroup: async (groupId) => {
    await api.deleteGroup(groupId);
    const { groups, sessions } = await api.listSessionsAndGroups();
    set({ groups, sessions });
  },

  toggleGroupCollapsed: async (groupId) => {
    const target = get().groups.find((g) => g.id === groupId);
    if (!target) return;
    const updated = { ...target, collapsed: !target.collapsed };
    set((s) => ({
      groups: s.groups.map((g) => (g.id === groupId ? updated : g)),
    }));
    if (isTauriRuntime()) {
      await api.saveGroup(updated).catch(() => {});
    }
  },

  reorderTree: async (groups, sessions) => {
    set({ groups, sessions });
    if (isTauriRuntime()) {
      await api.reorderTree(groups, sessions);
    }
  },

  setSessionsAndGroups: (groups, sessions) => set({ groups, sessions }),

  saveDbConnection: async (conn, secrets) => {
    const saved = await api.saveDbConnection(conn, secrets);
    set((s) => {
      const exists = s.dbConnections.some((x) => x.id === saved.id);
      return {
        dbConnections: exists
          ? s.dbConnections.map((x) => (x.id === saved.id ? saved : x))
          : [...s.dbConnections, saved],
      };
    });
    return saved;
  },

  deleteDbConnection: async (id) => {
    await api.deleteDbConnection(id);
    set((s) => ({ dbConnections: s.dbConnections.filter((x) => x.id !== id) }));
  },

  saveDbGroup: async (group) => {
    const saved = await api.saveDbGroup(group);
    set((s) => {
      const exists = s.dbGroups.some((x) => x.id === saved.id);
      return {
        dbGroups: exists
          ? s.dbGroups.map((x) => (x.id === saved.id ? saved : x))
          : [...s.dbGroups, saved],
      };
    });
    return saved;
  },

  deleteDbGroup: async (groupId) => {
    await api.deleteDbGroup(groupId);
    set((s) => {
      const deleted = s.dbGroups.find((g) => g.id === groupId);
      const parentId = deleted?.parentId ?? null;
      return {
        dbGroups: s.dbGroups
          .filter((g) => g.id !== groupId)
          .map((g) => (g.parentId === groupId ? { ...g, parentId } : g)),
        dbConnections: s.dbConnections.map((d) =>
          d.groupId === groupId ? { ...d, groupId: parentId } : d
        ),
      };
    });
  },

  toggleDbGroupCollapsed: async (groupId) => {
    const group = get().dbGroups.find((g) => g.id === groupId);
    if (!group) return;
    const updated = { ...group, collapsed: !group.collapsed };
    set((s) => ({
      dbGroups: s.dbGroups.map((g) => (g.id === groupId ? updated : g)),
    }));
    if (isTauriRuntime()) {
      await api.saveDbGroup(updated).catch(() => {});
    }
  },

  reorderDbTree: async (dbGroups, dbConnections) => {
    set({ dbGroups, dbConnections });
    if (isTauriRuntime()) {
      await api.reorderDbTree(dbGroups, dbConnections);
    }
  },

  openDbInTab: async (conn, opts) => {
    const tabId = uid();
    const runtimeId = uid();
    const openDbTabs = get()
      .tabs.filter((t) => !t.closing && t.kind === "database" && t.dbTab)
      .map((t) => t.dbTab!);
    const draftSlot = allocateDbDraftSlot(
      openDbTabs,
      {
        dbId: conn.id,
        engine: conn.engine,
        host: conn.host,
        port: conn.port,
        username: conn.username,
        database: conn.database,
        filePath: conn.filePath ?? null,
      },
      opts?.preferredDraftSlot
    );
    const dbTab: DatabaseTabModel = {
      runtimeId,
      dbId: conn.id,
      name: conn.name,
      engine: conn.engine,
      host: conn.host,
      port: conn.port,
      username: conn.username,
      database: conn.database,
      filePath: conn.filePath ?? null,
      draftSlot,
      sshTunnelSessionId: conn.sshTunnelSessionId ?? null,
      environment: conn.environment ?? null,
      state: "connecting",
      namespaces: [],
    };
    const tab: WorkspaceTab = {
      id: tabId,
      kind: "database",
      title: conn.name,
      panes: [],
      splitDirection: "vertical",
      activePaneId: "",
      broadcastEnabled: false,
      broadcastPaneIds: [],
      colRatio: 50,
      rowRatio: 50,
      dbTab,
    };
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tabId,
    }));

    try {
      const res = await api.connectDb(runtimeId, conn.id);
      const stillOpen = get().tabs.some(
        (t) => t.id === tabId && !t.closing && t.dbTab?.runtimeId === runtimeId
      );
      if (!stillOpen) {
        void api.disconnectDb(runtimeId).catch(() => {});
        return;
      }
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.dbTab && t.dbTab.runtimeId === runtimeId
            ? {
                ...t,
                dbTab: {
                  ...t.dbTab,
                  state: "connected",
                  serverVersion: res.serverVersion ?? null,
                  namespaces: res.namespaces,
                  tlsInfo: res.tlsInfo ?? null,
                  tlsErrorKind: null,
                  errorMessage: null,
                },
              }
            : t
        ),
      }));
      if (res.tlsInfo?.state === "downgraded_plaintext") {
        get().pushToast("warning", translate("db.tlsDowngradedToast"));
      }
    } catch (err) {
      const stillOpen = get().tabs.some(
        (t) => t.id === tabId && !t.closing && t.dbTab?.runtimeId === runtimeId
      );
      if (!stillOpen) {
        void api.disconnectDb(runtimeId).catch(() => {});
        return;
      }
      const msg = String(err);
      const tlsErrorKind = classifyDbTlsError(msg);
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.dbTab && t.dbTab.runtimeId === runtimeId
            ? {
                ...t,
                dbTab: {
                  ...t.dbTab,
                  state: "error",
                  tlsInfo: null,
                  tlsErrorKind,
                  errorMessage: msg,
                },
              }
            : t
        ),
      }));
      get().pushToast("error", translate("db.connectFailed", { err: msg }));
    }
  },

  openQuickDbConnect: async (conn, password) => {
    const tabId = uid();
    const runtimeId = uid();
    quickDbConfigs.set(runtimeId, { conn, password });
    const openDbTabs = get()
      .tabs.filter((t) => !t.closing && t.kind === "database" && t.dbTab)
      .map((t) => t.dbTab!);
    const draftSlot = allocateDbDraftSlot(openDbTabs, {
      dbId: conn.id,
      engine: conn.engine,
      host: conn.host,
      port: conn.port,
      username: conn.username,
      database: conn.database,
      filePath: conn.filePath ?? null,
    });

    const dbTab: DatabaseTabModel = {
      runtimeId,
      dbId: conn.id,
      name: conn.name,
      engine: conn.engine,
      host: conn.host,
      port: conn.port,
      username: conn.username,
      database: conn.database,
      filePath: conn.filePath ?? null,
      draftSlot,
      sshTunnelSessionId: conn.sshTunnelSessionId ?? null,
      environment: conn.environment ?? null,
      state: "connecting",
      namespaces: [],
    };
    const tab: WorkspaceTab = {
      id: tabId,
      kind: "database",
      title: conn.name,
      panes: [],
      splitDirection: "vertical",
      activePaneId: "",
      broadcastEnabled: false,
      broadcastPaneIds: [],
      colRatio: 50,
      rowRatio: 50,
      dbTab,
    };
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tabId,
    }));

    try {
      const secrets = password ? { password, clearPassword: false } : null;
      const res = await api.quickConnectDb(runtimeId, conn, secrets);
      const stillOpen = get().tabs.some(
        (t) => t.id === tabId && !t.closing && t.dbTab?.runtimeId === runtimeId
      );
      if (!stillOpen) {
        quickDbConfigs.delete(runtimeId);
        void api.disconnectDb(runtimeId).catch(() => {});
        return;
      }
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.dbTab && t.dbTab.runtimeId === runtimeId
            ? {
                ...t,
                dbTab: {
                  ...t.dbTab,
                  state: "connected",
                  serverVersion: res.serverVersion ?? null,
                  namespaces: res.namespaces,
                  tlsInfo: res.tlsInfo ?? null,
                  tlsErrorKind: null,
                  errorMessage: null,
                },
              }
            : t
        ),
      }));
      if (res.tlsInfo?.state === "downgraded_plaintext") {
        get().pushToast("warning", translate("db.tlsDowngradedToast"));
      }
    } catch (err) {
      const stillOpen = get().tabs.some(
        (t) => t.id === tabId && !t.closing && t.dbTab?.runtimeId === runtimeId
      );
      if (!stillOpen) {
        quickDbConfigs.delete(runtimeId);
        void api.disconnectDb(runtimeId).catch(() => {});
        return;
      }
      const msg = String(err);
      const tlsErrorKind = classifyDbTlsError(msg);
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.dbTab && t.dbTab.runtimeId === runtimeId
            ? {
                ...t,
                dbTab: {
                  ...t.dbTab,
                  state: "error",
                  tlsInfo: null,
                  tlsErrorKind,
                  errorMessage: msg,
                },
              }
            : t
        ),
      }));
      get().pushToast("error", translate("db.connectFailed", { err: msg }));
    }
  },

  reconnectDbTab: async (tabId, opts) => {
    // Serialize guard check + runtime swap per tab so concurrent reconnect + closeTab
    // never race on stale runtimeId or miss newly typed grid edits (#9).
    const swapPlan = await dbTabLifecycleQueue.run(tabId, async () => {
      const initialTab = get().tabs.find((t) => t.id === tabId && !t.closing);
      if (!initialTab?.dbTab) return null;

      let hasTx = Boolean(initialTab.dbTab.txActive);
      const checkedRuntimeId = initialTab.dbTab.runtimeId;
      if (
        !opts?.force &&
        !hasTx &&
        initialTab.dbTab.state === "connected" &&
        engineSupportsTransactions(initialTab.dbTab.engine)
      ) {
        hasTx = await api.dbTxStatus(checkedRuntimeId).catch(() => false);
      }

      // Re-read live tab & live dirty guard AFTER awaiting dbTxStatus (#9)
      const tab = get().tabs.find((t) => t.id === tabId && !t.closing);
      if (!tab?.dbTab) return null;
      if (hasTx && tab.dbTab.runtimeId === checkedRuntimeId) {
        get().setDbTabTxActive(tabId, true);
      } else if (tab.dbTab.runtimeId !== checkedRuntimeId) {
        hasTx = Boolean(tab.dbTab.txActive);
      }

      const dirtyGuard = getDbTabDirtyGuard(tabId);
      const pending = dirtyGuard?.getPendingSummary();
      const hasPendingGridEdits = Boolean(pending && pending.count > 0);
      const decision = evaluateDbTabLifecycleGuard({
        hasPendingGridEdits,
        txActive: hasTx,
        force: opts?.force,
      });

      if (decision === "confirm_grid_edits" && pending && dirtyGuard) {
        get().openConfirmDialog({
          title: "存在未保存的表格修改",
          message: `连接 “${tab.title}” 的表 “${pending.tableName}” 有 ${pending.count} 处未提交改动（修改 ${pending.editedCount} 格、新增 ${pending.insertedCount} 行、待删 ${pending.deletedCount} 行）${hasTx ? "，且当前存在未提交的手动事务" : ""}。重连前请选择处理方式：`,
          detail: pending.statements.length > 0 ? pending.statements.slice(0, 6).join("\n") : undefined,
          cancelLabel: "取消重连",
          secondaryLabel: hasTx ? "放弃修改并回滚重连" : "放弃修改并重连",
          secondaryTone: "danger",
          confirmLabel: "保存并重连",
          tone: "info",
          onSecondary: async () => {
            dirtyGuard.discardPending();
            await get().reconnectDbTab(tabId, { ...opts, force: true });
          },
          onConfirm: async () => {
            const ok = await dirtyGuard.commitPending();
            if (!ok) return;
            if (hasTx) {
              await get().reconnectDbTab(tabId, { ...opts, force: false });
              return false;
            }
            await get().reconnectDbTab(tabId, { ...opts, force: true });
          },
        });
        return null;
      }

      if (decision === "confirm_tx_rollback") {
        get().openConfirmDialog({
          title: "存在未提交的手动事务",
          message: `连接 “${tab.title}” 当前存在未提交的手动事务，重新连接将自动回滚所有未提交修改，是否继续？`,
          cancelLabel: "取消",
          confirmLabel: "回滚并重连",
          tone: "warning",
          onConfirm: async () => {
            await get().reconnectDbTab(tabId, { ...opts, force: true });
          },
        });
        return null;
      }

      const prevRuntimeId = tab.dbTab.runtimeId;
      const dbId = tab.dbTab.dbId;
      const nextRuntimeId = uid();
      const prevQuickCfg = quickDbConfigs.get(prevRuntimeId);
      if (prevQuickCfg) {
        quickDbConfigs.delete(prevRuntimeId);
        quickDbConfigs.set(nextRuntimeId, prevQuickCfg);
      }
      const latestSavedConn = prevQuickCfg
        ? undefined
        : get().dbConnections.find((c) => c.id === dbId);
      const otherOpenDbTabs = get()
        .tabs.filter((t) => t.id !== tabId && !t.closing && t.kind === "database" && t.dbTab)
        .map((t) => t.dbTab!);
      const refreshed = applyLatestDbConnectionToTab(
        tab.dbTab,
        latestSavedConn,
        nextRuntimeId,
        otherOpenDbTabs
      );

      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.dbTab
            ? {
                ...t,
                title: refreshed.title,
                dbTab: refreshed.dbTab,
              }
            : t
        ),
      }));
      return { prevRuntimeId, nextRuntimeId, dbId };
    });

    if (!swapPlan) return;
    const { prevRuntimeId, nextRuntimeId, dbId } = swapPlan;
    await api.disconnectDb(prevRuntimeId).catch(() => {});

    const isStillCurrent = () =>
      get().tabs.some(
        (t) => t.id === tabId && !t.closing && t.dbTab?.runtimeId === nextRuntimeId
      );
    if (!isStillCurrent()) {
      quickDbConfigs.delete(nextRuntimeId);
      return;
    }

    try {
      const quickCfg = quickDbConfigs.get(nextRuntimeId);
      const overrideMode = opts?.overrideSslMode ?? null;
      const persistMode = Boolean(opts?.persistSslMode && overrideMode);

      if (persistMode && overrideMode) {
        const nextUseTls = overrideMode !== "disabled";
        if (quickCfg) {
          quickCfg.conn = { ...quickCfg.conn, useTls: nextUseTls, sslMode: overrideMode };
        } else {
          const saved = get().dbConnections.find((c) => c.id === dbId);
          if (saved) {
            await get().saveDbConnection(
              { ...saved, useTls: nextUseTls, sslMode: overrideMode },
              { clearPassword: false }
            );
          }
        }
      }

      if (!isStillCurrent()) {
        quickDbConfigs.delete(nextRuntimeId);
        return;
      }

      // If not persisting, pass sslModeOverride transiently so saved config is never mutated
      const transientOverride = persistMode ? null : overrideMode;
      const res = quickCfg
        ? await api.quickConnectDb(
            nextRuntimeId,
            quickCfg.conn,
            quickCfg.password ? { password: quickCfg.password, clearPassword: false } : null,
            transientOverride
          )
        : await api.connectDb(nextRuntimeId, dbId, transientOverride);

      if (!isStillCurrent()) {
        quickDbConfigs.delete(nextRuntimeId);
        void api.disconnectDb(nextRuntimeId).catch(() => {});
        return;
      }

      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.dbTab && t.dbTab.runtimeId === nextRuntimeId
            ? {
                ...t,
                dbTab: {
                  ...t.dbTab,
                  state: "connected",
                  serverVersion: res.serverVersion ?? null,
                  namespaces: res.namespaces,
                  tlsInfo: res.tlsInfo ?? null,
                  tlsErrorKind: null,
                  txActive: false,
                  errorMessage: null,
                },
              }
            : t
        ),
      }));
      if (res.tlsInfo?.state === "temporary_override") {
        get().pushToast("warning", translate("db.tlsTempOverrideToast"));
      } else if (res.tlsInfo?.state === "downgraded_plaintext") {
        get().pushToast("warning", translate("db.tlsDowngradedToast"));
      }
    } catch (err) {
      if (!isStillCurrent()) {
        quickDbConfigs.delete(nextRuntimeId);
        void api.disconnectDb(nextRuntimeId).catch(() => {});
        return;
      }
      const msg = String(err);
      const tlsErrorKind = classifyDbTlsError(msg);
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId && t.dbTab && t.dbTab.runtimeId === nextRuntimeId
            ? {
                ...t,
                dbTab: {
                  ...t.dbTab,
                  state: "error",
                  tlsInfo: null,
                  tlsErrorKind,
                  errorMessage: msg,
                },
              }
            : t
        ),
      }));
      get().pushToast("error", translate("db.connectFailed", { err: msg }));
    }
  },

  setDbTabTxActive: (tabId, active) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId && t.dbTab ? { ...t, dbTab: { ...t.dbTab, txActive: active } } : t
      ),
    })),

  setSidebarMode: (mode) => set({ sidebarMode: mode }),
  openDbModal: (conn = null, defaultGroupId = null) =>
    set({
      dbModalOpen: true,
      editingDbConnection: conn,
      defaultGroupIdForNewDb: defaultGroupId,
    }),
  closeDbModal: () =>
    set({ dbModalOpen: false, editingDbConnection: null, defaultGroupIdForNewDb: null }),

  openLocalTerminalInTab: async (shellId = null) => {
    const tabId = uid();
    const paneId = uid();
    const connectionId = uid();
    const chosenMeta =
      get().localShells.find((s) => s.id === shellId) ?? get().localShells[0] ?? null;
    const title = chosenMeta ? chosenMeta.name : translate("local.terminal");

    const pane: TerminalPaneModel = {
      id: paneId,
      connectionId,
      sessionId: null,
      title,
      host: "localhost",
      port: 0,
      username: "local",
      authMethod: "agent",
      proxyJumps: [],
      state: "connecting",
      searchOpen: false,
      isLocal: true,
      localShellId: shellId ?? chosenMeta?.id ?? null,
      localShellName: title,
    };
    const tab: WorkspaceTab = {
      id: tabId,
      kind: "ssh",
      title,
      panes: [pane],
      splitDirection: "vertical",
      activePaneId: paneId,
      broadcastEnabled: false,
      broadcastPaneIds: [paneId],
      colRatio: 50,
      rowRatio: 50,
    };
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tabId,
    }));

    const isPaneAlive = () => isLivePanePresent(get().tabs, paneId, connectionId);

    try {
      // Wait for TerminalPane to mount & compute exact xterm cols/rows before spawning ConPTY
      await waitTwoFrames();
      // Abort BEFORE spawning PTY if the user already closed this tab/pane while waiting
      if (!isPaneAlive()) {
        clearTerminalBuffer(connectionId);
        return;
      }
      const measured = getTerminalSize(connectionId);
      const info = await api.openLocalTerminal(
        connectionId,
        shellId,
        null,
        measured?.cols ?? 100,
        measured?.rows ?? 32
      );
      // Clean up backend PTY ONLY if the pane was closed/removed from all tabs while in-flight
      if (!isPaneAlive()) {
        clearTerminalBuffer(connectionId);
        void api.closeLocalTerminal(connectionId).catch(() => {});
        return;
      }
      set((s) => ({
        tabs: updateLivePaneAcrossTabs(s.tabs, paneId, connectionId, {
          title: info.name,
          localShellId: info.id,
          localShellName: info.name,
        }),
      }));
    } catch (err) {
      if (!isPaneAlive()) {
        clearTerminalBuffer(connectionId);
        void api.closeLocalTerminal(connectionId).catch(() => {});
        return;
      }
      get().handleConnectionStateEvent({
        connectionId,
        state: "disconnected",
        message: String(err),
      });
      get().pushToast("error", translate("toast.connectFailed", { err: String(err) }));
    }
  },

  saveSnippet: async (snippet) => {
    const saved = await api.saveSnippet(snippet);
    set((s) => {
      const exists = s.snippets.some((x) => x.id === saved.id);
      return {
        snippets: exists
          ? s.snippets.map((x) => (x.id === saved.id ? saved : x))
          : [...s.snippets, saved],
      };
    });
  },

  deleteSnippet: async (snippetId) => {
    await api.deleteSnippet(snippetId);
    set((s) => ({ snippets: s.snippets.filter((x) => x.id !== snippetId) }));
  },

  refreshHistory: async (sessionId, query) => {
    if (!isTauriRuntime()) return;
    const history = await api.searchHistory(sessionId, query, 200);
    set({ history });
  },

  recordCommandHistory: async (sessionId, sessionName, command) => {
    const cleaned = command.trim();
    if (!cleaned || !isTauriRuntime()) return;
    try {
      const entry = await api.addHistoryEntry(sessionId, sessionName, cleaned);
      set((s) => ({ history: [entry, ...s.history.slice(0, 199)] }));
    } catch {
      // ignore non-critical history errors
    }
  },

  deleteHistoryEntry: async (id) => {
    await api.deleteHistoryEntry(id);
    set((s) => ({ history: s.history.filter((h) => h.id !== id) }));
  },

  clearHistory: async (sessionId) => {
    await api.clearHistory(sessionId);
    set((s) => ({
      history: sessionId ? s.history.filter((h) => h.sessionId !== sessionId) : [],
    }));
  },

  updateSettings: async (partial) => {
    const merged: AppSettings = {
      ...get().settings,
      ...partial,
      theme: normalizeThemeId(partial.theme ?? get().settings.theme),
      terminalScheme: normalizeThemeId(partial.terminalScheme ?? get().settings.terminalScheme),
      language: normalizeLanguage(partial.language ?? get().settings.language),
      autoCheckUpdates: partial.autoCheckUpdates ?? get().settings.autoCheckUpdates,
      dbZoom: clampDbZoom(partial.dbZoom ?? get().settings.dbZoom),
    };
    applyThemeToDom(merged);
    set({ settings: merged });
    if (isTauriRuntime()) {
      await api.saveSettings(merged);
    }
  },

  setDbZoomLive: (zoom) => {
    const nextZoom = clampDbZoom(zoom);
    const current = get().settings;
    if (Math.abs(current.dbZoom - nextZoom) < 0.001) return;
    const merged: AppSettings = { ...current, dbZoom: nextZoom };
    set({ settings: merged });
    if (isTauriRuntime()) {
      if (dbZoomPersistTimer) clearTimeout(dbZoomPersistTimer);
      dbZoomPersistTimer = setTimeout(() => {
        dbZoomPersistTimer = null;
        void api.saveSettings(get().settings).catch(() => {});
      }, 320);
    }
  },

  setDbRightPanel: (open, tab) =>
    set((s) => {
      if (!open) {
        if (!tab) {
          const hasAny = s.dbRightActiveTop !== null || s.dbRightActiveBottom !== null;
          const nextLastTop = hasAny ? s.dbRightActiveTop : s.dbRightLastTop;
          const nextLastBottom = hasAny ? s.dbRightActiveBottom : s.dbRightLastBottom;
          saveRightRailLayout({
            sshRightTopItems: s.sshRightTopItems,
            sshRightBottomItems: s.sshRightBottomItems,
            dbRightTopItems: s.dbRightTopItems,
            dbRightBottomItems: s.dbRightBottomItems,
            sshRightLastTop: s.sshRightLastTop,
            sshRightLastBottom: s.sshRightLastBottom,
            dbRightLastTop: nextLastTop,
            dbRightLastBottom: nextLastBottom,
          });
          return {
            dbRightActiveTop: null,
            dbRightActiveBottom: null,
            dbRightLastTop: nextLastTop,
            dbRightLastBottom: nextLastBottom,
            rightPanelOpen: false,
          };
        }
        const nextTop = s.dbRightActiveTop === tab ? null : s.dbRightActiveTop;
        const nextBottom = s.dbRightActiveBottom === tab ? null : s.dbRightActiveBottom;
        const closingLast =
          nextTop === null &&
          nextBottom === null &&
          (s.dbRightActiveTop !== null || s.dbRightActiveBottom !== null);
        const nextLastTop = closingLast ? s.dbRightActiveTop : s.dbRightLastTop;
        const nextLastBottom = closingLast ? s.dbRightActiveBottom : s.dbRightLastBottom;
        if (closingLast) {
          saveRightRailLayout({
            sshRightTopItems: s.sshRightTopItems,
            sshRightBottomItems: s.sshRightBottomItems,
            dbRightTopItems: s.dbRightTopItems,
            dbRightBottomItems: s.dbRightBottomItems,
            sshRightLastTop: s.sshRightLastTop,
            sshRightLastBottom: s.sshRightLastBottom,
            dbRightLastTop: nextLastTop,
            dbRightLastBottom: nextLastBottom,
          });
        }
        return {
          dbRightActiveTop: nextTop,
          dbRightActiveBottom: nextBottom,
          dbRightLastTop: nextLastTop,
          dbRightLastBottom: nextLastBottom,
          rightPanelOpen: nextTop !== null || nextBottom !== null,
        };
      }
      if (!tab) {
        const restored = resolveRightPanelRestore({
          topItems: s.dbRightTopItems,
          bottomItems: s.dbRightBottomItems,
          lastTop: s.dbRightActiveTop ?? s.dbRightLastTop,
          lastBottom: s.dbRightActiveBottom ?? s.dbRightLastBottom,
          defaultFallback: "dbSchema",
        });
        return {
          rightPanelOpen: true,
          dbRightPanelTab: restored.activeTop ?? restored.activeBottom ?? s.dbRightPanelTab,
          dbRightActiveTop: restored.activeTop,
          dbRightActiveBottom: restored.activeBottom,
        };
      }
      const inBottom = s.dbRightBottomItems.includes(tab);
      return {
        rightPanelOpen: true,
        dbRightPanelTab: tab,
        dbRightActiveTop: inBottom ? s.dbRightActiveTop : tab,
        dbRightActiveBottom: inBottom ? tab : s.dbRightActiveBottom,
      };
    }),

  setDbWorkspaceCtx: (tabId, ctx) =>
    set((s) => ({
      dbWorkspaceCtxByTab: { ...s.dbWorkspaceCtxByTab, [tabId]: ctx },
    })),

  addDbQueryHistory: (item) => {
    const cleaned = item.query.trim();
    if (!cleaned) return;
    const entry: DbQueryHistoryItem = {
      ...item,
      query: cleaned,
      id: uid(),
      executedAt: new Date().toISOString(),
    };
    set((s) => {
      // Deduplicate consecutive identical query on same db/ns by lifting to top
      const filtered = s.dbQueryHistory.filter(
        (h, idx) => !(idx === 0 && h.dbId === entry.dbId && h.query === entry.query)
      );
      const next = [entry, ...filtered].slice(0, 200);
      saveDbQueryHistory(next);
      return { dbQueryHistory: next };
    });
  },

  deleteDbQueryHistory: (id) =>
    set((s) => {
      const next = s.dbQueryHistory.filter((h) => h.id !== id);
      saveDbQueryHistory(next);
      return { dbQueryHistory: next };
    }),

  clearDbQueryHistory: (dbId) =>
    set((s) => {
      const next = dbId ? s.dbQueryHistory.filter((h) => h.dbId !== dbId) : [];
      saveDbQueryHistory(next);
      return { dbQueryHistory: next };
    }),

  dispatchDbQueryToTab: (tabId, query, run = false) => {
    pendingDbQuerySeq += 1;
    set({ pendingDbQuery: { tabId, query, run, seq: pendingDbQuerySeq } });
  },

  clearPendingDbQuery: (seq) =>
    set((s) => {
      if (!s.pendingDbQuery) return s;
      if (seq !== undefined && s.pendingDbQuery.seq !== seq) return s;
      return { pendingDbQuery: null };
    }),

  toggleThemeMode: async () => {
    const current = get().settings;
    const nextUi = getCounterpartThemeId(current.theme);
    const nextTerm = getCounterpartThemeId(current.terminalScheme);
    set((s) => ({
      tabs: s.tabs.map((t) => ({
        ...t,
        panes: t.panes.map((p) => (p.themeOverride ? { ...p, themeOverride: null } : p)),
      })),
    }));
    await get().updateSettings({ theme: nextUi, terminalScheme: nextTerm });
  },

  openSessionInTab: async (session) => {
    const tabId = uid();
    const paneId = uid();
    const connectionId = uid();
    const pane: TerminalPaneModel = {
      id: paneId,
      connectionId,
      sessionId: session.id,
      title: session.name,
      host: session.host,
      port: session.port,
      username: session.username,
      authMethod: session.authMethod,
      proxyJumps: session.proxyJumps.map((j) => `${j.username}@${j.host}:${j.port}`),
      state: "connecting",
      searchOpen: false,
      environment: session.environment ?? null,
    };
    const tab: WorkspaceTab = {
      id: tabId,
      title: session.name,
      panes: [pane],
      splitDirection: "vertical",
      activePaneId: paneId,
      broadcastEnabled: false,
      broadcastPaneIds: [paneId],
      colRatio: 50,
      rowRatio: 50,
    };
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tabId,
    }));

    try {
      await api.connectSession(connectionId, session.id, 100, 32);
      if (!isLivePanePresent(get().tabs, paneId, connectionId)) {
        quickSshMetas.delete(connectionId);
        manuallyDisconnectedConnections.delete(connectionId);
        clearTerminalBuffer(connectionId);
        void api.disconnectConnection(connectionId).catch(() => {});
      }
    } catch (err) {
      if (!isLivePanePresent(get().tabs, paneId, connectionId)) {
        quickSshMetas.delete(connectionId);
        manuallyDisconnectedConnections.delete(connectionId);
        clearTerminalBuffer(connectionId);
        void api.disconnectConnection(connectionId).catch(() => {});
        return;
      }
      get().handleConnectionStateEvent({
        connectionId,
        state: "disconnected",
        message: String(err),
      });
      get().pushToast("error", translate("toast.connectFailed", { err: String(err) }));
    }
  },

  openQuickConnect: async (target, opts) => {
    const trimmed = target.trim();
    if (!trimmed) return;

    const parsed = parseQuickSshTarget(trimmed);
    if (!parsed) {
      get().pushToast(
        "error",
        translate("toast.quickConnectFailed", {
          err: "无效的 SSH 目标格式，示例：user@host:22 或 user@[2001:db8::1]:2222",
        })
      );
      return;
    }
    const { host, port } = parsed;
    const username = parsed.username ?? "";

    const tabId = uid();
    const paneId = uid();
    const connectionId = uid();
    const title = formatQuickSshTitle(parsed.username, host, port);
    const resolvedAuthMethod: AuthMethod =
      opts?.authMethod ?? (opts?.password ? "password" : "agent");
    // Preserve non-sensitive quick-connect metadata for the pane's lifetime (never password/passphrase)
    quickSshMetas.set(connectionId, {
      target: trimmed,
      authMethod: resolvedAuthMethod,
      privateKeyPath: opts?.privateKeyPath?.trim() || undefined,
    });
    const pane: TerminalPaneModel = {
      id: paneId,
      connectionId,
      sessionId: null,
      title,
      host,
      port,
      username,
      authMethod: resolvedAuthMethod,
      proxyJumps: [],
      state: "connecting",
      searchOpen: false,
    };
    const tab: WorkspaceTab = {
      id: tabId,
      title,
      panes: [pane],
      splitDirection: "vertical",
      activePaneId: paneId,
      broadcastEnabled: false,
      broadcastPaneIds: [paneId],
      colRatio: 50,
      rowRatio: 50,
    };
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tabId,
    }));

    try {
      const info = await api.connectQuick({
        connectionId,
        target: trimmed,
        authMethod: opts?.authMethod,
        password: opts?.password,
        privateKeyPath: opts?.privateKeyPath,
        passphrase: opts?.passphrase,
        cols: 100,
        rows: 32,
      });
      if (!isLivePanePresent(get().tabs, paneId, connectionId)) {
        quickSshMetas.delete(connectionId);
        manuallyDisconnectedConnections.delete(connectionId);
        clearTerminalBuffer(connectionId);
        void api.disconnectConnection(connectionId).catch(() => {});
        return;
      }
      // Sync pane & tab metadata with backend's authoritative parsed username/host/port (#12)
      const authoritativeTitle = formatQuickSshTitle(info.username, info.host, info.port);
      quickSshMetas.set(connectionId, {
        target: formatQuickSshTarget(info.username, info.host, info.port),
        authMethod: resolvedAuthMethod,
        privateKeyPath: opts?.privateKeyPath?.trim() || undefined,
      });
      set((s) => ({
        tabs: updateLivePaneAcrossTabs(s.tabs, paneId, connectionId, {
          title: authoritativeTitle,
          host: info.host,
          port: info.port,
          username: info.username,
        }).map((t) =>
          t.id === tabId && t.panes.length === 1 && t.panes[0]?.id === paneId
            ? { ...t, title: authoritativeTitle }
            : t
        ),
      }));
    } catch (err) {
      if (!isLivePanePresent(get().tabs, paneId, connectionId)) {
        quickSshMetas.delete(connectionId);
        manuallyDisconnectedConnections.delete(connectionId);
        clearTerminalBuffer(connectionId);
        void api.disconnectConnection(connectionId).catch(() => {});
        return;
      }
      get().handleConnectionStateEvent({
        connectionId,
        state: "disconnected",
        message: String(err),
      });
      get().pushToast("error", translate("toast.quickConnectFailed", { err: String(err) }));
    }
  },

  splitActiveTab: async (direction, targetSession, authOverride) => {
    const tab = get().getActiveTab();
    if (!tab || tab.kind === "database" || tab.panes.length === 0) {
      if (targetSession) {
        await get().openSessionInTab(targetSession);
      } else {
        get().pushToast("warning", translate("toast.needSessionToSplit"));
      }
      return;
    }
    if (tab.panes.length >= 4) {
      get().pushToast("warning", translate("toast.maxSplits"));
      return;
    }

    const activePane = tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]!;
    const sourceSession =
      targetSession ??
      (activePane.sessionId
        ? get().sessions.find((s) => s.id === activePane.sessionId)
        : undefined);
    const isLocalSplit = !targetSession && Boolean(activePane.isLocal);

    // Password-based quick SSH split must prompt for re-authentication BEFORE creating an orphan pane (#13)
    if (!isLocalSplit && !sourceSession) {
      const plan = resolvePaneReconnectPlan(activePane, quickSshMetas.get(activePane.connectionId));
      if (plan.kind === "quick_needs_password" && authOverride?.password === undefined) {
        get().openConfirmDialog({
          title: "快速连接分屏认证",
          message: `快速连接 “${plan.target}” 未保存凭据，新建分屏需要再次输入 SSH 密码（仅用于本次连接，不会落盘保存）。`,
          prompt: {
            label: "SSH 密码",
            type: "password",
            placeholder: "请输入密码...",
            required: true,
          },
          confirmLabel: "连接并分屏",
          cancelLabel: translate("common.cancel"),
          tone: "info",
          onConfirm: (password) => {
            void get().splitActiveTab(direction, targetSession, { password: password ?? "" });
          },
        });
        return;
      }
    }

    const paneId = uid();
    const connectionId = uid();
    const newPane = buildSplitPaneModel(activePane, sourceSession, paneId, connectionId);

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tab.id
          ? {
              ...t,
              splitDirection: direction,
              panes: [...t.panes, newPane],
              activePaneId: paneId,
              broadcastPaneIds: [...t.broadcastPaneIds, paneId],
            }
          : t
      ),
    }));

    const isPaneAlive = () => isLivePanePresent(get().tabs, paneId, connectionId);

    try {
      if (isLocalSplit) {
        await waitTwoFrames();
        if (!isPaneAlive()) {
          clearTerminalBuffer(connectionId);
          return;
        }
        const measured = getTerminalSize(connectionId) ?? getTerminalSize(activePane.connectionId);
        const info = await api.openLocalTerminal(
          connectionId,
          activePane.localShellId ?? null,
          activePane.currentCwd ?? null,
          measured?.cols ?? 80,
          measured?.rows ?? 24
        );
        if (!isPaneAlive()) {
          clearTerminalBuffer(connectionId);
          void api.closeLocalTerminal(connectionId).catch(() => {});
          return;
        }
        set((s) => ({
          tabs: updateLivePaneAcrossTabs(s.tabs, paneId, connectionId, {
            title: info.name,
            localShellId: info.id,
            localShellName: info.name,
          }),
        }));
      } else if (sourceSession) {
        await api.connectSession(connectionId, sourceSession.id, 80, 24);
        if (!isPaneAlive()) {
          clearTerminalBuffer(connectionId);
          void api.disconnectConnection(connectionId).catch(() => {});
        }
      } else {
        const parentQuickMeta = quickSshMetas.get(activePane.connectionId);
        const target =
          parentQuickMeta?.target ??
          formatQuickSshTarget(activePane.username || null, activePane.host, activePane.port);
        const authMethod = parentQuickMeta?.authMethod ?? activePane.authMethod;
        const privateKeyPath = parentQuickMeta?.privateKeyPath;
        quickSshMetas.set(connectionId, { target, authMethod, privateKeyPath });
        const info = await api.connectQuick({
          connectionId,
          target,
          authMethod,
          password: authOverride?.password,
          privateKeyPath,
          passphrase: authOverride?.passphrase,
          cols: 80,
          rows: 24,
        });
        if (!isPaneAlive()) {
          quickSshMetas.delete(connectionId);
          manuallyDisconnectedConnections.delete(connectionId);
          clearTerminalBuffer(connectionId);
          void api.disconnectConnection(connectionId).catch(() => {});
          return;
        }
        const authoritativeTitle = formatQuickSshTitle(info.username, info.host, info.port);
        quickSshMetas.set(connectionId, {
          target: formatQuickSshTarget(info.username, info.host, info.port),
          authMethod,
          privateKeyPath,
        });
        set((s) => ({
          tabs: updateLivePaneAcrossTabs(s.tabs, paneId, connectionId, {
            title: authoritativeTitle,
            host: info.host,
            port: info.port,
            username: info.username,
          }),
        }));
      }
    } catch (err) {
      if (!isPaneAlive()) {
        quickSshMetas.delete(connectionId);
        manuallyDisconnectedConnections.delete(connectionId);
        clearTerminalBuffer(connectionId);
        if (isLocalSplit) {
          void api.closeLocalTerminal(connectionId).catch(() => {});
        } else {
          void api.disconnectConnection(connectionId).catch(() => {});
        }
        return;
      }
      get().handleConnectionStateEvent({
        connectionId,
        state: "disconnected",
        message: String(err),
      });
    }
  },

  closeTab: async (tabId, force = false) => {
    const initialTab = get().tabs.find((t) => t.id === tabId);
    if (!initialTab || initialTab.closing) return;

    // Serialize DB tab guard checks and closing transition with reconnectDbTab on the same tab (#9)
    const tabToClose =
      initialTab.kind === "database"
        ? await dbTabLifecycleQueue.run(tabId, async () => {
            const cur = get().tabs.find((t) => t.id === tabId);
            if (!cur || cur.closing) return null;
            if (!force && cur.dbTab) {
              let hasTx = Boolean(cur.dbTab.txActive);
              const checkedRuntimeId = cur.dbTab.runtimeId;
              if (
                !hasTx &&
                cur.dbTab.state === "connected" &&
                engineSupportsTransactions(cur.dbTab.engine)
              ) {
                hasTx = await api.dbTxStatus(checkedRuntimeId).catch(() => false);
              }
              // Re-read LIVE tab, runtimeId, and newly typed dirty edits AFTER awaiting dbTxStatus (#9)
              const live = get().tabs.find((t) => t.id === tabId);
              if (!live || live.closing || !live.dbTab) return null;
              if (hasTx && live.dbTab.runtimeId === checkedRuntimeId) {
                get().setDbTabTxActive(tabId, true);
              } else if (live.dbTab.runtimeId !== checkedRuntimeId) {
                hasTx = Boolean(live.dbTab.txActive);
              }

              const dirtyGuard = getDbTabDirtyGuard(tabId);
              const pending = dirtyGuard?.getPendingSummary();
              const hasPendingGridEdits = Boolean(pending && pending.count > 0);
              const decision = evaluateDbTabLifecycleGuard({
                hasPendingGridEdits,
                txActive: hasTx,
                force,
              });

              if (decision === "confirm_grid_edits" && pending && dirtyGuard) {
                get().openConfirmDialog({
                  title: "存在未保存的表格修改",
                  message: `数据库标签 “${live.title}” 的表 “${pending.tableName}” 有 ${pending.count} 处未提交改动（修改 ${pending.editedCount} 格、新增 ${pending.insertedCount} 行、待删 ${pending.deletedCount} 行）${hasTx ? "，且当前存在未提交的手动事务" : ""}。关闭前请选择处理方式：`,
                  detail:
                    pending.statements.length > 0 ? pending.statements.slice(0, 6).join("\n") : undefined,
                  cancelLabel: "留在当前页",
                  secondaryLabel: hasTx ? "放弃修改并回滚关闭" : "放弃修改并关闭",
                  secondaryTone: "danger",
                  confirmLabel: "保存并关闭",
                  tone: "info",
                  onSecondary: async () => {
                    dirtyGuard.discardPending();
                    await get().closeTab(tabId, true);
                  },
                  onConfirm: async () => {
                    const ok = await dirtyGuard.commitPending();
                    if (!ok) return;
                    if (hasTx) {
                      await get().closeTab(tabId, false);
                      return false;
                    }
                    await get().closeTab(tabId, true);
                  },
                });
                return null;
              }

              if (decision === "confirm_tx_rollback") {
                get().openConfirmDialog({
                  title: "存在未提交的手动事务",
                  message: `数据库标签 “${live.title}” 当前存在未提交的手动事务，关闭标签将自动回滚所有未提交修改。建议先返回提交或回滚，或确认直接回滚并关闭。`,
                  cancelLabel: "取消",
                  confirmLabel: "回滚并关闭",
                  tone: "warning",
                  onConfirm: async () => {
                    await get().closeTab(tabId, true);
                  },
                });
                return null;
              }
            }

            const finalLive = get().tabs.find((t) => t.id === tabId);
            if (!finalLive || finalLive.closing) return null;
            unregisterDbTabDirtyGuard(tabId);
            set((s) => ({
              tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, closing: true } : t)),
            }));
            return finalLive;
          })
        : (() => {
            unregisterDbTabDirtyGuard(tabId);
            const exitMsImmediate = getAnimExitMs(get().settings);
            if (exitMsImmediate > 0) {
              set((s) => ({
                tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, closing: true } : t)),
              }));
            }
            return initialTab;
          })();

    if (!tabToClose) return;
    const tab = tabToClose;
    const exitMs = getAnimExitMs(get().settings);

    // Cancel/disconnect backend resources immediately (never delay cancellation behind exit animation)
    const cleanupPromise =
      tab.kind === "database" && tab.dbTab
        ? (() => {
            quickDbConfigs.delete(tab.dbTab.runtimeId);
            return api.disconnectDb(tab.dbTab.runtimeId).catch(() => {});
          })()
        : Promise.all(
            tab.panes.map((p) => {
              quickSshMetas.delete(p.connectionId);
              manuallyDisconnectedConnections.delete(p.connectionId);
              clearTerminalBuffer(p.connectionId);
              return p.isLocal
                ? api.closeLocalTerminal(p.connectionId).catch(() => {})
                : api.disconnectConnection(p.connectionId).catch(() => {});
            })
          );

    if (exitMs > 0) {
      await Promise.all([
        cleanupPromise,
        new Promise((r) => setTimeout(r, exitMs + 25)),
      ]);
    } else {
      await cleanupPromise;
    }

    set((s) => {
      const remaining = s.tabs.filter((t) => t.id !== tabId);
      const nextActive =
        s.activeTabId === tabId ? remaining[remaining.length - 1]?.id ?? null : s.activeTabId;
      const nextCtx = { ...s.dbWorkspaceCtxByTab };
      delete nextCtx[tabId];
      return { tabs: remaining, activeTabId: nextActive, dbWorkspaceCtxByTab: nextCtx };
    });
  },

  reorderTabs: (fromTabId, toTabId, position) => {
    if (fromTabId === toTabId) return;
    set((s) => {
      const fromIdx = s.tabs.findIndex((t) => t.id === fromTabId);
      const toIdx = s.tabs.findIndex((t) => t.id === toTabId);
      if (fromIdx < 0 || toIdx < 0) return s;
      const next = [...s.tabs];
      const [moved] = next.splice(fromIdx, 1);
      if (!moved) return s;
      const updatedTargetIdx = next.findIndex((t) => t.id === toTabId);
      const insertAt = position === "after" ? updatedTargetIdx + 1 : updatedTargetIdx;
      next.splice(insertAt, 0, moved);
      return { tabs: next };
    });
  },

  mergeTabIntoSplit: (sourceTabId, targetTabId, placement) => {
    if (sourceTabId === targetTabId) return;
    const { tabs } = get();
    const sourceTab = tabs.find((t) => t.id === sourceTabId);
    const targetTab = tabs.find((t) => t.id === targetTabId);
    if (!sourceTab || !targetTab) return;

    if (targetTab.panes.length + sourceTab.panes.length > 4) {
      get().pushToast("warning", translate("toast.maxSplitsScreen"));
      return;
    }

    const nextDirection: SplitDirection = placement === "bottom" ? "horizontal" : "vertical";
    const mergedPanes =
      placement === "left"
        ? [...sourceTab.panes, ...targetTab.panes]
        : [...targetTab.panes, ...sourceTab.panes];

    const uniqueNames = Array.from(new Set(mergedPanes.map((p) => p.title)));
    const mergedTitle =
      uniqueNames.length <= 2
        ? uniqueNames.join(" + ")
        : `${uniqueNames[0]} + ${translate("common.hostsCount", { count: uniqueNames.length - 1 })}`;

    const mergedBroadcastIds = Array.from(
      new Set([...targetTab.broadcastPaneIds, ...sourceTab.panes.map((p) => p.id)])
    );

    set((s) => ({
      tabs: s.tabs
        .filter((t) => t.id !== sourceTabId)
        .map((t) =>
          t.id === targetTabId
            ? {
                ...t,
                title: mergedTitle,
                panes: mergedPanes,
                splitDirection: nextDirection,
                activePaneId: sourceTab.activePaneId,
                broadcastPaneIds: mergedBroadcastIds,
                colRatio: 50,
                rowRatio: 50,
                pendingSplit: null,
              }
            : t
        ),
      activeTabId: targetTabId,
    }));
  },

  splitTabWithSelf: async (tabId, placement, authOverride) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab || tab.kind === "database" || tab.panes.length === 0) return;
    if (tab.panes.length >= 4) {
      get().pushToast("warning", translate("toast.maxSplits"));
      return;
    }

    const activePane = tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]!;
    const sourceSession = activePane.sessionId
      ? get().sessions.find((s) => s.id === activePane.sessionId)
      : undefined;
    const isLocalSplit = Boolean(activePane.isLocal);

    // Password-based quick SSH drag-split must prompt for re-authentication BEFORE creating an orphan pane (#13)
    if (!isLocalSplit && !sourceSession) {
      const plan = resolvePaneReconnectPlan(activePane, quickSshMetas.get(activePane.connectionId));
      if (plan.kind === "quick_needs_password" && authOverride?.password === undefined) {
        get().openConfirmDialog({
          title: "快速连接分屏认证",
          message: `快速连接 “${plan.target}” 未保存凭据，新建分屏需要再次输入 SSH 密码（仅用于本次连接，不会落盘保存）。`,
          prompt: {
            label: "SSH 密码",
            type: "password",
            placeholder: "请输入密码...",
            required: true,
          },
          confirmLabel: "连接并分屏",
          cancelLabel: translate("common.cancel"),
          tone: "info",
          onConfirm: (password) => {
            void get().splitTabWithSelf(tabId, placement, { password: password ?? "" });
          },
        });
        return;
      }
    }

    const direction: SplitDirection = placement === "bottom" ? "horizontal" : "vertical";
    const paneId = uid();
    const connectionId = uid();
    const newPane = buildSplitPaneModel(activePane, sourceSession, paneId, connectionId);

    const nextPanes =
      placement === "left" ? [newPane, ...tab.panes] : [...tab.panes, newPane];

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tab.id
          ? {
              ...t,
              splitDirection: direction,
              panes: nextPanes,
              activePaneId: paneId,
              broadcastPaneIds: [...t.broadcastPaneIds, paneId],
              colRatio: 50,
              rowRatio: 50,
              pendingSplit: null,
            }
          : t
      ),
      activeTabId: tab.id,
    }));

    const isPaneAlive = () => isLivePanePresent(get().tabs, paneId, connectionId);

    try {
      if (isLocalSplit) {
        await waitTwoFrames();
        if (!isPaneAlive()) {
          clearTerminalBuffer(connectionId);
          return;
        }
        const measured = getTerminalSize(connectionId) ?? getTerminalSize(activePane.connectionId);
        const info = await api.openLocalTerminal(
          connectionId,
          activePane.localShellId ?? null,
          activePane.currentCwd ?? null,
          measured?.cols ?? 80,
          measured?.rows ?? 24
        );
        if (!isPaneAlive()) {
          clearTerminalBuffer(connectionId);
          void api.closeLocalTerminal(connectionId).catch(() => {});
          return;
        }
        set((s) => ({
          tabs: updateLivePaneAcrossTabs(s.tabs, paneId, connectionId, {
            title: info.name,
            localShellId: info.id,
            localShellName: info.name,
          }),
        }));
      } else if (sourceSession) {
        await api.connectSession(connectionId, sourceSession.id, 80, 24);
        if (!isPaneAlive()) {
          clearTerminalBuffer(connectionId);
          void api.disconnectConnection(connectionId).catch(() => {});
        }
      } else {
        const parentQuickMeta = quickSshMetas.get(activePane.connectionId);
        const target =
          parentQuickMeta?.target ??
          formatQuickSshTarget(activePane.username || null, activePane.host, activePane.port);
        const authMethod = parentQuickMeta?.authMethod ?? activePane.authMethod;
        const privateKeyPath = parentQuickMeta?.privateKeyPath;
        quickSshMetas.set(connectionId, { target, authMethod, privateKeyPath });
        const info = await api.connectQuick({
          connectionId,
          target,
          authMethod,
          password: authOverride?.password,
          privateKeyPath,
          passphrase: authOverride?.passphrase,
          cols: 80,
          rows: 24,
        });
        if (!isPaneAlive()) {
          quickSshMetas.delete(connectionId);
          manuallyDisconnectedConnections.delete(connectionId);
          clearTerminalBuffer(connectionId);
          void api.disconnectConnection(connectionId).catch(() => {});
          return;
        }
        const authoritativeTitle = formatQuickSshTitle(info.username, info.host, info.port);
        quickSshMetas.set(connectionId, {
          target: formatQuickSshTarget(info.username, info.host, info.port),
          authMethod,
          privateKeyPath,
        });
        set((s) => ({
          tabs: updateLivePaneAcrossTabs(s.tabs, paneId, connectionId, {
            title: authoritativeTitle,
            host: info.host,
            port: info.port,
            username: info.username,
          }),
        }));
      }
    } catch (err) {
      if (!isPaneAlive()) {
        quickSshMetas.delete(connectionId);
        manuallyDisconnectedConnections.delete(connectionId);
        clearTerminalBuffer(connectionId);
        if (isLocalSplit) {
          void api.closeLocalTerminal(connectionId).catch(() => {});
        } else {
          void api.disconnectConnection(connectionId).catch(() => {});
        }
        return;
      }
      get().handleConnectionStateEvent({
        connectionId,
        state: "disconnected",
        message: String(err),
      });
    }
  },

  startPendingSplitFromTab: (tabId, placement, preferredTabId = null) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (tab.panes.length >= 4) {
      get().pushToast("warning", translate("toast.maxSplitsScreen"));
      return;
    }
    const direction: SplitDirection = placement === "bottom" ? "horizontal" : "vertical";
    // The dragged tab occupies `placement`; the picker opens on the opposite side
    const oppositeSide: "left" | "right" | "top" | "bottom" =
      placement === "right" ? "left" : placement === "left" ? "right" : "top";

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              splitDirection: direction,
              colRatio: 50,
              rowRatio: 50,
              pendingSplit: {
                side: oppositeSide,
                direction,
                preferredTabId,
              },
            }
          : t
      ),
      activeTabId: tabId,
    }));
  },

  assignTabToPendingSplit: (targetTabId, sourceTabId) => {
    if (targetTabId === sourceTabId) return;
    const { tabs } = get();
    const targetTab = tabs.find((t) => t.id === targetTabId);
    const sourceTab = tabs.find((t) => t.id === sourceTabId);
    if (!targetTab || !sourceTab || !targetTab.pendingSplit) return;

    if (targetTab.panes.length + sourceTab.panes.length > 4) {
      get().pushToast("warning", translate("toast.maxSplitsScreen"));
      return;
    }

    const { side, direction } = targetTab.pendingSplit;
    const prepend = side === "left" || side === "top";
    const mergedPanes = prepend
      ? [...sourceTab.panes, ...targetTab.panes]
      : [...targetTab.panes, ...sourceTab.panes];

    const uniqueNames = Array.from(new Set(mergedPanes.map((p) => p.title)));
    const mergedTitle =
      uniqueNames.length <= 2
        ? uniqueNames.join(" + ")
        : `${uniqueNames[0]} + ${translate("common.hostsCount", { count: uniqueNames.length - 1 })}`;

    const mergedBroadcastIds = Array.from(
      new Set([...targetTab.broadcastPaneIds, ...sourceTab.panes.map((p) => p.id)])
    );

    set((s) => ({
      tabs: s.tabs
        .filter((t) => t.id !== sourceTabId)
        .map((t) =>
          t.id === targetTabId
            ? {
                ...t,
                title: mergedTitle,
                panes: mergedPanes,
                splitDirection: direction,
                activePaneId: sourceTab.activePaneId,
                broadcastPaneIds: mergedBroadcastIds,
                pendingSplit: null,
              }
            : t
        ),
      activeTabId: targetTabId,
    }));
  },

  assignSessionToPendingSplit: async (targetTabId, session) => {
    const targetTab = get().tabs.find((t) => t.id === targetTabId);
    if (!targetTab || !targetTab.pendingSplit) return;
    if (targetTab.panes.length >= 4) {
      get().pushToast("warning", translate("toast.maxSplitsScreen"));
      return;
    }

    const { side, direction } = targetTab.pendingSplit;
    const prepend = side === "left" || side === "top";
    const paneId = uid();
    const connectionId = uid();
    const newPane: TerminalPaneModel = {
      id: paneId,
      connectionId,
      sessionId: session.id,
      title: session.name,
      host: session.host,
      port: session.port,
      username: session.username,
      authMethod: session.authMethod,
      proxyJumps: session.proxyJumps.map((j) => `${j.username}@${j.host}:${j.port}`),
      state: "connecting",
      searchOpen: false,
      environment: session.environment ?? null,
    };

    const nextPanes = prepend
      ? [newPane, ...targetTab.panes]
      : [...targetTab.panes, newPane];
    const uniqueNames = Array.from(new Set(nextPanes.map((p) => p.title)));
    const nextTitle =
      uniqueNames.length <= 2
        ? uniqueNames.join(" + ")
        : `${uniqueNames[0]} + ${translate("common.hostsCount", { count: uniqueNames.length - 1 })}`;

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === targetTabId
          ? {
              ...t,
              title: nextTitle,
              panes: nextPanes,
              splitDirection: direction,
              activePaneId: paneId,
              broadcastPaneIds: [...t.broadcastPaneIds, paneId],
              pendingSplit: null,
            }
          : t
      ),
      activeTabId: targetTabId,
    }));

    try {
      await api.connectSession(connectionId, session.id, 80, 24);
      if (!isLivePanePresent(get().tabs, paneId, connectionId)) {
        quickSshMetas.delete(connectionId);
        manuallyDisconnectedConnections.delete(connectionId);
        clearTerminalBuffer(connectionId);
        void api.disconnectConnection(connectionId).catch(() => {});
      }
    } catch (err) {
      if (!isLivePanePresent(get().tabs, paneId, connectionId)) {
        quickSshMetas.delete(connectionId);
        manuallyDisconnectedConnections.delete(connectionId);
        clearTerminalBuffer(connectionId);
        void api.disconnectConnection(connectionId).catch(() => {});
        return;
      }
      get().handleConnectionStateEvent({
        connectionId,
        state: "disconnected",
        message: String(err),
      });
    }
  },

  cancelPendingSplit: (tabId) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, pendingSplit: null } : t)),
    })),

  swapPanes: (tabId, fromPaneId, toPaneId) => {
    if (fromPaneId === toPaneId) return;
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId) return t;
        const fromIdx = t.panes.findIndex((p) => p.id === fromPaneId);
        const toIdx = t.panes.findIndex((p) => p.id === toPaneId);
        if (fromIdx < 0 || toIdx < 0) return t;
        const nextPanes = [...t.panes];
        const tmp = nextPanes[fromIdx]!;
        nextPanes[fromIdx] = nextPanes[toIdx]!;
        nextPanes[toIdx] = tmp;
        const uniqueNames = Array.from(new Set(nextPanes.map((p) => p.title)));
        const nextTitle =
          uniqueNames.length <= 2
            ? uniqueNames.join(" + ")
            : `${uniqueNames[0]} + ${translate("common.hostsCount", { count: uniqueNames.length - 1 })}`;
        return {
          ...t,
          title: nextTitle,
          panes: nextPanes,
          activePaneId: fromPaneId,
        };
      }),
    }));
  },

  rearrangeTwoPaneSplit: (tabId, draggedPaneId, placement) => {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId || t.panes.length !== 2) return t;
        const dragged = t.panes.find((p) => p.id === draggedPaneId);
        const other = t.panes.find((p) => p.id !== draggedPaneId);
        if (!dragged || !other) return t;

        const nextDirection: SplitDirection =
          placement === "left" || placement === "right" ? "vertical" : "horizontal";
        const nextPanes =
          placement === "left" || placement === "top" ? [dragged, other] : [other, dragged];
        const uniqueNames = Array.from(new Set(nextPanes.map((p) => p.title)));
        const nextTitle = uniqueNames.join(" + ");

        return {
          ...t,
          title: nextTitle,
          panes: nextPanes,
          splitDirection: nextDirection,
          activePaneId: draggedPaneId,
          colRatio: 50,
          rowRatio: 50,
        };
      }),
    }));
  },

  detachPaneToTab: (tabId, paneId, insertIndex) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab || tab.panes.length <= 1) return;
    const pane = tab.panes.find((p) => p.id === paneId);
    if (!pane) return;

    const newTabId = uid();
    const remainingPanes = tab.panes.filter((p) => p.id !== paneId);
    const remainingNames = Array.from(new Set(remainingPanes.map((p) => p.title)));
    const remainingTitle =
      remainingNames.length <= 2
        ? remainingNames.join(" + ")
        : `${remainingNames[0]} + ${translate("common.hostsCount", { count: remainingNames.length - 1 })}`;

    const newTab: WorkspaceTab = {
      id: newTabId,
      title: pane.title,
      panes: [pane],
      splitDirection: "vertical",
      activePaneId: pane.id,
      broadcastEnabled: false,
      broadcastPaneIds: [pane.id],
      colRatio: 50,
      rowRatio: 50,
    };

    set((s) => {
      const idx = s.tabs.findIndex((t) => t.id === tabId);
      const updatedTabs = s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              title: remainingTitle,
              panes: remainingPanes,
              activePaneId:
                t.activePaneId === paneId ? remainingPanes[0]!.id : t.activePaneId,
              broadcastPaneIds: t.broadcastPaneIds.filter((id) => id !== paneId),
            }
          : t
      );
      const targetIdx =
        insertIndex !== undefined
          ? Math.min(updatedTabs.length, Math.max(0, insertIndex))
          : idx + 1;
      updatedTabs.splice(targetIdx, 0, newTab);
      return {
        tabs: updatedTabs,
        activeTabId: newTabId,
      };
    });
  },

  closePane: async (tabId, paneId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab || tab.closing) return;
    const pane = tab.panes.find((p) => p.id === paneId);
    if (!pane || pane.closing) return;
    // Check live (non-closing) panes so concurrently closing the last two panes closes the whole tab cleanly (#10)
    if (shouldCloseWholeTabForPaneClose(tab, paneId)) {
      await get().closeTab(tabId);
      return;
    }
    const exitMs = getAnimExitMs(get().settings);
    if (exitMs > 0) {
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId
            ? {
                ...t,
                panes: t.panes.map((p) => (p.id === paneId ? { ...p, closing: true } : p)),
              }
            : t
        ),
      }));
    }
    quickSshMetas.delete(pane.connectionId);
    manuallyDisconnectedConnections.delete(pane.connectionId);
    clearTerminalBuffer(pane.connectionId);
    const cleanupPromise = pane.isLocal
      ? api.closeLocalTerminal(pane.connectionId).catch(() => {})
      : api.disconnectConnection(pane.connectionId).catch(() => {});
    if (exitMs > 0) {
      await Promise.all([cleanupPromise, new Promise((r) => setTimeout(r, exitMs + 25))]);
    } else {
      await cleanupPromise;
    }
    set((s) => removePaneFromTabsSafely(s.tabs, s.activeTabId, tabId, paneId));
  },

  setActiveTab: (tabId) => set({ activeTabId: tabId }),

  setActivePane: (tabId, paneId) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, activePaneId: paneId } : t)),
    })),

  cyclePaneFocus: (delta) => {
    const tab = get().getActiveTab();
    if (!tab || tab.panes.length <= 1) return;
    const idx = tab.panes.findIndex((p) => p.id === tab.activePaneId);
    const nextIdx = (idx + delta + tab.panes.length) % tab.panes.length;
    const nextPane = tab.panes[nextIdx];
    if (nextPane) {
      get().setActivePane(tab.id, nextPane.id);
    }
  },

  togglePaneSearch: (paneId) => {
    const tab = get().getActiveTab();
    if (!tab) return;
    const targetId = paneId ?? tab.activePaneId;
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id !== tab.id
          ? t
          : {
              ...t,
              panes: t.panes.map((p) =>
                p.id === targetId ? { ...p, searchOpen: !p.searchOpen } : p
              ),
            }
      ),
    }));
  },

  togglePaneThemeMode: (tabId, paneId) => {
    const globalIsLight = getTerminalScheme(get().settings.terminalScheme).mode === "light";
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id !== tabId
          ? t
          : {
              ...t,
              panes: t.panes.map((p) => {
                if (p.id !== paneId) return p;
                const currentMode = p.themeOverride ?? (globalIsLight ? "light" : "dark");
                const nextMode = currentMode === "dark" ? "light" : "dark";
                return { ...p, themeOverride: nextMode };
              }),
            }
      ),
    }));
  },

  updatePaneCwd: (connectionId, cwd) => {
    const cleaned = cwd.trim();
    if (!cleaned) return;
    set((s) => ({
      tabs: s.tabs.map((tab) => ({
        ...tab,
        panes: tab.panes.map((pane) =>
          pane.connectionId === connectionId && pane.currentCwd !== cleaned
            ? { ...pane, currentCwd: cleaned }
            : pane
        ),
      })),
    }));
  },

  setTabSplitRatios: (tabId, ratios) =>
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? {
              ...t,
              colRatio:
                ratios.colRatio !== undefined
                  ? Math.min(82, Math.max(18, ratios.colRatio))
                  : t.colRatio,
              rowRatio:
                ratios.rowRatio !== undefined
                  ? Math.min(82, Math.max(18, ratios.rowRatio))
                  : t.rowRatio,
            }
          : t
      ),
    })),

  reconnectPane: async (paneId, authOverride) => {
    const tab = get().tabs.find((t) => t.panes.some((p) => p.id === paneId));
    const pane = tab?.panes.find((p) => p.id === paneId);
    if (!pane) return;

    const measured = getTerminalSize(pane.connectionId);
    const cols = measured?.cols ?? 100;
    const rows = measured?.rows ?? 32;
    const plan = resolvePaneReconnectPlan(pane, quickSshMetas.get(pane.connectionId));
    const wasManualDisconnect = manuallyDisconnectedConnections.has(pane.connectionId);
    const isPaneAlive = () => isLivePanePresent(get().tabs, pane.id, pane.connectionId);

    if (plan.kind === "local") {
      manuallyDisconnectedConnections.delete(pane.connectionId);
      get().handleConnectionStateEvent({
        connectionId: pane.connectionId,
        state: "connecting",
        message: null,
      });
      try {
        await api.openLocalTerminal(
          pane.connectionId,
          pane.localShellId ?? null,
          pane.currentCwd ?? null,
          cols,
          rows
        );
        // Release late-arriving local PTY if tab/pane was closed while reconnecting (#11)
        if (!isPaneAlive()) {
          clearTerminalBuffer(pane.connectionId);
          void api.closeLocalTerminal(pane.connectionId).catch(() => {});
        }
      } catch (err) {
        if (!isPaneAlive()) {
          clearTerminalBuffer(pane.connectionId);
          void api.closeLocalTerminal(pane.connectionId).catch(() => {});
          return;
        }
        get().handleConnectionStateEvent({
          connectionId: pane.connectionId,
          state: "disconnected",
          message: String(err),
        });
        get().pushToast("error", translate("toast.reconnectFailed", { err: String(err) }));
      }
      return;
    }

    if (plan.kind === "saved_session") {
      manuallyDisconnectedConnections.delete(pane.connectionId);
      const latestSession = get().sessions.find((s) => s.id === plan.sessionId);
      const targetChanged = latestSession
        ? hasSavedSessionTargetChanged(pane, latestSession)
        : false;
      // Sync visible pane metadata (host/port/username/auth/jumps/environment/title) from latest saved session (#2)
      if (latestSession) {
        const updatedPane = applySavedSessionMetadataToPane(pane, latestSession);
        set((s) => ({
          tabs: s.tabs.map((t) => {
            if (!t.panes.some((p) => p.id === pane.id && p.connectionId === pane.connectionId)) {
              return t;
            }
            const nextPanes = t.panes.map((p) =>
              p.id === pane.id && p.connectionId === pane.connectionId ? updatedPane : p
            );
            const nextTitle = nextPanes.length === 1 ? updatedPane.title : t.title;
            return { ...t, title: nextTitle, panes: nextPanes };
          }),
        }));
      }
      // If endpoint/auth config changed, force fresh connectSession instead of reusing stale backend handle (#2)
      if (!wasManualDisconnect && !targetChanged) {
        try {
          await api.reconnectConnection(pane.connectionId);
          if (!isPaneAlive()) {
            clearTerminalBuffer(pane.connectionId);
            void api.disconnectConnection(pane.connectionId).catch(() => {});
          }
          return;
        } catch {
          if (!isPaneAlive()) {
            clearTerminalBuffer(pane.connectionId);
            void api.disconnectConnection(pane.connectionId).catch(() => {});
            return;
          }
          // Backend connection handle no longer present; reconnect cleanly via saved session
        }
      }
      if (!isPaneAlive()) return;
      get().handleConnectionStateEvent({
        connectionId: pane.connectionId,
        state: "connecting",
        message: null,
      });
      try {
        await api.connectSession(pane.connectionId, plan.sessionId, cols, rows);
        // Release late-arriving SSH session if tab/pane was closed while reconnecting (#11)
        if (!isPaneAlive()) {
          clearTerminalBuffer(pane.connectionId);
          void api.disconnectConnection(pane.connectionId).catch(() => {});
        }
      } catch (err) {
        if (!isPaneAlive()) {
          clearTerminalBuffer(pane.connectionId);
          void api.disconnectConnection(pane.connectionId).catch(() => {});
          return;
        }
        get().handleConnectionStateEvent({
          connectionId: pane.connectionId,
          state: "disconnected",
          message: String(err),
        });
        get().pushToast("error", translate("toast.reconnectFailed", { err: String(err) }));
      }
      return;
    }

    // Unsaved quick SSH connection: try backend in-place reconnect on unexpected network drop first.
    if (!wasManualDisconnect && !authOverride) {
      try {
        await api.reconnectConnection(pane.connectionId);
        if (!isPaneAlive()) {
          quickSshMetas.delete(pane.connectionId);
          manuallyDisconnectedConnections.delete(pane.connectionId);
          clearTerminalBuffer(pane.connectionId);
          void api.disconnectConnection(pane.connectionId).catch(() => {});
        }
        return;
      } catch {
        if (!isPaneAlive()) {
          quickSshMetas.delete(pane.connectionId);
          manuallyDisconnectedConnections.delete(pane.connectionId);
          clearTerminalBuffer(pane.connectionId);
          void api.disconnectConnection(pane.connectionId).catch(() => {});
          return;
        }
        // Fall back to preserved non-sensitive quick-connect params below
      }
    }

    if (plan.kind === "quick_needs_password" && authOverride?.password === undefined) {
      get().openConfirmDialog({
        title: "重新认证快速连接",
        message: `快速连接 “${plan.target}” 未保存凭据，重新连接需要再次输入 SSH 密码（仅用于本次认证，不会落盘保存）。`,
        prompt: {
          label: "SSH 密码",
          type: "password",
          placeholder: "请输入密码...",
          required: true,
        },
        confirmLabel: translate("common.reconnect"),
        cancelLabel: translate("common.cancel"),
        tone: "info",
        onConfirm: (password) => {
          void get().reconnectPane(pane.id, { password: password ?? "" });
        },
      });
      return;
    }

    manuallyDisconnectedConnections.delete(pane.connectionId);
    get().handleConnectionStateEvent({
      connectionId: pane.connectionId,
      state: "connecting",
      message: null,
    });

    try {
      const info = await api.connectQuick({
        connectionId: pane.connectionId,
        target: plan.target,
        authMethod: plan.authMethod,
        password: authOverride?.password,
        privateKeyPath: plan.privateKeyPath,
        passphrase: authOverride?.passphrase,
        cols,
        rows,
      });
      if (!isLivePanePresent(get().tabs, pane.id, pane.connectionId)) {
        quickSshMetas.delete(pane.connectionId);
        manuallyDisconnectedConnections.delete(pane.connectionId);
        clearTerminalBuffer(pane.connectionId);
        void api.disconnectConnection(pane.connectionId).catch(() => {});
        return;
      }
      const authoritativeTitle = formatQuickSshTitle(info.username, info.host, info.port);
      quickSshMetas.set(pane.connectionId, {
        target: formatQuickSshTarget(info.username, info.host, info.port),
        authMethod: plan.authMethod,
        privateKeyPath: plan.privateKeyPath,
      });
      set((s) => ({
        tabs: updateLivePaneAcrossTabs(s.tabs, pane.id, pane.connectionId, {
          title: authoritativeTitle,
          host: info.host,
          port: info.port,
          username: info.username,
        }),
      }));
    } catch (err) {
      if (!isLivePanePresent(get().tabs, pane.id, pane.connectionId)) {
        quickSshMetas.delete(pane.connectionId);
        manuallyDisconnectedConnections.delete(pane.connectionId);
        clearTerminalBuffer(pane.connectionId);
        void api.disconnectConnection(pane.connectionId).catch(() => {});
        return;
      }
      get().handleConnectionStateEvent({
        connectionId: pane.connectionId,
        state: "disconnected",
        message: String(err),
      });
      if (
        plan.authMethod === "publicKey" &&
        !authOverride?.passphrase &&
        isPassphraseRequiredError(err)
      ) {
        get().openConfirmDialog({
          title: "输入私钥口令以重新连接",
          message: `私钥认证快速连接 “${plan.target}” 需要输入私钥口令（Passphrase）。`,
          prompt: {
            label: "私钥口令",
            type: "password",
            placeholder: "请输入私钥口令...",
            required: true,
          },
          confirmLabel: translate("common.reconnect"),
          cancelLabel: translate("common.cancel"),
          tone: "info",
          onConfirm: (passphrase) => {
            void get().reconnectPane(pane.id, { passphrase: passphrase ?? "" });
          },
        });
        return;
      }
      get().pushToast("error", translate("toast.reconnectFailed", { err: String(err) }));
    }
  },

  disconnectPane: async (paneId) => {
    const tab = get().tabs.find((t) => t.panes.some((p) => p.id === paneId));
    const pane = tab?.panes.find((p) => p.id === paneId);
    if (!pane) return;
    // Reset buffered replay chunks while keeping mounted xterm subscribers and measured size intact (#1).
    resetTerminalBufferOutput(pane.connectionId);
    manuallyDisconnectedConnections.add(pane.connectionId);
    if (pane.isLocal) {
      await api.closeLocalTerminal(pane.connectionId).catch(() => {});
    } else {
      await api.disconnectConnection(pane.connectionId).catch(() => {});
    }
    get().handleConnectionStateEvent({
      connectionId: pane.connectionId,
      state: "disconnected",
      message: translate("conn.manualDisconnected"),
    });
  },

  sendCommandToActiveTarget: async (command, appendNewline = true, opts) => {
    const tab = get().getActiveTab();
    if (!tab) {
      get().pushToast("warning", translate("toast.noActiveTerminal"));
      return {
        sentCount: 0,
        succeededPaneIds: [],
        failedPanes: [],
        skippedPanes: [],
        skippedDisconnectedCount: 0,
        abortedNoTargets: true,
      };
    }
    const payload = appendNewline ? `${command}\r` : command;
    const targets = resolveCommandSendTargets(tab, {
      broadcastOnly: opts?.broadcastOnly,
      explicitPaneIds: opts?.targetPaneIds,
    });
    if (targets.length === 0) {
      get().pushToast("warning", "未选择任何接收分屏，命令未发送。");
      return {
        sentCount: 0,
        succeededPaneIds: [],
        failedPanes: [],
        skippedPanes: [],
        skippedDisconnectedCount: 0,
        abortedNoTargets: true,
      };
    }

    const doSend = async (): Promise<CommandSendResult> => {
      const succeededPaneIds: string[] = [];
      const failedPanes: CommandSendFailure[] = [];
      const skippedPanes: CommandSendSkipped[] = [];

      for (const pane of targets) {
        if (pane.state !== "connected") {
          skippedPanes.push({ paneId: pane.id, title: pane.title });
          continue;
        }
        try {
          if (pane.isLocal) {
            await api.sendLocalInput(pane.connectionId, payload);
          } else {
            await api.sendTerminalInput(pane.connectionId, payload);
          }
          succeededPaneIds.push(pane.id);
          if (appendNewline) {
            void get().recordCommandHistory(pane.sessionId, pane.title, command);
          }
        } catch (err) {
          failedPanes.push({
            paneId: pane.id,
            title: pane.title,
            error: String(err),
          });
        }
      }

      const skippedNames = skippedPanes.map((s) => s.title).join("、");
      if (failedPanes.length > 0) {
        const summary = failedPanes.map((f) => `${f.title}: ${f.error}`).join("；");
        const skipSuffix = skippedPanes.length > 0 ? `；另跳过离线分屏：${skippedNames}` : "";
        get().pushToast(
          "error",
          succeededPaneIds.length > 0
            ? `部分分屏发送失败（成功 ${succeededPaneIds.length}，失败 ${failedPanes.length}）：${summary}${skipSuffix}`
            : `命令发送失败（${failedPanes.length} 个分屏）：${summary}${skipSuffix}`
        );
      } else if (succeededPaneIds.length === 0 && skippedPanes.length > 0) {
        get().pushToast("warning", `选中的目标分屏均未连接（${skippedNames}），命令未发送。`);
      } else if (skippedPanes.length > 0) {
        get().pushToast(
          "warning",
          `已向 ${succeededPaneIds.length} 个在线分屏发送命令，已跳过离线分屏：${skippedNames}`
        );
      }

      return {
        sentCount: succeededPaneIds.length,
        succeededPaneIds,
        failedPanes,
        skippedPanes,
        skippedDisconnectedCount: skippedPanes.length,
      };
    };

    const danger = detectDangerousSshCommand(command);
    const hasProdTarget = targets.some(
      (p) => p.environment === "prod" || p.environment === "staging"
    );
    if (danger.dangerous && (hasProdTarget || targets.length > 1)) {
      get().openConfirmDialog({
        title: translate("danger.title"),
        message: translate(danger.reasonKey ?? "danger.sshDestructive"),
        detail: command,
        confirmLabel: translate("danger.confirmRun"),
        tone: "danger",
        onConfirm: async () => {
          const finalRes = await doSend();
          opts?.onResolved?.(finalRes);
        },
      });
      return {
        sentCount: 0,
        succeededPaneIds: [],
        failedPanes: [],
        skippedPanes: [],
        skippedDisconnectedCount: 0,
        pendingConfirmation: true,
      };
    }

    return await doSend();
  },

  toggleBroadcast: (tabId) => {
    const targetTabId = tabId ?? get().activeTabId;
    if (!targetTabId) return;
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === targetTabId ? toggleBroadcastKeepSelection(t) : t)),
    }));
  },

  togglePaneBroadcastMembership: (tabId, paneId) => {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId) return t;
        const exists = t.broadcastPaneIds.includes(paneId);
        return {
          ...t,
          broadcastPaneIds: exists
            ? t.broadcastPaneIds.filter((id) => id !== paneId)
            : [...t.broadcastPaneIds, paneId],
        };
      }),
    }));
  },

  handleConnectionStateEvent: (event) => {
    set((s) => ({
      tabs: s.tabs.map((tab) => ({
        ...tab,
        panes: tab.panes.map((pane) =>
          pane.connectionId === event.connectionId
            ? {
                ...pane,
                state: event.state,
                statusMessage: event.message ?? null,
                reconnectAttempt: event.attempt ?? null,
                reconnectMax: event.maxAttempts ?? null,
                connectedAt:
                  event.state === "connected" ? new Date().toISOString() : pane.connectedAt,
              }
            : pane
        ),
      })),
    }));
  },

  enqueueHostKeyPrompt: (event) =>
    set((s) => ({ hostKeyQueue: [...s.hostKeyQueue, event] })),

  resolveHostKeyPrompt: async (requestId, accept) => {
    await api.respondHostKey(requestId, accept).catch(() => {});
    set((s) => ({
      hostKeyQueue: s.hostKeyQueue.filter((e) => e.requestId !== requestId),
    }));
  },

  setPortForwards: (connectionId, forwards) =>
    set((s) => ({
      portForwardsByConn: { ...s.portForwardsByConn, [connectionId]: forwards },
    })),

  upsertTransfer: (task) =>
    set((s) => {
      const idx = s.transfers.findIndex((t) => t.id === task.id);
      if (idx >= 0) {
        const copy = [...s.transfers];
        copy[idx] = task;
        return { transfers: copy };
      }
      return { transfers: [task, ...s.transfers] };
    }),

  refreshTransfers: async () => {
    if (!isTauriRuntime()) return;
    const transfers = await api.sftpListTransfers();
    set({ transfers });
  },

  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),

  setSidebarWidth: (width) =>
    set({ sidebarWidth: Math.min(520, Math.max(180, Math.round(width))) }),

  setRightPanel: (open, tab) =>
    set((s) => {
      const activeTab = s.tabs.find((t) => t.id === s.activeTabId);
      const isDb = activeTab?.kind === "database";
      const persistLast = (patch: {
        sshRightLastTop?: SshRightPanelId | null;
        sshRightLastBottom?: SshRightPanelId | null;
        dbRightLastTop?: DbRightPanelId | null;
        dbRightLastBottom?: DbRightPanelId | null;
      }) => {
        saveRightRailLayout({
          sshRightTopItems: s.sshRightTopItems,
          sshRightBottomItems: s.sshRightBottomItems,
          dbRightTopItems: s.dbRightTopItems,
          dbRightBottomItems: s.dbRightBottomItems,
          sshRightLastTop: patch.sshRightLastTop !== undefined ? patch.sshRightLastTop : s.sshRightLastTop,
          sshRightLastBottom:
            patch.sshRightLastBottom !== undefined ? patch.sshRightLastBottom : s.sshRightLastBottom,
          dbRightLastTop: patch.dbRightLastTop !== undefined ? patch.dbRightLastTop : s.dbRightLastTop,
          dbRightLastBottom:
            patch.dbRightLastBottom !== undefined ? patch.dbRightLastBottom : s.dbRightLastBottom,
        });
      };

      if (!open) {
        if (!tab) {
          if (isDb) {
            const hasAny = s.dbRightActiveTop !== null || s.dbRightActiveBottom !== null;
            const nextLastTop = hasAny ? s.dbRightActiveTop : s.dbRightLastTop;
            const nextLastBottom = hasAny ? s.dbRightActiveBottom : s.dbRightLastBottom;
            if (hasAny) {
              persistLast({ dbRightLastTop: nextLastTop, dbRightLastBottom: nextLastBottom });
            }
            return {
              rightPanelOpen: false,
              dbRightActiveTop: null,
              dbRightActiveBottom: null,
              dbRightLastTop: nextLastTop,
              dbRightLastBottom: nextLastBottom,
            };
          }
          const hasAny = s.sshRightActiveTop !== null || s.sshRightActiveBottom !== null;
          const nextLastTop = hasAny ? s.sshRightActiveTop : s.sshRightLastTop;
          const nextLastBottom = hasAny ? s.sshRightActiveBottom : s.sshRightLastBottom;
          if (hasAny) {
            persistLast({ sshRightLastTop: nextLastTop, sshRightLastBottom: nextLastBottom });
          }
          return {
            rightPanelOpen: false,
            rightBottomOpen: false,
            sshRightActiveTop: null,
            sshRightActiveBottom: null,
            sshRightLastTop: nextLastTop,
            sshRightLastBottom: nextLastBottom,
          };
        }
        const nextTop = s.sshRightActiveTop === tab ? null : s.sshRightActiveTop;
        const nextBottom = s.sshRightActiveBottom === tab ? null : s.sshRightActiveBottom;
        const closingLast =
          nextTop === null &&
          nextBottom === null &&
          (s.sshRightActiveTop !== null || s.sshRightActiveBottom !== null);
        const nextLastTop = closingLast ? s.sshRightActiveTop : s.sshRightLastTop;
        const nextLastBottom = closingLast ? s.sshRightActiveBottom : s.sshRightLastBottom;
        if (closingLast) {
          persistLast({ sshRightLastTop: nextLastTop, sshRightLastBottom: nextLastBottom });
        }
        return {
          sshRightActiveTop: nextTop,
          sshRightActiveBottom: nextBottom,
          sshRightLastTop: nextLastTop,
          sshRightLastBottom: nextLastBottom,
          rightBottomOpen: nextBottom !== null,
          rightPanelOpen: nextTop !== null || nextBottom !== null,
        };
      }
      if (!tab) {
        if (isDb) {
          const hasCurrentlyOpen = s.dbRightActiveTop !== null || s.dbRightActiveBottom !== null;
          const restored = hasCurrentlyOpen
            ? { activeTop: s.dbRightActiveTop, activeBottom: s.dbRightActiveBottom }
            : resolveRightPanelRestore({
                topItems: s.dbRightTopItems,
                bottomItems: s.dbRightBottomItems,
                lastTop: s.dbRightLastTop,
                lastBottom: s.dbRightLastBottom,
                defaultFallback: "dbSchema",
              });
          return {
            rightPanelOpen: true,
            dbRightPanelTab: restored.activeTop ?? restored.activeBottom ?? s.dbRightPanelTab,
            dbRightActiveTop: restored.activeTop,
            dbRightActiveBottom: restored.activeBottom,
          };
        }
        const hasCurrentlyOpen = s.sshRightActiveTop !== null || s.sshRightActiveBottom !== null;
        const restored = hasCurrentlyOpen
          ? { activeTop: s.sshRightActiveTop, activeBottom: s.sshRightActiveBottom }
          : resolveRightPanelRestore({
              topItems: s.sshRightTopItems,
              bottomItems: s.sshRightBottomItems,
              lastTop: s.sshRightLastTop,
              lastBottom: s.sshRightLastBottom,
              defaultFallback: "sftp",
            });
        return {
          rightPanelOpen: true,
          rightPanelTab: restored.activeTop ?? s.rightPanelTab,
          rightBottomOpen: restored.activeBottom !== null,
          rightBottomTab: restored.activeBottom ?? s.rightBottomTab,
          sshRightActiveTop: restored.activeTop,
          sshRightActiveBottom: restored.activeBottom,
        };
      }
      const inBottom = s.sshRightBottomItems.includes(tab);
      const nextTop = inBottom ? s.sshRightActiveTop : tab;
      const nextBottom = inBottom ? tab : s.sshRightActiveBottom;
      return {
        rightPanelOpen: true,
        rightPanelTab: nextTop ?? s.rightPanelTab,
        rightBottomOpen: nextBottom !== null,
        rightBottomTab: nextBottom ?? s.rightBottomTab,
        sshRightActiveTop: nextTop,
        sshRightActiveBottom: nextBottom,
      };
    }),

  setRightBottomPanel: (open, tab) =>
    set((s) => {
      const target = tab ?? s.rightBottomTab;
      if (!open) {
        const nextTop = s.sshRightActiveTop === target ? null : s.sshRightActiveTop;
        const nextBottom =
          tab !== undefined
            ? s.sshRightActiveBottom === target
              ? null
              : s.sshRightActiveBottom
            : null;
        return {
          sshRightActiveTop: nextTop,
          sshRightActiveBottom: nextBottom,
          rightBottomOpen: nextBottom !== null,
          rightPanelOpen: nextTop !== null || nextBottom !== null,
        };
      }
      const inBottom = s.sshRightBottomItems.includes(target);
      const nextTop = inBottom ? s.sshRightActiveTop : target;
      const nextBottom = inBottom ? target : s.sshRightActiveBottom;
      return {
        rightPanelOpen: true,
        rightPanelTab: nextTop ?? s.rightPanelTab,
        rightBottomOpen: nextBottom !== null,
        rightBottomTab: nextBottom ?? s.rightBottomTab,
        sshRightActiveTop: nextTop,
        sshRightActiveBottom: nextBottom,
      };
    }),

  toggleRightRailItem: (mode, id) =>
    set((s) => {
      if (mode === "db") {
        const dbId = id as DbRightPanelId;
        const inBottom = s.dbRightBottomItems.includes(dbId);
        const nextTop = inBottom
          ? s.dbRightActiveTop
          : s.dbRightActiveTop === dbId
            ? null
            : dbId;
        const nextBottom = inBottom
          ? s.dbRightActiveBottom === dbId
            ? null
            : dbId
          : s.dbRightActiveBottom;
        const closingAll =
          nextTop === null &&
          nextBottom === null &&
          (s.dbRightActiveTop !== null || s.dbRightActiveBottom !== null);
        const nextLastTop = closingAll
          ? s.dbRightActiveTop
          : nextTop !== null || nextBottom !== null
            ? nextTop
            : s.dbRightLastTop;
        const nextLastBottom = closingAll
          ? s.dbRightActiveBottom
          : nextTop !== null || nextBottom !== null
            ? nextBottom
            : s.dbRightLastBottom;
        saveRightRailLayout({
          sshRightTopItems: s.sshRightTopItems,
          sshRightBottomItems: s.sshRightBottomItems,
          dbRightTopItems: s.dbRightTopItems,
          dbRightBottomItems: s.dbRightBottomItems,
          sshRightLastTop: s.sshRightLastTop,
          sshRightLastBottom: s.sshRightLastBottom,
          dbRightLastTop: nextLastTop,
          dbRightLastBottom: nextLastBottom,
        });
        return {
          dbRightActiveTop: nextTop,
          dbRightActiveBottom: nextBottom,
          dbRightLastTop: nextLastTop,
          dbRightLastBottom: nextLastBottom,
          dbRightPanelTab: nextTop ?? nextBottom ?? s.dbRightPanelTab,
          rightPanelOpen: nextTop !== null || nextBottom !== null,
        };
      }
      const sshId = id as SshRightPanelId;
      const inBottom = s.sshRightBottomItems.includes(sshId);
      const nextTop = inBottom
        ? s.sshRightActiveTop
        : s.sshRightActiveTop === sshId
          ? null
          : sshId;
      const nextBottom = inBottom
        ? s.sshRightActiveBottom === sshId
          ? null
          : sshId
        : s.sshRightActiveBottom;
      const closingAll =
        nextTop === null &&
        nextBottom === null &&
        (s.sshRightActiveTop !== null || s.sshRightActiveBottom !== null);
      const nextLastTop = closingAll
        ? s.sshRightActiveTop
        : nextTop !== null || nextBottom !== null
          ? nextTop
          : s.sshRightLastTop;
      const nextLastBottom = closingAll
        ? s.sshRightActiveBottom
        : nextTop !== null || nextBottom !== null
          ? nextBottom
          : s.sshRightLastBottom;
      saveRightRailLayout({
        sshRightTopItems: s.sshRightTopItems,
        sshRightBottomItems: s.sshRightBottomItems,
        dbRightTopItems: s.dbRightTopItems,
        dbRightBottomItems: s.dbRightBottomItems,
        sshRightLastTop: nextLastTop,
        sshRightLastBottom: nextLastBottom,
        dbRightLastTop: s.dbRightLastTop,
        dbRightLastBottom: s.dbRightLastBottom,
      });
      return {
        sshRightActiveTop: nextTop,
        sshRightActiveBottom: nextBottom,
        sshRightLastTop: nextLastTop,
        sshRightLastBottom: nextLastBottom,
        rightPanelTab: nextTop ?? s.rightPanelTab,
        rightBottomOpen: nextBottom !== null,
        rightBottomTab: nextBottom ?? s.rightBottomTab,
        rightPanelOpen: nextTop !== null || nextBottom !== null,
      };
    }),

  closeRightZone: (mode, zone) =>
    set((s) => {
      if (mode === "db") {
        const nextTop = zone === "top" ? null : s.dbRightActiveTop;
        const nextBottom = zone === "bottom" ? null : s.dbRightActiveBottom;
        const closingAll =
          nextTop === null &&
          nextBottom === null &&
          (s.dbRightActiveTop !== null || s.dbRightActiveBottom !== null);
        const nextLastTop = closingAll
          ? s.dbRightActiveTop
          : nextTop !== null || nextBottom !== null
            ? nextTop
            : s.dbRightLastTop;
        const nextLastBottom = closingAll
          ? s.dbRightActiveBottom
          : nextTop !== null || nextBottom !== null
            ? nextBottom
            : s.dbRightLastBottom;
        saveRightRailLayout({
          sshRightTopItems: s.sshRightTopItems,
          sshRightBottomItems: s.sshRightBottomItems,
          dbRightTopItems: s.dbRightTopItems,
          dbRightBottomItems: s.dbRightBottomItems,
          sshRightLastTop: s.sshRightLastTop,
          sshRightLastBottom: s.sshRightLastBottom,
          dbRightLastTop: nextLastTop,
          dbRightLastBottom: nextLastBottom,
        });
        return {
          dbRightActiveTop: nextTop,
          dbRightActiveBottom: nextBottom,
          dbRightLastTop: nextLastTop,
          dbRightLastBottom: nextLastBottom,
          rightPanelOpen: nextTop !== null || nextBottom !== null,
        };
      }
      const nextTop = zone === "top" ? null : s.sshRightActiveTop;
      const nextBottom = zone === "bottom" ? null : s.sshRightActiveBottom;
      const closingAll =
        nextTop === null &&
        nextBottom === null &&
        (s.sshRightActiveTop !== null || s.sshRightActiveBottom !== null);
      const nextLastTop = closingAll
        ? s.sshRightActiveTop
        : nextTop !== null || nextBottom !== null
          ? nextTop
          : s.sshRightLastTop;
      const nextLastBottom = closingAll
        ? s.sshRightActiveBottom
        : nextTop !== null || nextBottom !== null
          ? nextBottom
          : s.sshRightLastBottom;
      saveRightRailLayout({
        sshRightTopItems: s.sshRightTopItems,
        sshRightBottomItems: s.sshRightBottomItems,
        dbRightTopItems: s.dbRightTopItems,
        dbRightBottomItems: s.dbRightBottomItems,
        sshRightLastTop: nextLastTop,
        sshRightLastBottom: nextLastBottom,
        dbRightLastTop: s.dbRightLastTop,
        dbRightLastBottom: s.dbRightLastBottom,
      });
      return {
        sshRightActiveTop: nextTop,
        sshRightActiveBottom: nextBottom,
        sshRightLastTop: nextLastTop,
        sshRightLastBottom: nextLastBottom,
        rightBottomOpen: nextBottom !== null,
        rightPanelOpen: nextTop !== null || nextBottom !== null,
      };
    }),

  moveRightRailItem: (mode, id, targetZone, targetIndex) =>
    set((s) => {
      if (mode === "db") {
        const dbId = id as DbRightPanelId;
        const wasInTop = s.dbRightTopItems.includes(dbId);
        const nextTop = s.dbRightTopItems.filter((x) => x !== dbId);
        const nextBottom = s.dbRightBottomItems.filter((x) => x !== dbId);
        const dest = targetZone === "top" ? nextTop : nextBottom;
        const clamped = Math.max(0, Math.min(targetIndex, dest.length));
        dest.splice(clamped, 0, dbId);

        let activeTop = s.dbRightActiveTop;
        let activeBottom = s.dbRightActiveBottom;
        if (wasInTop && targetZone === "bottom" && activeTop === dbId) {
          activeTop = null;
          activeBottom = dbId;
        } else if (!wasInTop && targetZone === "top" && activeBottom === dbId) {
          activeBottom = null;
          activeTop = dbId;
        }
        const nextLastTop = activeTop !== null || activeBottom !== null ? activeTop : s.dbRightLastTop;
        const nextLastBottom =
          activeTop !== null || activeBottom !== null ? activeBottom : s.dbRightLastBottom;
        saveRightRailLayout({
          sshRightTopItems: s.sshRightTopItems,
          sshRightBottomItems: s.sshRightBottomItems,
          dbRightTopItems: nextTop,
          dbRightBottomItems: nextBottom,
          sshRightLastTop: s.sshRightLastTop,
          sshRightLastBottom: s.sshRightLastBottom,
          dbRightLastTop: nextLastTop,
          dbRightLastBottom: nextLastBottom,
        });
        return {
          dbRightTopItems: nextTop,
          dbRightBottomItems: nextBottom,
          dbRightActiveTop: activeTop,
          dbRightActiveBottom: activeBottom,
          dbRightLastTop: nextLastTop,
          dbRightLastBottom: nextLastBottom,
          rightPanelOpen: activeTop !== null || activeBottom !== null,
        };
      }

      const sshId = id as SshRightPanelId;
      const wasInTop = s.sshRightTopItems.includes(sshId);
      const nextTop = s.sshRightTopItems.filter((x) => x !== sshId);
      const nextBottom = s.sshRightBottomItems.filter((x) => x !== sshId);
      const dest = targetZone === "top" ? nextTop : nextBottom;
      const clamped = Math.max(0, Math.min(targetIndex, dest.length));
      dest.splice(clamped, 0, sshId);

      let activeTop = s.sshRightActiveTop;
      let activeBottom = s.sshRightActiveBottom;
      if (wasInTop && targetZone === "bottom" && activeTop === sshId) {
        activeTop = null;
        activeBottom = sshId;
      } else if (!wasInTop && targetZone === "top" && activeBottom === sshId) {
        activeBottom = null;
        activeTop = sshId;
      }
      const nextLastTop = activeTop !== null || activeBottom !== null ? activeTop : s.sshRightLastTop;
      const nextLastBottom =
        activeTop !== null || activeBottom !== null ? activeBottom : s.sshRightLastBottom;
      saveRightRailLayout({
        sshRightTopItems: nextTop,
        sshRightBottomItems: nextBottom,
        dbRightTopItems: s.dbRightTopItems,
        dbRightBottomItems: s.dbRightBottomItems,
        sshRightLastTop: nextLastTop,
        sshRightLastBottom: nextLastBottom,
        dbRightLastTop: s.dbRightLastTop,
        dbRightLastBottom: s.dbRightLastBottom,
      });
      return {
        sshRightTopItems: nextTop,
        sshRightBottomItems: nextBottom,
        sshRightActiveTop: activeTop,
        sshRightActiveBottom: activeBottom,
        sshRightLastTop: nextLastTop,
        sshRightLastBottom: nextLastBottom,
        rightPanelTab: activeTop ?? s.rightPanelTab,
        rightBottomTab: activeBottom ?? s.rightBottomTab,
        rightBottomOpen: activeBottom !== null,
        rightPanelOpen: activeTop !== null || activeBottom !== null,
      };
    }),

  setRightPanelWidth: (width) =>
    set({ rightPanelWidth: Math.min(680, Math.max(240, Math.round(width))) }),

  setBottomPanel: (open, tab) =>
    set((s) => ({
      bottomPanelOpen: open,
      bottomPanelTab: tab ?? s.bottomPanelTab,
    })),

  setBottomPanelHeight: (height) =>
    set({ bottomPanelHeight: Math.min(540, Math.max(120, Math.round(height))) }),

  setSftpFollowTerminal: (follow) => set({ sftpFollowTerminal: follow }),

  setNewConnectionModalOpen: (open) => set({ newConnectionModalOpen: open }),

  openSessionModal: (session = null, defaultGroupId = null) =>
    set({
      sessionModalOpen: true,
      editingSession: session,
      defaultGroupIdForNewSession: defaultGroupId,
    }),

  closeSessionModal: () =>
    set({
      newConnectionModalOpen: false,
  sessionModalOpen: false,
      editingSession: null,
      defaultGroupIdForNewSession: null,
    }),

  openSnippetModal: (snippet = null) =>
    set({ snippetModalOpen: true, editingSnippet: snippet }),

  closeSnippetModal: () =>
    set({ snippetModalOpen: false, editingSnippet: null }),

  setSnippetParamModal: (snippet) => set({ snippetParamModal: snippet }),
  setSettingsModalOpen: (open) => set({ settingsModalOpen: open }),
  setKeyManagerModalOpen: (open) => set({ keyManagerModalOpen: open }),
  setBatchExecModalOpen: (open) => set({ batchExecModalOpen: open }),
  setAppLocked: (locked) => set({ appLocked: locked }),
  refreshAppLockStatus: async () => {
    try {
      const st = await api.getAppLockStatus();
      set({ appLockHasPassword: st.hasPassword });
    } catch {
      // ignore
    }
  },
  setUpdateModalOpen: (open) => set({ updateModalOpen: open }),
  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  setSshConfigImportOpen: (open) => set({ sshConfigImportOpen: open }),
  setRemoteEditor: (state) => set({ remoteEditor: state }),
  setChmodModal: (state) => set({ chmodModal: state }),
  openConfirmDialog: (dialog) => set({ confirmDialog: dialog }),
  closeConfirmDialog: () => set({ confirmDialog: null }),

  checkForUpdates: async (silent = false) => {
    if (!isTauriRuntime() || get().checkingUpdate) return;
    set({ checkingUpdate: true, updateError: null });
    try {
      const info = await api.checkForUpdate();
      set({ updateInfo: info, checkingUpdate: false, appVersion: info.currentVersion });
      if (info.hasUpdate && silent) {
        get().pushToast("info", translate("update.toastFound", { version: info.latestVersion }), {
          detail: translate("update.toastFoundDetail"),
          actionLabel: translate("update.toastAction"),
          durationMs: 7000,
          onClick: () => get().setUpdateModalOpen(true),
        });
      }
    } catch (err) {
      const msg = String(err);
      set({ checkingUpdate: false, updateError: msg });
      if (!silent) {
        get().pushToast("error", `${translate("update.checkFailed")}: ${msg}`);
      }
    }
  },

  downloadUpdate: async (launchAfter) => {
    const info = get().updateInfo;
    if (!info?.downloadUrl || !info.assetName) return;
    set({
      updateProgress: {
        downloadedBytes: 0,
        totalBytes: info.assetSize ?? 0,
        percent: 0,
        speedBytesPerSec: 0,
        status: "downloading",
      },
    });
    try {
      const savedPath = await api.downloadUpdate(info.downloadUrl, info.assetName, launchAfter);
      set({
        updateProgress: {
          downloadedBytes: info.assetSize ?? 0,
          totalBytes: info.assetSize ?? 0,
          percent: 100,
          speedBytesPerSec: 0,
          status: "completed",
          filePath: savedPath,
        },
      });
      get().pushToast(
        "success",
        launchAfter ? translate("update.toastLaunched") : translate("update.toastDownloaded"),
        {
          detail: savedPath,
          actionLabel: translate("common.openFolder"),
          durationMs: 6500,
          onClick: () => {
            void api.revealInFolder(savedPath);
          },
        }
      );
    } catch (err) {
      const msg = String(err);
      set((s) => ({
        updateProgress: {
          downloadedBytes: s.updateProgress?.downloadedBytes ?? 0,
          totalBytes: s.updateProgress?.totalBytes ?? 0,
          percent: s.updateProgress?.percent ?? 0,
          speedBytesPerSec: 0,
          status: "error",
          error: msg,
        },
      }));
      get().pushToast("error", translate("update.downloadFailed", { err: msg }));
    }
  },

  setUpdateProgress: (ev) => set({ updateProgress: ev }),

  requestAppExit: async () => {
    // Always flush open SQL drafts and workspace snapshot before evaluating exit blockers (#5)
    flushAllRegisteredSqlDrafts();
    saveWorkspaceSnapshot(get().tabs, get().workspaceHydrated);

    // Re-verify live backend tx status on all connected transactional DB tabs before exit (#5)
    const liveTabs = get().tabs;
    await Promise.all(
      liveTabs.map(async (t) => {
        if (
          !t.closing &&
          t.kind === "database" &&
          t.dbTab &&
          !t.dbTab.txActive &&
          t.dbTab.state === "connected" &&
          engineSupportsTransactions(t.dbTab.engine)
        ) {
          const active = await api.dbTxStatus(t.dbTab.runtimeId).catch(() => false);
          if (active) {
            get().setDbTabTxActive(t.id, true);
          }
        }
      })
    );

    const blockers = collectAppExitBlockers({
      tabs: get().tabs,
      getDbGuard: getDbTabDirtyGuard,
      remoteEditorState: probeRemoteEditorDirtyState(),
    });

    if (blockers.remoteEditorSaving) {
      get().pushToast("warning", "远程文件正在保存中，请等待保存完成后再退出应用。");
      return;
    }

    const performCleanExit = async () => {
      flushAllRegisteredSqlDrafts();
      saveWorkspaceSnapshot(get().tabs, get().workspaceHydrated);
      // Best-effort rollback of any active manual transactions before process exit
      await Promise.all(
        blockers.activeTxTabs.map((t) => api.dbTxRollback(t.runtimeId).catch(() => {}))
      );
      if (isTauriRuntime()) {
        await api.confirmAppExit().catch(() => {});
      }
    };

    if (!blockers.hasBlockers) {
      await performCleanExit();
      return;
    }

    get().openConfirmDialog({
      title: "退出前存在未保存的更改",
      message:
        "当前存在未保存的表格修改、未提交的手动事务或未保存的远程编辑器文件。继续退出将放弃这些未保存修改并回滚活动事务，取消可保持所有连接与编辑内容不变。",
      detail: blockers.summaryLines.join("\n"),
      cancelLabel: "取消并留在应用",
      confirmLabel: "放弃修改并退出",
      tone: "warning",
      onConfirm: async () => {
        await performCleanExit();
      },
    });
  },

  getActiveTab: () => {
    const { tabs, activeTabId } = get();
    return tabs.find((t) => t.id === activeTabId) ?? null;
  },

  getActivePane: () => {
    const tab = get().getActiveTab();
    if (!tab) return null;
    return tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0] ?? null;
  },
}));
