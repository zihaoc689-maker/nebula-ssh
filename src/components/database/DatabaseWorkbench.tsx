import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  Bookmark,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Database,
  Download,
  Eraser,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Filter,
  Folder,
  FolderOpen,
  FolderTree,
  GitBranch,
  KeyRound,
  Layers,
  List,
  Loader2,
  Network,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Route,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Square,
  Table2,
  Terminal,
  Trash2,
  Upload,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import {
  registerSqlDraftFlusher,
  unregisterSqlDraftFlusher,
} from "../../lib/appExitGuard";
import {
  isGridLoadCurrent,
  isGridSourceAligned,
  isSameGridObject,
  type LoadedGridSource,
} from "../../lib/dbGridState";
import {
  registerDbTabDirtyGuard,
  unregisterDbTabDirtyGuard,
  type DbTabDirtyGuard,
} from "../../lib/dbTabGuards";
import { engineSupportsTransactions, getDbEngineMeta, isSqlEngine } from "../../lib/dbEngines";
import { classifyDbTlsError, formatSslModeShort, getTlsRecoveryPolicy } from "../../lib/dbTls";
import {
  buildCsvText,
  buildJsonExportPayload,
  buildSqlInserts,
  buildXlsxBytes,
  findDuplicateSqlExportColumns,
  formatSqlLiteral,
  quoteSqlIdentifier,
  triggerBinaryDownload,
} from "../../lib/exportUtils";
import {
  buildForeignKeyMatchPairs,
  groupForeignKeysByColumn,
  type DbForeignKeyGroup,
} from "../../lib/fkNavigation";
import {
  buildGridCopyPayload,
  buildGridCopyText,
  buildGridPasteDrafts,
  computeDisplayedGridRows,
  computeVisibleColumnEntries,
  parseClipboardTsv,
  resolveInternalPasteMatrix,
  type GridInternalClipboardPayload,
  type VisibleColumnEntry,
} from "../../lib/gridClipboard";
import {
  createSingleFlightRunner,
  mergeEditingCellIntoEditedCells,
} from "../../lib/gridCommitCoordinator";
import {
  buildGridSavePlan,
  canLocateGridRow,
  decodeGridDraftValue,
  encodeGridLiteral,
  GRID_NULL_SENTINEL,
} from "../../lib/gridMutation";
import { qualifyTableName } from "../../lib/importUtils";
import {
  applyQueryBatchResults,
  applyQueryFailure,
  applyQuerySingleResult,
  applyQueryStart,
  classifyConsoleSqlPreviewImpact,
  filterExportColumnsAndRows,
  hydrateEmptyPreviewColumns,
  resolveActiveQueryView,
  resolveQueryResultActionContext,
  resolveSqlExportTarget,
} from "../../lib/queryResultState";
import { buildDbTargetSignature } from "../../lib/reconnectSync";
import {
  buildRedisKeyTree,
  buildRedisPrefixScanPattern,
  validateNewRedisKeyPayload,
  type RedisTreeNode,
} from "../../lib/redisGuards";
import { detectDangerousDbQuery, getEnvMeta } from "../../lib/safety";
import { formatSql, validateExplainSql } from "../../lib/sqlFormatter";
import { extractSqlParams, splitSqlStatements, substituteSqlParams } from "../../lib/sqlParams";
import {
  buildSqlDraftScopeKey,
  closeSqlTabEntry,
  createNextSqlDraftTab,
  loadSqlDrafts,
  restoreSqlDraftTabs,
  saveSqlDrafts,
} from "../../lib/sqlTabsStorage";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import { DbFilterSortBar } from "./DbFilterSortBar";
import { SqlCodeEditor } from "./SqlCodeEditor";
import type {
  DatabaseTabModel,
  DbColumnInfo,
  DbEngine,
  DbForeignKeyInfo,
  DbIndexInfo,
  DbKeyMatchPair,
  DbNamespace,
  DbObjectItem,
  DbQueryResult,
  DbRoutineItem,
  RedisKeyDetail,
  SavedSqlQuery,
} from "../../types";

const DbImportModal = lazy(() =>
  import("./DbImportModal").then((m) => ({ default: m.DbImportModal }))
);

// Shared across open DB tabs so copying a Grid range in one tab and pasting in another
// preserves exact SQL NULL / "" / "  " / literal "NULL" semantics (#8).
let lastInternalGridClipboard: GridInternalClipboardPayload | null = null;
const DbCreateTableModal = lazy(() =>
  import("./DbCreateTableModal").then((m) => ({ default: m.DbCreateTableModal }))
);
const DbErDiagramModal = lazy(() =>
  import("./DbErDiagramModal").then((m) => ({ default: m.DbErDiagramModal }))
);
const DbDumpModal = lazy(() =>
  import("./DbDumpModal").then((m) => ({ default: m.DbDumpModal }))
);
const DbQuickChartPanel = lazy(() =>
  import("./DbQuickChartPanel").then((m) => ({ default: m.DbQuickChartPanel }))
);
const DbRowInspectorDrawer = lazy(() =>
  import("./DbRowInspectorDrawer").then((m) => ({ default: m.DbRowInspectorDrawer }))
);
const DbRedisStructuredEditor = lazy(() =>
  import("./DbRedisStructuredEditor").then((m) => ({ default: m.DbRedisStructuredEditor }))
);
const DbMongoToolkit = lazy(() =>
  import("./DbMongoEsExtras").then((m) => ({ default: m.DbMongoToolkit }))
);
const DbEsInspectorBar = lazy(() =>
  import("./DbMongoEsExtras").then((m) => ({ default: m.DbEsInspectorBar }))
);
const DbFindInDatabaseModal = lazy(() =>
  import("./DbFindInDatabaseModal").then((m) => ({ default: m.DbFindInDatabaseModal }))
);

interface QueryResultEntry {
  title: string;
  sql: string;
  result?: DbQueryResult;
  error?: string;
}

interface FkNavSnapshot {
  namespace: string;
  obj: DbObjectItem;
  page: number;
  pageSize: number;
  serverWhere: string;
  serverOrderBy: string;
  serverOrderDir: "ASC" | "DESC";
  gridFilter: string;
  sortCol: number | null;
  sortDir: "asc" | "desc";
  cellSelection: CellSelection | null;
  inspectorRowOrigIdx: number | null;
  fkMatchedRowOrigIdx: number | null;
  scrollTop: number;
  colWidths: Record<string, number>;
  frozenCols: string[];
  hiddenCols: string[];
}

const HIDE_SYSTEM_NS_STORAGE_KEY = "nebula_db_hide_system_ns_v1";

function isSystemNamespace(engine: DbEngine, name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (engine === "mysql" || engine === "mariadb") {
    return (
      lower === "information_schema" ||
      lower === "mysql" ||
      lower === "performance_schema" ||
      lower === "sys"
    );
  }
  if (engine === "postgres") {
    return lower === "information_schema" || lower.startsWith("pg_");
  }
  if (engine === "clickhouse") {
    return lower === "system" || lower === "information_schema";
  }
  if (engine === "mongodb") {
    return lower === "admin" || lower === "local" || lower === "config";
  }
  return false;
}

const SAVED_SQL_STORAGE_KEY = "nebula_db_saved_queries_v1";

function loadSavedSqlQueries(): SavedSqlQuery[] {
  try {
    const raw = localStorage.getItem(SAVED_SQL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedSqlQuery[]) : [];
  } catch {
    return [];
  }
}

function saveSavedSqlQueries(list: SavedSqlQuery[]): void {
  try {
    localStorage.setItem(SAVED_SQL_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage error
  }
}

function formatCell(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function formatCopyCell(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

interface ExportDropdownProps {
  label: string;
  showSql: boolean;
  compact?: boolean;
  onSelect: (fmt: "csv" | "json" | "sql" | "xlsx") => void;
}

const ExportDropdown: React.FC<ExportDropdownProps> = ({
  label,
  showSql,
  compact = false,
  onSelect,
}) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const items: {
    fmt: "csv" | "json" | "sql" | "xlsx";
    label: string;
    ext: string;
    icon: React.ReactNode;
  }[] = [
    { fmt: "csv", label: "CSV", ext: ".csv", icon: <FileText className="h-3.5 w-3.5 text-accent" /> },
    {
      fmt: "json",
      label: "JSON",
      ext: ".json",
      icon: <FileJson className="h-3.5 w-3.5 text-warning" />,
    },
    ...(showSql
      ? [
          {
            fmt: "sql" as const,
            label: "SQL INSERT",
            ext: ".sql",
            icon: <FileCode2 className="h-3.5 w-3.5 text-accent" />,
          },
        ]
      : []),
    {
      fmt: "xlsx",
      label: "Excel",
      ext: ".xlsx",
      icon: <FileSpreadsheet className="h-3.5 w-3.5 text-success" />,
    },
  ];

  return (
    <div ref={wrapRef} className="relative inline-block">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1 rounded-sm border border-border bg-app text-text-secondary hover:bg-hover hover:text-text-primary ${
          compact ? "px-2 py-0.5 text-[10.5px]" : "px-2 py-0.5 text-[11px]"
        } ${open ? "border-accent/60 bg-hover text-text-primary" : ""}`}
      >
        <Download className="h-3 w-3" />
        <span>{label}</span>
        <ChevronDown className={`h-3 w-3 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <div className="absolute right-0 top-full z-40 mt-1 min-w-[148px] rounded-md border border-border bg-panel p-1 shadow-xl">
          {items.map((item) => (
            <button
              key={item.fmt}
              type="button"
              onClick={() => {
                setOpen(false);
                onSelect(item.fmt);
              }}
              className="flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-[11.5px] text-text-primary hover:bg-hover"
            >
              <span className="inline-flex items-center gap-2">
                {item.icon}
                <span>{item.label}</span>
              </span>
              <span className="font-mono text-[10px] text-text-muted">{item.ext}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

interface CellSelection {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

interface NormalizedSelection {
  minR: number;
  maxR: number;
  minC: number;
  maxC: number;
  rows: number;
  cols: number;
  count: number;
}

function normalizeSelection(sel: CellSelection | null): NormalizedSelection | null {
  if (!sel) return null;
  const minR = Math.min(sel.startRow, sel.endRow);
  const maxR = Math.max(sel.startRow, sel.endRow);
  const minC = Math.min(sel.startCol, sel.endCol);
  const maxC = Math.max(sel.startCol, sel.endCol);
  const rows = maxR - minR + 1;
  const cols = maxC - minC + 1;
  return { minR, maxR, minC, maxC, rows, cols, count: rows * cols };
}

interface DatabaseWorkbenchProps {
  tabId: string;
  dbTab: DatabaseTabModel;
}

export const DatabaseWorkbench: React.FC<DatabaseWorkbenchProps> = ({ tabId, dbTab }) => {
  const { t } = useI18n();
  const reconnectDbTab = useAppStore((s) => s.reconnectDbTab);
  const setDbTabTxActive = useAppStore((s) => s.setDbTabTxActive);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);
  const openDbModal = useAppStore((s) => s.openDbModal);
  const pushToast = useAppStore((s) => s.pushToast);
  const dbZoom = useAppStore((s) => s.settings.dbZoom);
  const setDbZoomLive = useAppStore((s) => s.setDbZoomLive);
  const setDbWorkspaceCtx = useAppStore((s) => s.setDbWorkspaceCtx);
  const addDbQueryHistory = useAppStore((s) => s.addDbQueryHistory);
  const pendingDbQuery = useAppStore((s) => s.pendingDbQuery);
  const clearPendingDbQuery = useAppStore((s) => s.clearPendingDbQuery);

  const meta = getDbEngineMeta(dbTab.engine);
  const isSql = isSqlEngine(dbTab.engine);
  const supportsTx = engineSupportsTransactions(dbTab.engine);
  const isRedis = dbTab.engine === "redis";
  const isMongo = dbTab.engine === "mongodb";
  const isEs = dbTab.engine === "elasticsearch";
  const activeSqlQueryIdRef = useRef<string | null>(null);

  // Root ref & Ctrl+Wheel zoom toast state (zoom value lives globally in AppSettings)
  const rootRef = useRef<HTMLDivElement>(null);
  const zoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [zoomToastVisible, setZoomToastVisible] = useState(false);

  // Explorer state
  const [namespaces, setNamespaces] = useState<DbNamespace[]>(dbTab.namespaces);
  useEffect(() => {
    setNamespaces(dbTab.namespaces);
  }, [dbTab.namespaces]);
  const [hideSystemNs, setHideSystemNs] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(HIDE_SYSTEM_NS_STORAGE_KEY);
      if (saved === "false") return false;
    } catch {
      // ignore
    }
    return true;
  });
  const hasSystemNamespaces = useMemo(
    () => namespaces.some((n) => isSystemNamespace(dbTab.engine, n.name)),
    [namespaces, dbTab.engine]
  );
  const visibleNamespaces = useMemo(() => {
    if (!hideSystemNs) return namespaces;
    const filtered = namespaces.filter((n) => !isSystemNamespace(dbTab.engine, n.name));
    return filtered.length > 0 ? filtered : namespaces;
  }, [namespaces, hideSystemNs, dbTab.engine]);
  const [selectedNs, setSelectedNs] = useState<string>(() => {
    if (dbTab.database) return dbTab.database;
    if (isRedis) return dbTab.namespaces[0]?.name || "db0";
    const initialNonSys = dbTab.namespaces.find((n) => !isSystemNamespace(dbTab.engine, n.name));
    return initialNonSys?.name || dbTab.namespaces[0]?.name || "";
  });
  const selectedNsRef = useRef(selectedNs);
  selectedNsRef.current = selectedNs;
  const [fkBackStack, setFkBackStack] = useState<FkNavSnapshot[]>([]);
  const [fkMatchedRowOrigIdx, setFkMatchedRowOrigIdx] = useState<number | null>(null);
  const navReqIdRef = useRef(0);
  const objectsLoadReqIdRef = useRef(0);
  const activeRuntimeIdRef = useRef(dbTab.runtimeId);
  activeRuntimeIdRef.current = dbTab.runtimeId;
  const skipNsResetRef = useRef(false);
  const [objects, setObjects] = useState<DbObjectItem[]>([]);
  const [routines, setRoutines] = useState<DbRoutineItem[]>([]);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [redisViewMode, setRedisViewMode] = useState<"tree" | "flat">("tree");
  const [expandedRedisNodes, setExpandedRedisNodes] = useState<Record<string, boolean>>({});
  const [objectFilter, setObjectFilter] = useState("");
  const [redisPattern, setRedisPattern] = useState("*");
  const [loadingObjects, setLoadingObjects] = useState(false);
  const [selectedObj, setSelectedObj] = useState<DbObjectItem | null>(null);
  const selectedObjRef = useRef<DbObjectItem | null>(null);
  selectedObjRef.current = selectedObj;
  const [loadedSource, setLoadedSource] = useState<LoadedGridSource | null>(null);
  const loadedSourceRef = useRef<LoadedGridSource | null>(null);
  loadedSourceRef.current = loadedSource;
  const [dataLoadError, setDataLoadError] = useState<string | null>(null);
  const [loadedRedisSource, setLoadedRedisSource] = useState<{
    runtimeId: string;
    namespace: string;
    key: string;
  } | null>(null);
  const loadedRedisSourceRef = useRef<{
    runtimeId: string;
    namespace: string;
    key: string;
  } | null>(null);
  loadedRedisSourceRef.current = loadedRedisSource;
  const [redisLoadError, setRedisLoadError] = useState<string | null>(null);

  // Main view mode
  const [activeView, setActiveView] = useState<"data" | "structure" | "query">("data");
  const [resultFormat, setResultFormat] = useState<"table" | "json" | "chart">("table");

  // Data preview + pagination + columns + server-side filter/sort + metadata + row inspector
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(100);
  const [pageJumpInput, setPageJumpInput] = useState("");
  const [serverWhere, setServerWhere] = useState("");
  const [serverOrderBy, setServerOrderBy] = useState("");
  const [serverOrderDir, setServerOrderDir] = useState<"ASC" | "DESC">("ASC");
  const [tableIndexes, setTableIndexes] = useState<DbIndexInfo[]>([]);
  const [tableForeignKeys, setTableForeignKeys] = useState<DbForeignKeyInfo[]>([]);
  const [inspectorRowOrigIdx, setInspectorRowOrigIdx] = useState<number | null>(null);
  const gridContainerRef = useRef<HTMLDivElement>(null);
  const [gridScrollTop, setGridScrollTop] = useState(0);
  const [gridViewportHeight, setGridViewportHeight] = useState(520);
  const [previewResult, setPreviewResult] = useState<DbQueryResult | null>(null);
  const [columnsSchema, setColumnsSchema] = useState<DbColumnInfo[]>([]);
  const [loadingData, setLoadingData] = useState(false);
  const [mongoFilter, setMongoFilter] = useState("{}");
  const [mongoSort, setMongoSort] = useState("");
  const [mongoProjection, setMongoProjection] = useState("");
  const [mongoToolkitOpen, setMongoToolkitOpen] = useState(false);
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [gridFilter, setGridFilter] = useState("");

  // Advanced DB Modals & Dialogs (Create Table, ER Diagram, SQL Dump, Find in DB, Save As, Create DB, Param Prompt)
  const [createTableOpen, setCreateTableOpen] = useState(false);
  const [erModalOpen, setErModalOpen] = useState(false);
  const [dumpModalOpen, setDumpModalOpen] = useState(false);
  const [findInDbOpen, setFindInDbOpen] = useState(false);
  const [saveAsModal, setSaveAsModal] = useState<{
    mode: "view" | "table";
    name: string;
    sql: string;
    sourceNamespace: string;
    targetNamespace: string;
  } | null>(null);
  const [sqlExportModal, setSqlExportModal] = useState<{
    res: DbQueryResult;
    targetTable: string;
    targetNamespace: string;
    sourceNamespace: string;
    selectedCols: boolean[];
    targetColNames: string[];
    executedSql?: string | null;
  } | null>(null);
  const [previewStaleReason, setPreviewStaleReason] = useState<string | null>(null);
  const previewStaleReasonRef = useRef<string | null>(null);
  const updatePreviewStaleReason = useCallback((reason: string | null) => {
    previewStaleReasonRef.current = reason;
    setPreviewStaleReason(reason);
  }, []);
  const [createDbOpen, setCreateDbOpen] = useState(false);
  const [newDbName, setNewDbName] = useState("");
  const [sqlParamPrompt, setSqlParamPrompt] = useState<{
    sql: string;
    params: string[];
    values: Record<string, string>;
  } | null>(null);

  // Data Grid Pro: Column widths, frozen columns, hidden columns (controlled via header right-click menu)
  const [colWidths, setColWidths] = useState<Record<string, number>>({});
  const [frozenCols, setFrozenCols] = useState<string[]>([]);
  const [hiddenCols, setHiddenCols] = useState<string[]>([]);
  const [queryFrozenCols, setQueryFrozenCols] = useState<string[]>([]);
  const [queryHiddenCols, setQueryHiddenCols] = useState<string[]>([]);
  const [headerContextMenu, setHeaderContextMenu] = useState<{
    x: number;
    y: number;
    isDataTab: boolean;
    colName: string | null;
    origColIdx: number | null;
    visIdx: number | null;
    allColumns: string[];
    visibleColNames: string[];
  } | null>(null);

  // Manual Transaction Mode (SQL)
  const [txMode, setTxMode] = useState<"auto" | "manual">("auto");
  const [txActive, setTxActive] = useState(false);
  const [txBusy, setTxBusy] = useState(false);
  const txBusyRef = useRef(false);
  txBusyRef.current = txBusy;

  // Enhanced Structure Editor (Modify Column + Add Index)
  const [modifyingCol, setModifyingCol] = useState<{
    name: string;
    dataType: string;
    nullable: boolean;
    defaultValue: string;
  } | null>(null);
  const [addingIdx, setAddingIdx] = useState(false);
  const [newIdxName, setNewIdxName] = useState("");
  const [newIdxCols, setNewIdxCols] = useState("");
  const [newIdxUnique, setNewIdxUnique] = useState(false);

  // Inline SQL table row editing state
  const [editingCell, setEditingCell] = useState<{
    rowOrigIdx: number;
    colIdx: number;
    value: string;
    isNull: boolean;
  } | null>(null);
  const [editedCells, setEditedCells] = useState<Record<string, string>>({});
  const [deletedRowIdxs, setDeletedRowIdxs] = useState<number[]>([]);
  const [insertedRows, setInsertedRows] = useState<Record<string, string>[]>([]);
  const [pasteFirstRowAsHeader, setPasteFirstRowAsHeader] = useState(false);
  const [pasteEmptyAsNull, setPasteEmptyAsNull] = useState(false);
  const [committingEdits, setCommittingEdits] = useState(false);
  const [sqlPreviewOpen, setSqlPreviewOpen] = useState(false);

  // Drag-box cell selection & context menu
  const [cellSelection, setCellSelection] = useState<CellSelection | null>(null);
  const isDraggingCellsRef = useRef(false);
  const displayedOrigIdxsRef = useRef<number[]>([]);
  const [gridContextMenu, setGridContextMenu] = useState<{ x: number; y: number } | null>(null);

  // Redis key inspector / creator
  const [redisDetail, setRedisDetail] = useState<RedisKeyDetail | null>(null);
  const [redisKeyInput, setRedisKeyInput] = useState("");
  const [redisTypeInput, setRedisTypeInput] = useState("string");
  const [redisTtlInput, setRedisTtlInput] = useState("-1");
  const [redisValueInput, setRedisValueInput] = useState("");
  const [creatingRedisKey, setCreatingRedisKey] = useState(false);

  // Mongo insert drawer, Data Import modal, Table context menu, Visual Structure ALTER, Saved SQL
  const [mongoInsertOpen, setMongoInsertOpen] = useState(false);
  const [mongoInsertText, setMongoInsertText] = useState('{\n  "name": "example"\n}');
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [objCtxMenu, setObjCtxMenu] = useState<{ x: number; y: number; obj: DbObjectItem } | null>(
    null
  );
  const [renamingTableObj, setRenamingTableObj] = useState<DbObjectItem | null>(null);
  const [renameTableInput, setRenameTableInput] = useState("");
  const [addingCol, setAddingCol] = useState(false);
  const [newColName, setNewColName] = useState("");
  const [newColType, setNewColType] = useState(dbTab.engine === "sqlite" ? "TEXT" : "VARCHAR(255)");
  const [newColNullable, setNewColNullable] = useState(true);
  const [newColDefault, setNewColDefault] = useState("");
  const [alteringSchema, setAlteringSchema] = useState(false);
  const [savedQueries, setSavedQueries] = useState<SavedSqlQuery[]>(() => loadSavedSqlQueries());
  const [savedMenuOpen, setSavedMenuOpen] = useState(false);
  const [savingQueryName, setSavingQueryName] = useState<string | null>(null);

  // Multi-tab Query console state (persisted per connection workspace slot in localStorage)
  const draftScopeKey = useMemo(
    () =>
      buildSqlDraftScopeKey({
        dbId: dbTab.dbId,
        engine: dbTab.engine,
        host: dbTab.host,
        port: dbTab.port,
        username: dbTab.username,
        database: dbTab.database,
        filePath: dbTab.filePath,
        draftSlot: dbTab.draftSlot,
      }),
    [
      dbTab.dbId,
      dbTab.engine,
      dbTab.host,
      dbTab.port,
      dbTab.username,
      dbTab.database,
      dbTab.filePath,
      dbTab.draftSlot,
    ]
  );
  const initialDraftRestore = useMemo(() => {
    const saved = loadSqlDrafts(draftScopeKey);
    return restoreSqlDraftTabs(saved, meta.sampleQuery);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const queryTabCounterRef = useRef(initialDraftRestore.nextCounter);
  const [queryTabs, setQueryTabs] = useState<
    {
      id: string;
      title: string;
      sql: string;
      result: DbQueryResult | null;
      error: string | null;
      results: QueryResultEntry[];
      activeResultIdx: number;
      executedSql?: string | null;
      executedNamespace?: string | null;
      executedRuntimeId?: string | null;
    }[]
  >(() =>
    initialDraftRestore.drafts.map((d) => ({
      ...d,
      result: null,
      error: null,
      results: [],
      activeResultIdx: 0,
      executedSql: null,
      executedNamespace: null,
      executedRuntimeId: null,
    }))
  );
  const [activeQueryTabId, setActiveQueryTabId] = useState(
    () => initialDraftRestore.drafts[0]?.id ?? "q-1"
  );
  const latestQueryTabsRef = useRef(queryTabs);
  latestQueryTabsRef.current = queryTabs;
  const latestDraftScopeRef = useRef(draftScopeKey);
  const draftDirtyRef = useRef(false);
  const isFirstDraftEffectRef = useRef(true);

  // Flush pending SQL drafts immediately on scope change, page unload, or unmount
  const flushSqlDraftsNow = useCallback(() => {
    if (!draftDirtyRef.current) return;
    draftDirtyRef.current = false;
    saveSqlDrafts(
      latestDraftScopeRef.current,
      latestQueryTabsRef.current.map(({ id, title, sql }) => ({ id, title, sql }))
    );
  }, []);

  useEffect(() => {
    if (latestDraftScopeRef.current !== draftScopeKey) {
      flushSqlDraftsNow();
      latestDraftScopeRef.current = draftScopeKey;
    }
  }, [draftScopeKey, flushSqlDraftsNow]);

  // Persist SQL multi-tab drafts automatically (debounced + guaranteed flush on unmount/unload)
  useEffect(() => {
    if (isFirstDraftEffectRef.current) {
      isFirstDraftEffectRef.current = false;
      return;
    }
    draftDirtyRef.current = true;
    const timer = setTimeout(() => {
      flushSqlDraftsNow();
    }, 400);
    return () => clearTimeout(timer);
  }, [draftScopeKey, queryTabs, flushSqlDraftsNow]);

  useEffect(() => {
    registerSqlDraftFlusher(flushSqlDraftsNow);
    const onBeforeUnload = () => flushSqlDraftsNow();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      unregisterSqlDraftFlusher(flushSqlDraftsNow);
      window.removeEventListener("beforeunload", onBeforeUnload);
      flushSqlDraftsNow();
    };
  }, [flushSqlDraftsNow]);

  // Close object context menu / saved queries menu on outside click
  useEffect(() => {
    if (!objCtxMenu && !savedMenuOpen) return;
    const onDown = () => {
      setObjCtxMenu(null);
      setSavedMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setObjCtxMenu(null);
        setSavedMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [objCtxMenu, savedMenuOpen]);
  const [selectedSqlText, setSelectedSqlText] = useState("");
  const activeQueryTab = useMemo(
    () => queryTabs.find((q) => q.id === activeQueryTabId) ?? queryTabs[0]!,
    [queryTabs, activeQueryTabId]
  );
  const queryText = activeQueryTab.sql;
  const {
    queryResult,
    queryError,
    executedSql: activeExecutedSql,
    executedNamespace: activeExecutedNamespace,
    executedRuntimeId: activeExecutedRuntimeId,
    isStale: isQueryResultStale,
    staleReason: queryStaleReason,
  } = useMemo(
    () =>
      resolveActiveQueryView(
        activeQueryTab,
        activeQueryTab.sql,
        selectedNs,
        dbTab.runtimeId
      ),
    [activeQueryTab, selectedNs, dbTab.runtimeId]
  );

  const setQueryText = useCallback(
    (nextSql: string) => {
      setQueryTabs((prev) =>
        prev.map((q) => (q.id === activeQueryTab.id ? { ...q, sql: nextSql } : q))
      );
    },
    [activeQueryTab.id]
  );
  const resetQueryExecutionForTab = useCallback((targetId: string) => {
    setQueryTabs((prev) => prev.map((q) => (q.id === targetId ? applyQueryStart(q) : q)));
  }, []);
  const setQueryResultForTab = useCallback(
    (
      targetId: string,
      nextRes: DbQueryResult | null,
      meta?: {
        executedSql?: string | null;
        executedNamespace?: string | null;
        executedRuntimeId?: string | null;
      }
    ) => {
      setQueryTabs((prev) =>
        prev.map((q) => (q.id === targetId ? applyQuerySingleResult(q, nextRes, meta) : q))
      );
    },
    []
  );
  const setQueryErrorForTab = useCallback((targetId: string, nextErr: string | null) => {
    setQueryTabs((prev) =>
      prev.map((q) => (q.id === targetId ? applyQueryFailure(q, nextErr) : q))
    );
  }, []);
  const setQueryResultsBatchForTab = useCallback(
    (
      targetId: string,
      entries: QueryResultEntry[],
      meta?: { executedNamespace?: string | null; executedRuntimeId?: string | null }
    ) => {
      setQueryTabs((prev) =>
        prev.map((q) => (q.id === targetId ? applyQueryBatchResults(q, entries, meta) : q))
      );
    },
    []
  );
  const setQueryError = useCallback(
    (nextErr: string | null) => setQueryErrorForTab(activeQueryTab.id, nextErr),
    [activeQueryTab.id, setQueryErrorForTab]
  );
  const setActiveResultIdx = useCallback(
    (idx: number) => {
      setQueryTabs((prev) =>
        prev.map((q) => (q.id === activeQueryTab.id ? { ...q, activeResultIdx: idx } : q))
      );
    },
    [activeQueryTab.id]
  );

  const addQueryTab = () => {
    let createdId = "";
    setQueryTabs((prev) => {
      const { draft, nextCounter } = createNextSqlDraftTab(prev, queryTabCounterRef.current);
      queryTabCounterRef.current = nextCounter;
      createdId = draft.id;
      return [
        ...prev,
        {
          id: draft.id,
          title: draft.title,
          sql: draft.sql,
          result: null,
          error: null,
          results: [],
          activeResultIdx: 0,
        },
      ];
    });
    if (createdId) {
      setActiveQueryTabId(createdId);
    }
    setSelectedSqlText("");
  };

  const closeQueryTab = (id: string) => {
    const { tabs: nextTabs, activeId: nextActive } = closeSqlTabEntry(
      queryTabs,
      activeQueryTabId,
      id,
      () => {
        const { draft, nextCounter } = createNextSqlDraftTab([], queryTabCounterRef.current);
        queryTabCounterRef.current = nextCounter;
        return {
          id: draft.id,
          title: draft.title,
          sql: meta.sampleQuery,
          result: null,
          error: null,
          results: [],
          activeResultIdx: 0,
        };
      }
    );
    setQueryTabs(nextTabs);
    setActiveQueryTabId(nextActive);
    setSelectedSqlText("");
  };

  const [esMethod, setEsMethod] = useState("GET");
  const [esPath, setEsPath] = useState("/_cluster/health?pretty");
  const [esBody, setEsBody] = useState("");
  const [runningQuery, setRunningQuery] = useState(false);
  const runningQueryRef = useRef(false);
  runningQueryRef.current = runningQuery;
  const queryExecReqIdRef = useRef(0);
  const [recentQueries, setRecentQueries] = useState<string[]>([]);

  const envMeta = getEnvMeta(dbTab.environment);
  const pkColumns = useMemo(
    () =>
      columnsSchema.filter((c) => {
        const k = c.keyKind?.toUpperCase() ?? "";
        return k === "PRI" || k === "PK" || k === "PRIMARY";
      }),
    [columnsSchema]
  );
  const candidateIdentityKeySets = useMemo(() => {
    const sets: string[][] = [];
    const seen = new Set<string>();
    const addSet = (cols: string[]) => {
      if (cols.length === 0) return;
      const key = cols.map((c) => c.toLowerCase()).join("\0");
      if (!seen.has(key)) {
        seen.add(key);
        sets.push(cols);
      }
    };
    if (pkColumns.length > 0) addSet(pkColumns.map((c) => c.name));
    for (const idx of tableIndexes) {
      if (idx.unique && idx.columns.length > 0) addSet(idx.columns);
    }
    for (const c of columnsSchema) {
      const k = c.keyKind?.toUpperCase() ?? "";
      if (k === "UNI" || k === "UNIQUE") addSet([c.name]);
    }
    return sets;
  }, [pkColumns, tableIndexes, columnsSchema]);
  const hasReliableRowIdentity = candidateIdentityKeySets.length > 0;
  const gridSourceAligned = useMemo(
    () => isGridSourceAligned(loadedSource, dbTab.runtimeId, selectedObj),
    [loadedSource, dbTab.runtimeId, selectedObj]
  );
  const committingEditsRef = useRef(false);
  const commitRunnerRef = useRef(createSingleFlightRunner<boolean>());
  const inFlightSkipReloadRef = useRef(false);
  // Decouple "editable table snapshot loaded" (used to guard unsaved drafts even while txBusy/loading)
  // from "can mutate/commit right now" (blocked while txBusy, loadingData, committingEdits, or stale) (#6).
  const hasLoadedEditableTable =
    isSql &&
    Boolean(selectedObj) &&
    selectedObj?.kind !== "view" &&
    gridSourceAligned &&
    !dataLoadError;
  const hasEditableTableLoaded = hasLoadedEditableTable && !loadingData && !txBusy;
  const canEditSqlTable = hasEditableTableLoaded && activeView === "data" && !committingEdits;
  const canMutateExistingRows = canEditSqlTable && hasReliableRowIdentity;

  const resetPendingEdits = useCallback(() => {
    setEditingCell(null);
    setEditedCells({});
    setDeletedRowIdxs([]);
    setInsertedRows([]);
    setSqlPreviewOpen(false);
  }, []);

  const zoomPercent = Math.round(dbZoom * 100);
  const gridFontPx = Math.round(13 * dbZoom * 10) / 10;
  const editorFontPx = Math.round(13.5 * dbZoom * 10) / 10;
  const explorerItemFontPx = Math.round(13 * dbZoom * 10) / 10;
  const cellPadY = Math.max(3, Math.round(5 * dbZoom));
  const cellPadX = Math.max(8, Math.round(12 * dbZoom));

  // Resizable Left Object Explorer width (persisted in localStorage)
  const [explorerWidth, setExplorerWidth] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem("nebula_db_explorer_width"));
      if (Number.isFinite(raw) && raw >= 170 && raw <= 520) return raw;
    } catch {
      // ignore storage read error
    }
    return 248;
  });
  const [draggingExplorer, setDraggingExplorer] = useState(false);

  const handleExplorerResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    setDraggingExplorer(true);
    const startX = e.clientX;
    const startW = explorerWidth;
    let latestW = startW;
    document.body.style.cursor = "col-resize";

    const onMouseMove = (moveEv: MouseEvent) => {
      latestW = Math.min(520, Math.max(170, startW + (moveEv.clientX - startX)));
      setExplorerWidth(latestW);
    };

    const onMouseUp = () => {
      setDraggingExplorer(false);
      document.body.style.cursor = "";
      try {
        localStorage.setItem("nebula_db_explorer_width", String(latestW));
      } catch {
        // ignore storage write error
      }
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const flashZoomBadge = useCallback(() => {
    setZoomToastVisible(true);
    if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = setTimeout(() => {
      setZoomToastVisible(false);
    }, 1500);
  }, []);

  // Ctrl/Cmd + Mouse Wheel zoom & Ctrl+0 reset (persisted globally across all DB tabs/tables)
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      e.stopPropagation();
      const delta = e.deltaY < 0 ? 0.1 : -0.1;
      const prev = useAppStore.getState().settings.dbZoom;
      const next = Math.min(1.8, Math.max(0.7, Math.round((prev + delta) * 10) / 10));
      setDbZoomLive(next);
      flashZoomBadge();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "0") {
        e.preventDefault();
        setDbZoomLive(1.0);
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
  }, [flashZoomBadge, setDbZoomLive]);

  // End marquee cell drag cleanly on global mouseup, and dismiss grid context menu on click
  useEffect(() => {
    const onMouseUp = () => {
      isDraggingCellsRef.current = false;
    };
    const onWindowClick = () => {
      setGridContextMenu(null);
      setHeaderContextMenu(null);
    };
    window.addEventListener("mouseup", onMouseUp);
    window.addEventListener("click", onWindowClick);
    return () => {
      window.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("click", onWindowClick);
    };
  }, []);

  // Keep Row Inspector Drawer synchronized in real time with the currently selected row
  useEffect(() => {
    if (inspectorRowOrigIdx === null) return;
    if (!previewResult || previewResult.rows.length === 0) {
      setInspectorRowOrigIdx(null);
      return;
    }
    if (!cellSelection) return;
    const origList = displayedOrigIdxsRef.current;
    if (origList.length === 0) return;
    const focusedDisplayRow = Math.max(0, Math.min(cellSelection.endRow, origList.length - 1));
    const nextOrigIdx = origList[focusedDisplayRow];
    if (nextOrigIdx !== undefined && nextOrigIdx !== inspectorRowOrigIdx) {
      setInspectorRowOrigIdx(nextOrigIdx);
    }
  }, [inspectorRowOrigIdx, cellSelection, previewResult, gridFilter, sortCol, sortDir]);

  const refreshNamespaces = useCallback(async () => {
    if (dbTab.state !== "connected") return;
    try {
      const list = await api.dbListNamespaces(dbTab.runtimeId);
      setNamespaces(list);
      return list;
    } catch {
      return namespaces;
    }
  }, [dbTab.state, dbTab.runtimeId, namespaces]);

  // Sync default namespace once connected (respecting hideSystemNs filter)
  useEffect(() => {
    if (skipNsResetRef.current) {
      skipNsResetRef.current = false;
      return;
    }
    if (dbTab.state === "connected" && visibleNamespaces.length > 0) {
      const hasCurrent = visibleNamespaces.some((n) => n.name === selectedNs);
      if (!selectedNs || !hasCurrent) {
        const preferred =
          visibleNamespaces.find((n) => n.name === dbTab.database)?.name ??
          visibleNamespaces.find((n) => n.name === "public")?.name ??
          visibleNamespaces[0]!.name;
        navReqIdRef.current += 1;
        loadedSourceRef.current = null;
        setLoadedSource(null);
        setSelectedNs(preferred);
        setSelectedObj(null);
        setPreviewResult(null);
        setFkBackStack([]);
        setFkMatchedRowOrigIdx(null);
      }
    }
  }, [dbTab.state, visibleNamespaces, dbTab.database, selectedNs]);

  // Keep local manual transaction indicator synchronized with store per connection instance
  useEffect(() => {
    setTxActive(Boolean(dbTab.txActive));
  }, [dbTab.runtimeId, dbTab.txActive]);

  const lastDbTargetSigRef = useRef(buildDbTargetSignature(dbTab));

  // Invalidate any in-flight grid/object/query loads whenever the underlying connection runtimeId or target changes (#3)
  useEffect(() => {
    const nextSig = buildDbTargetSignature(dbTab);
    const targetChanged = lastDbTargetSigRef.current !== nextSig;
    lastDbTargetSigRef.current = nextSig;

    navReqIdRef.current += 1;
    objectsLoadReqIdRef.current += 1;
    queryExecReqIdRef.current += 1;
    runningQueryRef.current = false;
    activeSqlQueryIdRef.current = null;
    loadedSourceRef.current = null;
    loadedRedisSourceRef.current = null;
    setLoadedSource(null);
    setLoadedRedisSource(null);
    setRedisDetail(null);
    setRedisLoadError(null);
    setDataLoadError(null);
    setLoadingData(false);
    setLoadingObjects(false);
    setRunningQuery(false);
    updatePreviewStaleReason(null);
    if (targetChanged) {
      resetPendingEdits();
      setObjects([]);
      setRoutines([]);
      setSelectedObj(null);
      setPreviewResult(null);
      setColumnsSchema([]);
      setTableIndexes([]);
      setTableForeignKeys([]);
      setCellSelection(null);
      setFkBackStack([]);
      setFkMatchedRowOrigIdx(null);
      setInspectorRowOrigIdx(null);
      setQueryTabs((prev) => prev.map((q) => applyQueryStart(q)));
    }
  }, [
    dbTab.runtimeId,
    dbTab.engine,
    dbTab.host,
    dbTab.port,
    dbTab.username,
    dbTab.database,
    dbTab.filePath,
    resetPendingEdits,
  ]);

  const loadObjects = useCallback(
    async (ns: string, pat?: string) => {
      if (dbTab.state !== "connected" || !ns) return;
      const reqId = ++objectsLoadReqIdRef.current;
      const reqRuntimeId = dbTab.runtimeId;
      setLoadingObjects(true);
      try {
        const list = await api.dbListObjects(reqRuntimeId, ns, pat);
        if (reqId !== objectsLoadReqIdRef.current || reqRuntimeId !== activeRuntimeIdRef.current) {
          return;
        }
        setObjects(list);
        if (isSql) {
          const rtns = await api.dbListRoutines(reqRuntimeId, ns).catch(() => [] as DbRoutineItem[]);
          if (reqId !== objectsLoadReqIdRef.current || reqRuntimeId !== activeRuntimeIdRef.current) {
            return;
          }
          setRoutines(rtns);
        } else {
          setRoutines([]);
        }
      } catch (err) {
        if (reqId === objectsLoadReqIdRef.current && reqRuntimeId === activeRuntimeIdRef.current) {
          pushToast("error", String(err));
        }
      } finally {
        if (reqId === objectsLoadReqIdRef.current) {
          setLoadingObjects(false);
        }
      }
    },
    [dbTab.state, dbTab.runtimeId, isSql, pushToast]
  );

  useEffect(() => {
    if (dbTab.state === "connected" && selectedNs) {
      void loadObjects(selectedNs, isRedis ? redisPattern : undefined);
    }
  }, [dbTab.state, selectedNs, isRedis, redisPattern, loadObjects]);

  const loadObjectData = useCallback(
    async (
      obj: DbObjectItem,
      nextPage = 0,
      opts?: {
        limit?: number;
        whereClause?: string;
        orderBy?: string;
        orderDir?: "ASC" | "DESC";
        filterJson?: string;
        sortJson?: string;
        projectionJson?: string;
        redisOffset?: number;
        redisLimit?: number;
      }
    ): Promise<DbQueryResult | null> => {
      if (dbTab.state !== "connected") return null;
      const reqId = ++navReqIdRef.current;
      const reqRuntimeId = dbTab.runtimeId;
      const isSwitchingObject = isRedis
        ? loadedRedisSourceRef.current?.runtimeId !== reqRuntimeId ||
          loadedRedisSourceRef.current?.namespace !== obj.namespace ||
          loadedRedisSourceRef.current?.key !== obj.name
        : !isSameGridObject(loadedSourceRef.current, reqRuntimeId, obj);

      setLoadingData(true);
      setQueryError(null);
      if (isRedis) {
        if (isSwitchingObject) {
          loadedRedisSourceRef.current = null;
          setLoadedRedisSource(null);
          setRedisDetail(null);
        }
        setRedisLoadError(null);
      } else if (isSwitchingObject) {
        // Switching to another table/object: immediately detach old table's loaded source & rows
        // so stale rows from table A can never be displayed or edited under table B/C.
        loadedSourceRef.current = null;
        setLoadedSource(null);
        setPreviewResult(null);
        setColumnsSchema([]);
        setTableIndexes([]);
        setTableForeignKeys([]);
        setDataLoadError(null);
        setCellSelection(null);
        setInspectorRowOrigIdx(null);
        setFkMatchedRowOrigIdx(null);
        setSortCol(null);
        setGridFilter("");
        resetPendingEdits();
      }

      const effectiveLimit = opts?.limit ?? pageSize;
      const effectiveWhere = opts?.whereClause !== undefined ? opts.whereClause : serverWhere;
      const effectiveOrderBy = opts?.orderBy !== undefined ? opts.orderBy : serverOrderBy;
      const effectiveOrderDir = opts?.orderDir !== undefined ? opts.orderDir : serverOrderDir;
      const effectiveMongoFilter = opts?.filterJson !== undefined ? opts.filterJson : mongoFilter;
      const effectiveMongoSort = opts?.sortJson !== undefined ? opts.sortJson : mongoSort;
      const effectiveMongoProj =
        opts?.projectionJson !== undefined ? opts.projectionJson : mongoProjection;
      try {
        if (isRedis) {
          const detail = await api.dbRedisGetKey(
            reqRuntimeId,
            obj.namespace,
            obj.name,
            opts?.redisOffset ?? 0,
            opts?.redisLimit ?? 500
          );
          if (!isGridLoadCurrent(reqId, navReqIdRef.current, reqRuntimeId, activeRuntimeIdRef.current)) {
            return null;
          }
          const nextRedisSrc = {
            runtimeId: reqRuntimeId,
            namespace: obj.namespace,
            key: detail.key,
          };
          loadedRedisSourceRef.current = nextRedisSrc;
          setLoadedRedisSource(nextRedisSrc);
          setRedisLoadError(null);
          setRedisDetail(detail);
          setCreatingRedisKey(false);
          setRedisKeyInput(detail.key);
          setRedisTypeInput(detail.keyType);
          setRedisTtlInput(String(detail.ttlSecs));
          setRedisValueInput(
            typeof detail.value === "string"
              ? detail.value
              : JSON.stringify(detail.value, null, 2)
          );
          return null;
        } else {
          const res = await api.dbPreviewObject(reqRuntimeId, obj.namespace, obj.name, {
            limit: effectiveLimit,
            offset: nextPage * effectiveLimit,
            whereClause: isSql && effectiveWhere.trim() ? effectiveWhere.trim() : undefined,
            orderBy: isSql && effectiveOrderBy.trim() ? effectiveOrderBy.trim() : undefined,
            orderDir: isSql && effectiveOrderBy.trim() ? effectiveOrderDir : undefined,
            filterJson: isMongo ? effectiveMongoFilter : undefined,
            sortJson: isMongo && effectiveMongoSort.trim() ? effectiveMongoSort.trim() : undefined,
            projectionJson:
              isMongo && effectiveMongoProj.trim() ? effectiveMongoProj.trim() : undefined,
          });
          if (!isGridLoadCurrent(reqId, navReqIdRef.current, reqRuntimeId, activeRuntimeIdRef.current)) {
            return null;
          }

          let nextColumns: DbColumnInfo[] = [];
          let nextIndexes: DbIndexInfo[] = [];
          let nextFks: DbForeignKeyInfo[] = [];
          let schemaReady = !isSql;

          if (isSql) {
            try {
              const metaInfo = await api.dbGetTableMetadata(reqRuntimeId, obj.namespace, obj.name);
              nextColumns = metaInfo.columns;
              nextIndexes = metaInfo.indexes;
              nextFks = metaInfo.foreignKeys;
              schemaReady = true;
            } catch {
              try {
                const cols = await api.dbDescribeObject(reqRuntimeId, obj.namespace, obj.name);
                nextColumns = cols;
                nextIndexes = [];
                nextFks = [];
                schemaReady = cols.length > 0;
              } catch {
                nextColumns = [];
                nextIndexes = [];
                nextFks = [];
                schemaReady = false;
              }
            }
          } else if (isEs) {
            nextColumns = await api
              .dbDescribeObject(reqRuntimeId, obj.namespace, obj.name)
              .catch(() => [] as DbColumnInfo[]);
            schemaReady = true;
          }

          if (!isGridLoadCurrent(reqId, navReqIdRef.current, reqRuntimeId, activeRuntimeIdRef.current)) {
            return null;
          }

          const nextLoaded: LoadedGridSource = {
            runtimeId: reqRuntimeId,
            namespace: obj.namespace,
            objectName: obj.name,
            objectKind: obj.kind,
            page: nextPage,
            pageSize: effectiveLimit,
            whereClause: effectiveWhere,
            orderBy: effectiveOrderBy,
            orderDir: effectiveOrderDir,
            schemaReady,
          };

          // Atomically commit rows, metadata, pagination/filter state, and clear pending edits
          // ONLY after the latest request has completely succeeded.
          // Hydrate empty MySQL/PostgreSQL 0-row preview columns from table metadata so "+ Add Row" works (#13).
          const hydratedRes = hydrateEmptyPreviewColumns(res, nextColumns);
          loadedSourceRef.current = nextLoaded;
          setLoadedSource(nextLoaded);
          setPreviewResult(hydratedRes);
          setColumnsSchema(nextColumns);
          setTableIndexes(nextIndexes);
          setTableForeignKeys(nextFks);
          setPage(nextPage);
          setPageSize(effectiveLimit);
          setServerWhere(effectiveWhere);
          setServerOrderBy(effectiveOrderBy);
          setServerOrderDir(effectiveOrderDir);
          setPageJumpInput("");
          setDataLoadError(null);
          updatePreviewStaleReason(null);
          setCellSelection(null);
          setInspectorRowOrigIdx(null);
          setFkMatchedRowOrigIdx(null);
          setSortCol(null);
          setGridFilter("");
          resetPendingEdits();
          return hydratedRes;
        }
      } catch (err) {
        if (!isGridLoadCurrent(reqId, navReqIdRef.current, reqRuntimeId, activeRuntimeIdRef.current)) {
          return null;
        }
        if (isRedis) {
          if (isSwitchingObject) {
            loadedRedisSourceRef.current = null;
            setLoadedRedisSource(null);
            setRedisDetail(null);
          }
          setRedisLoadError(String(err));
        } else if (isSwitchingObject) {
          loadedSourceRef.current = null;
          setLoadedSource(null);
          setPreviewResult(null);
          setColumnsSchema([]);
          setTableIndexes([]);
          setTableForeignKeys([]);
          setDataLoadError(String(err));
        }
        pushToast("error", String(err));
        return null;
      } finally {
        if (reqId === navReqIdRef.current) {
          setLoadingData(false);
        }
      }
    },
    [
      dbTab.state,
      dbTab.runtimeId,
      isRedis,
      isMongo,
      isSql,
      isEs,
      pageSize,
      serverWhere,
      serverOrderBy,
      serverOrderDir,
      mongoFilter,
      mongoSort,
      mongoProjection,
      pushToast,
      resetPendingEdits,
      setQueryError,
    ]
  );

  const commitPendingEditsRef = useRef<
    (opts?: { skipReload?: boolean; skipConfirm?: boolean }) => Promise<boolean>
  >(async () => false);
  const pendingChangeInfoRef = useRef<{
    count: number;
    editedCount: number;
    insertedCount: number;
    deletedCount: number;
    statements: string[];
    canEdit: boolean;
    txBusy: boolean;
  }>({
    count: 0,
    editedCount: 0,
    insertedCount: 0,
    deletedCount: 0,
    statements: [],
    canEdit: false,
    txBusy: false,
  });

  const guardUnsavedGridChanges = useCallback(
    (action: () => void | Promise<void>) => {
      if (committingEditsRef.current) {
        pushToast("warning", "正在提交表格修改，请等待保存完成后再执行此操作。");
        return;
      }
      const info = pendingChangeInfoRef.current;
      if (info.txBusy && info.canEdit && info.count > 0) {
        pushToast(
          "warning",
          "事务状态切换正在执行中，当前表仍有未保存草稿，请等待事务操作完成后再离开。"
        );
        return;
      }
      if (!info.canEdit || info.count <= 0) {
        void action();
        return;
      }
      const tblName = loadedSourceRef.current?.objectName ?? selectedObjRef.current?.name ?? "";
      openConfirmDialog({
        title: "当前表有未保存的修改",
        message: `表 “${tblName}” 有 ${info.count} 处未提交改动（修改 ${info.editedCount} 格、新增 ${info.insertedCount} 行、待删 ${info.deletedCount} 行）。继续操作前请选择处理方式：`,
        detail:
          info.statements.length > 0
            ? info.statements.slice(0, 6).join("\n")
            : undefined,
        cancelLabel: "留在当前页",
        secondaryLabel: "放弃修改并继续",
        secondaryTone: "danger",
        confirmLabel: "保存并继续",
        tone: "info",
        onSecondary: async () => {
          await action();
        },
        onConfirm: async () => {
          const ok = await commitPendingEditsRef.current({
            skipReload: true,
            skipConfirm: true,
          });
          if (ok) {
            await action();
          }
        },
      });
    },
    [openConfirmDialog, pushToast]
  );

  const selectObjectDirect = (obj: DbObjectItem) => {
    setSelectedObj(obj);
    setActiveView("data");
    setCellSelection(null);
    setInspectorRowOrigIdx(null);
    setFkBackStack([]);
    setFkMatchedRowOrigIdx(null);
    setColWidths({});
    setFrozenCols([]);
    setHiddenCols([]);
    setHeaderContextMenu(null);
    setServerWhere("");
    setServerOrderBy("");
    setServerOrderDir("ASC");
    setModifyingCol(null);
    setAddingIdx(false);
    if (isEs) {
      setEsMethod("POST");
      setEsPath(`/${obj.name}/_search`);
      setEsBody(JSON.stringify({ query: { match_all: {} }, size: 50 }, null, 2));
    }
    void loadObjectData(obj, 0, { whereClause: "", orderBy: "", orderDir: "ASC" });
  };

  const handleSelectObject = (obj: DbObjectItem) => {
    guardUnsavedGridChanges(() => selectObjectDirect(obj));
  };

  const executeJumpForeignKey = async (
    group: DbForeignKeyGroup,
    pairs: DbKeyMatchPair[]
  ) => {
    if (pairs.length === 0) return;
    const reqId = ++navReqIdRef.current;
    const reqRuntimeId = dbTab.runtimeId;
    const targetNs = group.refSchema?.trim() || selectedNs;

    const snap: FkNavSnapshot | null = selectedObj
      ? {
          namespace: selectedNs,
          obj: selectedObj,
          page,
          pageSize,
          serverWhere,
          serverOrderBy,
          serverOrderDir,
          gridFilter,
          sortCol,
          sortDir,
          cellSelection,
          inspectorRowOrigIdx,
          fkMatchedRowOrigIdx,
          scrollTop: gridContainerRef.current?.scrollTop ?? 0,
          colWidths,
          frozenCols,
          hiddenCols,
        }
      : null;

    setLoadingData(true);
    setQueryError(null);
    try {
      const located = await api.dbLocateFkRow(
        reqRuntimeId,
        targetNs,
        group.refTable,
        pairs,
        pageSize
      );
      if (!isGridLoadCurrent(reqId, navReqIdRef.current, reqRuntimeId, activeRuntimeIdRef.current)) {
        return;
      }

      const targetObj: DbObjectItem =
        (targetNs === selectedNs
          ? objects.find((o) => o.name.toLowerCase() === group.refTable.toLowerCase())
          : undefined) ?? { name: group.refTable, namespace: targetNs, kind: "table" };

      let metaColumns: DbColumnInfo[] = [];
      let metaIndexes: DbIndexInfo[] = [];
      let metaFks: DbForeignKeyInfo[] = [];
      let schemaReady = false;
      try {
        const metaInfo = await api.dbGetTableMetadata(reqRuntimeId, targetNs, group.refTable);
        metaColumns = metaInfo.columns;
        metaIndexes = metaInfo.indexes;
        metaFks = metaInfo.foreignKeys;
        schemaReady = true;
      } catch {
        try {
          metaColumns = await api.dbDescribeObject(reqRuntimeId, targetNs, group.refTable);
          schemaReady = metaColumns.length > 0;
        } catch {
          schemaReady = false;
        }
      }
      if (!isGridLoadCurrent(reqId, navReqIdRef.current, reqRuntimeId, activeRuntimeIdRef.current)) {
        return;
      }

      if (targetNs && targetNs !== selectedNs) {
        if (hideSystemNs && isSystemNamespace(dbTab.engine, targetNs)) {
          setHideSystemNs(false);
        }
        skipNsResetRef.current = true;
        setSelectedNs(targetNs);
      }

      if (snap) {
        setFkBackStack((prev) => [...prev.slice(-15), snap]);
      }

      const nextLoaded: LoadedGridSource = {
        runtimeId: reqRuntimeId,
        namespace: targetObj.namespace,
        objectName: targetObj.name,
        objectKind: targetObj.kind,
        page: located.page,
        pageSize,
        whereClause: "",
        orderBy: "",
        orderDir: "ASC",
        schemaReady,
      };

      loadedSourceRef.current = nextLoaded;
      setLoadedSource(nextLoaded);
      setSelectedObj(targetObj);
      setActiveView("data");
      setServerWhere("");
      setServerOrderBy("");
      setServerOrderDir("ASC");
      setGridFilter("");
      setSortCol(null);
      setColWidths({});
      setFrozenCols([]);
      setHiddenCols([]);
      setHeaderContextMenu(null);
      setInspectorRowOrigIdx(null);
      setDataLoadError(null);
      resetPendingEdits();
      setPreviewResult(located.data);
      setPage(located.page);
      setPageJumpInput("");
      setColumnsSchema(metaColumns);
      setTableIndexes(metaIndexes);
      setTableForeignKeys(metaFks);

      const matchIdx = located.found ? (located.rowIndexInPage ?? -1) : -1;
      const labelCols = pairs.map((p) => p.column).join(", ");
      const labelVals = pairs.map((p) => String(p.value)).join(", ");
      const tableDisplay =
        targetNs && targetNs !== selectedNs ? `${targetNs}.${group.refTable}` : group.refTable;

      if (matchIdx >= 0) {
        setFkMatchedRowOrigIdx(matchIdx);
        setCellSelection({
          startRow: matchIdx,
          startCol: 0,
          endRow: matchIdx,
          endCol: Math.max(0, located.data.columns.length - 1),
        });
        const estRowHeight = Math.max(24, Math.round(gridFontPx * 1.55 + cellPadY * 2 + 2));
        requestAnimationFrame(() => {
          const el = gridContainerRef.current;
          if (!el) return;
          const targetTop = Math.max(0, matchIdx * estRowHeight - el.clientHeight / 3);
          el.scrollTop = targetTop;
          setGridScrollTop(targetTop);
        });
        pushToast(
          "info",
          t("db.fkLocatedRow", {
            table: tableDisplay,
            row: (located.absoluteRowIndex ?? located.page * pageSize + matchIdx) + 1,
            col: labelCols,
            val: labelVals,
          })
        );
      } else {
        setFkMatchedRowOrigIdx(null);
        setCellSelection(null);
        pushToast(
          "warning",
          t("db.fkRowNotFound", { table: tableDisplay, col: labelCols, val: labelVals })
        );
      }
    } catch (err) {
      if (isGridLoadCurrent(reqId, navReqIdRef.current, reqRuntimeId, activeRuntimeIdRef.current)) {
        pushToast("error", String(err));
      }
    } finally {
      if (reqId === navReqIdRef.current) {
        setLoadingData(false);
      }
    }
  };

  const handleJumpForeignKey = (group: DbForeignKeyGroup, pairs: DbKeyMatchPair[]) => {
    guardUnsavedGridChanges(() => executeJumpForeignKey(group, pairs));
  };

  const executeFkGoBack = async () => {
    if (fkBackStack.length === 0) return;
    const prev = fkBackStack[fkBackStack.length - 1]!;
    setFkBackStack((s) => s.slice(0, -1));

    if (prev.namespace && prev.namespace !== selectedNs) {
      skipNsResetRef.current = true;
      setSelectedNs(prev.namespace);
    }

    setSelectedObj(prev.obj);
    setActiveView("data");
    setColWidths(prev.colWidths);
    setFrozenCols(prev.frozenCols);
    setHiddenCols(prev.hiddenCols);
    setHeaderContextMenu(null);
    setFkMatchedRowOrigIdx(null);

    const reqBeforeLoad = navReqIdRef.current + 1;
    const res = await loadObjectData(prev.obj, prev.page, {
      limit: prev.pageSize,
      whereClause: prev.serverWhere,
      orderBy: prev.serverOrderBy,
      orderDir: prev.serverOrderDir,
    });
    if (!res || navReqIdRef.current !== reqBeforeLoad) return;

    setGridFilter(prev.gridFilter);
    setSortCol(prev.sortCol);
    setSortDir(prev.sortDir);
    setFkMatchedRowOrigIdx(
      prev.fkMatchedRowOrigIdx !== null && prev.fkMatchedRowOrigIdx < res.rows.length
        ? prev.fkMatchedRowOrigIdx
        : null
    );
    setCellSelection(prev.cellSelection);
    setInspectorRowOrigIdx(
      prev.inspectorRowOrigIdx !== null && prev.inspectorRowOrigIdx < res.rows.length
        ? prev.inspectorRowOrigIdx
        : null
    );
    requestAnimationFrame(() => {
      if (gridContainerRef.current) {
        gridContainerRef.current.scrollTop = prev.scrollTop;
        setGridScrollTop(prev.scrollTop);
      }
    });
  };

  const handleFkGoBack = () => {
    guardUnsavedGridChanges(() => executeFkGoBack());
  };

  const handleOpenRoutine = async (rtn: DbRoutineItem) => {
    try {
      const def = await api.dbGetRoutineDefinition(
        dbTab.runtimeId,
        selectedNs,
        rtn.name,
        rtn.kind
      );
      setQueryText(def || `-- ${rtn.kind.toUpperCase()} ${rtn.name}`);
      setActiveView("query");
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handleTxBegin = async () => {
    setTxBusy(true);
    try {
      await api.dbTxBegin(dbTab.runtimeId, selectedNs || null);
      setTxActive(true);
      setDbTabTxActive(tabId, true);
      pushToast("info", "BEGIN");
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setTxBusy(false);
    }
  };

  const handleTxCommit = async () => {
    setTxBusy(true);
    try {
      await api.dbTxCommit(dbTab.runtimeId);
      setTxActive(false);
      setDbTabTxActive(tabId, false);
      pushToast("success", "COMMIT");
    } catch (err) {
      const stillActive = await api.dbTxStatus(dbTab.runtimeId).catch(() => txActive);
      setTxActive(stillActive);
      setDbTabTxActive(tabId, stillActive);
      pushToast("error", String(err));
    } finally {
      setTxBusy(false);
    }
  };

  const executeTxRollback = async () => {
    setTxBusy(true);
    try {
      await api.dbTxRollback(dbTab.runtimeId);
      setTxActive(false);
      setDbTabTxActive(tabId, false);
      // Immediately invalidate transaction-scoped preview rows and row identity so stale PKs can never be edited (#1)
      resetPendingEdits();
      loadedSourceRef.current = null;
      setLoadedSource(null);
      setPreviewResult(null);
      setCellSelection(null);
      setFkMatchedRowOrigIdx(null);
      pushToast("warning", "ROLLBACK");
      const activeObj = selectedObjRef.current;
      if (activeObj) {
        await loadObjectData(activeObj, page);
      }
    } catch (err) {
      const stillActive = await api.dbTxStatus(dbTab.runtimeId).catch(() => txActive);
      setTxActive(stillActive);
      setDbTabTxActive(tabId, stillActive);
      pushToast("error", String(err));
    } finally {
      setTxBusy(false);
    }
  };

  const handleTxRollback = async () => {
    if (committingEditsRef.current) {
      pushToast("warning", "正在提交表格修改，请等待保存完成后再执行回滚。");
      return;
    }
    const info = pendingChangeInfoRef.current;
    if (info.canEdit && info.count > 0) {
      const tblName = loadedSourceRef.current?.objectName ?? selectedObjRef.current?.name ?? "";
      openConfirmDialog({
        title: "确认回滚事务并丢弃本地表格草稿",
        message: `表 “${tblName}” 当前还有 ${info.count} 处未保存的表格改动。执行 ROLLBACK 将回滚当前手动事务、丢弃本地草稿并重新加载表数据，是否继续？`,
        detail: info.statements.length > 0 ? info.statements.slice(0, 6).join("\n") : undefined,
        cancelLabel: "取消",
        confirmLabel: "回滚并刷新",
        tone: "warning",
        onConfirm: async () => {
          await executeTxRollback();
        },
      });
      return;
    }
    await executeTxRollback();
  };

  const handleSafeReconnect = () => {
    void reconnectDbTab(tabId);
  };

  // Publish live DB workspace context for RightPanel modules
  useEffect(() => {
    setDbWorkspaceCtx(tabId, {
      tabId,
      selectedNs,
      selectedObj,
      objects,
      columnsSchema,
      redisDetail,
    });
  }, [tabId, selectedNs, selectedObj, objects, columnsSchema, redisDetail, setDbWorkspaceCtx]);

  const executeQueryInternal = useCallback(
    async (override?: { query?: string; esMethod?: string; esPath?: string; esBody?: string }) => {
      if (dbTab.state !== "connected") return;
      if (runningQueryRef.current) return;
      const execReqId = ++queryExecReqIdRef.current;
      const execRuntimeId = dbTab.runtimeId;
      const targetQueryTabId = activeQueryTab.id;
      const isCurrentExec = () =>
        execReqId === queryExecReqIdRef.current && execRuntimeId === activeRuntimeIdRef.current;

      runningQueryRef.current = true;
      setRunningQuery(true);
      resetQueryExecutionForTab(targetQueryTabId);
      setCellSelection(null);
      setSortCol(null);
      setQueryFrozenCols([]);
      setQueryHiddenCols([]);
      setHeaderContextMenu(null);

      let histQueryText = "";
      let executedSqlStmts: string[] = [];
      const wasTxActiveBeforeExec = txActive;
      try {
        if (isEs) {
          const method = override?.esMethod ?? esMethod;
          const path = (override?.esPath ?? esPath).trim() || "/";
          const body = override?.esBody ?? esBody;
          histQueryText = body.trim() ? `${method} ${path}\n${body.trim()}` : `${method} ${path}`;
          const res = await api.dbEsRequest(
            execRuntimeId,
            method,
            path,
            body.trim() ? body : null
          );
          if (!isCurrentExec()) return;
          const histItem = `${method} ${path}`;
          setRecentQueries((prev) => [histItem, ...prev.filter((x) => x !== histItem)].slice(0, 12));
          setQueryResultForTab(targetQueryTabId, res, {
            executedNamespace: selectedNs,
            executedRuntimeId: execRuntimeId,
          });
          if (res.rawJson !== undefined && res.columns.length <= 1) {
            setResultFormat("json");
          }
          addDbQueryHistory({
            dbId: dbTab.dbId,
            dbName: dbTab.name,
            engine: dbTab.engine,
            namespace: selectedNs,
            query: histQueryText,
            executionMs: res.executionMs,
            affectedRows: res.affectedRows,
            rowCount: res.rows.length,
          });
        } else {
          const q = (override?.query ?? queryText).trim();
          if (!q) return;
          histQueryText = q;
          setRecentQueries((prev) => [q, ...prev.filter((x) => x !== q)].slice(0, 12));

          // Multi-statement SQL execution -> produce Result 1 / Result 2 / ... sub-tabs!
          const stmts = isSql ? splitSqlStatements(q, dbTab.engine) : [q];
          executedSqlStmts = isSql ? stmts : [];

          // Synchronously lock the open Data Grid BEFORE sending any non-read-only SQL so
          // there is zero race window during execution or async dbTxStatus polling (#1).
          if (isSql && loadedSourceRef.current) {
            const preImpact = classifyConsoleSqlPreviewImpact(stmts, false);
            if (preImpact.invalidatesPreview) {
              setEditingCell(null);
              updatePreviewStaleReason(
                preImpact.reason ?? "控制台正在执行可能修改数据的 SQL，请等待完成并刷新表格后再编辑。"
              );
            }
          }

          if (isSql && stmts.length > 1) {
            const entries: QueryResultEntry[] = [];
            for (let idx = 0; idx < stmts.length; idx++) {
              if (!isCurrentExec()) return;
              const s = stmts[idx]!;
              const qid = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
              activeSqlQueryIdRef.current = qid;
              try {
                const r = await api.dbExecuteQuery(execRuntimeId, s, selectedNs || null, qid);
                if (!isCurrentExec()) return;
                entries.push({ title: `Result ${idx + 1}`, sql: s, result: r });
                addDbQueryHistory({
                  dbId: dbTab.dbId,
                  dbName: dbTab.name,
                  engine: dbTab.engine,
                  namespace: selectedNs,
                  query: s,
                  executionMs: r.executionMs,
                  affectedRows: r.affectedRows,
                  rowCount: r.rows.length,
                });
              } catch (err) {
                if (!isCurrentExec()) return;
                const msg = String(err);
                entries.push({ title: `Result ${idx + 1} (!)`, sql: s, error: msg });
                addDbQueryHistory({
                  dbId: dbTab.dbId,
                  dbName: dbTab.name,
                  engine: dbTab.engine,
                  namespace: selectedNs,
                  query: s,
                  executionMs: 0,
                  affectedRows: 0,
                  rowCount: 0,
                  error: msg,
                });
                break;
              }
            }
            if (!isCurrentExec()) return;
            setQueryResultsBatchForTab(targetQueryTabId, entries, {
              executedNamespace: selectedNs,
              executedRuntimeId: execRuntimeId,
            });
          } else {
            const single = stmts[0] ?? q;
            const qid = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            activeSqlQueryIdRef.current = qid;
            const res = await api.dbExecuteQuery(execRuntimeId, single, selectedNs || null, qid);
            if (!isCurrentExec()) return;
            setQueryResultForTab(targetQueryTabId, res, {
              executedSql: single,
              executedNamespace: selectedNs,
              executedRuntimeId: execRuntimeId,
            });
            if (res.rawJson !== undefined && res.columns.length <= 1) {
              setResultFormat("json");
            }
            addDbQueryHistory({
              dbId: dbTab.dbId,
              dbName: dbTab.name,
              engine: dbTab.engine,
              namespace: selectedNs,
              query: single,
              executionMs: res.executionMs,
              affectedRows: res.affectedRows,
              rowCount: res.rows.length,
            });
          }
        }
      } catch (err) {
        if (!isCurrentExec()) return;
        const msg = String(err);
        setQueryErrorForTab(targetQueryTabId, msg);
        if (histQueryText) {
          addDbQueryHistory({
            dbId: dbTab.dbId,
            dbName: dbTab.name,
            engine: dbTab.engine,
            namespace: selectedNs,
            query: histQueryText,
            executionMs: 0,
            affectedRows: 0,
            rowCount: 0,
            error: msg,
          });
        }
      } finally {
        // Synchronize live backend transaction state AND invalidate/reload stale grid previews
        // BEFORE releasing runningQuery so no window exists to save against stale PKs (#1/#2/#5).
        try {
          let nextTxActive = wasTxActiveBeforeExec;
          if (supportsTx && execRuntimeId === activeRuntimeIdRef.current) {
            try {
              nextTxActive = await api.dbTxStatus(execRuntimeId);
              if (execRuntimeId === activeRuntimeIdRef.current) {
                setTxActive(nextTxActive);
                setDbTabTxActive(tabId, nextTxActive);
              }
            } catch {
              // ignore status sync errors
            }
          }
          if (isSql && execRuntimeId === activeRuntimeIdRef.current) {
            const impact = classifyConsoleSqlPreviewImpact(
              executedSqlStmts,
              wasTxActiveBeforeExec && !nextTxActive
            );
            if (impact.invalidatesPreview && loadedSourceRef.current) {
              if (pendingChangeInfoRef.current.count > 0) {
                const reason =
                  impact.reason ?? "控制台执行了变更或回滚语句，请丢弃旧草稿并刷新表格后再编辑。";
                updatePreviewStaleReason(reason);
                pushToast("warning", reason);
              } else {
                const activeObj = selectedObjRef.current;
                loadedSourceRef.current = null;
                setLoadedSource(null);
                setPreviewResult(null);
                setCellSelection(null);
                setFkMatchedRowOrigIdx(null);
                if (activeObj) {
                  await loadObjectData(activeObj, page);
                } else {
                  updatePreviewStaleReason(null);
                }
              }
            }
          }
        } finally {
          if (execReqId === queryExecReqIdRef.current) {
            activeSqlQueryIdRef.current = null;
            runningQueryRef.current = false;
            setRunningQuery(false);
          }
        }
      }
    },
    [
      dbTab.state,
      dbTab.runtimeId,
      dbTab.dbId,
      dbTab.name,
      dbTab.engine,
      activeQueryTab.id,
      isEs,
      isSql,
      esMethod,
      esPath,
      esBody,
      queryText,
      selectedNs,
      addDbQueryHistory,
      resetQueryExecutionForTab,
      setQueryErrorForTab,
      setQueryResultForTab,
      setQueryResultsBatchForTab,
    ]
  );

  const handleExecuteQuery = useCallback(
    async (override?: {
      query?: string;
      esMethod?: string;
      esPath?: string;
      esBody?: string;
      skipParams?: boolean;
    }) => {
      if (dbTab.state !== "connected") return;
      if (runningQueryRef.current) return;
      const effectiveQuery = isEs
        ? `${override?.esMethod ?? esMethod} ${(override?.esPath ?? esPath).trim() || "/"}`
        : (override?.query ?? (selectedSqlText.trim() || queryText)).trim();
      if (!effectiveQuery) return;

      // Parameterized SQL prompt (:param / {{param}})
      if (isSql && !override?.skipParams) {
        const params = extractSqlParams(effectiveQuery);
        if (params.length > 0) {
          const initialVals: Record<string, string> = {};
          params.forEach((p) => {
            initialVals[p] = "";
          });
          setSqlParamPrompt({ sql: effectiveQuery, params, values: initialVals });
          return;
        }
      }

      const effectiveOverride = isEs ? override : { ...override, query: effectiveQuery };
      const danger = detectDangerousDbQuery(effectiveQuery, dbTab.engine);
      if (danger.dangerous) {
        openConfirmDialog({
          title: t("danger.title"),
          message: t(danger.reasonKey ?? "danger.drop"),
          detail: effectiveQuery,
          confirmLabel: t("danger.confirmRun"),
          tone: "danger",
          onConfirm: async () => {
            await executeQueryInternal(effectiveOverride);
          },
        });
        return;
      }
      await executeQueryInternal(effectiveOverride);
    },
    [
      dbTab.state,
      dbTab.engine,
      isEs,
      isSql,
      esMethod,
      esPath,
      selectedSqlText,
      queryText,
      openConfirmDialog,
      t,
      executeQueryInternal,
    ]
  );

  // Include any live unblurred inline cell edit so Ctrl+W / Save / SQL Preview never miss it (#6)
  const effectiveEditedCells = useMemo(
    () => mergeEditingCellIntoEditedCells(editedCells, editingCell, previewResult?.rows ?? []),
    [editedCells, editingCell, previewResult?.rows]
  );

  // Build lossless SQL statements + blocked-row diagnostics (independent of activeView so switching to Query/Structure preserves save plan)
  const gridSavePlan = useMemo(() => {
    if (!hasLoadedEditableTable || !selectedObj || !previewResult || !loadedSource || !gridSourceAligned) {
      return {
        statements: [] as string[],
        blockedRows: [] as { rowIdx: number; kind: "update" | "delete" | "insert"; reason: string }[],
      };
    }
    return buildGridSavePlan({
      engine: dbTab.engine,
      namespace: loadedSource.namespace,
      tableName: loadedSource.objectName,
      columns: previewResult.columns,
      rows: previewResult.rows,
      columnsSchema,
      candidateKeySets: candidateIdentityKeySets,
      editedCells: effectiveEditedCells,
      insertedRows,
      deletedRowIdxs,
    });
  }, [
    hasLoadedEditableTable,
    gridSourceAligned,
    loadedSource,
    candidateIdentityKeySets,
    columnsSchema,
    selectedObj,
    previewResult,
    dbTab.engine,
    effectiveEditedCells,
    insertedRows,
    deletedRowIdxs,
  ]);
  const pendingSqlStatements = gridSavePlan.statements;
  const blockedGridRows = gridSavePlan.blockedRows;

  const pendingChangeCount =
    Object.keys(effectiveEditedCells).length + insertedRows.length + deletedRowIdxs.length;

  pendingChangeInfoRef.current = {
    count: pendingChangeCount,
    editedCount: Object.keys(effectiveEditedCells).length,
    insertedCount: insertedRows.length,
    deletedCount: deletedRowIdxs.length,
    statements: pendingSqlStatements,
    canEdit: hasLoadedEditableTable,
    txBusy,
  };

  // Register live dirty-grid guard for unified tab close (X / Ctrl+W) and side-panel reconnect checks
  useEffect(() => {
    const guard: DbTabDirtyGuard = {
      getPendingSummary: () => {
        const info = pendingChangeInfoRef.current;
        return {
          count: info.canEdit ? info.count : 0,
          tableName: loadedSourceRef.current?.objectName ?? selectedObjRef.current?.name ?? "",
          editedCount: info.editedCount,
          insertedCount: info.insertedCount,
          deletedCount: info.deletedCount,
          statements: info.statements,
        };
      },
      commitPending: async () =>
        await commitPendingEditsRef.current({ skipReload: true, skipConfirm: true }),
      discardPending: () => {
        resetPendingEdits();
      },
    };
    registerDbTabDirtyGuard(tabId, guard);
    return () => {
      unregisterDbTabDirtyGuard(tabId, guard);
    };
  }, [tabId, resetPendingEdits]);

  const commitPendingEdits = async (opts?: {
    skipReload?: boolean;
    skipConfirm?: boolean;
  }): Promise<boolean> => {
    // Share the single in-flight commit promise if a save is already executing (#2)
    if (commitRunnerRef.current.isInFlight()) {
      if (opts?.skipReload) {
        inFlightSkipReloadRef.current = true;
      }
      return await commitRunnerRef.current.run(async () => false);
    }

    if (txBusyRef.current) {
      pushToast("warning", "事务状态切换正在执行中，请等待事务操作完成后再保存表格修改。");
      return false;
    }
    if (previewStaleReasonRef.current || previewStaleReason) {
      pushToast("error", previewStaleReasonRef.current ?? previewStaleReason ?? "表格预览已失效，请刷新后再保存。");
      return false;
    }
    const currentSource = loadedSourceRef.current;
    const currentObj = selectedObjRef.current;
    const currentRuntimeId = activeRuntimeIdRef.current;
    if (!currentObj || !isGridSourceAligned(currentSource, currentRuntimeId, currentObj)) {
      pushToast("error", "当前显示的数据与所选表不匹配，已阻止生成或执行修改 SQL，请刷新表数据后重试。");
      return false;
    }
    if (blockedGridRows.length > 0) {
      const details = blockedGridRows.map((b) => b.reason).join("；");
      pushToast(
        "error",
        `已阻止保存（未清空任何草稿）：存在 ${blockedGridRows.length} 行无法通过非空唯一键定位 — ${details}`
      );
      return false;
    }
    if (pendingSqlStatements.length === 0) return true;
    const snapshotStatements = [...pendingSqlStatements];
    const snapshotSource = currentSource!;
    const snapshotEffectiveEdits = effectiveEditedCells;
    const hadEditingCell = editingCell !== null;

    const runCommit = async (): Promise<boolean> => {
      if (opts?.skipReload) {
        inFlightSkipReloadRef.current = true;
      }
      return await commitRunnerRef.current.run(async (): Promise<boolean> => {
        if (
          !isGridSourceAligned(
            loadedSourceRef.current,
            activeRuntimeIdRef.current,
            selectedObjRef.current
          ) ||
          loadedSourceRef.current?.namespace !== snapshotSource.namespace ||
          loadedSourceRef.current?.objectName !== snapshotSource.objectName ||
          loadedSourceRef.current?.runtimeId !== snapshotSource.runtimeId
        ) {
          pushToast("error", "活动表或连接已变化，已取消提交以防误写其他表。");
          return false;
        }
        inFlightSkipReloadRef.current = Boolean(opts?.skipReload);
        committingEditsRef.current = true;
        setCommittingEdits(true);
        // Persist live unblurred editingCell into editedCells before clearing input so failed commits never lose it
        if (hadEditingCell) {
          setEditedCells(snapshotEffectiveEdits);
          setEditingCell(null);
        }
        try {
          // Enforce atomic transaction/savepoint + exact 1-row-affected safety (min=1, max=1)
          const res = await api.dbExecuteBatch(
            snapshotSource.runtimeId,
            snapshotStatements,
            snapshotSource.namespace || selectedNs || null,
            1,
            1
          );
          pushToast("success", res.message || t("db.editsCommitted"));
          resetPendingEdits();
          if (!opts?.skipReload && !inFlightSkipReloadRef.current) {
            await loadObjectData(currentObj, page);
          }
          return true;
        } catch (err) {
          pushToast("error", String(err));
          return false;
        } finally {
          inFlightSkipReloadRef.current = false;
          committingEditsRef.current = false;
          setCommittingEdits(false);
        }
      });
    };

    if (!opts?.skipConfirm && (dbTab.environment === "prod" || deletedRowIdxs.length > 0)) {
      return await new Promise<boolean>((resolve) => {
        openConfirmDialog({
          title: t("db.commitEditsTitle"),
          message: t("db.commitEditsConfirm", { count: snapshotStatements.length }),
          detail: snapshotStatements.slice(0, 6).join("\n"),
          confirmLabel: t("db.commitEditsBtn"),
          tone: deletedRowIdxs.length > 0 || dbTab.environment === "prod" ? "danger" : "warning",
          onConfirm: async () => {
            const ok = await runCommit();
            resolve(ok);
          },
        });
      });
    }
    return await runCommit();
  };
  commitPendingEditsRef.current = commitPendingEdits;

  // Consume queries dispatched from RightPanel (Quick Templates / Query History)
  useEffect(() => {
    if (!pendingDbQuery || pendingDbQuery.tabId !== tabId) return;
    const { query, run, seq } = pendingDbQuery;
    clearPendingDbQuery(seq);
    setActiveView("query");
    if (isEs) {
      const firstLineEnd = query.indexOf("\n");
      const firstLine = (firstLineEnd >= 0 ? query.slice(0, firstLineEnd) : query).trim();
      const restBody = firstLineEnd >= 0 ? query.slice(firstLineEnd + 1).trim() : "";
      const match = /^(GET|POST|PUT|DELETE|HEAD)\s+(.+)$/i.exec(firstLine);
      const nextMethod = match?.[1]?.toUpperCase() ?? "GET";
      const nextPath = match?.[2]?.trim() ?? (firstLine.startsWith("/") ? firstLine : `/${firstLine}`);
      setEsMethod(nextMethod);
      setEsPath(nextPath);
      setEsBody(restBody);
      if (run) {
        void handleExecuteQuery({ esMethod: nextMethod, esPath: nextPath, esBody: restBody });
      }
    } else {
      setQueryText(query);
      if (run) {
        void handleExecuteQuery({ query });
      }
    }
  }, [pendingDbQuery, tabId, isEs, clearPendingDbQuery, handleExecuteQuery]);

  const handleRequestTableColumns = useCallback(
    async (tableName: string): Promise<DbColumnInfo[]> => {
      if (dbTab.state !== "connected") return [];
      return api.dbDescribeObject(dbTab.runtimeId, selectedNs, tableName).catch(() => []);
    },
    [dbTab.state, dbTab.runtimeId, selectedNs]
  );

  const finalizeCreatedRedisKey = async (
    reqRuntimeId: string,
    reqNs: string,
    keyName: string,
    keyType: string,
    startNavReqId: number
  ) => {
    pushToast("success", t("db.keySaved"));
    // If user switched connection, DB namespace (e.g. db0 -> db1), or navigated elsewhere while
    // creating the key, do NOT hijack the current selection or inject old-DB detail into new DB (#2).
    const currentNs = selectedNsRef.current || "db0";
    if (
      activeRuntimeIdRef.current !== reqRuntimeId ||
      currentNs !== reqNs ||
      navReqIdRef.current !== startNavReqId
    ) {
      return;
    }
    setCreatingRedisKey(false);
    const createdObj: DbObjectItem = {
      name: keyName,
      kind: "key",
      namespace: reqNs,
      extra: keyType,
    };
    selectedObjRef.current = createdObj;
    setSelectedObj(createdObj);
    await loadObjects(reqNs, redisPattern);
    if (
      activeRuntimeIdRef.current !== reqRuntimeId ||
      (selectedNsRef.current || "db0") !== reqNs ||
      navReqIdRef.current !== startNavReqId
    ) {
      return;
    }
    await loadObjectData(createdObj, 0, { redisOffset: 0, redisLimit: 500 });
  };

  const handleSaveRedisKey = async () => {
    const validated = validateNewRedisKeyPayload({
      key: redisKeyInput,
      keyType: redisTypeInput,
      valueText: redisValueInput,
      ttlText: redisTtlInput,
    });
    if (!validated.ok) {
      pushToast("warning", validated.error ?? "Redis 键配置无效");
      return;
    }
    const { key, keyType, value, ttlSecs } = validated.payload;
    const reqRuntimeId = dbTab.runtimeId;
    const reqNs = selectedNsRef.current || "db0";
    const startNavReqId = navReqIdRef.current;
    try {
      await api.dbRedisSetKey(reqRuntimeId, reqNs, key, keyType, value, ttlSecs, {
        preserveTtl: false,
        overwrite: false,
      });
      await finalizeCreatedRedisKey(reqRuntimeId, reqNs, key, keyType, startNavReqId);
    } catch (err) {
      const errMsg = String(err);
      if (errMsg.includes("已存在") || errMsg.toLowerCase().includes("already exists")) {
        openConfirmDialog({
          title: "确认覆盖现有 Redis 键？",
          message: `键 ${JSON.stringify(key)} 在 ${reqNs} 中已存在。是否使用新类型（${keyType.toUpperCase()}）与新内容覆盖原键？`,
          detail: `${reqNs} · ${JSON.stringify(key)}`,
          confirmLabel: "覆盖原键",
          tone: "warning",
          onConfirm: async () => {
            try {
              // Explicitly pass named options: preserveTtl=false, overwrite=true so collections overwrite
              // AND string replacements apply the newly requested TTL (#7).
              await api.dbRedisSetKey(reqRuntimeId, reqNs, key, keyType, value, ttlSecs, {
                preserveTtl: false,
                overwrite: true,
              });
              await finalizeCreatedRedisKey(reqRuntimeId, reqNs, key, keyType, startNavReqId);
            } catch (overwriteErr) {
              pushToast("error", String(overwriteErr));
            }
          },
        });
        return;
      }
      pushToast("error", errMsg);
    }
  };

  const handleMongoInsert = async () => {
    if (!selectedObj) return;
    try {
      await api.dbMongoInsertDoc(
        dbTab.runtimeId,
        selectedObj.namespace,
        selectedObj.name,
        mongoInsertText
      );
      pushToast("success", t("db.docInserted"));
      setMongoInsertOpen(false);
      await loadObjectData(selectedObj, page);
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handleMongoDeleteDoc = (doc: unknown) => {
    if (!selectedObj || !doc || typeof doc !== "object" || !("_id" in doc)) return;
    const idVal = (doc as Record<string, unknown>)._id;
    const targetObj = selectedObj;
    openConfirmDialog({
      title: t("db.deleteDocTitle"),
      message: t("db.deleteDocConfirm"),
      detail: JSON.stringify({ _id: idVal }),
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await api.dbMongoDeleteDoc(
            dbTab.runtimeId,
            targetObj.namespace,
            targetObj.name,
            JSON.stringify({ _id: idVal })
          );
          pushToast("success", t("db.docDeleted"));
          await loadObjectData(targetObj, page);
        } catch (err) {
          pushToast("error", String(err));
        }
      },
    });
  };

  const handleExport = (
    res: DbQueryResult | null,
    fmt: "csv" | "json" | "sql" | "xlsx",
    sourceKind: "preview" | "query" = "preview"
  ) => {
    if (!res) return;
    if (fmt === "sql") {
      const decision = resolveSqlExportTarget({
        sourceKind,
        loadedSourceAligned: gridSourceAligned,
        loadedTableName: loadedSourceRef.current?.objectName ?? null,
        executedSql: sourceKind === "query" ? activeExecutedSql : null,
      });
      if (!decision.autoExport) {
        if (sourceKind === "query") {
          const ctx = resolveQueryResultActionContext({
            executedNamespace: activeExecutedNamespace,
            currentNamespace: selectedNs,
            executedRuntimeId: activeExecutedRuntimeId,
            currentRuntimeId: dbTab.runtimeId,
          });
          if (!ctx.ok) {
            pushToast("warning", ctx.error ?? "旧查询结果已失效，请重新执行后再导出。");
            return;
          }
          setSqlExportModal({
            res,
            targetTable: decision.suggestedTable,
            targetNamespace: ctx.targetNamespace,
            sourceNamespace: ctx.sourceNamespace,
            selectedCols: res.columns.map(() => true),
            targetColNames: [...res.columns],
            executedSql: activeExecutedSql,
          });
          return;
        }
        setSqlExportModal({
          res,
          targetTable: decision.suggestedTable,
          targetNamespace: selectedNs,
          sourceNamespace: selectedNs,
          selectedCols: res.columns.map(() => true),
          targetColNames: [...res.columns],
          executedSql: null,
        });
        return;
      }
      try {
        const baseName = `${decision.targetTable}-${Date.now()}`;
        const sql = buildSqlInserts(
          dbTab.engine,
          selectedNs,
          decision.targetTable,
          res.columns,
          res.rows
        );
        downloadTextFile(`${baseName}.sql`, sql, "text/sql;charset=utf-8");
      } catch (err) {
        pushToast("error", String(err));
      }
      return;
    }
    const labelName =
      sourceKind === "preview" && gridSourceAligned && loadedSourceRef.current?.objectName
        ? loadedSourceRef.current.objectName
        : sourceKind === "query"
          ? `${dbTab.name}-query`
          : selectedObj?.name || dbTab.name;
    const baseName = `${labelName}-${Date.now()}`;
    if (fmt === "json") {
      const payload = buildJsonExportPayload(res.columns, res.rows, res.rawJson);
      downloadTextFile(`${baseName}.json`, JSON.stringify(payload, null, 2), "application/json");
    } else if (fmt === "xlsx") {
      const bytes = buildXlsxBytes(labelName, res.columns, res.rows);
      triggerBinaryDownload(
        `${baseName}.xlsx`,
        bytes,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
    } else {
      const csvText = buildCsvText(res.columns, res.rows);
      downloadTextFile(`${baseName}.csv`, csvText, "text/csv;charset=utf-8");
    }
  };

  const handleDeleteRedisPrefix = async (literalPrefix: string) => {
    const ns = selectedNs || "db0";
    try {
      const preview = await api.dbRedisPreviewDeletePrefix(dbTab.runtimeId, ns, literalPrefix);
      if (preview.count === 0) {
        pushToast("info", `前缀 ${JSON.stringify(literalPrefix)} 下没有可删除的键。`);
        return;
      }
      const samples = preview.sampleKeys.slice(0, 8).map((k) => JSON.stringify(k));
      const moreCount = Math.max(0, preview.count - samples.length);
      const countLabel = preview.capped ? `${preview.count}+` : String(preview.count);
      const detailLines = [
        `${ns} · 字面量前缀 ${JSON.stringify(literalPrefix)} · 命中 ${countLabel} 个键`,
        ...samples,
        ...(moreCount > 0 ? [`… 以及其余 ${moreCount}${preview.capped ? "+" : ""} 个键`] : []),
      ].join("\n");
      const escapedScanPattern = buildRedisPrefixScanPattern(literalPrefix);
      openConfirmDialog({
        title: t("db.redisDeletePrefix"),
        message: `确认仅删除以字面量前缀 ${JSON.stringify(literalPrefix)} 开头的 ${countLabel} 个 Redis 键？（通配符 *, ?, [ ] 将按字面量匹配，不会误删其他前缀）`,
        detail: detailLines,
        confirmLabel: `${t("common.delete")} (${countLabel})`,
        tone: "danger",
        onConfirm: async () => {
          try {
            const deleted = await api.dbRedisDeletePattern(
              dbTab.runtimeId,
              ns,
              escapedScanPattern,
              literalPrefix
            );
            pushToast("success", `${t("db.keyDeleted")} (${deleted})`);
            if (selectedObjRef.current?.name.startsWith(literalPrefix)) {
              loadedRedisSourceRef.current = null;
              setLoadedRedisSource(null);
              selectedObjRef.current = null;
              setSelectedObj(null);
              setRedisDetail(null);
            }
            await loadObjects(ns, redisPattern);
          } catch (err) {
            pushToast("error", String(err));
          }
        },
      });
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const activeGridResult = activeView === "query" ? queryResult : previewResult;
  const activeVisibleColEntries = useMemo(() => {
    if (!activeGridResult) return [] as VisibleColumnEntry[];
    const isQueryTab = activeView === "query";
    return computeVisibleColumnEntries(
      activeGridResult.columns,
      isQueryTab ? queryHiddenCols : hiddenCols,
      isQueryTab ? queryFrozenCols : frozenCols
    );
  }, [activeGridResult, activeView, hiddenCols, frozenCols, queryHiddenCols, queryFrozenCols]);
  const normSel = useMemo(() => normalizeSelection(cellSelection), [cellSelection]);

  // Live Selection Aggregation Stats (Count / Non-Null / Sum / Avg / Min / Max)
  const selectionStats = useMemo(() => {
    if (!normSel || !activeGridResult || normSel.count <= 1) return null;
    const origIdxs = displayedOrigIdxsRef.current;
    let count = 0;
    let nonNull = 0;
    let numericCount = 0;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (let r = normSel.minR; r <= normSel.maxR; r++) {
      const origR = origIdxs[r] ?? r;
      const row = activeGridResult.rows[origR];
      if (!row) continue;
      for (let visC = normSel.minC; visC <= normSel.maxC; visC++) {
        const entry = activeVisibleColEntries[visC];
        if (!entry) continue;
        count++;
        const v = row[entry.origColIdx];
        if (v !== null && v !== undefined && v !== "") {
          nonNull++;
          const num =
            typeof v === "number"
              ? v
              : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())
                ? Number(v.trim())
                : NaN;
          if (Number.isFinite(num)) {
            numericCount++;
            sum += num;
            if (num < min) min = num;
            if (num > max) max = num;
          }
        }
      }
    }
    return {
      count,
      nonNull,
      numericCount,
      sum,
      avg: numericCount > 0 ? sum / numericCount : 0,
      min: numericCount > 0 ? min : 0,
      max: numericCount > 0 ? max : 0,
    };
  }, [normSel, activeGridResult, activeVisibleColEntries]);

  const fkGroupsByCol = useMemo(
    () => groupForeignKeysByColumn(tableForeignKeys),
    [tableForeignKeys]
  );

  const totalPages = useMemo(() => {
    if (previewResult?.totalRows === undefined || previewResult?.totalRows === null) return null;
    return Math.max(1, Math.ceil(previewResult.totalRows / pageSize));
  }, [previewResult?.totalRows, pageSize]);

  // Clear selection when switching tabs/modes
  useEffect(() => {
    setCellSelection(null);
    setGridContextMenu(null);
    setHeaderContextMenu(null);
  }, [activeView, resultFormat]);

  const copySelection = useCallback(
    async (
      res: DbQueryResult | null,
      format: "tsv" | "csv" | "json",
      alreadyDisplayed = false,
      explicitVisibleCols?: VisibleColumnEntry[]
    ) => {
      if (!res || !normSel) return;
      const displayedRows = alreadyDisplayed
        ? res.rows
        : computeDisplayedGridRows(res.columns, res.rows, gridFilter, sortCol, sortDir)
            .displayedRows;
      const isDataRes = res === previewResult;
      const visibleColEntries =
        explicitVisibleCols ??
        computeVisibleColumnEntries(
          res.columns,
          isDataRes ? hiddenCols : queryHiddenCols,
          isDataRes ? frozenCols : queryFrozenCols
        );
      let text: string | null = null;
      let tsvPayload: GridInternalClipboardPayload | null = null;
      if (format === "tsv") {
        const payload = buildGridCopyPayload({
          columns: res.columns,
          displayedRows,
          normSel,
          visibleColEntries,
        });
        if (!payload) return;
        tsvPayload = payload;
        text = payload.tsv;
      } else {
        text = buildGridCopyText({
          columns: res.columns,
          displayedRows,
          normSel,
          format,
          visibleColEntries,
        });
      }
      if (text === null) return;

      // Clear any previous cache BEFORE writing; only commit cache after origin-tagged write succeeds (#15)
      lastInternalGridClipboard = null;
      try {
        if (
          tsvPayload &&
          typeof ClipboardItem !== "undefined" &&
          typeof navigator.clipboard?.write === "function"
        ) {
          await navigator.clipboard.write([
            new ClipboardItem({
              "text/plain": new Blob([tsvPayload.tsv], { type: "text/plain" }),
              "text/html": new Blob([tsvPayload.html], { type: "text/html" }),
            }),
          ]);
          lastInternalGridClipboard = tsvPayload;
        } else {
          await navigator.clipboard.writeText(text);
        }
        pushToast("info", t("db.copiedResult"));
      } catch {
        lastInternalGridClipboard = null;
        pushToast("error", t("db.copyFailed"));
      }
    },
    [
      normSel,
      gridFilter,
      sortCol,
      sortDir,
      previewResult,
      hiddenCols,
      frozenCols,
      queryHiddenCols,
      queryFrozenCols,
      pushToast,
      t,
    ]
  );

  const autoFitColumnWidth = useCallback(
    (res: DbQueryResult, colName: string, origColIdx: number) => {
      let maxChars = colName.length + 4;
      const sample = res.rows.slice(0, 120);
      for (const r of sample) {
        const txt = formatCell(r[origColIdx]);
        let len = 0;
        for (let k = 0; k < Math.min(txt.length, 80); k++) {
          len += txt.charCodeAt(k) > 255 ? 1.85 : 1;
        }
        if (len > maxChars) maxChars = len;
      }
      const computed = Math.min(
        480,
        Math.max(76, Math.round(maxChars * (gridFontPx * 0.65) + 28))
      );
      setColWidths((prev) => ({ ...prev, [colName]: computed }));
    },
    [gridFontPx]
  );

  // Keyboard shortcuts for Data Grid: Ctrl+C copy selection, Ctrl+A select all, Arrow navigation, Esc clear
  const handleGridKeyDown = (
    e: React.KeyboardEvent,
    res: DbQueryResult | null,
    visibleCols: VisibleColumnEntry[]
  ) => {
    if (!res || res.rows.length === 0 || visibleCols.length === 0) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    const inEditor = tag === "INPUT" || tag === "TEXTAREA";
    const mod = e.ctrlKey || e.metaKey;
    if (!inEditor && mod && e.key.toLowerCase() === "c" && normSel) {
      e.preventDefault();
      void copySelection(res, "tsv", true, visibleCols);
    } else if (!inEditor && mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setCellSelection({
        startRow: 0,
        startCol: 0,
        endRow: res.rows.length - 1,
        endCol: visibleCols.length - 1,
      });
    } else if (
      !inEditor &&
      (e.key === "ArrowUp" ||
        e.key === "ArrowDown" ||
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight")
    ) {
      e.preventDefault();
      const curRow = cellSelection ? cellSelection.endRow : 0;
      const curCol = cellSelection ? cellSelection.endCol : 0;
      let nextRow = curRow;
      let nextCol = curCol;
      if (e.key === "ArrowUp") nextRow = Math.max(0, curRow - 1);
      if (e.key === "ArrowDown") nextRow = Math.min(res.rows.length - 1, curRow + 1);
      if (e.key === "ArrowLeft") nextCol = Math.max(0, curCol - 1);
      if (e.key === "ArrowRight") nextCol = Math.min(visibleCols.length - 1, curCol + 1);
      if (e.shiftKey && cellSelection) {
        setCellSelection({ ...cellSelection, endRow: nextRow, endCol: nextCol });
      } else {
        setCellSelection({
          startRow: nextRow,
          startCol: nextCol,
          endRow: nextRow,
          endCol: nextCol,
        });
      }
    } else if (e.key === "Escape") {
      setCellSelection(null);
      setGridContextMenu(null);
      setHeaderContextMenu(null);
    }
  };

  const filteredObjects = objects.filter((o) =>
    objectFilter.trim()
      ? o.name.toLowerCase().includes(objectFilter.trim().toLowerCase())
      : true
  );
  const filteredRoutines = routines.filter((r) =>
    objectFilter.trim()
      ? r.name.toLowerCase().includes(objectFilter.trim().toLowerCase())
      : true
  );
  const sqlTables = useMemo(
    () => filteredObjects.filter((o) => o.kind !== "view"),
    [filteredObjects]
  );
  const sqlViews = useMemo(
    () => filteredObjects.filter((o) => o.kind === "view"),
    [filteredObjects]
  );
  const sqlFunctions = useMemo(
    () => filteredRoutines.filter((r) => r.kind === "function"),
    [filteredRoutines]
  );
  const sqlProcedures = useMemo(
    () => filteredRoutines.filter((r) => r.kind === "procedure"),
    [filteredRoutines]
  );
  const sqlTriggers = useMemo(
    () => filteredRoutines.filter((r) => r.kind === "trigger"),
    [filteredRoutines]
  );
  const redisTreeRoot = useMemo(
    () => (isRedis ? buildRedisKeyTree(filteredObjects) : null),
    [isRedis, filteredObjects]
  );

  const objectSectionTitle = isRedis
    ? t("db.keys")
    : isMongo
      ? t("db.collections")
      : isEs
        ? t("db.indices")
        : t("db.objects");

  const renderDataGrid = (res: DbQueryResult | null, loading: boolean) => {
    if (loading) {
      return (
        <div className="flex h-full items-center justify-center gap-2 text-xs text-text-muted">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          <span>{t("common.loading")}</span>
        </div>
      );
    }
    if (!res) {
      return (
        <div className="flex h-full items-center justify-center text-xs text-text-muted">
          {t("db.selectObjectHint")}
        </div>
      );
    }
    if (res.message && res.columns.length === 0) {
      return (
        <div className="select-text p-4 text-xs">
          <div
            style={{ fontSize: `${editorFontPx}px` }}
            className="rounded-md border border-success/40 bg-success/10 px-3 py-2 font-mono text-success"
          >
            {res.message} ({res.executionMs} ms)
          </div>
        </div>
      );
    }

    if (resultFormat === "chart") {
      return (
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center text-xs text-text-muted">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
            </div>
          }
        >
          <DbQuickChartPanel result={res} title={selectedObj?.name || dbTab.name} />
        </Suspense>
      );
    }

    if (resultFormat === "json") {
      const jsonObj = buildJsonExportPayload(res.columns, res.rows, res.rawJson);
      return (
        <div className="h-full select-text overflow-auto p-3">
          {isMongo && Array.isArray(res.rawJson) ? (
            <div className="space-y-2">
              {res.rawJson.map((doc, idx) => (
                <div
                  key={idx}
                  style={{ fontSize: `${gridFontPx}px` }}
                  className="group relative rounded-md border border-border bg-panel p-2.5 font-mono text-text-primary"
                >
                  <button
                    type="button"
                    title={t("common.delete")}
                    onClick={() => void handleMongoDeleteDoc(doc)}
                    className="absolute right-2 top-2 hidden rounded-sm bg-app p-1 text-text-muted hover:text-error group-hover:block"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                  <pre className="select-text overflow-x-auto whitespace-pre-wrap break-all">
                    {JSON.stringify(doc, null, 2)}
                  </pre>
                </div>
              ))}
              {res.rawJson.length === 0 && (
                <div className="py-8 text-center text-xs text-text-muted">{t("db.noRows")}</div>
              )}
            </div>
          ) : (
            <pre
              style={{ fontSize: `${gridFontPx}px` }}
              className="select-text whitespace-pre-wrap break-all rounded-md border border-border bg-panel p-3 font-mono text-text-primary"
            >
              {JSON.stringify(jsonObj, null, 2)}
            </pre>
          )}
        </div>
      );
    }

    const editable = canEditSqlTable && res === previewResult && !previewStaleReason;
    if (res.columns.length === 0 || (res.rows.length === 0 && !(editable && insertedRows.length > 0))) {
      return (
        <div className="flex h-full items-center justify-center text-xs text-text-muted">
          {t("db.noRows")}
        </div>
      );
    }

    const { displayedRows, origIdxs } = computeDisplayedGridRows(
      res.columns,
      res.rows,
      gridFilter,
      sortCol,
      sortDir
    );
    const indexedRows = displayedRows.map((row, idx) => ({ row, origIdx: origIdxs[idx]! }));

    const displayRes: DbQueryResult = {
      ...res,
      rows: displayedRows,
    };
    displayedOrigIdxsRef.current = origIdxs;

    const toggleSort = (cIdx: number) => {
      if (sortCol !== cIdx) {
        setSortCol(cIdx);
        setSortDir("asc");
      } else if (sortDir === "asc") {
        setSortDir("desc");
      } else {
        setSortCol(null);
      }
    };

    // editable is computed above to allow rendering insertedRows on empty tables (#13)
    const isDataTab = res === previewResult;
    const curHiddenCols = isDataTab ? hiddenCols : queryHiddenCols;
    const curFrozenCols = isDataTab ? frozenCols : queryFrozenCols;
    const visibleColEntries = computeVisibleColumnEntries(
      res.columns,
      curHiddenCols,
      curFrozenCols
    );
    const hiddenSet = new Set(curHiddenCols);
    const effectiveFrozen = curFrozenCols.filter(
      (name) => !hiddenSet.has(name) && res.columns.includes(name)
    ).length;

    // Precompute sticky left offsets for frozen columns
    const ROW_NUM_W = 44;
    const frozenLefts: number[] = [];
    let runningLeft = ROW_NUM_W;
    for (let i = 0; i < effectiveFrozen; i++) {
      frozenLefts.push(runningLeft);
      const colName = visibleColEntries[i]!.name;
      runningLeft += colWidths[colName] ?? 140;
    }

    const startColResize = (colName: string, currentW: number, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      document.body.style.cursor = "col-resize";
      const onMove = (ev: MouseEvent) => {
        const nextW = Math.min(640, Math.max(64, Math.round(currentW + (ev.clientX - startX))));
        setColWidths((prev) => ({ ...prev, [colName]: nextW }));
      };
      const onUp = () => {
        document.body.style.cursor = "";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };

    const autoFitCol = (colName: string, origColIdx: number) => {
      autoFitColumnWidth(res, colName, origColIdx);
    };

    const handleGridPaste = (e: React.ClipboardEvent) => {
      if (!editable || committingEditsRef.current) return;
      // Don't hijack paste inside an active cell input
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      const text = e.clipboardData?.getData("text/plain") ?? "";
      const html = e.clipboardData?.getData("text/html") ?? "";
      const typedMatrix = resolveInternalPasteMatrix(text, lastInternalGridClipboard, html);
      if (!typedMatrix && text === "") return;
      const matrix = typedMatrix ? [] : parseClipboardTsv(text);
      if (!typedMatrix && matrix.length === 0) return;
      e.preventDefault();

      const selectedVisEntry = normSel ? visibleColEntries[normSel.minC] : null;
      const pastePlan = buildGridPasteDrafts({
        matrix,
        typedMatrix,
        allColumns: res.columns,
        visibleColEntries,
        selectedOrigColIdx: selectedVisEntry ? selectedVisEntry.origColIdx : null,
        treatFirstRowAsHeader: pasteFirstRowAsHeader,
        emptyExternalAsNull: pasteEmptyAsNull,
      });
      if (pastePlan.error) {
        pushToast("warning", pastePlan.error);
        return;
      }
      if (pastePlan.drafts.length > 0) {
        setInsertedRows((prev) => [...pastePlan.drafts, ...prev]);
        const notes: string[] = [];
        if (pastePlan.unmatchedHeaders.length > 0) {
          notes.push(`未匹配列名已忽略：${pastePlan.unmatchedHeaders.join(", ")}`);
        }
        if (pastePlan.overflowCols > 0) {
          notes.push(`有 ${pastePlan.overflowCols} 列超出当前可见列范围已忽略`);
        }
        if (notes.length > 0) {
          pushToast(
            "warning",
            `${t("db.pastedRows", { count: pastePlan.drafts.length })}（${notes.join("；")}）`
          );
        } else {
          pushToast("success", t("db.pastedRows", { count: pastePlan.drafts.length }));
        }
      }
    };

    const estRowHeight = Math.max(24, Math.round(gridFontPx * 1.55 + cellPadY * 2 + 2));
    const useVirtual = indexedRows.length > 80;
    const overscan = 14;
    const visibleCount = Math.ceil(Math.max(300, gridViewportHeight) / estRowHeight) + overscan * 2;
    const vStart = useVirtual
      ? Math.max(0, Math.floor(gridScrollTop / estRowHeight) - overscan)
      : 0;
    const vEnd = useVirtual ? Math.min(indexedRows.length, vStart + visibleCount) : indexedRows.length;
    const topSpacerPx = useVirtual ? vStart * estRowHeight : 0;
    const bottomSpacerPx = useVirtual ? Math.max(0, (indexedRows.length - vEnd) * estRowHeight) : 0;
    const renderedSlice = useVirtual ? indexedRows.slice(vStart, vEnd) : indexedRows;

    return (
      <div
        ref={gridContainerRef}
        tabIndex={0}
        onPaste={handleGridPaste}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.clientHeight > 0 && Math.abs(el.clientHeight - gridViewportHeight) > 20) {
            setGridViewportHeight(el.clientHeight);
          }
          setGridScrollTop(el.scrollTop);
        }}
        onKeyDown={(e) => handleGridKeyDown(e, displayRes, visibleColEntries)}
        className="relative h-full select-none overflow-auto focus:outline-none"
      >
        <table
          style={{ fontSize: `${gridFontPx}px` }}
          className="w-full border-collapse text-left font-mono"
        >
          <thead className="sticky top-0 z-20 bg-sidebar text-text-secondary">
            <tr>
              <th
                title={`${t("db.selectAll")} · ${t("db.headerContextTip")}`}
                onClick={() =>
                  setCellSelection({
                    startRow: 0,
                    startCol: 0,
                    endRow: Math.max(0, displayRes.rows.length - 1),
                    endCol: Math.max(0, visibleColEntries.length - 1),
                  })
                }
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setGridContextMenu(null);
                  setHeaderContextMenu({
                    x: e.clientX,
                    y: e.clientY,
                    isDataTab,
                    colName: null,
                    origColIdx: null,
                    visIdx: null,
                    allColumns: res.columns,
                    visibleColNames: visibleColEntries.map((c) => c.name),
                  });
                }}
                style={{
                  padding: `${cellPadY}px ${cellPadX}px`,
                  width: ROW_NUM_W,
                  minWidth: ROW_NUM_W,
                  position: effectiveFrozen > 0 ? "sticky" : undefined,
                  left: effectiveFrozen > 0 ? 0 : undefined,
                  zIndex: effectiveFrozen > 0 ? 30 : undefined,
                }}
                className="cursor-pointer border-b border-r border-border bg-sidebar text-center text-[10px] text-text-muted hover:bg-hover hover:text-accent"
              >
                #
              </th>
              {visibleColEntries.map(({ name: col, origColIdx }, visIdx) => {
                const colSelected =
                  normSel !== null && visIdx >= normSel.minC && visIdx <= normSel.maxC;
                const isSorted = sortCol === origColIdx;
                const isFrozen = visIdx < effectiveFrozen;
                const isLastFrozen = isFrozen && visIdx === effectiveFrozen - 1;
                const customW = colWidths[col] ?? (isFrozen ? 140 : undefined);
                return (
                  <th
                    key={col}
                    title={`${col} · ${t("db.headerContextTip")}`}
                    onClick={() =>
                      setCellSelection({
                        startRow: 0,
                        startCol: visIdx,
                        endRow: Math.max(0, displayRes.rows.length - 1),
                        endCol: visIdx,
                      })
                    }
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setGridContextMenu(null);
                      setHeaderContextMenu({
                        x: e.clientX,
                        y: e.clientY,
                        isDataTab,
                        colName: col,
                        origColIdx,
                        visIdx,
                        allColumns: res.columns,
                        visibleColNames: visibleColEntries.map((c) => c.name),
                      });
                    }}
                    style={{
                      padding: `${cellPadY}px ${cellPadX}px`,
                      width: customW,
                      minWidth: customW ?? 88,
                      maxWidth: customW ?? 280,
                      position: isFrozen ? "sticky" : "relative",
                      left: isFrozen ? frozenLefts[visIdx] : undefined,
                      zIndex: isFrozen ? 30 : undefined,
                      boxShadow: isLastFrozen
                        ? "2px 0 6px -2px rgba(0, 0, 0, 0.35)"
                        : undefined,
                    }}
                    className={`group/colhdr cursor-pointer border-b border-r border-border bg-sidebar font-semibold hover:bg-hover ${
                      colSelected ? "bg-accent/15 text-accent" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5 pr-1">
                      <span className="flex min-w-0 items-center gap-1">
                        {isFrozen && <Pin className="h-3 w-3 shrink-0 text-accent" />}
                        <span className="truncate">{col}</span>
                      </span>
                      <button
                        type="button"
                        title={t("db.sortColTip")}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSort(origColIdx);
                        }}
                        className={`shrink-0 rounded-sm p-0.5 hover:bg-panel ${
                          isSorted ? "text-accent" : "text-text-muted/60 hover:text-text-primary"
                        }`}
                      >
                        {isSorted ? (
                          sortDir === "asc" ? (
                            <ArrowUp className="h-3 w-3" />
                          ) : (
                            <ArrowDown className="h-3 w-3" />
                          )
                        ) : (
                          <ArrowUpDown className="h-3 w-3" />
                        )}
                      </button>
                    </div>
                    {/* Draggable column width resize handle (double-click to auto-fit) */}
                    <div
                      role="separator"
                      title={t("db.colResizeTip")}
                      onMouseDown={(e) => {
                        const thW =
                          e.currentTarget.parentElement?.getBoundingClientRect().width ?? 140;
                        startColResize(col, customW ?? thW, e);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        autoFitCol(col, origColIdx);
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="absolute bottom-0 right-0 top-0 w-1.5 cursor-col-resize bg-transparent hover:bg-accent/60"
                    />
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {/* Newly inserted draft rows (SQL editable mode) */}
            {editable &&
              insertedRows.map((draftRow, insIdx) => (
                <tr
                  key={`ins-${insIdx}`}
                  style={{
                    backgroundColor: "color-mix(in srgb, var(--success) 10%, transparent)",
                  }}
                  className="border-b border-border/60"
                >
                  <td
                    style={{
                      padding: `${cellPadY}px ${cellPadX}px`,
                      position: effectiveFrozen > 0 ? "sticky" : undefined,
                      left: effectiveFrozen > 0 ? 0 : undefined,
                      zIndex: effectiveFrozen > 0 ? 15 : undefined,
                    }}
                    className="border-r border-border/50 bg-sidebar text-center text-[10px] font-bold text-success"
                  >
                    <button
                      type="button"
                      title={t("common.delete")}
                      onClick={() =>
                        setInsertedRows((prev) => prev.filter((_, idx) => idx !== insIdx))
                      }
                      className="hover:text-error"
                    >
                      +{insIdx + 1}
                    </button>
                  </td>
                  {visibleColEntries.map(({ name: colName }, visIdx) => {
                    const isFrozen = visIdx < effectiveFrozen;
                    const hasKey =
                      Object.prototype.hasOwnProperty.call(draftRow, colName) &&
                      draftRow[colName] !== undefined;
                    const decoded = hasKey ? decodeGridDraftValue(draftRow[colName]!) : null;
                    const isNullCell = decoded?.isNull === true;
                    const isEmptyStrCell = hasKey && !isNullCell && decoded?.text === "";
                    return (
                      <td
                        key={colName}
                        style={{
                          padding: "2px 4px",
                          position: isFrozen ? "sticky" : undefined,
                          left: isFrozen ? frozenLefts[visIdx] : undefined,
                          zIndex: isFrozen ? 15 : undefined,
                        }}
                        className="border-r border-border/50 bg-app"
                      >
                        <div className="flex items-center gap-0.5">
                          <input
                            type="text"
                            disabled={committingEdits}
                            value={decoded && !decoded.isNull ? decoded.text : ""}
                            placeholder={
                              !hasKey
                                ? "DEFAULT"
                                : isNullCell
                                  ? "NULL"
                                  : isEmptyStrCell
                                    ? '""'
                                    : ""
                            }
                            onChange={(e) => {
                              if (committingEditsRef.current) return;
                              const v = e.target.value;
                              const encoded =
                                v.trim().toUpperCase() === "NULL" ? encodeGridLiteral(v) : v;
                              setInsertedRows((prev) =>
                                prev.map((r, idx) =>
                                  idx === insIdx ? { ...r, [colName]: encoded } : r
                                )
                              );
                            }}
                            className={`w-full min-w-[54px] select-text rounded-sm border bg-app px-1.5 py-0.5 font-mono focus:border-accent focus:outline-none disabled:opacity-50 ${
                              isNullCell
                                ? "border-warning/50 italic text-text-muted"
                                : "border-success/40 text-text-primary"
                            }`}
                          />
                          <button
                            type="button"
                            disabled={committingEdits}
                            title={isNullCell ? "当前为 SQL NULL" : "设为 SQL NULL"}
                            onClick={() => {
                              if (committingEditsRef.current) return;
                              setInsertedRows((prev) =>
                                prev.map((r, idx) =>
                                  idx === insIdx
                                    ? {
                                        ...r,
                                        [colName]: isNullCell ? "" : GRID_NULL_SENTINEL,
                                      }
                                    : r
                                )
                              );
                            }}
                            className={`shrink-0 rounded-sm border px-1 py-0.5 font-mono text-[9px] leading-none disabled:opacity-40 ${
                              isNullCell
                                ? "border-warning bg-warning/20 text-warning"
                                : "border-border text-text-muted hover:bg-hover hover:text-text-primary"
                            }`}
                          >
                            NULL
                          </button>
                          {hasKey && (
                            <button
                              type="button"
                              disabled={committingEdits}
                              title="恢复未设置（使用数据库 DEFAULT）"
                              onClick={() => {
                                if (committingEditsRef.current) return;
                                setInsertedRows((prev) =>
                                  prev.map((r, idx) => {
                                    if (idx !== insIdx) return r;
                                    const next = { ...r };
                                    delete next[colName];
                                    return next;
                                  })
                                );
                              }}
                              className="shrink-0 rounded-sm border border-border px-1 py-0.5 font-mono text-[9px] leading-none text-text-muted hover:bg-hover hover:text-text-primary disabled:opacity-40"
                            >
                              DEF
                            </button>
                          )}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}

            {topSpacerPx > 0 && (
              <tr aria-hidden="true">
                <td colSpan={visibleColEntries.length + 1} style={{ height: topSpacerPx, padding: 0 }} />
              </tr>
            )}

            {renderedSlice.map(({ row, origIdx }, sliceIdx) => {
              const rIdx = vStart + sliceIdx;
              const rowSelected =
                normSel !== null && rIdx >= normSel.minR && rIdx <= normSel.maxR;
              const isDeleted = editable && deletedRowIdxs.includes(origIdx);
              const isFkMatched = res === previewResult && fkMatchedRowOrigIdx === origIdx;
              return (
                <tr
                  key={origIdx}
                  style={
                    isDeleted
                      ? { backgroundColor: "color-mix(in srgb, var(--error) 12%, transparent)" }
                      : isFkMatched
                        ? {
                            backgroundColor: "color-mix(in srgb, var(--accent) 16%, transparent)",
                            boxShadow: "inset 3px 0 0 0 var(--accent)",
                          }
                        : undefined
                  }
                  className={`border-b border-border/50 hover:bg-hover/40 ${
                    isDeleted ? "line-through opacity-70" : ""
                  }`}
                >
                  <td
                    onClick={() => {
                      setCellSelection({
                        startRow: rIdx,
                        startCol: 0,
                        endRow: rIdx,
                        endCol: Math.max(0, visibleColEntries.length - 1),
                      });
                      if (res === previewResult && inspectorRowOrigIdx !== null) {
                        setInspectorRowOrigIdx(origIdx);
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (res === previewResult) {
                        setCellSelection({
                          startRow: rIdx,
                          startCol: 0,
                          endRow: rIdx,
                          endCol: Math.max(0, visibleColEntries.length - 1),
                        });
                        setInspectorRowOrigIdx(origIdx);
                      }
                    }}
                    title={t("db.rowInspector")}
                    style={{
                      padding: `${cellPadY}px ${cellPadX}px`,
                      position: effectiveFrozen > 0 ? "sticky" : undefined,
                      left: effectiveFrozen > 0 ? 0 : undefined,
                      zIndex: effectiveFrozen > 0 ? 15 : undefined,
                    }}
                    className={`group/rownum cursor-pointer border-r border-border/50 bg-sidebar text-center text-[10px] hover:bg-hover ${
                      rowSelected || inspectorRowOrigIdx === origIdx
                        ? "bg-accent/15 font-semibold text-accent"
                        : "text-text-muted"
                    }`}
                  >
                    <div className="inline-flex items-center justify-center gap-1">
                      <span>{page * pageSize + origIdx + 1}</span>
                      {res === previewResult && (
                        <button
                          type="button"
                          title={t("db.rowInspector")}
                          onClick={(e) => {
                            e.stopPropagation();
                            setCellSelection({
                              startRow: rIdx,
                              startCol: 0,
                              endRow: rIdx,
                              endCol: Math.max(0, visibleColEntries.length - 1),
                            });
                            setInspectorRowOrigIdx(origIdx);
                          }}
                          className="hidden rounded-sm text-accent hover:text-accent-hover group-hover/rownum:inline-flex"
                        >
                          <PanelRightOpen className="h-2.5 w-2.5" />
                        </button>
                      )}
                    </div>
                  </td>
                  {visibleColEntries.map(({ name: colName, origColIdx: cIdx }, visIdx) => {
                    const cell = row[cIdx];
                    const editKey = `${origIdx}:${cIdx}`;
                    const hasEdit = editable && editKey in editedCells;
                    const decodedEdit = hasEdit ? decodeGridDraftValue(editedCells[editKey]!) : null;
                    const displayVal = hasEdit
                      ? decodedEdit?.isNull
                        ? null
                        : decodedEdit?.text ?? ""
                      : cell;
                    const isNull = hasEdit
                      ? Boolean(decodedEdit?.isNull)
                      : cell === null || cell === undefined;
                    const text = hasEdit
                      ? decodedEdit?.isNull
                        ? "NULL"
                        : decodedEdit?.text ?? ""
                      : formatCell(cell);
                    const fkGroups =
                      isSql && res === previewResult && !isNull
                        ? fkGroupsByCol.get(colName.toLowerCase())
                        : undefined;
                    const isEditingThis =
                      editable &&
                      editingCell?.rowOrigIdx === origIdx &&
                      editingCell?.colIdx === cIdx;
                    const inSelection =
                      normSel !== null &&
                      rIdx >= normSel.minR &&
                      rIdx <= normSel.maxR &&
                      visIdx >= normSel.minC &&
                      visIdx <= normSel.maxC;
                    const isFrozen = visIdx < effectiveFrozen;
                    const isLastFrozen = isFrozen && visIdx === effectiveFrozen - 1;
                    const customW = colWidths[colName] ?? (isFrozen ? 140 : undefined);
                    const boxShadows: string[] = [];
                    if (inSelection && normSel) {
                      if (rIdx === normSel.minR) boxShadows.push("inset 0 1.5px 0 0 var(--accent)");
                      if (rIdx === normSel.maxR) boxShadows.push("inset 0 -1.5px 0 0 var(--accent)");
                      if (visIdx === normSel.minC) boxShadows.push("inset 1.5px 0 0 0 var(--accent)");
                      if (visIdx === normSel.maxC) boxShadows.push("inset -1.5px 0 0 0 var(--accent)");
                    }
                    if (isLastFrozen) {
                      boxShadows.push("2px 0 6px -2px rgba(0, 0, 0, 0.35)");
                    }

                    return (
                      <td
                        key={cIdx}
                        title={text}
                        onMouseDown={(e) => {
                          if (e.button !== 0 || isEditingThis) return;
                          e.currentTarget.closest<HTMLElement>("[tabindex]")?.focus();
                          setGridContextMenu(null);
                          setHeaderContextMenu(null);
                          if (e.shiftKey && cellSelection) {
                            setCellSelection({
                              ...cellSelection,
                              endRow: rIdx,
                              endCol: visIdx,
                            });
                          } else {
                            isDraggingCellsRef.current = true;
                            setCellSelection({
                              startRow: rIdx,
                              startCol: visIdx,
                              endRow: rIdx,
                              endCol: visIdx,
                            });
                          }
                          if (res === previewResult && inspectorRowOrigIdx !== null) {
                            setInspectorRowOrigIdx(origIdx);
                          }
                        }}
                        onMouseEnter={() => {
                          if (!isDraggingCellsRef.current) return;
                          setCellSelection((prev) =>
                            prev ? { ...prev, endRow: rIdx, endCol: visIdx } : prev
                          );
                          if (res === previewResult && inspectorRowOrigIdx !== null) {
                            setInspectorRowOrigIdx(origIdx);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setHeaderContextMenu(null);
                          if (!inSelection) {
                            setCellSelection({
                              startRow: rIdx,
                              startCol: visIdx,
                              endRow: rIdx,
                              endCol: visIdx,
                            });
                          }
                          if (res === previewResult && inspectorRowOrigIdx !== null) {
                            setInspectorRowOrigIdx(origIdx);
                          }
                          setGridContextMenu({ x: e.clientX, y: e.clientY });
                        }}
                        onDoubleClick={() => {
                          if (editable && !isDeleted) {
                            if (!canMutateExistingRows) {
                              pushToast(
                                "warning",
                                "当前表无主键或唯一索引，已禁用单行单元格修改以防误更新重复行（请使用 SQL 编辑器明确条件更新）。"
                              );
                              return;
                            }
                            if (
                              !canLocateGridRow(
                                res.rows[origIdx],
                                res.columns,
                                candidateIdentityKeySets
                              )
                            ) {
                              pushToast(
                                "warning",
                                `第 ${origIdx + 1} 行的唯一标识键包含 NULL，无法可靠定位单行，已禁用行内修改。`
                              );
                              return;
                            }
                            if (hasEdit) {
                              const decoded = decodeGridDraftValue(editedCells[editKey]!);
                              setEditingCell({
                                rowOrigIdx: origIdx,
                                colIdx: cIdx,
                                value: decoded.text,
                                isNull: decoded.isNull,
                              });
                            } else if (cell === null || cell === undefined) {
                              setEditingCell({
                                rowOrigIdx: origIdx,
                                colIdx: cIdx,
                                value: "",
                                isNull: true,
                              });
                            } else {
                              setEditingCell({
                                rowOrigIdx: origIdx,
                                colIdx: cIdx,
                                value: formatCopyCell(cell),
                                isNull: false,
                              });
                            }
                            return;
                          }
                          void navigator.clipboard
                            .writeText(formatCopyCell(displayVal))
                            .then(() => {
                              pushToast("info", t("db.copiedResult"));
                            })
                            .catch(() => {
                              pushToast("error", t("db.copyFailed"));
                            });
                        }}
                        style={{
                          padding: isEditingThis ? "2px 4px" : `${cellPadY}px ${cellPadX}px`,
                          width: customW,
                          minWidth: customW,
                          maxWidth: customW ?? 340,
                          position: isFrozen ? "sticky" : undefined,
                          left: isFrozen ? frozenLefts[visIdx] : undefined,
                          zIndex: isFrozen ? 15 : undefined,
                          boxShadow: boxShadows.length > 0 ? boxShadows.join(", ") : undefined,
                          backgroundColor: hasEdit
                            ? "color-mix(in srgb, var(--warning) 20%, var(--bg-app))"
                            : inSelection
                              ? "color-mix(in srgb, var(--accent) 20%, var(--bg-app))"
                              : isFrozen
                                ? "var(--bg-app)"
                                : undefined,
                        }}
                        className={`cursor-cell truncate border-r border-border/50 ${
                          isNull
                            ? "italic text-text-muted"
                            : typeof displayVal === "number"
                              ? "text-accent"
                              : "text-text-primary"
                        }`}
                      >
                        {isEditingThis ? (
                          <div className="flex items-center gap-0.5">
                            <input
                              autoFocus
                              type="text"
                              value={editingCell.isNull ? "" : editingCell.value}
                              placeholder={editingCell.isNull ? "NULL" : '""'}
                              onChange={(e) =>
                                setEditingCell({
                                  ...editingCell,
                                  value: e.target.value,
                                  isNull: false,
                                })
                              }
                              onBlur={() => {
                                if (committingEditsRef.current) {
                                  setEditingCell(null);
                                  return;
                                }
                                setEditedCells((prev) =>
                                  mergeEditingCellIntoEditedCells(prev, editingCell, res.rows)
                                );
                                setEditingCell(null);
                              }}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === "Enter") {
                                  (e.currentTarget as HTMLInputElement).blur();
                                } else if (e.key === "Escape") {
                                  setEditingCell(null);
                                }
                              }}
                              className={`w-full min-w-[64px] select-text rounded-sm border border-accent bg-app px-1.5 py-0.5 font-mono focus:outline-none ${
                                editingCell.isNull
                                  ? "italic text-text-muted"
                                  : "text-text-primary"
                              }`}
                            />
                            <button
                              type="button"
                              title={editingCell.isNull ? "取消 NULL，输入文本" : "设为 SQL NULL"}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() =>
                                setEditingCell((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        isNull: !prev.isNull,
                                        value: prev.isNull ? prev.value : "",
                                      }
                                    : null
                                )
                              }
                              className={`shrink-0 rounded-sm border px-1 py-0.5 font-mono text-[9px] leading-none ${
                                editingCell.isNull
                                  ? "border-warning bg-warning/20 text-warning"
                                  : "border-border text-text-muted hover:bg-hover hover:text-text-primary"
                              }`}
                            >
                              NULL
                            </button>
                          </div>
                        ) : fkGroups && fkGroups.length > 0 ? (
                          <div className="flex items-center justify-between gap-1">
                            <span className="truncate">{text}</span>
                            <div className="flex shrink-0 items-center gap-0.5">
                              {fkGroups.map((grp) => {
                                const pairs = buildForeignKeyMatchPairs(grp, res.columns, row);
                                if (!pairs) return null;
                                const targetLabel = `${
                                  grp.refSchema ? `${grp.refSchema}.` : ""
                                }${grp.refTable}(${grp.columns.map((c) => c.refColumn).join(", ")})`;
                                return (
                                  <button
                                    key={`${grp.name}-${grp.refTable}`}
                                    type="button"
                                    title={`FK → ${targetLabel}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleJumpForeignKey(grp, pairs);
                                    }}
                                    className="inline-flex shrink-0 items-center gap-0.5 rounded-sm bg-accent/15 px-1 py-0.5 text-[9px] font-semibold text-accent hover:bg-accent hover:text-white"
                                  >
                                    <ExternalLink className="h-2.5 w-2.5" />
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ) : (
                          text
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}

            {bottomSpacerPx > 0 && (
              <tr aria-hidden="true">
                <td colSpan={visibleColEntries.length + 1} style={{ height: bottomSpacerPx, padding: 0 }} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className="db-workbench relative flex h-full w-full flex-col overflow-hidden bg-app text-xs"
    >
      {/* Floating Zoom HUD (bottom-right to avoid overlapping toolbar controls) */}
      {zoomToastVisible && (
        <div className="pointer-events-none absolute bottom-3 right-4 z-30 rounded-md border border-border bg-panel/95 px-2.5 py-1 font-mono text-[11px] font-medium text-text-primary shadow-lg">
          {zoomPercent}%
        </div>
      )}

      {/* Right-click Context Menu for Table Column Header (Freeze / Hide Columns) */}
      {headerContextMenu &&
        (() => {
          const menuFrozen = headerContextMenu.isDataTab ? frozenCols : queryFrozenCols;
          const menuHidden = headerContextMenu.isDataTab ? hiddenCols : queryHiddenCols;
          const setMenuFrozen = headerContextMenu.isDataTab ? setFrozenCols : setQueryFrozenCols;
          const setMenuHidden = headerContextMenu.isDataTab ? setHiddenCols : setQueryHiddenCols;
          const targetRes = headerContextMenu.isDataTab ? previewResult : queryResult;
          const colName = headerContextMenu.colName;
          const isColFrozen = colName !== null && menuFrozen.includes(colName);
          const visibleCount = headerContextMenu.visibleColNames.length;
          const effectiveMenuFrozenCount = headerContextMenu.visibleColNames.filter((n) =>
            menuFrozen.includes(n)
          ).length;
          const hiddenInTable = menuHidden.filter((n) =>
            headerContextMenu.allColumns.includes(n)
          );
          const menuLeft = Math.max(8, Math.min(headerContextMenu.x, window.innerWidth - 236));
          const menuTop = Math.max(8, Math.min(headerContextMenu.y, window.innerHeight - 320));

          return (
            <div
              style={{ left: menuLeft, top: menuTop }}
              onClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.preventDefault()}
              className="fixed z-[95] min-w-[216px] max-w-[260px] rounded-md border border-border bg-panel p-1 text-xs shadow-2xl"
            >
              {colName !== null && (
                <div className="mb-1 flex items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1">
                  <span className="truncate font-mono text-[11px] font-semibold text-text-primary">
                    {colName}
                  </span>
                  {isColFrozen && (
                    <span className="shrink-0 rounded-sm bg-accent/15 px-1 py-0.5 text-[9.5px] font-medium text-accent">
                      <Pin className="inline h-2.5 w-2.5" />
                    </span>
                  )}
                </div>
              )}

              {colName !== null && (
                <>
                  {isColFrozen ? (
                    <button
                      type="button"
                      onClick={() => {
                        setMenuFrozen((prev) => prev.filter((c) => c !== colName));
                        setCellSelection(null);
                        setHeaderContextMenu(null);
                      }}
                      className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
                    >
                      <PinOff className="h-3.5 w-3.5 text-warning" />
                      <span>{t("db.unfreezeThisCol")}</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setMenuFrozen((prev) =>
                            prev.includes(colName) ? prev : [...prev, colName]
                          );
                          setCellSelection(null);
                          setHeaderContextMenu(null);
                        }}
                        className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
                      >
                        <Pin className="h-3.5 w-3.5 text-accent" />
                        <span>{t("db.freezeThisCol")}</span>
                      </button>
                      {headerContextMenu.visIdx !== null &&
                        headerContextMenu.visIdx > effectiveMenuFrozenCount && (
                          <button
                            type="button"
                            onClick={() => {
                              const upTo = headerContextMenu.visibleColNames.slice(
                                0,
                                headerContextMenu.visIdx! + 1
                              );
                              setMenuFrozen(upTo);
                              setCellSelection(null);
                              setHeaderContextMenu(null);
                            }}
                            className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-secondary hover:bg-hover hover:text-text-primary"
                          >
                            <Pin className="h-3.5 w-3.5 text-accent/80" />
                            <span>
                              {t("db.freezeUpToCol", {
                                count: headerContextMenu.visIdx + 1,
                              })}
                            </span>
                          </button>
                        )}
                    </>
                  )}
                </>
              )}

              {effectiveMenuFrozenCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuFrozen([]);
                    setCellSelection(null);
                    setHeaderContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-secondary hover:bg-hover hover:text-text-primary"
                >
                  <PinOff className="h-3.5 w-3.5 text-text-muted" />
                  <span>{t("db.unfreezeAllCols", { count: effectiveMenuFrozenCount })}</span>
                </button>
              )}

              {(colName !== null || effectiveMenuFrozenCount > 0) &&
                (colName !== null || hiddenInTable.length > 0) && (
                  <div className="my-1 h-px bg-border" />
                )}

              {colName !== null && (
                <button
                  type="button"
                  disabled={visibleCount <= 1}
                  onClick={() => {
                    if (visibleCount <= 1) return;
                    setMenuFrozen((prev) => prev.filter((c) => c !== colName));
                    setMenuHidden((prev) =>
                      prev.includes(colName) ? prev : [...prev, colName]
                    );
                    setCellSelection(null);
                    setHeaderContextMenu(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <EyeOff className="h-3.5 w-3.5 text-text-secondary" />
                  <span>{t("db.hideThisCol")}</span>
                </button>
              )}

              {hiddenInTable.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setMenuHidden([]);
                      setCellSelection(null);
                      setHeaderContextMenu(null);
                    }}
                    className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-accent hover:bg-hover"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    <span>{t("db.showAllCols", { count: hiddenInTable.length })}</span>
                  </button>
                  <div className="mt-1 border-t border-border/60 pt-1">
                    <div className="px-2.5 py-0.5 text-[10px] font-medium text-text-muted">
                      {t("db.hiddenColsList")}
                    </div>
                    <div className="max-h-36 overflow-y-auto">
                      {hiddenInTable.map((hCol) => (
                        <button
                          key={hCol}
                          type="button"
                          onClick={() => {
                            setMenuHidden((prev) => prev.filter((c) => c !== hCol));
                            setCellSelection(null);
                            setHeaderContextMenu(null);
                          }}
                          className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1 text-left font-mono text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
                        >
                          <Eye className="h-3 w-3 shrink-0 text-text-muted" />
                          <span className="truncate">{hCol}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {colName !== null && headerContextMenu.origColIdx !== null && targetRes && (
                <>
                  <div className="my-1 h-px bg-border" />
                  <button
                    type="button"
                    onClick={() => {
                      autoFitColumnWidth(targetRes, colName, headerContextMenu.origColIdx!);
                      setHeaderContextMenu(null);
                    }}
                    className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-secondary hover:bg-hover hover:text-text-primary"
                  >
                    <ArrowLeftRight className="h-3.5 w-3.5" />
                    <span>{t("db.autoFitCol")}</span>
                  </button>
                </>
              )}

              {colName === null && effectiveMenuFrozenCount === 0 && hiddenInTable.length === 0 && (
                <div className="px-2.5 py-1.5 text-[11px] text-text-muted">
                  {t("db.headerContextTip")}
                </div>
              )}
            </div>
          );
        })()}

      {/* Right-click Context Menu for Selected Cells */}
      {gridContextMenu && activeGridResult && (
        <div
          style={{ left: gridContextMenu.x, top: gridContextMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-[90] min-w-[190px] rounded-md border border-border bg-panel p-1 text-xs shadow-2xl"
        >
          <button
            type="button"
            onClick={() => {
              void copySelection(activeGridResult, "tsv");
              setGridContextMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
          >
            <Copy className="h-3.5 w-3.5 text-accent" />
            <span>{t("db.copyTsv")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              void copySelection(activeGridResult, "csv");
              setGridContextMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
          >
            <Download className="h-3.5 w-3.5 text-text-secondary" />
            <span>{t("db.copyCsv")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              void copySelection(activeGridResult, "json");
              setGridContextMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
          >
            <FileJson className="h-3.5 w-3.5 text-text-secondary" />
            <span>{t("db.copyJson")}</span>
          </button>
          <div className="my-1 h-px bg-border" />
          <button
            type="button"
            onClick={() => {
              setCellSelection({
                startRow: 0,
                startCol: 0,
                endRow: Math.max(0, activeGridResult.rows.length - 1),
                endCol: Math.max(0, activeVisibleColEntries.length - 1),
              });
              setGridContextMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <Table2 className="h-3.5 w-3.5" />
            <span>{t("db.selectAll")}</span>
          </button>
        </div>
      )}

      {/* Environment Warning Top Strip (PROD / STAGING) */}
      {envMeta && (envMeta.id === "prod" || envMeta.id === "staging") && (
        <div
          className="h-[2.5px] w-full shrink-0"
          style={{ backgroundColor: envMeta.color }}
        />
      )}

      {/* Top Workbench Bar */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-sidebar px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="rounded-sm px-1.5 py-0.5 text-[10px] font-bold text-white"
            style={{ backgroundColor: meta.badgeColor }}
          >
            {meta.name}
          </span>
          {envMeta && (
            <span
              className="rounded-sm px-1.5 py-0.5 text-[9.5px] font-bold text-white"
              style={{ backgroundColor: envMeta.color }}
            >
              {envMeta.shortLabel}
            </span>
          )}
          <span className="truncate font-semibold text-text-primary">{dbTab.name}</span>
          {dbTab.sshTunnelSessionId && (
            <span
              title={t("db.sshTunnelActive")}
              className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-panel px-1.5 py-0.5 text-[10px] font-medium text-accent"
            >
              <Route className="h-3 w-3" />
              <span>SSH</span>
            </span>
          )}
          {dbTab.state === "connected" &&
            dbTab.tlsInfo &&
            dbTab.tlsInfo.state !== "not_applicable" &&
            (() => {
              const tls = dbTab.tlsInfo!;
              const cipherSummary = [tls.protocolVersion, tls.cipher].filter(Boolean).join(" · ");
              const tooltipParts = [
                `${t("db.tlsConfiguredMode")}: ${formatSslModeShort(tls.configuredMode)}`,
                `${t("db.tlsEffectiveMode")}: ${formatSslModeShort(tls.effectiveMode)}`,
                cipherSummary ? `${t("db.tlsProtocolCipher")}: ${cipherSummary}` : null,
                tls.note ?? null,
              ].filter(Boolean);
              const tip = tooltipParts.join("\n");

              if (tls.state === "encrypted") {
                return (
                  <span
                    title={tip}
                    className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success"
                  >
                    <ShieldCheck className="h-3 w-3" />
                    <span>{tls.protocolVersion || "TLS"}</span>
                  </span>
                );
              }
              if (tls.state === "temporary_override") {
                return (
                  <span
                    title={tip}
                    className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning"
                  >
                    <ShieldAlert className="h-3 w-3" />
                    <span>
                      {tls.active ? t("db.tlsStatusTempTls") : t("db.tlsStatusTempPlaintext")}
                    </span>
                  </span>
                );
              }
              if (tls.state === "downgraded_plaintext") {
                return (
                  <span
                    title={tip}
                    className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning"
                  >
                    <ShieldAlert className="h-3 w-3" />
                    <span>{t("db.tlsStatusDowngraded")}</span>
                  </span>
                );
              }
              if (tls.state === "unknown") {
                return (
                  <span
                    title={tip}
                    className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-panel px-1.5 py-0.5 text-[10px] font-medium text-text-muted"
                  >
                    <ShieldAlert className="h-3 w-3" />
                    <span>{t("db.tlsStatusUnknown")}</span>
                  </span>
                );
              }
              return (
                <span
                  title={tip}
                  className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-panel px-1.5 py-0.5 text-[10px] font-medium text-text-muted"
                >
                  <ShieldOff className="h-3 w-3" />
                  <span>{t("db.tlsStatusPlaintext")}</span>
                </span>
              );
            })()}
          <span className="hidden truncate font-mono text-[11px] text-text-muted md:inline">
            {dbTab.engine === "sqlite" ? dbTab.filePath : `${dbTab.host}:${dbTab.port}`}
          </span>
          {dbTab.serverVersion && (
            <span className="hidden rounded-sm bg-panel px-1.5 py-0.5 font-mono text-[10px] text-text-secondary lg:inline">
              {dbTab.serverVersion}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {dbTab.dbId.startsWith("quick-") && (
            <button
              type="button"
              title={t("db.saveQuickConn")}
              onClick={() => {
                const now = new Date().toISOString();
                openDbModal({
                  id: "",
                  name: dbTab.name,
                  engine: dbTab.engine,
                  host: dbTab.host,
                  port: dbTab.port,
                  username: meta.defaultUser,
                  hasPassword: false,
                  database: dbTab.database,
                  filePath: dbTab.filePath ?? null,
                  useTls: false,
                  redisDb: 0,
                  sortOrder: 0,
                  createdAt: now,
                  updatedAt: now,
                });
              }}
              className="inline-flex items-center gap-1 rounded-sm bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent hover:text-white"
            >
              <BookmarkPlus className="h-3 w-3" />
              <span>{t("common.save")}</span>
            </button>
          )}
          {dbZoom !== 1 && (
            <button
              type="button"
              title={t("db.zoomResetTip")}
              onClick={() => {
                setDbZoomLive(1.0);
                flashZoomBadge();
              }}
              className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent hover:bg-accent hover:text-white"
            >
              {zoomPercent}%
            </button>
          )}

          {/* View Mode Switcher */}
          <div className="flex items-center gap-0.5 rounded-sm border border-border bg-app p-0.5">
            <button
              type="button"
              onClick={() => setActiveView("data")}
              className={`inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium ${
                activeView === "data"
                  ? "bg-hover text-accent"
                  : "text-text-secondary hover:text-text-primary"
              }`}
            >
              <Table2 className="h-3 w-3" />
              <span>{t("db.tabData")}</span>
            </button>
            {(isSql || isEs) && (
              <button
                type="button"
                onClick={() => setActiveView("structure")}
                className={`inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium ${
                  activeView === "structure"
                    ? "bg-hover text-accent"
                    : "text-text-secondary hover:text-text-primary"
                }`}
              >
                <Layers className="h-3 w-3" />
                <span>{t("db.tabStructure")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setActiveView("query")}
              className={`inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium ${
                activeView === "query"
                  ? "bg-hover text-accent"
                  : "text-text-secondary hover:text-text-primary"
              }`}
            >
              {isRedis ? <Terminal className="h-3 w-3" /> : <Code2 className="h-3 w-3" />}
              <span>{t("db.tabQuery")}</span>
            </button>
          </div>

          <button
            type="button"
            title={t("common.reconnect")}
            onClick={handleSafeReconnect}
            className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${dbTab.state === "connecting" ? "animate-spin text-accent" : ""}`}
            />
          </button>
        </div>
      </div>

      {/* Connecting / Error Banner */}
      {dbTab.state !== "connected" ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          {dbTab.state === "connecting" ? (
            <>
              <Loader2 className="h-6 w-6 animate-spin text-accent" />
              <div className="text-text-secondary">
                {t("conn.connecting")} {meta.name}...
              </div>
            </>
          ) : (
            <>
              <Database className="h-7 w-7 text-error" />
              <div className="max-w-lg select-text break-all rounded-md border border-error/40 bg-error/10 px-4 py-2.5 font-mono text-xs text-error">
                {dbTab.errorMessage || t("conn.disconnected")}
              </div>
              {(() => {
                const errKind = dbTab.tlsErrorKind ?? classifyDbTlsError(dbTab.errorMessage);
                const isSavedConn = !dbTab.dbId.startsWith("quick-");
                const policy = getTlsRecoveryPolicy(errKind, isSavedConn, isSql);
                return (
                  <>
                    {errKind === "certificate_invalid" && (
                      <div className="flex max-w-lg items-start gap-2 rounded-md border border-warning/50 bg-warning/10 px-3.5 py-2 text-left text-xs text-warning">
                        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                        <span>{t("db.tlsCertWarning")}</span>
                      </div>
                    )}
                    {errKind === "handshake_failed" && (
                      <div className="flex max-w-lg items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3.5 py-2 text-left text-xs text-warning">
                        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                        <span>{t("db.tlsHandshakeWarning")}</span>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => void reconnectDbTab(tabId)}
                        className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3.5 py-1.5 font-medium text-white hover:bg-accent-hover"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        {t("common.reconnect")}
                      </button>
                      {policy.allowTemporaryRelaxedTls && (
                        <button
                          type="button"
                          onClick={() =>
                            void reconnectDbTab(tabId, {
                              overrideSslMode: "required",
                              persistSslMode: false,
                            })
                          }
                          className="inline-flex items-center gap-1.5 rounded-md border border-warning/60 bg-warning/15 px-3.5 py-1.5 font-medium text-warning hover:bg-warning/25"
                        >
                          <ShieldAlert className="h-3.5 w-3.5" />
                          {t("db.retryRelaxedTlsOnce")}
                        </button>
                      )}
                      {policy.allowTemporaryPlaintext && (
                        <button
                          type="button"
                          onClick={() =>
                            void reconnectDbTab(tabId, {
                              overrideSslMode: "disabled",
                              persistSslMode: false,
                            })
                          }
                          className="inline-flex items-center gap-1.5 rounded-md border border-warning/60 bg-warning/15 px-3.5 py-1.5 font-medium text-warning hover:bg-warning/25"
                        >
                          <ShieldOff className="h-3.5 w-3.5" />
                          {t("db.retryWithoutTls")}
                        </button>
                      )}
                      {policy.allowPermanentDisable && (
                        <button
                          type="button"
                          onClick={() => {
                            openConfirmDialog({
                              title: t("db.retryWithoutTlsPermanentTitle"),
                              message: t("db.retryWithoutTlsPermanentMsg"),
                              confirmLabel: t("db.retryWithoutTlsPermanent"),
                              tone: "warning",
                              onConfirm: async () => {
                                await reconnectDbTab(tabId, {
                                  overrideSslMode: "disabled",
                                  persistSslMode: true,
                                });
                              },
                            });
                          }}
                          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-panel px-3 py-1.5 font-medium text-text-secondary hover:bg-hover hover:text-error"
                        >
                          {t("db.retryWithoutTlsPermanent")}
                        </button>
                      )}
                      {isSavedConn && (
                        <button
                          type="button"
                          onClick={() => {
                            const saved = useAppStore
                              .getState()
                              .dbConnections.find((c) => c.id === dbTab.dbId);
                            if (saved) openDbModal(saved);
                          }}
                          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-panel px-3 py-1.5 font-medium text-text-primary hover:bg-hover"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          {t("db.editConnSettings")}
                        </button>
                      )}
                    </div>
                  </>
                );
              })()}
            </>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Object Explorer */}
          <aside
            style={{ width: explorerWidth }}
            className="flex shrink-0 flex-col bg-sidebar"
          >
            {/* Namespace Picker */}
            <div className="space-y-1.5 border-b border-border p-2.5">
              <div className="flex items-center justify-between text-[11.5px] font-semibold uppercase tracking-wider text-text-muted">
                <span>{t("db.namespaces")}</span>
                <div className="flex items-center gap-0.5">
                  {isSql && dbTab.engine !== "sqlite" && (
                    <>
                      <button
                        type="button"
                        title={t("db.createDatabase")}
                        onClick={() => {
                          setNewDbName("");
                          setCreateDbOpen(true);
                        }}
                        className="rounded-sm p-0.5 hover:bg-hover hover:text-accent"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                      {selectedNs && (
                        <button
                          type="button"
                          title={t("db.dropDatabase")}
                          onClick={() => {
                            const target = selectedNs;
                            const sql = `DROP DATABASE ${quoteSqlIdentifier(dbTab.engine, target)};`;
                            openConfirmDialog({
                              title: t("db.dropDatabase"),
                              message: t("db.dropDatabaseConfirm", { name: target }),
                              detail: sql,
                              confirmLabel: t("common.delete"),
                              tone: "danger",
                              onConfirm: async () => {
                                try {
                                  await api.dbExecuteQuery(dbTab.runtimeId, sql, null);
                                  pushToast("success", t("db.alterSuccess"));
                                  const nextNs = await refreshNamespaces();
                                  if (nextNs && nextNs.length > 0) {
                                    setSelectedNs(nextNs[0]!.name);
                                  }
                                } catch (err) {
                                  pushToast("error", String(err));
                                }
                              },
                            });
                          }}
                          className="rounded-sm p-0.5 hover:bg-hover hover:text-error"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </>
                  )}
                  {isSql && selectedNs && (
                    <>
                      <button
                        type="button"
                        title={t("db.findInDbTitle")}
                        onClick={() => setFindInDbOpen(true)}
                        className="rounded-sm p-0.5 hover:bg-hover hover:text-accent"
                      >
                        <Search className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title={t("db.erDiagram")}
                        onClick={() => setErModalOpen(true)}
                        className="rounded-sm p-0.5 hover:bg-hover hover:text-accent"
                      >
                        <Network className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        title={t("db.dumpSqlTitle")}
                        onClick={() => setDumpModalOpen(true)}
                        className="rounded-sm p-0.5 hover:bg-hover hover:text-accent"
                      >
                        <FileCode2 className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                  {hasSystemNamespaces && (
                    <button
                      type="button"
                      title={hideSystemNs ? t("db.showSystemDbs") : t("db.hideSystemDbs")}
                      onClick={() => {
                        setHideSystemNs((prev) => {
                          const next = !prev;
                          try {
                            localStorage.setItem(HIDE_SYSTEM_NS_STORAGE_KEY, String(next));
                          } catch {
                            // ignore
                          }
                          return next;
                        });
                      }}
                      className={`rounded-sm p-0.5 hover:bg-hover ${
                        hideSystemNs
                          ? "bg-accent/15 text-accent"
                          : "text-text-muted hover:text-text-primary"
                      }`}
                    >
                      {hideSystemNs ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    title={t("common.refresh")}
                    onClick={() => {
                      void refreshNamespaces();
                      void loadObjects(selectedNs, isRedis ? redisPattern : undefined);
                    }}
                    className="rounded-sm p-0.5 hover:bg-hover hover:text-text-primary"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loadingObjects ? "animate-spin" : ""}`} />
                  </button>
                </div>
              </div>
              <select
                value={selectedNs}
                onChange={(e) => {
                  const nextNs = e.target.value;
                  guardUnsavedGridChanges(() => {
                    navReqIdRef.current += 1;
                    loadedSourceRef.current = null;
                    setLoadedSource(null);
                    setDataLoadError(null);
                    setSelectedNs(nextNs);
                    setSelectedObj(null);
                    setPreviewResult(null);
                    setColumnsSchema([]);
                    setTableIndexes([]);
                    setTableForeignKeys([]);
                    setRedisDetail(null);
                    setCellSelection(null);
                    setInspectorRowOrigIdx(null);
                    setFkBackStack([]);
                    setFkMatchedRowOrigIdx(null);
                    setServerWhere("");
                    setServerOrderBy("");
                    resetPendingEdits();
                  });
                }}
                className="w-full rounded-sm border border-border bg-app px-2 py-1.5 font-mono text-[12.5px] text-text-primary"
              >
                {visibleNamespaces.map((ns) => (
                  <option key={ns.name} value={ns.name}>
                    {ns.name}
                    {ns.meta ? ` (${ns.meta})` : ""}
                  </option>
                ))}
              </select>

              {isRedis ? (
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={redisPattern}
                    onChange={(e) => setRedisPattern(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void loadObjects(selectedNs, redisPattern);
                    }}
                    placeholder={t("db.keyPatternPlaceholder")}
                    className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-app px-2 font-mono text-xs text-text-primary"
                  />
                  <button
                    type="button"
                    onClick={() => void loadObjects(selectedNs, redisPattern)}
                    className="h-7 rounded-sm border border-border bg-panel px-2 text-xs text-text-primary hover:bg-hover"
                  >
                    {t("db.scanBtn")}
                  </button>
                </div>
              ) : (
                <div className="flex items-center rounded-sm border border-border bg-app px-2">
                  <Search className="mr-1.5 h-3.5 w-3.5 text-text-muted" />
                  <input
                    type="text"
                    value={objectFilter}
                    onChange={(e) => setObjectFilter(e.target.value)}
                    placeholder={t("common.search")}
                    className="h-7 w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
                  />
                </div>
              )}
            </div>

            {/* Object List Header */}
            <div className="flex h-8 shrink-0 items-center justify-between gap-1 border-b border-border/60 px-2.5 text-[11.5px] font-semibold uppercase tracking-wider text-text-muted">
              <span className="truncate">
                {objectSectionTitle} ({filteredObjects.length + (isSql ? filteredRoutines.length : 0)})
              </span>
              {isRedis ? (
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    title={redisViewMode === "tree" ? t("db.redisFlatView") : t("db.redisTreeView")}
                    onClick={() => setRedisViewMode((m) => (m === "tree" ? "flat" : "tree"))}
                    className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover hover:text-accent"
                  >
                    {redisViewMode === "tree" ? (
                      <List className="h-3 w-3" />
                    ) : (
                      <FolderTree className="h-3 w-3" />
                    )}
                  </button>
                  <button
                    type="button"
                    title={t("db.newKey")}
                    onClick={() => {
                      setCreatingRedisKey(true);
                      setSelectedObj(null);
                      setRedisDetail(null);
                      setRedisKeyInput("");
                      setRedisTypeInput("string");
                      setRedisTtlInput("-1");
                      setRedisValueInput("");
                      setActiveView("data");
                    }}
                    className="inline-flex items-center gap-0.5 rounded-sm bg-accent/15 px-1.5 py-0.5 text-[11px] normal-case text-accent hover:bg-accent hover:text-white"
                  >
                    <Plus className="h-3 w-3" />
                    <span>{t("db.newKey")}</span>
                  </button>
                </div>
              ) : isSql ? (
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    title={t("db.createTableTitle")}
                    onClick={() => setCreateTableOpen(true)}
                    className="inline-flex items-center gap-0.5 rounded-sm bg-accent/15 px-1.5 py-0.5 text-[10.5px] font-medium normal-case tracking-normal text-accent hover:bg-accent hover:text-white"
                  >
                    <Plus className="h-3 w-3" />
                    <span>{t("common.create")}</span>
                  </button>
                  <button
                    type="button"
                    title={t("db.importData")}
                    onClick={() => setImportModalOpen(true)}
                    className="inline-flex items-center gap-0.5 rounded-sm border border-border bg-app px-1.5 py-0.5 text-[10.5px] font-medium normal-case tracking-normal text-text-secondary hover:bg-hover hover:text-text-primary"
                  >
                    <Upload className="h-3 w-3" />
                  </button>
                </div>
              ) : isMongo ? (
                <button
                  type="button"
                  title={t("db.importData")}
                  onClick={() => setImportModalOpen(true)}
                  className="inline-flex items-center gap-1 rounded-sm bg-accent/15 px-1.5 py-0.5 text-[10.5px] font-medium normal-case tracking-normal text-accent hover:bg-accent hover:text-white"
                >
                  <Upload className="h-3 w-3" />
                  <span>{t("db.importShort")}</span>
                </button>
              ) : null}
            </div>

            {/* Object Items (Grouped SQL Tree / Redis Colon Tree / Flat List) */}
            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {isRedis && redisViewMode === "tree" && redisTreeRoot ? (
                (() => {
                  const renderRedisNodes = (node: RedisTreeNode, depth: number): React.ReactNode => {
                    const entries = Array.from(node.children.values()).sort((a, b) => {
                      const aIsDir = !a.item;
                      const bIsDir = !b.item;
                      if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
                      return a.name.localeCompare(b.name);
                    });
                    return entries.map((child) => {
                      if (child.item) {
                        const obj = child.item;
                        const isSelected =
                          selectedObj?.name === obj.name && selectedObj?.namespace === obj.namespace;
                        return (
                          <button
                            key={obj.name}
                            type="button"
                            title={obj.name}
                            style={{ paddingLeft: `${8 + depth * 14}px` }}
                            onClick={() => handleSelectObject(obj)}
                            className={`flex w-full items-center justify-between gap-1.5 rounded-sm py-1 pr-2 text-left ${
                              isSelected
                                ? "bg-accent/15 font-medium text-accent"
                                : "text-text-secondary hover:bg-hover hover:text-text-primary"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <KeyRound className="h-3 w-3 shrink-0 text-warning" />
                              <span
                                style={{ fontSize: `${explorerItemFontPx}px` }}
                                className="truncate font-mono leading-snug"
                              >
                                {child.name}
                              </span>
                            </div>
                            {obj.extra && (
                              <span className="shrink-0 rounded-sm bg-app px-1 py-0.5 font-mono text-[9.5px] uppercase text-text-muted">
                                {obj.extra}
                              </span>
                            )}
                          </button>
                        );
                      }
                      const expanded = expandedRedisNodes[child.fullPath] ?? false;
                      return (
                        <div key={`dir:${child.fullPath}`}>
                          <div
                            style={{ paddingLeft: `${6 + depth * 14}px` }}
                            className="group flex items-center justify-between gap-1 rounded-sm py-1 pr-1.5 text-text-secondary hover:bg-hover hover:text-text-primary"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedRedisNodes((prev) => ({
                                  ...prev,
                                  [child.fullPath]: !expanded,
                                }))
                              }
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                            >
                              {expanded ? (
                                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-accent" />
                              ) : (
                                <Folder className="h-3.5 w-3.5 shrink-0 text-accent/80" />
                              )}
                              <span
                                style={{ fontSize: `${explorerItemFontPx}px` }}
                                className="truncate font-mono font-medium"
                              >
                                {child.name}
                              </span>
                              <span className="shrink-0 font-mono text-[10px] text-text-muted">
                                ({child.count})
                              </span>
                            </button>
                            <button
                              type="button"
                              title={`${t("db.redisDeletePrefix")} ${child.fullPath}*`}
                              onClick={() => void handleDeleteRedisPrefix(child.fullPath)}
                              className="hidden rounded-sm p-0.5 text-text-muted hover:text-error group-hover:inline-flex"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                          {expanded && renderRedisNodes(child, depth + 1)}
                        </div>
                      );
                    });
                  };
                  return renderRedisNodes(redisTreeRoot, 0);
                })()
              ) : isSql ? (
                <div className="space-y-1">
                  {[
                    { key: "tables", label: t("db.tables"), items: sqlTables, kind: "table" as const },
                    ...(sqlViews.length > 0
                      ? [{ key: "views", label: t("db.views"), items: sqlViews, kind: "view" as const }]
                      : []),
                  ].map((sec) => {
                    const collapsed = collapsedSections[sec.key] ?? false;
                    return (
                      <div key={sec.key}>
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedSections((prev) => ({ ...prev, [sec.key]: !collapsed }))
                          }
                          className="flex w-full items-center justify-between rounded-sm px-1.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-text-muted hover:bg-hover/60 hover:text-text-primary"
                        >
                          <span className="inline-flex items-center gap-1">
                            {collapsed ? (
                              <ChevronRight className="h-3 w-3" />
                            ) : (
                              <ChevronDown className="h-3 w-3" />
                            )}
                            <span>{sec.label}</span>
                          </span>
                          <span className="font-mono text-[10px]">{sec.items.length}</span>
                        </button>
                        {!collapsed &&
                          sec.items.map((obj) => {
                            const isSelected =
                              selectedObj?.name === obj.name &&
                              selectedObj?.namespace === obj.namespace;
                            return (
                              <button
                                key={`${obj.namespace}:${obj.name}`}
                                type="button"
                                title={obj.name}
                                onClick={() => handleSelectObject(obj)}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  setObjCtxMenu({
                                    x: Math.min(e.clientX, window.innerWidth - 200),
                                    y: Math.min(e.clientY, window.innerHeight - 180),
                                    obj,
                                  });
                                }}
                                className={`flex w-full items-center justify-between gap-2 rounded-sm py-1.5 pl-4 pr-2 text-left ${
                                  isSelected
                                    ? "bg-accent/15 font-medium text-accent"
                                    : "text-text-secondary hover:bg-hover hover:text-text-primary"
                                }`}
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  {sec.kind === "view" ? (
                                    <Eye className="h-3.5 w-3.5 shrink-0 text-warning/80" />
                                  ) : (
                                    <Table2 className="h-3.5 w-3.5 shrink-0 text-accent/80" />
                                  )}
                                  <span
                                    style={{ fontSize: `${explorerItemFontPx}px` }}
                                    className="truncate font-mono leading-snug"
                                  >
                                    {obj.name}
                                  </span>
                                </div>
                                {obj.rowCount !== null && obj.rowCount !== undefined && (
                                  <span className="shrink-0 font-mono text-[11px] text-text-muted">
                                    {obj.rowCount}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                      </div>
                    );
                  })}

                  {[
                    { key: "functions", label: t("db.functions"), items: sqlFunctions },
                    { key: "procedures", label: t("db.procedures"), items: sqlProcedures },
                    { key: "triggers", label: t("db.triggers"), items: sqlTriggers },
                  ]
                    .filter((sec) => sec.items.length > 0)
                    .map((sec) => {
                      const collapsed = collapsedSections[sec.key] ?? false;
                      return (
                        <div key={sec.key}>
                          <button
                            type="button"
                            onClick={() =>
                              setCollapsedSections((prev) => ({ ...prev, [sec.key]: !collapsed }))
                            }
                            className="flex w-full items-center justify-between rounded-sm px-1.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-text-muted hover:bg-hover/60 hover:text-text-primary"
                          >
                            <span className="inline-flex items-center gap-1">
                              {collapsed ? (
                                <ChevronRight className="h-3 w-3" />
                              ) : (
                                <ChevronDown className="h-3 w-3" />
                              )}
                              <span>{sec.label}</span>
                            </span>
                            <span className="font-mono text-[10px]">{sec.items.length}</span>
                          </button>
                          {!collapsed &&
                            sec.items.map((rtn) => (
                              <button
                                key={`${rtn.kind}:${rtn.name}`}
                                type="button"
                                title={rtn.name}
                                onClick={() => void handleOpenRoutine(rtn)}
                                className="flex w-full items-center gap-2 rounded-sm py-1.5 pl-4 pr-2 text-left text-text-secondary hover:bg-hover hover:text-text-primary"
                              >
                                <Zap className="h-3 w-3 shrink-0 text-success" />
                                <span
                                  style={{ fontSize: `${explorerItemFontPx}px` }}
                                  className="truncate font-mono leading-snug"
                                >
                                  {rtn.name}
                                </span>
                              </button>
                            ))}
                        </div>
                      );
                    })}
                </div>
              ) : (
                filteredObjects.map((obj) => {
                  const isSelected =
                    selectedObj?.name === obj.name && selectedObj?.namespace === obj.namespace;
                  return (
                    <button
                      key={`${obj.namespace}:${obj.name}`}
                      type="button"
                      title={obj.name}
                      onClick={() => handleSelectObject(obj)}
                      className={`flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left ${
                        isSelected
                          ? "bg-accent/15 font-medium text-accent"
                          : "text-text-secondary hover:bg-hover hover:text-text-primary"
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {isRedis ? (
                          <KeyRound className="h-3.5 w-3.5 shrink-0 text-warning" />
                        ) : (
                          <Table2 className="h-3.5 w-3.5 shrink-0 text-accent/80" />
                        )}
                        <span
                          style={{ fontSize: `${explorerItemFontPx}px` }}
                          className="truncate font-mono leading-snug"
                        >
                          {obj.name}
                        </span>
                      </div>
                      {obj.extra ? (
                        <span className="shrink-0 rounded-sm bg-app px-1.5 py-0.5 font-mono text-[10px] uppercase text-text-muted">
                          {obj.extra}
                        </span>
                      ) : obj.rowCount !== null && obj.rowCount !== undefined ? (
                        <span className="shrink-0 font-mono text-[11px] text-text-muted">
                          {obj.rowCount}
                        </span>
                      ) : null}
                    </button>
                  );
                })
              )}

              {filteredObjects.length === 0 && filteredRoutines.length === 0 && !loadingObjects && (
                <div className="py-6 text-center text-xs text-text-muted">{t("common.none")}</div>
              )}
            </div>
          </aside>

          {/* Draggable Divider between Object Explorer & Main Area */}
          <div
            role="separator"
            aria-orientation="vertical"
            onMouseDown={handleExplorerResizeStart}
            className={`relative z-10 w-[5px] shrink-0 cursor-col-resize select-none border-l border-border transition-colors ${
              draggingExplorer ? "bg-accent/50" : "bg-transparent hover:bg-accent/35"
            }`}
          />

          {/* Main Area */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {/* DATA VIEW */}
            {activeView === "data" && (
              <>
                {isRedis ? (
                  /* Redis Professional Key Inspector & Structured Collection Editor */
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
                    {redisDetail && !creatingRedisKey ? (
                      <Suspense
                        fallback={
                          <div className="flex h-full items-center justify-center text-text-muted">
                            <Loader2 className="h-4 w-4 animate-spin text-accent" />
                          </div>
                        }
                      >
                        <DbRedisStructuredEditor
                          key={`${loadedRedisSource?.runtimeId ?? dbTab.runtimeId}:${loadedRedisSource?.namespace ?? (selectedNs || "db0")}:${redisDetail.key}`}
                          runtimeId={loadedRedisSource?.runtimeId ?? dbTab.runtimeId}
                          namespace={loadedRedisSource?.namespace ?? (selectedNs || "db0")}
                          expectedRuntimeId={dbTab.runtimeId}
                          expectedNamespace={selectedNs || "db0"}
                          expectedKey={selectedObj?.name ?? redisDetail.key}
                          detail={redisDetail}
                          onRefresh={async () => {
                            const target = selectedObjRef.current ?? {
                              name: redisDetail.key,
                              kind: "key",
                              namespace: selectedNs || "db0",
                              extra: redisDetail.keyType,
                            };
                            await loadObjectData(target, 0, {
                              redisOffset: redisDetail.offset ?? 0,
                              redisLimit: redisDetail.limit ?? 500,
                            });
                          }}
                          onPageChange={async (nextOffset: number) => {
                            const target = selectedObjRef.current ?? {
                              name: redisDetail.key,
                              kind: "key",
                              namespace: selectedNs || "db0",
                              extra: redisDetail.keyType,
                            };
                            await loadObjectData(target, 0, {
                              redisOffset: nextOffset,
                              redisLimit: redisDetail.limit ?? 500,
                            });
                          }}
                          onDeleted={async () => {
                            loadedRedisSourceRef.current = null;
                            setLoadedRedisSource(null);
                            selectedObjRef.current = null;
                            setSelectedObj(null);
                            setRedisDetail(null);
                            await loadObjects(selectedNs || "db0", redisPattern);
                          }}
                        />
                      </Suspense>
                    ) : redisLoadError && !creatingRedisKey ? (
                      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-xs">
                        <div className="max-w-lg select-text break-all rounded-md border border-error/40 bg-error/10 px-4 py-2.5 font-mono text-error">
                          {redisLoadError}
                        </div>
                        {selectedObj && (
                          <button
                            type="button"
                            onClick={() => void loadObjectData(selectedObj, 0)}
                            className="inline-flex items-center gap-1.5 rounded-sm border border-border bg-panel px-3 py-1.5 text-text-primary hover:bg-hover"
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            <span>{t("common.refresh")}</span>
                          </button>
                        )}
                      </div>
                    ) : creatingRedisKey ? (
                      <div className="flex min-h-0 flex-1 flex-col gap-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-1 items-center gap-2">
                            <input
                              type="text"
                              value={redisKeyInput}
                              onChange={(e) => setRedisKeyInput(e.target.value)}
                              placeholder={t("db.keyName")}
                              className="min-w-0 flex-1 select-text rounded-sm border border-border bg-panel px-2.5 py-1.5 font-mono text-xs text-text-primary"
                            />
                            <select
                              value={redisTypeInput}
                              onChange={(e) => setRedisTypeInput(e.target.value)}
                              className="rounded-sm border border-border bg-panel px-2 py-1.5 font-mono text-xs uppercase text-accent"
                            >
                              <option value="string">STRING</option>
                              <option value="hash">HASH</option>
                              <option value="list">LIST</option>
                              <option value="set">SET</option>
                              <option value="zset">ZSET</option>
                            </select>
                            <label className="flex items-center gap-1.5 text-[11px] text-text-secondary">
                              <span>TTL:</span>
                              <input
                                type="text"
                                inputMode="numeric"
                                value={redisTtlInput}
                                onChange={(e) => setRedisTtlInput(e.target.value)}
                                placeholder="-1 或正整数秒"
                                className="w-24 rounded-sm border border-border bg-panel px-2 py-1 font-mono text-xs text-text-primary"
                              />
                            </label>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleSaveRedisKey()}
                              className="inline-flex items-center gap-1 rounded-sm bg-accent px-3 py-1.5 font-medium text-white hover:bg-accent-hover"
                            >
                              <Save className="h-3.5 w-3.5" />
                              <span>{t("common.save")}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setCreatingRedisKey(false)}
                              className="rounded-sm border border-border bg-panel px-2.5 py-1.5 text-text-secondary hover:bg-hover"
                            >
                              {t("common.cancel")}
                            </button>
                          </div>
                        </div>

                        {redisKeyInput.length > 0 && redisKeyInput !== redisKeyInput.trim() && (
                          <div className="rounded-sm border border-warning/40 bg-warning/10 px-2.5 py-1 text-[11px] text-warning">
                            键名包含首尾空格，将按原样保存（{JSON.stringify(redisKeyInput)}），不会自动去除空格。
                          </div>
                        )}

                        <div className="text-[11px] text-text-muted">{t("db.keyValue")}</div>
                        <textarea
                          value={redisValueInput}
                          onChange={(e) => setRedisValueInput(e.target.value)}
                          spellCheck={false}
                          style={{ fontSize: `${editorFontPx}px` }}
                          className="min-h-0 flex-1 resize-none select-text rounded-md border border-border bg-panel p-3 font-mono text-text-primary focus:border-accent focus:outline-none"
                        />
                      </div>
                    ) : (
                      <div className="flex h-full items-center justify-center text-text-muted">
                        {t("db.selectObjectHint")}
                      </div>
                    )}
                  </div>
                ) : (
                  /* SQL / MongoDB / Elasticsearch Data Browser */
                  <>
                    {isEs && (
                      <Suspense fallback={null}>
                        <DbEsInspectorBar
                          runtimeId={dbTab.runtimeId}
                          selectedIndex={selectedObj?.name ?? null}
                          onResult={(res) => {
                            setPreviewResult(res);
                            setResultFormat("json");
                          }}
                        />
                      </Suspense>
                    )}

                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-panel/50 px-3 py-1.5">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        {fkBackStack.length > 0 && (
                          <button
                            type="button"
                            onClick={() => void handleFkGoBack()}
                            title={t("db.fkBackToTable", {
                              table: fkBackStack[fkBackStack.length - 1]!.obj.name,
                            })}
                            className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-accent/50 bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent hover:text-white"
                          >
                            <ArrowLeft className="h-3 w-3" />
                            <span>
                              {t("db.fkBackToTable", {
                                table: fkBackStack[fkBackStack.length - 1]!.obj.name,
                              })}
                            </span>
                          </button>
                        )}
                        <span className="truncate font-mono font-semibold text-text-primary">
                          {selectedObj ? `${selectedObj.namespace}.${selectedObj.name}` : "—"}
                        </span>
                        {isMongo && selectedObj && (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void loadObjectData(selectedObj, 0, {
                                filterJson: mongoFilter,
                                sortJson: mongoSort,
                                projectionJson: mongoProjection,
                              });
                            }}
                            className="flex flex-1 flex-wrap items-center gap-1"
                          >
                            <input
                              type="text"
                              value={mongoFilter}
                              onChange={(e) => setMongoFilter(e.target.value)}
                              placeholder={t("db.filterPlaceholder")}
                              className="h-6 min-w-[120px] flex-1 rounded-sm border border-border bg-app px-2 font-mono text-[11px] text-text-primary"
                            />
                            <input
                              type="text"
                              value={mongoSort}
                              onChange={(e) => setMongoSort(e.target.value)}
                              placeholder='Sort: {"_id":-1}'
                              className="h-6 w-32 rounded-sm border border-border bg-app px-2 font-mono text-[11px] text-text-primary"
                            />
                            <input
                              type="text"
                              value={mongoProjection}
                              onChange={(e) => setMongoProjection(e.target.value)}
                              placeholder='Proj: {"name":1}'
                              className="h-6 w-32 rounded-sm border border-border bg-app px-2 font-mono text-[11px] text-text-primary"
                            />
                            <button
                              type="submit"
                              className="h-6 rounded-sm bg-accent px-2 text-[11px] font-medium text-white hover:bg-accent-hover"
                            >
                              {t("common.search")}
                            </button>
                            <button
                              type="button"
                              onClick={() => setMongoInsertOpen((v) => !v)}
                              className="inline-flex h-6 items-center gap-1 rounded-sm border border-border bg-app px-2 text-[11px] text-text-primary hover:bg-hover"
                            >
                              <Plus className="h-3 w-3" />
                              {t("db.insertDoc")}
                            </button>
                            <button
                              type="button"
                              onClick={() => setMongoToolkitOpen((v) => !v)}
                              className={`inline-flex h-6 items-center gap-1 rounded-sm border px-2 text-[11px] ${
                                mongoToolkitOpen
                                  ? "border-accent bg-accent/15 text-accent"
                                  : "border-border bg-app text-text-secondary hover:bg-hover hover:text-text-primary"
                              }`}
                            >
                              <Wrench className="h-3 w-3" />
                              <span>Pipeline / Indexes</span>
                            </button>
                          </form>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {previewResult && resultFormat === "table" && (
                          <>
                            <div className="relative flex items-center">
                              <Filter className="pointer-events-none absolute left-1.5 h-3 w-3 text-text-muted" />
                              <input
                                type="text"
                                value={gridFilter}
                                onChange={(e) => setGridFilter(e.target.value)}
                                placeholder={t("db.quickFilterRows")}
                                className="h-6 w-28 rounded-sm border border-border bg-app pl-5 pr-1.5 text-[11px] text-text-primary placeholder:text-text-muted focus:w-40 focus:border-accent focus:outline-none"
                              />
                            </div>
                          </>
                        )}
                        {canEditSqlTable && resultFormat === "table" && previewResult && (
                          <>
                            <button
                              type="button"
                              title={t("db.addRowTip")}
                              onClick={() => {
                                // Start with empty object so untouched columns use DB DEFAULT (#8)
                                setInsertedRows((prev) => [{}, ...prev]);
                              }}
                              className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] font-medium text-success hover:bg-hover"
                            >
                              <Plus className="h-3 w-3" />
                              <span>{t("db.addRow")}</span>
                            </button>
                            <button
                              type="button"
                              title="粘贴多行数据时将首行作为列名匹配；默认关闭，严格按当前可见列顺序粘贴"
                              onClick={() => setPasteFirstRowAsHeader((v) => !v)}
                              className={`inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[11px] font-medium ${
                                pasteFirstRowAsHeader
                                  ? "border-accent bg-accent/15 text-accent"
                                  : "border-border bg-app text-text-muted hover:bg-hover hover:text-text-primary"
                              }`}
                            >
                              <span>首行作列名</span>
                            </button>
                            <button
                              type="button"
                              title="从外部应用粘贴空单元格时的写入规则：关闭=写入空字符串 ''，开启=写入 SQL NULL"
                              onClick={() => setPasteEmptyAsNull((v) => !v)}
                              className={`inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[11px] font-medium ${
                                pasteEmptyAsNull
                                  ? "border-warning bg-warning/15 text-warning"
                                  : "border-border bg-app text-text-muted hover:bg-hover hover:text-text-primary"
                              }`}
                            >
                              <span>外部空值→NULL</span>
                            </button>
                            <button
                              type="button"
                              disabled={!normSel || !canMutateExistingRows}
                              title={
                                canMutateExistingRows
                                  ? t("db.deleteRowTip")
                                  : "当前表无主键或唯一索引，已禁用单行删除以防误删重复行"
                              }
                              onClick={() => {
                                if (!normSel || !canMutateExistingRows || !previewResult) return;
                                const toToggle: number[] = [];
                                const unlocatable: number[] = [];
                                for (let r = normSel.minR; r <= normSel.maxR; r++) {
                                  const origIdx = displayedOrigIdxsRef.current[r];
                                  if (origIdx !== undefined) {
                                    if (
                                      canLocateGridRow(
                                        previewResult.rows[origIdx],
                                        previewResult.columns,
                                        candidateIdentityKeySets
                                      )
                                    ) {
                                      toToggle.push(origIdx);
                                    } else {
                                      unlocatable.push(origIdx + 1);
                                    }
                                  }
                                }
                                if (unlocatable.length > 0) {
                                  pushToast(
                                    "warning",
                                    `第 ${unlocatable.join(", ")} 行的唯一标识键包含 NULL，无法安全标记删除。`
                                  );
                                }
                                if (toToggle.length === 0) return;
                                setDeletedRowIdxs((prev) => {
                                  const set = new Set(prev);
                                  for (const idx of toToggle) {
                                    if (set.has(idx)) set.delete(idx);
                                    else set.add(idx);
                                  }
                                  return Array.from(set);
                                });
                              }}
                              className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] font-medium text-error hover:bg-hover disabled:opacity-40"
                            >
                              <Trash2 className="h-3 w-3" />
                              <span>{t("db.markDeleteRow")}</span>
                            </button>
                          </>
                        )}
                        {previewResult && resultFormat === "table" && previewResult.rows.length > 0 && (
                          <button
                            type="button"
                            title={t("db.rowInspector")}
                            onClick={() => {
                              if (inspectorRowOrigIdx !== null) {
                                setInspectorRowOrigIdx(null);
                              } else {
                                const origList = displayedOrigIdxsRef.current;
                                const displayIdx = cellSelection
                                  ? Math.max(0, Math.min(cellSelection.endRow, Math.max(0, origList.length - 1)))
                                  : 0;
                                const targetOrigIdx = origList[displayIdx] ?? 0;
                                if (!cellSelection && previewResult.columns.length > 0) {
                                  const visCount = computeVisibleColumnEntries(
                                    previewResult.columns,
                                    hiddenCols,
                                    frozenCols
                                  ).length;
                                  setCellSelection({
                                    startRow: displayIdx,
                                    startCol: 0,
                                    endRow: displayIdx,
                                    endCol: Math.max(0, visCount - 1),
                                  });
                                }
                                setInspectorRowOrigIdx(targetOrigIdx);
                              }
                            }}
                            className={`inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[11px] ${
                              inspectorRowOrigIdx !== null
                                ? "border-accent bg-accent/15 text-accent"
                                : "border-border bg-app text-text-secondary hover:bg-hover hover:text-text-primary"
                            }`}
                          >
                            <PanelRightOpen className="h-3 w-3" />
                            <span>{t("db.rowInspector")}</span>
                          </button>
                        )}
                        {normSel && resultFormat === "table" && previewResult && (
                          <button
                            type="button"
                            onClick={() => void copySelection(previewResult, "tsv")}
                            className="inline-flex items-center gap-1 rounded-sm bg-accent/15 px-2 py-0.5 font-mono text-[11px] font-medium text-accent hover:bg-accent hover:text-white"
                          >
                            <Copy className="h-3 w-3" />
                            <span>
                              {t("db.selectedCells", {
                                rows: normSel.rows,
                                cols: normSel.cols,
                                count: normSel.count,
                              })}
                            </span>
                          </button>
                        )}
                        {previewResult && (
                          <span className="font-mono text-[11px] text-text-muted">
                            {previewResult.totalRows !== undefined && previewResult.totalRows !== null
                              ? t("db.totalRowsInfo", {
                                  rows: previewResult.rows.length,
                                  total: previewResult.totalRows,
                                  ms: previewResult.executionMs,
                                })
                              : t("db.rowsInfo", {
                                  rows: previewResult.affectedRows,
                                  ms: previewResult.executionMs,
                                })}
                          </span>
                        )}
                        <div className="flex rounded-sm border border-border bg-app p-0.5 text-[11px]">
                          <button
                            type="button"
                            title={t("db.tabData")}
                            onClick={() => setResultFormat("table")}
                            className={`rounded-sm px-1.5 py-0.5 ${
                              resultFormat === "table"
                                ? "bg-hover text-accent"
                                : "text-text-muted hover:text-text-primary"
                            }`}
                          >
                            <Table2 className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title={t("db.tabJson")}
                            onClick={() => setResultFormat("json")}
                            className={`rounded-sm px-1.5 py-0.5 ${
                              resultFormat === "json"
                                ? "bg-hover text-accent"
                                : "text-text-muted hover:text-text-primary"
                            }`}
                          >
                            <FileJson className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title={t("db.chartBar")}
                            onClick={() => setResultFormat("chart")}
                            className={`rounded-sm px-1.5 py-0.5 ${
                              resultFormat === "chart"
                                ? "bg-hover text-accent"
                                : "text-text-muted hover:text-text-primary"
                            }`}
                          >
                            <BarChart3 className="h-3 w-3" />
                          </button>
                        </div>
                        {selectedObj && (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={loadingData}
                              title={t("common.refresh")}
                              onClick={() =>
                                guardUnsavedGridChanges(() => {
                                  void loadObjectData(selectedObj, page);
                                })
                              }
                              className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover hover:text-text-primary disabled:opacity-40"
                            >
                              <RefreshCw className={`h-3 w-3 ${loadingData ? "animate-spin" : ""}`} />
                            </button>
                            <select
                              title={t("db.pageSizeTip")}
                              value={pageSize}
                              onChange={(e) => {
                                const nextSize = Number(e.target.value) || 100;
                                guardUnsavedGridChanges(() => {
                                  setGridScrollTop(0);
                                  void loadObjectData(selectedObj, 0, { limit: nextSize });
                                });
                              }}
                              className="h-6 rounded-sm border border-border bg-app px-1 font-mono text-[10.5px] text-text-secondary"
                            >
                              <option value={50}>50/页</option>
                              <option value={100}>100/页</option>
                              <option value={500}>500/页</option>
                              <option value={1000}>1000/页</option>
                            </select>
                            <button
                              type="button"
                              disabled={page === 0 || loadingData}
                              onClick={() =>
                                guardUnsavedGridChanges(() => {
                                  void loadObjectData(selectedObj, Math.max(0, page - 1));
                                })
                              }
                              className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover disabled:opacity-40"
                              title={t("db.prevPage")}
                            >
                              <ChevronLeft className="h-3 w-3" />
                            </button>
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                const target = Math.max(
                                  1,
                                  Math.min(
                                    totalPages ?? 999999,
                                    Number.parseInt(pageJumpInput, 10) || page + 1
                                  )
                                );
                                guardUnsavedGridChanges(() => {
                                  void loadObjectData(selectedObj, target - 1);
                                });
                              }}
                              className="inline-flex items-center gap-1 font-mono text-[11px] text-text-secondary"
                            >
                              <input
                                type="text"
                                inputMode="numeric"
                                value={pageJumpInput}
                                onChange={(e) => setPageJumpInput(e.target.value.replace(/\D/g, ""))}
                                placeholder={String(page + 1)}
                                title={t("db.jumpPage")}
                                className="h-6 w-10 rounded-sm border border-border bg-app px-1 text-center font-mono text-[11px] text-text-primary placeholder:text-text-secondary focus:border-accent focus:outline-none"
                              />
                              {totalPages !== null && (
                                <span className="text-text-muted">/ {totalPages}</span>
                              )}
                            </form>
                            <button
                              type="button"
                              disabled={
                                loadingData ||
                                (totalPages !== null
                                  ? page + 1 >= totalPages
                                  : (previewResult?.rows.length ?? 0) < pageSize)
                              }
                              onClick={() =>
                                guardUnsavedGridChanges(() => {
                                  void loadObjectData(selectedObj, page + 1);
                                })
                              }
                              className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover disabled:opacity-40"
                              title={t("db.nextPage")}
                            >
                              <ChevronRight className="h-3 w-3" />
                            </button>
                          </div>
                        )}
                        {(isSql || isMongo) && (
                          <button
                            type="button"
                            title={t("db.importData")}
                            onClick={() => setImportModalOpen(true)}
                            className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
                          >
                            <Upload className="h-3 w-3" />
                            <span>{t("db.importShort")}</span>
                          </button>
                        )}
                        {previewResult && (
                          <ExportDropdown
                            label={t("db.exportShort")}
                            showSql={isSql}
                            onSelect={(fmt) => handleExport(previewResult, fmt, "preview")}
                          />
                        )}
                      </div>
                    </div>

                    {/* Stale Preview Warning Banner after SQL Console ROLLBACK/DML (#2) */}
                    {previewStaleReason && (
                      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-error/40 bg-error/10 px-3 py-1.5 text-[11px] text-error">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{previewStaleReason}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            // Keep previewStaleReason locked until fresh data ACTUALLY finishes loading (#1)
                            resetPendingEdits();
                            if (selectedObj) {
                              void loadObjectData(selectedObj, page);
                            }
                          }}
                          className="shrink-0 rounded-sm border border-error/40 bg-panel px-2 py-0.5 text-[11px] font-medium text-error hover:bg-hover"
                        >
                          丢弃草稿并刷新
                        </button>
                      </div>
                    )}

                    {/* Server-side Visual WHERE & ORDER BY Bar (SQL) */}
                    {isSql && selectedObj && (
                      <DbFilterSortBar
                        engine={dbTab.engine}
                        columns={columnsSchema}
                        rawWhere={serverWhere}
                        orderBy={serverOrderBy}
                        orderDir={serverOrderDir}
                        onApply={(w, ob, od) => {
                          guardUnsavedGridChanges(() => {
                            void loadObjectData(selectedObj, 0, {
                              whereClause: w,
                              orderBy: ob,
                              orderDir: od,
                            });
                          });
                        }}
                        onReset={() => {
                          guardUnsavedGridChanges(() => {
                            void loadObjectData(selectedObj, 0, {
                              whereClause: "",
                              orderBy: "",
                              orderDir: "ASC",
                            });
                          });
                        }}
                      />
                    )}

                    {/* MongoDB Aggregation Pipeline & Index Toolkit */}
                    {isMongo && selectedObj && mongoToolkitOpen && (
                      <Suspense fallback={null}>
                        <DbMongoToolkit
                          runtimeId={dbTab.runtimeId}
                          namespace={selectedObj.namespace}
                          collection={selectedObj.name}
                          onResult={(res) => {
                            setPreviewResult(res);
                          }}
                        />
                      </Suspense>
                    )}

                    {isMongo && mongoInsertOpen && (
                      <div className="space-y-2 border-b border-border bg-sidebar p-3">
                        <textarea
                          rows={4}
                          value={mongoInsertText}
                          onChange={(e) => setMongoInsertText(e.target.value)}
                          placeholder={t("db.insertDocPlaceholder")}
                          spellCheck={false}
                          style={{ fontSize: `${editorFontPx}px` }}
                          className="w-full select-text rounded-sm border border-border bg-app p-2 font-mono text-text-primary"
                        />
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setMongoInsertOpen(false)}
                            className="rounded-sm border border-border bg-app px-2.5 py-1 text-text-secondary hover:bg-hover"
                          >
                            {t("common.cancel")}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleMongoInsert()}
                            className="rounded-sm bg-accent px-3 py-1 font-medium text-white hover:bg-accent-hover"
                          >
                            {t("db.insertDoc")}
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="flex min-h-0 flex-1 overflow-hidden">
                      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                        {dataLoadError && !previewResult && !loadingData ? (
                          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-xs">
                            <div className="max-w-lg select-text break-all rounded-md border border-error/40 bg-error/10 px-4 py-2.5 font-mono text-error">
                              {dataLoadError}
                            </div>
                            {selectedObj && (
                              <button
                                type="button"
                                onClick={() => void loadObjectData(selectedObj, page)}
                                className="inline-flex items-center gap-1.5 rounded-sm border border-border bg-panel px-3 py-1.5 text-text-primary hover:bg-hover"
                              >
                                <RefreshCw className="h-3.5 w-3.5" />
                                <span>{t("common.refresh")}</span>
                              </button>
                            )}
                          </div>
                        ) : (
                          renderDataGrid(previewResult, loadingData)
                        )}
                      </div>
                      {inspectorRowOrigIdx !== null &&
                        previewResult &&
                        previewResult.rows[inspectorRowOrigIdx] && (
                          <Suspense fallback={null}>
                            <DbRowInspectorDrawer
                              key={`${selectedObj?.name ?? ""}-${page}-${inspectorRowOrigIdx}`}
                              open={true}
                              onClose={() => setInspectorRowOrigIdx(null)}
                              rowIndexLabel={page * pageSize + inspectorRowOrigIdx + 1}
                              columns={previewResult.columns}
                              row={previewResult.rows[inspectorRowOrigIdx]!}
                              schemaColumns={columnsSchema}
                              foreignKeys={tableForeignKeys}
                              editable={canMutateExistingRows}
                              editedRowValues={Object.fromEntries(
                                Object.entries(editedCells)
                                  .filter(([k]) => k.startsWith(`${inspectorRowOrigIdx}:`))
                                  .map(([k, v]) => [Number(k.split(":")[1]), v])
                              )}
                              onUpdateCell={(cIdx, nextVal) => {
                                const editKey = `${inspectorRowOrigIdx}:${cIdx}`;
                                setEditedCells((prev) => ({ ...prev, [editKey]: nextVal }));
                              }}
                              onJumpForeignKey={handleJumpForeignKey}
                            />
                          </Suspense>
                        )}
                    </div>

                    {/* Live Selection Aggregation Bar */}
                    {selectionStats && resultFormat === "table" && (
                      <div className="flex shrink-0 flex-wrap items-center gap-4 border-t border-border bg-sidebar/90 px-3 py-1 font-mono text-[11px] text-text-secondary">
                        <span>
                          {t("db.aggCount")}:{" "}
                          <strong className="text-text-primary">{selectionStats.count}</strong>
                        </span>
                        <span>
                          {t("db.aggNonNull")}:{" "}
                          <strong className="text-text-primary">{selectionStats.nonNull}</strong>
                        </span>
                        {selectionStats.numericCount > 0 && (
                          <>
                            <span>
                              {t("db.aggSum")}:{" "}
                              <strong className="text-accent">
                                {Number(selectionStats.sum.toFixed(4))}
                              </strong>
                            </span>
                            <span>
                              {t("db.aggAvg")}:{" "}
                              <strong className="text-accent">
                                {Number(selectionStats.avg.toFixed(4))}
                              </strong>
                            </span>
                            <span>
                              {t("db.aggMin")}:{" "}
                              <strong className="text-success">{selectionStats.min}</strong>
                            </span>
                            <span>
                              {t("db.aggMax")}:{" "}
                              <strong className="text-warning">{selectionStats.max}</strong>
                            </span>
                          </>
                        )}
                      </div>
                    )}

                    {/* Pending Inline Edits Commit Bar */}
                    {canEditSqlTable && pendingChangeCount > 0 && (
                      <div className="shrink-0 border-t border-border bg-sidebar">
                        {sqlPreviewOpen && (
                          <pre className="select-text max-h-32 overflow-y-auto border-b border-border bg-app p-2.5 font-mono text-[11px] text-text-primary">
                            {pendingSqlStatements.join("\n") || "-- (empty)"}
                          </pre>
                        )}
                        <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                          <div className="flex items-center gap-2 text-[11px]">
                            <span className="font-medium text-warning">
                              {t("db.pendingChanges", {
                                edits: Object.keys(editedCells).length,
                                inserts: insertedRows.length,
                                deletes: deletedRowIdxs.length,
                              })}
                            </span>
                            {blockedGridRows.length > 0 ? (
                              <span className="font-medium text-error">
                                （{blockedGridRows.length} 行键含 NULL 不可保存）
                              </span>
                            ) : (
                              <span className="text-text-muted">({t("db.doubleClickEditHint")})</span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setSqlPreviewOpen((v) => !v)}
                              className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2 py-1 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
                            >
                              <Eye className="h-3 w-3" />
                              <span>{t("db.previewSql")}</span>
                            </button>
                            <button
                              type="button"
                              disabled={committingEdits}
                              onClick={resetPendingEdits}
                              className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2 py-1 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
                            >
                              <RotateCcw className="h-3 w-3" />
                              <span>{t("db.discardEdits")}</span>
                            </button>
                            <button
                              type="button"
                              disabled={
                                committingEdits ||
                                (pendingSqlStatements.length === 0 && blockedGridRows.length === 0)
                              }
                              onClick={() => void commitPendingEdits()}
                              className="inline-flex items-center gap-1 rounded-sm bg-accent px-3 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-50"
                            >
                              {committingEdits ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Check className="h-3 w-3" />
                              )}
                              <span>{t("db.commitEditsBtn")}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </>
            )}

            {/* STRUCTURE / COLUMNS VIEW (with Visual ALTER TABLE Editor) */}
            {activeView === "structure" && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {isSql && selectedObj && selectedObj.kind !== "view" && (
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-sidebar px-3 py-1.5">
                    <span className="font-mono text-xs font-semibold text-text-primary">
                      {selectedObj.namespace}.{selectedObj.name}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setAddingCol((v) => !v)}
                        className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover"
                      >
                        <Plus className="h-3 w-3" />
                        <span>{t("db.addColumn")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (!selectedObj) return;
                          const reqRuntimeId = dbTab.runtimeId;
                          const targetNs = selectedObj.namespace;
                          const targetName = selectedObj.name;
                          void api
                            .dbGetTableMetadata(reqRuntimeId, targetNs, targetName)
                            .then((m) => {
                              if (
                                activeRuntimeIdRef.current !== reqRuntimeId ||
                                selectedObjRef.current?.namespace !== targetNs ||
                                selectedObjRef.current?.name !== targetName
                              ) {
                                return;
                              }
                              setColumnsSchema(m.columns);
                              setTableIndexes(m.indexes);
                              setTableForeignKeys(m.foreignKeys);
                            })
                            .catch(() => {});
                        }}
                        className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
                      >
                        <RefreshCw className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                )}

                {modifyingCol && isSql && selectedObj && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const tbl = qualifyTableName(
                        dbTab.engine,
                        selectedObj.namespace,
                        selectedObj.name
                      );
                      const colId = quoteSqlIdentifier(dbTab.engine, modifyingCol.name);
                      const defClause = modifyingCol.defaultValue.trim()
                        ? ` DEFAULT ${formatSqlLiteral(modifyingCol.defaultValue.trim())}`
                        : "";
                      const nullClause = modifyingCol.nullable ? " NULL" : " NOT NULL";
                      const sql =
                        dbTab.engine === "postgres"
                          ? `ALTER TABLE ${tbl} ALTER COLUMN ${colId} TYPE ${modifyingCol.dataType.trim() || "TEXT"};`
                          : `ALTER TABLE ${tbl} MODIFY COLUMN ${colId} ${modifyingCol.dataType.trim() || "VARCHAR(255)"}${nullClause}${defClause};`;
                      setAlteringSchema(true);
                      try {
                        await api.dbExecuteQuery(dbTab.runtimeId, sql, selectedObj.namespace);
                        const m = await api.dbGetTableMetadata(
                          dbTab.runtimeId,
                          selectedObj.namespace,
                          selectedObj.name
                        );
                        setColumnsSchema(m.columns);
                        setTableIndexes(m.indexes);
                        setTableForeignKeys(m.foreignKeys);
                        setModifyingCol(null);
                        pushToast("success", t("db.alterSuccess"));
                      } catch (err) {
                        pushToast("error", String(err));
                      } finally {
                        setAlteringSchema(false);
                      }
                    }}
                    className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/40 bg-panel px-3 py-2 text-xs"
                  >
                    <span className="font-mono font-semibold text-warning">
                      {t("db.modifyColumn")}: {modifyingCol.name}
                    </span>
                    <input
                      type="text"
                      value={modifyingCol.dataType}
                      onChange={(e) =>
                        setModifyingCol({ ...modifyingCol, dataType: e.target.value })
                      }
                      className="w-40 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-accent"
                    />
                    {dbTab.engine !== "postgres" && (
                      <>
                        <input
                          type="text"
                          value={modifyingCol.defaultValue}
                          onChange={(e) =>
                            setModifyingCol({ ...modifyingCol, defaultValue: e.target.value })
                          }
                          placeholder={t("db.colDefault")}
                          className="w-32 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
                        />
                        <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-text-secondary">
                          <input
                            type="checkbox"
                            checked={modifyingCol.nullable}
                            onChange={(e) =>
                              setModifyingCol({ ...modifyingCol, nullable: e.target.checked })
                            }
                            className="accent-accent"
                          />
                          <span>NULL</span>
                        </label>
                      </>
                    )}
                    <button
                      type="submit"
                      disabled={alteringSchema}
                      className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-50"
                    >
                      <Check className="h-3 w-3" />
                      <span>{t("common.confirm")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setModifyingCol(null)}
                      className="rounded-sm border border-border bg-app px-2 py-1 text-[11px] text-text-secondary hover:bg-hover"
                    >
                      {t("common.cancel")}
                    </button>
                  </form>
                )}

                {addingCol && isSql && selectedObj && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!newColName.trim()) return;
                      const tbl = qualifyTableName(
                        dbTab.engine,
                        selectedObj.namespace,
                        selectedObj.name
                      );
                      const colId = quoteSqlIdentifier(dbTab.engine, newColName.trim());
                      const defClause = newColDefault.trim()
                        ? ` DEFAULT ${formatSqlLiteral(newColDefault.trim())}`
                        : "";
                      const nullClause = newColNullable ? " NULL" : " NOT NULL";
                      const sql = `ALTER TABLE ${tbl} ADD COLUMN ${colId} ${newColType.trim() || "VARCHAR(255)"}${nullClause}${defClause};`;
                      setAlteringSchema(true);
                      try {
                        await api.dbExecuteQuery(dbTab.runtimeId, sql, selectedObj.namespace);
                        const refreshed = await api.dbDescribeObject(
                          dbTab.runtimeId,
                          selectedObj.namespace,
                          selectedObj.name
                        );
                        setColumnsSchema(refreshed);
                        setNewColName("");
                        setNewColDefault("");
                        setAddingCol(false);
                        pushToast("success", t("db.alterSuccess"));
                      } catch (err) {
                        pushToast("error", String(err));
                      } finally {
                        setAlteringSchema(false);
                      }
                    }}
                    className="flex shrink-0 flex-wrap items-center gap-2 border-b border-accent/40 bg-panel px-3 py-2 text-xs"
                  >
                    <input
                      type="text"
                      required
                      value={newColName}
                      onChange={(e) => setNewColName(e.target.value)}
                      placeholder={t("db.colName")}
                      className="w-36 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
                    />
                    <input
                      type="text"
                      value={newColType}
                      onChange={(e) => setNewColType(e.target.value)}
                      placeholder="VARCHAR(255)"
                      className="w-36 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-accent"
                    />
                    <input
                      type="text"
                      value={newColDefault}
                      onChange={(e) => setNewColDefault(e.target.value)}
                      placeholder={`${t("db.colDefault")} (optional)`}
                      className="w-32 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
                    />
                    <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-text-secondary">
                      <input
                        type="checkbox"
                        checked={newColNullable}
                        onChange={(e) => setNewColNullable(e.target.checked)}
                        className="accent-accent"
                      />
                      <span>NULL</span>
                    </label>
                    <button
                      type="submit"
                      disabled={alteringSchema}
                      className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-50"
                    >
                      {alteringSchema ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Check className="h-3 w-3" />
                      )}
                      <span>{t("common.confirm")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setAddingCol(false)}
                      className="rounded-sm border border-border bg-app px-2 py-1 text-[11px] text-text-secondary hover:bg-hover"
                    >
                      {t("common.cancel")}
                    </button>
                  </form>
                )}

                <div className="min-h-0 flex-1 select-text overflow-auto p-3">
                  {columnsSchema.length === 0 ? (
                    <div className="py-10 text-center text-text-muted">{t("db.noColumns")}</div>
                  ) : (
                    <table
                      style={{ fontSize: `${editorFontPx}px` }}
                      className="w-full border-collapse rounded-md border border-border text-left font-mono"
                    >
                      <thead className="bg-sidebar text-text-secondary">
                        <tr>
                          <th className="border-b border-r border-border px-3 py-2">
                            {t("db.colName")}
                          </th>
                          <th className="border-b border-r border-border px-3 py-2">
                            {t("db.colType")}
                          </th>
                          <th className="border-b border-r border-border px-3 py-2">
                            {t("db.colNullable")}
                          </th>
                          <th className="border-b border-r border-border px-3 py-2">
                            {t("db.colKey")}
                          </th>
                          <th className="border-b border-r border-border px-3 py-2">
                            {t("db.colDefault")}
                          </th>
                          <th className="border-b border-r border-border px-3 py-2">
                            {t("db.colExtra")}
                          </th>
                          {isSql && selectedObj && selectedObj.kind !== "view" && (
                            <th className="w-12 border-b border-border px-2 py-2 text-center" />
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {columnsSchema.map((col) => (
                          <tr
                            key={col.name}
                            className="border-b border-border/50 hover:bg-hover/50"
                          >
                            <td className="border-r border-border/50 px-3 py-1.5 font-semibold text-text-primary">
                              {col.name}
                            </td>
                            <td className="border-r border-border/50 px-3 py-1.5 text-accent">
                              {col.dataType}
                            </td>
                            <td className="border-r border-border/50 px-3 py-1.5 text-text-secondary">
                              {col.nullable ? "YES" : "NO"}
                            </td>
                            <td className="border-r border-border/50 px-3 py-1.5">
                              {col.keyKind && (
                                <span className="rounded-sm bg-warning/20 px-1.5 py-0.5 text-[10px] font-semibold text-warning">
                                  {col.keyKind}
                                </span>
                              )}
                            </td>
                            <td className="border-r border-border/50 px-3 py-1.5 text-text-muted">
                              {col.defaultValue ?? "—"}
                            </td>
                            <td className="border-r border-border/50 px-3 py-1.5 text-text-muted">
                              {col.extra ?? "—"}
                            </td>
                            {isSql && selectedObj && selectedObj.kind !== "view" && (
                              <td className="px-2 py-1 text-center">
                                <div className="inline-flex items-center gap-0.5">
                                  {dbTab.engine !== "sqlite" && (
                                    <button
                                      type="button"
                                      title={t("db.modifyColumn")}
                                      onClick={() =>
                                        setModifyingCol({
                                          name: col.name,
                                          dataType: col.dataType,
                                          nullable: col.nullable,
                                          defaultValue: col.defaultValue ?? "",
                                        })
                                      }
                                      className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-accent"
                                    >
                                      <Pencil className="h-3 w-3" />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    title={t("db.dropColumn")}
                                    onClick={() => {
                                      const tbl = qualifyTableName(
                                        dbTab.engine,
                                        selectedObj.namespace,
                                        selectedObj.name
                                      );
                                      const colId = quoteSqlIdentifier(dbTab.engine, col.name);
                                      const sql = `ALTER TABLE ${tbl} DROP COLUMN ${colId};`;
                                      openConfirmDialog({
                                        title: t("db.dropColumn"),
                                        message: t("db.dropColumnConfirm", { col: col.name }),
                                        detail: sql,
                                        confirmLabel: t("common.delete"),
                                        tone: "danger",
                                        onConfirm: async () => {
                                          try {
                                            await api.dbExecuteQuery(
                                              dbTab.runtimeId,
                                              sql,
                                              selectedObj.namespace
                                            );
                                            const m = await api.dbGetTableMetadata(
                                              dbTab.runtimeId,
                                              selectedObj.namespace,
                                              selectedObj.name
                                            );
                                            setColumnsSchema(m.columns);
                                            setTableIndexes(m.indexes);
                                            setTableForeignKeys(m.foreignKeys);
                                            pushToast("success", t("db.alterSuccess"));
                                          } catch (err) {
                                            pushToast("error", String(err));
                                          }
                                        },
                                      });
                                    }}
                                    className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-error"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </div>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}

                  {/* Indexes & Foreign Keys Management (SQL Tables) */}
                  {isSql && selectedObj && selectedObj.kind !== "view" && (
                    <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-2">
                      {/* Indexes Card */}
                      <div className="rounded-md border border-border bg-panel/40">
                        <div className="flex items-center justify-between border-b border-border bg-sidebar px-3 py-2">
                          <span className="text-xs font-semibold text-text-primary">
                            {t("db.indexes")} ({tableIndexes.length})
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setAddingIdx((v) => !v);
                              setNewIdxName(`idx_${selectedObj.name}_`);
                              setNewIdxCols(columnsSchema[0]?.name ?? "");
                              setNewIdxUnique(false);
                            }}
                            className="inline-flex items-center gap-1 rounded-sm bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent hover:text-white"
                          >
                            <Plus className="h-3 w-3" />
                            <span>{t("db.addIndex")}</span>
                          </button>
                        </div>

                        {addingIdx && (
                          <form
                            onSubmit={async (e) => {
                              e.preventDefault();
                              if (!newIdxName.trim() || !newIdxCols.trim()) return;
                              const tbl = qualifyTableName(
                                dbTab.engine,
                                selectedObj.namespace,
                                selectedObj.name
                              );
                              const idxId = quoteSqlIdentifier(dbTab.engine, newIdxName.trim());
                              const cols = newIdxCols
                                .split(",")
                                .map((s) => s.trim())
                                .filter(Boolean)
                                .map((c) => quoteSqlIdentifier(dbTab.engine, c))
                                .join(", ");
                              const sql = `CREATE ${newIdxUnique ? "UNIQUE " : ""}INDEX ${idxId} ON ${tbl} (${cols});`;
                              try {
                                await api.dbExecuteQuery(
                                  dbTab.runtimeId,
                                  sql,
                                  selectedObj.namespace
                                );
                                const m = await api.dbGetTableMetadata(
                                  dbTab.runtimeId,
                                  selectedObj.namespace,
                                  selectedObj.name
                                );
                                setTableIndexes(m.indexes);
                                setAddingIdx(false);
                                pushToast("success", t("db.alterSuccess"));
                              } catch (err) {
                                pushToast("error", String(err));
                              }
                            }}
                            className="flex flex-wrap items-center gap-1.5 border-b border-border bg-app/60 px-3 py-2"
                          >
                            <input
                              required
                              value={newIdxName}
                              onChange={(e) => setNewIdxName(e.target.value)}
                              placeholder="idx_name"
                              className="w-32 rounded-sm border border-border bg-app px-2 py-1 font-mono text-[11px] text-text-primary"
                            />
                            <input
                              required
                              value={newIdxCols}
                              onChange={(e) => setNewIdxCols(e.target.value)}
                              placeholder="col1, col2"
                              className="min-w-[120px] flex-1 rounded-sm border border-border bg-app px-2 py-1 font-mono text-[11px] text-accent"
                            />
                            <label className="inline-flex items-center gap-1 text-[11px] text-text-secondary">
                              <input
                                type="checkbox"
                                checked={newIdxUnique}
                                onChange={(e) => setNewIdxUnique(e.target.checked)}
                                className="accent-accent"
                              />
                              <span>UNIQUE</span>
                            </label>
                            <button
                              type="submit"
                              className="rounded-sm bg-accent px-2 py-1 text-[11px] font-medium text-white hover:bg-accent-hover"
                            >
                              {t("common.confirm")}
                            </button>
                          </form>
                        )}

                        <div className="divide-y divide-border/50 font-mono text-[11.5px]">
                          {tableIndexes.length === 0 ? (
                            <div className="py-5 text-center text-xs text-text-muted">
                              {t("common.none")}
                            </div>
                          ) : (
                            tableIndexes.map((ix) => (
                              <div
                                key={ix.name}
                                className="flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-hover/40"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate font-semibold text-text-primary">
                                      {ix.name}
                                    </span>
                                    {ix.primary && (
                                      <span className="rounded-sm bg-warning/20 px-1 text-[9.5px] font-bold text-warning">
                                        PK
                                      </span>
                                    )}
                                    {ix.unique && !ix.primary && (
                                      <span className="rounded-sm bg-accent/20 px-1 text-[9.5px] font-bold text-accent">
                                        UNIQUE
                                      </span>
                                    )}
                                    {ix.indexType && (
                                      <span className="text-[10px] text-text-muted">
                                        {ix.indexType}
                                      </span>
                                    )}
                                  </div>
                                  <div className="truncate text-[11px] text-accent">
                                    ({ix.columns.join(", ")})
                                  </div>
                                </div>
                                {!ix.primary && (
                                  <button
                                    type="button"
                                    title={t("db.dropIndex")}
                                    onClick={() => {
                                      const tbl = qualifyTableName(
                                        dbTab.engine,
                                        selectedObj.namespace,
                                        selectedObj.name
                                      );
                                      const idxId = quoteSqlIdentifier(dbTab.engine, ix.name);
                                      const sql =
                                        dbTab.engine === "mysql" || dbTab.engine === "mariadb"
                                          ? `DROP INDEX ${idxId} ON ${tbl};`
                                          : `DROP INDEX ${idxId};`;
                                      openConfirmDialog({
                                        title: t("db.dropIndex"),
                                        message: `${t("db.dropIndex")}: ${ix.name}`,
                                        detail: sql,
                                        confirmLabel: t("common.delete"),
                                        tone: "danger",
                                        onConfirm: async () => {
                                          try {
                                            await api.dbExecuteQuery(
                                              dbTab.runtimeId,
                                              sql,
                                              selectedObj.namespace
                                            );
                                            const m = await api.dbGetTableMetadata(
                                              dbTab.runtimeId,
                                              selectedObj.namespace,
                                              selectedObj.name
                                            );
                                            setTableIndexes(m.indexes);
                                            pushToast("success", t("db.alterSuccess"));
                                          } catch (err) {
                                            pushToast("error", String(err));
                                          }
                                        },
                                      });
                                    }}
                                    className="rounded-sm p-1 text-text-muted hover:text-error"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                )}
                              </div>
                            ))
                          )}
                        </div>
                      </div>

                      {/* Foreign Keys Card */}
                      <div className="rounded-md border border-border bg-panel/40">
                        <div className="flex items-center justify-between border-b border-border bg-sidebar px-3 py-2">
                          <span className="text-xs font-semibold text-text-primary">
                            {t("db.foreignKeys")} ({tableForeignKeys.length})
                          </span>
                        </div>
                        <div className="divide-y divide-border/50 font-mono text-[11.5px]">
                          {tableForeignKeys.length === 0 ? (
                            <div className="py-5 text-center text-xs text-text-muted">
                              {t("common.none")}
                            </div>
                          ) : (
                            tableForeignKeys.map((fk) => (
                              <div
                                key={`${fk.name}:${fk.column}`}
                                className="flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-hover/40"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="truncate font-semibold text-text-primary">
                                    {fk.name}
                                  </div>
                                  <div className="truncate text-[11px] text-accent">
                                    {fk.column} → {fk.refTable}.{fk.refColumn}
                                    {fk.onDelete ? ` (ON DELETE ${fk.onDelete})` : ""}
                                  </div>
                                </div>
                                {dbTab.engine !== "sqlite" && (
                                  <button
                                    type="button"
                                    title={t("db.dropForeignKey")}
                                    onClick={() => {
                                      const tbl = qualifyTableName(
                                        dbTab.engine,
                                        selectedObj.namespace,
                                        selectedObj.name
                                      );
                                      const fkId = quoteSqlIdentifier(dbTab.engine, fk.name);
                                      const sql =
                                        dbTab.engine === "mysql" || dbTab.engine === "mariadb"
                                          ? `ALTER TABLE ${tbl} DROP FOREIGN KEY ${fkId};`
                                          : `ALTER TABLE ${tbl} DROP CONSTRAINT ${fkId};`;
                                      openConfirmDialog({
                                        title: t("db.dropForeignKey"),
                                        message: `${t("db.dropForeignKey")}: ${fk.name}`,
                                        detail: sql,
                                        confirmLabel: t("common.delete"),
                                        tone: "danger",
                                        onConfirm: async () => {
                                          try {
                                            await api.dbExecuteQuery(
                                              dbTab.runtimeId,
                                              sql,
                                              selectedObj.namespace
                                            );
                                            const m = await api.dbGetTableMetadata(
                                              dbTab.runtimeId,
                                              selectedObj.namespace,
                                              selectedObj.name
                                            );
                                            setTableForeignKeys(m.foreignKeys);
                                            pushToast("success", t("db.alterSuccess"));
                                          } catch (err) {
                                            pushToast("error", String(err));
                                          }
                                        },
                                      });
                                    }}
                                    className="rounded-sm p-1 text-text-muted hover:text-error"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                )}
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* QUERY CONSOLE VIEW */}
            {activeView === "query" && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div className="flex shrink-0 flex-col gap-2 border-b border-border bg-panel/40 p-3">
                  {isEs ? (
                    <div className="space-y-2">
                      <div className="flex items-center gap-2">
                        <select
                          value={esMethod}
                          onChange={(e) => setEsMethod(e.target.value)}
                          className="rounded-sm border border-border bg-app px-2 py-1 font-mono font-semibold text-accent"
                        >
                          <option value="GET">GET</option>
                          <option value="POST">POST</option>
                          <option value="PUT">PUT</option>
                          <option value="DELETE">DELETE</option>
                        </select>
                        <input
                          type="text"
                          value={esPath}
                          onChange={(e) => setEsPath(e.target.value)}
                          placeholder={t("db.esPath")}
                          className="flex-1 select-text rounded-sm border border-border bg-app px-2.5 py-1 font-mono text-text-primary"
                        />
                        <button
                          type="button"
                          disabled={runningQuery}
                          onClick={() => void handleExecuteQuery()}
                          className="inline-flex items-center gap-1.5 rounded-sm bg-accent px-3 py-1 font-medium text-white hover:bg-accent-hover disabled:opacity-50"
                        >
                          {runningQuery ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                          <span>{t("db.esSend")}</span>
                        </button>
                      </div>
                      <textarea
                        rows={4}
                        value={esBody}
                        onChange={(e) => setEsBody(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                            e.preventDefault();
                            void handleExecuteQuery();
                          }
                        }}
                        placeholder='{ "query": { "match_all": {} } }'
                        spellCheck={false}
                        style={{ fontSize: `${editorFontPx}px` }}
                        className="w-full resize-y select-text rounded-sm border border-border bg-app p-2 font-mono text-text-primary focus:border-accent focus:outline-none"
                      />
                    </div>
                  ) : (
                    <>
                      {/* Multi-Tab SQL Query Switcher + Formatter */}
                      {isSql && (
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                            {queryTabs.map((qt) => {
                              const active = qt.id === activeQueryTab.id;
                              return (
                                <div
                                  key={qt.id}
                                  onClick={() => {
                                    setActiveQueryTabId(qt.id);
                                    setSelectedSqlText("");
                                  }}
                                  className={`group flex shrink-0 cursor-pointer items-center gap-1.5 rounded-sm border px-2 py-0.5 text-[11px] ${
                                    active
                                      ? "border-accent bg-app font-medium text-accent"
                                      : "border-border bg-sidebar text-text-secondary hover:bg-hover hover:text-text-primary"
                                  }`}
                                >
                                  <span>{qt.title}</span>
                                  {queryTabs.length > 1 && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        closeQueryTab(qt.id);
                                      }}
                                      className="rounded-sm p-0.5 text-text-muted hover:bg-hover hover:text-text-primary"
                                    >
                                      <X className="h-2.5 w-2.5" />
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                            <button
                              type="button"
                              title={t("db.newQueryTab")}
                              onClick={addQueryTab}
                              className="rounded-sm border border-border bg-sidebar p-1 text-text-muted hover:bg-hover hover:text-text-primary"
                            >
                              <Plus className="h-3 w-3" />
                            </button>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {/* Saved SQL Favorites Dropdown */}
                            <div className="relative">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSavedMenuOpen((v) => !v);
                                }}
                                className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
                              >
                                <Bookmark className="h-3 w-3 text-warning" />
                                <span>
                                  {t("db.savedQueries")} ({savedQueries.length})
                                </span>
                              </button>
                              {savedMenuOpen && (
                                <div
                                  onMouseDown={(e) => e.stopPropagation()}
                                  className="absolute right-0 top-full z-40 mt-1 w-72 rounded-md border border-border bg-panel p-1.5 shadow-2xl"
                                >
                                  <div className="mb-1 flex items-center justify-between px-1.5 py-0.5 text-[10.5px] font-semibold text-text-muted">
                                    <span>{t("db.savedQueries")}</span>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setSavingQueryName(activeQueryTab.title || "My Query");
                                      }}
                                      className="inline-flex items-center gap-0.5 text-accent hover:underline"
                                    >
                                      <BookmarkPlus className="h-3 w-3" />
                                      <span>{t("db.saveCurrentSql")}</span>
                                    </button>
                                  </div>
                                  {savingQueryName !== null && (
                                    <form
                                      onSubmit={(e) => {
                                        e.preventDefault();
                                        if (!savingQueryName.trim() || !queryText.trim()) return;
                                        const entry: SavedSqlQuery = {
                                          id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                                          name: savingQueryName.trim(),
                                          sql: queryText.trim(),
                                          dbId: dbTab.dbId,
                                          engine: dbTab.engine,
                                          createdAt: new Date().toISOString(),
                                        };
                                        const next = [entry, ...savedQueries];
                                        setSavedQueries(next);
                                        saveSavedSqlQueries(next);
                                        setSavingQueryName(null);
                                        pushToast("success", t("db.savedQueryAdded"));
                                      }}
                                      className="mb-1.5 flex items-center gap-1 px-1"
                                    >
                                      <input
                                        autoFocus
                                        value={savingQueryName}
                                        onChange={(e) => setSavingQueryName(e.target.value)}
                                        placeholder={t("db.savedQueryName")}
                                        className="min-w-0 flex-1 rounded-sm border border-accent bg-app px-2 py-0.5 text-xs text-text-primary"
                                      />
                                      <button
                                        type="submit"
                                        className="rounded-sm bg-accent px-2 py-0.5 text-[11px] text-white"
                                      >
                                        {t("common.save")}
                                      </button>
                                    </form>
                                  )}
                                  <div className="max-h-56 space-y-1 overflow-y-auto">
                                    {savedQueries.length === 0 ? (
                                      <div className="py-4 text-center text-[11px] text-text-muted">
                                        {t("common.none")}
                                      </div>
                                    ) : (
                                      savedQueries.map((sq) => (
                                        <div
                                          key={sq.id}
                                          className="group flex items-center justify-between gap-1.5 rounded-sm bg-app/70 px-2 py-1 hover:bg-hover"
                                        >
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setQueryText(sq.sql);
                                              setSavedMenuOpen(false);
                                            }}
                                            className="min-w-0 flex-1 text-left"
                                          >
                                            <div className="truncate font-medium text-text-primary">
                                              {sq.name}
                                            </div>
                                            <div className="truncate font-mono text-[10px] text-text-muted">
                                              {sq.sql}
                                            </div>
                                          </button>
                                          <button
                                            type="button"
                                            title={t("common.delete")}
                                            onClick={() => {
                                              const next = savedQueries.filter((x) => x.id !== sq.id);
                                              setSavedQueries(next);
                                              saveSavedSqlQueries(next);
                                            }}
                                            className="rounded-sm p-1 text-text-muted hover:text-error"
                                          >
                                            <Trash2 className="h-3 w-3" />
                                          </button>
                                        </div>
                                      ))
                                    )}
                                  </div>
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              title="EXPLAIN"
                              disabled={runningQuery}
                              onClick={() => {
                                const raw = (selectedSqlText.trim() || queryText.trim()).replace(
                                  /;+$/,
                                  ""
                                );
                                if (!raw) return;
                                const check = validateExplainSql(raw);
                                if (!check.ok) {
                                  pushToast(
                                    "warning",
                                    t("db.explainNotSupported", {
                                      keyword: check.firstKeyword ?? "SQL",
                                    })
                                  );
                                  return;
                                }
                                const explainSql = check.alreadyExplain
                                  ? raw
                                  : dbTab.engine === "sqlite"
                                    ? `EXPLAIN QUERY PLAN ${raw}`
                                    : `EXPLAIN ${raw}`;
                                void handleExecuteQuery({ query: explainSql });
                              }}
                              className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] text-text-secondary hover:bg-hover hover:text-warning disabled:opacity-40"
                            >
                              <Activity className="h-3 w-3 text-warning" />
                              <span>EXPLAIN</span>
                            </button>
                            <button
                              type="button"
                              title={t("db.formatSql")}
                              onClick={() => setQueryText(formatSql(queryText))}
                              className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] text-text-secondary hover:bg-hover hover:text-accent"
                            >
                              <Sparkles className="h-3 w-3 text-accent" />
                              <span>{t("db.formatSql")}</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {isSql ? (
                        <div className="h-[168px] min-h-[120px] w-full resize-y overflow-hidden rounded-sm border border-border focus-within:border-accent">
                          <SqlCodeEditor
                            value={queryText}
                            onChange={setQueryText}
                            onSelectionChange={setSelectedSqlText}
                            executing={runningQuery}
                            onExecute={(sel) =>
                              void handleExecuteQuery(sel ? { query: sel } : undefined)
                            }
                            placeholder={t("db.queryPlaceholderSql")}
                            fontSizePx={editorFontPx}
                            engine={dbTab.engine}
                            tables={objects}
                            activeTableName={selectedObj?.name ?? null}
                            activeTableColumns={columnsSchema}
                            onRequestTableColumns={handleRequestTableColumns}
                          />
                        </div>
                      ) : (
                        <textarea
                          rows={5}
                          value={queryText}
                          onChange={(e) => setQueryText(e.target.value)}
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                              e.preventDefault();
                              void handleExecuteQuery();
                            }
                          }}
                          placeholder={
                            isRedis
                              ? t("db.queryPlaceholderRedis")
                              : t("db.queryPlaceholderMongo")
                          }
                          spellCheck={false}
                          style={{ fontSize: `${editorFontPx}px` }}
                          className="w-full resize-y select-text rounded-sm border border-border bg-app p-2.5 font-mono text-text-primary focus:border-accent focus:outline-none"
                        />
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                          {recentQueries.slice(0, 4).map((rq, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setQueryText(rq)}
                              className="max-w-[180px] shrink-0 truncate rounded-sm border border-border bg-app px-2 py-0.5 font-mono text-[10px] text-text-muted hover:text-text-primary"
                            >
                              {rq}
                            </button>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {/* Manual Transaction Mode Controls (Transactional SQL engines only) */}
                          {supportsTx && (
                            <div className="flex items-center gap-1 rounded-sm border border-border bg-app px-1 py-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  if (txMode === "manual" && txActive) {
                                    pushToast("warning", t("db.txActive"));
                                    return;
                                  }
                                  setTxMode((m) => (m === "auto" ? "manual" : "auto"));
                                }}
                                className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[10.5px] font-medium ${
                                  txMode === "manual"
                                    ? "bg-warning/20 text-warning"
                                    : "text-text-secondary hover:text-text-primary"
                                }`}
                              >
                                <GitBranch className="h-3 w-3" />
                                <span>{txMode === "manual" ? t("db.txManual") : t("db.txAuto")}</span>
                              </button>
                              {txMode === "manual" && (
                                <>
                                  {!txActive ? (
                                    <button
                                      type="button"
                                      disabled={txBusy}
                                      onClick={() => void handleTxBegin()}
                                      className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-accent hover:bg-accent hover:text-white disabled:opacity-40"
                                    >
                                      {t("db.txBegin")}
                                    </button>
                                  ) : (
                                    <>
                                      <span className="rounded-sm bg-warning/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-warning">
                                        {t("db.txActive")}
                                      </span>
                                      <button
                                        type="button"
                                        disabled={txBusy}
                                        onClick={() => void handleTxCommit()}
                                        className="rounded-sm bg-success/20 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-success hover:bg-success hover:text-white disabled:opacity-40"
                                      >
                                        {t("db.txCommit")}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={txBusy}
                                        onClick={() => void handleTxRollback()}
                                        className="rounded-sm bg-error/20 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-error hover:bg-error hover:text-white disabled:opacity-40"
                                      >
                                        {t("db.txRollback")}
                                      </button>
                                    </>
                                  )}
                                </>
                              )}
                            </div>
                          )}

                          {activeGridResult && (
                            <span className="font-mono text-[11px] text-text-muted">
                              {t("db.rowsInfo", {
                                rows: activeGridResult.affectedRows,
                                ms: activeGridResult.executionMs,
                              })}
                            </span>
                          )}
                          {queryResult && (
                            <button
                              type="button"
                              onClick={() => {
                                if (normSel && resultFormat === "table") {
                                  void copySelection(queryResult, "tsv");
                                } else {
                                  const payload = queryResult.rawJson ?? queryResult.rows;
                                  void navigator.clipboard
                                    .writeText(JSON.stringify(payload, null, 2))
                                    .then(() => pushToast("info", t("db.copiedResult")));
                                }
                              }}
                              className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-1 text-[11px] text-text-secondary hover:bg-hover"
                            >
                              <Copy className="h-3 w-3" />
                              {normSel && resultFormat === "table"
                                ? t("db.copySelected")
                                : t("common.copy")}
                            </button>
                          )}
                          {runningQuery && (
                            <button
                              type="button"
                              onClick={() =>
                                void api.dbCancelQuery(
                                  dbTab.runtimeId,
                                  activeSqlQueryIdRef.current
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-sm bg-error px-2.5 py-1 font-medium text-white hover:opacity-90"
                            >
                              <Square className="h-3 w-3 fill-current" />
                              <span>{t("db.cancelQuery")}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={runningQuery}
                            onClick={() => void handleExecuteQuery()}
                            className="inline-flex items-center gap-1.5 rounded-sm bg-accent px-3.5 py-1 font-medium text-white hover:bg-accent-hover disabled:opacity-50"
                          >
                            {runningQuery ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Play className="h-3.5 w-3.5" />
                            )}
                            <span>
                              {runningQuery
                                ? t("db.executing")
                                : selectedSqlText.trim()
                                  ? t("db.executeSelectedBtn")
                                  : t("db.executeBtn")}
                            </span>
                          </button>
                        </div>
                      </div>
                    </>
                  )}

                  {queryError && (
                    <div className="select-text rounded-sm border border-error/40 bg-error/10 px-3 py-2 font-mono text-[11px] text-error">
                      {queryError}
                    </div>
                  )}
                </div>

                {/* Multi-Result-Set Sub-Tabs (Result 1 / Result 2 / ...) */}
                {activeQueryTab.results.length > 1 && (
                  <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-panel/60 px-3 py-1">
                    {activeQueryTab.results.map((entry, idx) => {
                      const active = idx === activeQueryTab.activeResultIdx;
                      return (
                        <button
                          key={idx}
                          type="button"
                          title={entry.sql}
                          onClick={() => setActiveResultIdx(idx)}
                          className={`shrink-0 rounded-sm border px-2 py-0.5 font-mono text-[10.5px] ${
                            active
                              ? "border-accent bg-app font-semibold text-accent"
                              : entry.error
                                ? "border-error/40 bg-error/10 text-error"
                                : "border-border bg-sidebar text-text-secondary hover:bg-hover hover:text-text-primary"
                          }`}
                        >
                          {entry.title}
                          {entry.result ? ` (${entry.result.rows.length})` : ""}
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Query Results Area */}
                <div className="flex items-center justify-between border-b border-border bg-sidebar px-3 py-1">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setResultFormat("table")}
                      className={`inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] ${
                        resultFormat === "table"
                          ? "bg-hover font-medium text-accent"
                          : "text-text-muted hover:text-text-primary"
                      }`}
                    >
                      <Table2 className="h-3 w-3" />
                      {t("db.tabData")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setResultFormat("json")}
                      className={`inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] ${
                        resultFormat === "json"
                          ? "bg-hover font-medium text-accent"
                          : "text-text-muted hover:text-text-primary"
                      }`}
                    >
                      <FileJson className="h-3 w-3" />
                      {t("db.tabJson")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setResultFormat("chart")}
                      className={`inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] ${
                        resultFormat === "chart"
                          ? "bg-hover font-medium text-accent"
                          : "text-text-muted hover:text-text-primary"
                      }`}
                    >
                      <BarChart3 className="h-3 w-3" />
                      {t("db.chartBar")}
                    </button>
                    {normSel && resultFormat === "table" && queryResult && (
                      <button
                        type="button"
                        onClick={() => void copySelection(queryResult, "tsv")}
                        className="ml-1 inline-flex items-center gap-1 rounded-sm bg-accent/15 px-2 py-0.5 font-mono text-[10px] font-medium text-accent hover:bg-accent hover:text-white"
                      >
                        <Copy className="h-2.5 w-2.5" />
                        <span>
                          {t("db.selectedCells", {
                            rows: normSel.rows,
                            cols: normSel.cols,
                            count: normSel.count,
                          })}
                        </span>
                      </button>
                    )}
                  </div>
                  {queryResult && !queryError && (
                    <div className="flex items-center gap-1.5">
                      {isQueryResultStale && (
                        <span
                          title={
                            queryStaleReason === "runtime_changed"
                              ? "连接已重连或切换目标，旧结果已失效，请重新执行查询"
                              : queryStaleReason === "namespace_changed"
                                ? `结果来自模式 "${activeExecutedNamespace ?? ""}"，当前已切换至 "${selectedNs}"，导出/另存将绑定原模式或需重新执行`
                                : "编辑器中的 SQL 已修改，当前结果与导出/另存均绑定上次实际执行的语句"
                          }
                          className="rounded-sm border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-[10px] text-warning"
                        >
                          {queryStaleReason === "runtime_changed"
                            ? "连接已变更（结果已过期，请重跑）"
                            : queryStaleReason === "namespace_changed"
                              ? `模式已切换（结果来自 ${activeExecutedNamespace || "原模式"}）`
                              : "SQL 已修改（结果来自上次执行）"}
                        </span>
                      )}
                      {resultFormat === "table" && (
                        <div className="relative flex items-center">
                          <Filter className="pointer-events-none absolute left-1.5 h-3 w-3 text-text-muted" />
                          <input
                            type="text"
                            value={gridFilter}
                            onChange={(e) => setGridFilter(e.target.value)}
                            placeholder={t("db.quickFilterRows")}
                            className="h-5 w-28 rounded-sm border border-border bg-app pl-5 pr-1.5 text-[10px] text-text-primary placeholder:text-text-muted focus:w-40 focus:border-accent focus:outline-none"
                          />
                        </div>
                      )}
                      <ExportDropdown
                        label={t("db.exportShort")}
                        showSql={isSql}
                        compact
                        onSelect={(fmt) => handleExport(queryResult, fmt, "query")}
                      />
                      {isSql && queryResult.columns.length > 0 && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              const baseSql = (activeExecutedSql ?? "").trim().replace(/;+$/, "");
                              if (!baseSql) {
                                pushToast("warning", "当前结果未绑定已执行的 SQL，请重新执行查询后再另存为视图。");
                                return;
                              }
                              const ctx = resolveQueryResultActionContext({
                                executedNamespace: activeExecutedNamespace,
                                currentNamespace: selectedNs,
                                executedRuntimeId: activeExecutedRuntimeId,
                                currentRuntimeId: dbTab.runtimeId,
                              });
                              if (!ctx.ok) {
                                pushToast("warning", ctx.error ?? "旧查询结果已失效，请重新执行查询后再另存为视图。");
                                return;
                              }
                              setSaveAsModal({
                                mode: "view",
                                name: "v_query_result",
                                sql: baseSql,
                                sourceNamespace: ctx.sourceNamespace,
                                targetNamespace: ctx.targetNamespace,
                              });
                            }}
                            className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[10.5px] text-text-secondary hover:bg-hover hover:text-accent"
                          >
                            <Eye className="h-3 w-3" />
                            <span>{t("db.saveAsView")}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const baseSql = (activeExecutedSql ?? "").trim().replace(/;+$/, "");
                              if (!baseSql) {
                                pushToast("warning", "当前结果未绑定已执行的 SQL，请重新执行查询后再另存为表。");
                                return;
                              }
                              const ctx = resolveQueryResultActionContext({
                                executedNamespace: activeExecutedNamespace,
                                currentNamespace: selectedNs,
                                executedRuntimeId: activeExecutedRuntimeId,
                                currentRuntimeId: dbTab.runtimeId,
                              });
                              if (!ctx.ok) {
                                pushToast("warning", ctx.error ?? "旧查询结果已失效，请重新执行查询后再另存为表。");
                                return;
                              }
                              setSaveAsModal({
                                mode: "table",
                                name: "t_query_result",
                                sql: baseSql,
                                sourceNamespace: ctx.sourceNamespace,
                                targetNamespace: ctx.targetNamespace,
                              });
                            }}
                            className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[10.5px] text-text-secondary hover:bg-hover hover:text-accent"
                          >
                            <Table2 className="h-3 w-3" />
                            <span>{t("db.saveAsTable")}</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>

                <div className="min-h-0 flex-1 overflow-hidden">
                  {renderDataGrid(queryResult, runningQuery)}
                </div>

                {selectionStats && resultFormat === "table" && (
                  <div className="flex shrink-0 flex-wrap items-center gap-4 border-t border-border bg-sidebar/90 px-3 py-1 font-mono text-[11px] text-text-secondary">
                    <span>
                      {t("db.aggCount")}:{" "}
                      <strong className="text-text-primary">{selectionStats.count}</strong>
                    </span>
                    <span>
                      {t("db.aggNonNull")}:{" "}
                      <strong className="text-text-primary">{selectionStats.nonNull}</strong>
                    </span>
                    {selectionStats.numericCount > 0 && (
                      <>
                        <span>
                          {t("db.aggSum")}:{" "}
                          <strong className="text-accent">
                            {Number(selectionStats.sum.toFixed(4))}
                          </strong>
                        </span>
                        <span>
                          {t("db.aggAvg")}:{" "}
                          <strong className="text-accent">
                            {Number(selectionStats.avg.toFixed(4))}
                          </strong>
                        </span>
                        <span>
                          {t("db.aggMin")}:{" "}
                          <strong className="text-success">{selectionStats.min}</strong>
                        </span>
                        <span>
                          {t("db.aggMax")}:{" "}
                          <strong className="text-warning">{selectionStats.max}</strong>
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Left Table Right-Click Context Menu (DDL / Rename / Truncate / Drop) */}
      {objCtxMenu && isSql && (
        <div
          style={{ left: objCtxMenu.x, top: objCtxMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
          className="fixed z-50 min-w-[176px] rounded-md border border-border bg-panel p-1 text-xs shadow-2xl"
        >
          <div className="truncate border-b border-border/60 px-2 py-1 font-mono text-[10.5px] text-text-muted">
            {objCtxMenu.obj.name}
          </div>
          <button
            type="button"
            onClick={async () => {
              const target = objCtxMenu.obj;
              setObjCtxMenu(null);
              try {
                let ddl = "";
                const qTbl = qualifyTableName(dbTab.engine, target.namespace, target.name);
                if (dbTab.engine === "mysql" || dbTab.engine === "mariadb") {
                  const res = await api.dbExecuteQuery(
                    dbTab.runtimeId,
                    `SHOW CREATE TABLE ${qTbl}`,
                    target.namespace
                  );
                  ddl = String(res.rows[0]?.[1] ?? res.rows[0]?.[0] ?? "");
                } else if (dbTab.engine === "sqlite") {
                  const res = await api.dbExecuteQuery(
                    dbTab.runtimeId,
                    `SELECT sql FROM sqlite_master WHERE name = ${formatSqlLiteral(target.name)}`,
                    target.namespace
                  );
                  ddl = String(res.rows[0]?.[0] ?? "");
                } else {
                  const cols = await api.dbDescribeObject(
                    dbTab.runtimeId,
                    target.namespace,
                    target.name
                  );
                  ddl = `CREATE TABLE ${qTbl} (\n${cols
                    .map(
                      (c) =>
                        `  ${quoteSqlIdentifier(dbTab.engine, c.name)} ${c.dataType}${
                          c.nullable ? "" : " NOT NULL"
                        }`
                    )
                    .join(",\n")}\n);`;
                }
                if (ddl) {
                  setQueryText(ddl);
                  setActiveView("query");
                  try {
                    await navigator.clipboard.writeText(ddl);
                    pushToast("success", t("db.ddlCopied"));
                  } catch {
                    pushToast("warning", t("db.copyFailed"));
                  }
                }
              } catch (err) {
                pushToast("error", String(err));
              }
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
          >
            <Code2 className="h-3.5 w-3.5 text-accent" />
            <span>{t("db.showCreateTable")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setRenamingTableObj(objCtxMenu.obj);
              setRenameTableInput(objCtxMenu.obj.name);
              setObjCtxMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-text-primary hover:bg-hover"
          >
            <Pencil className="h-3.5 w-3.5 text-text-muted" />
            <span>{t("db.renameTable")}</span>
          </button>
          <div className="my-1 border-t border-border/60" />
          <button
            type="button"
            onClick={() => {
              const target = objCtxMenu.obj;
              setObjCtxMenu(null);
              const qTbl = qualifyTableName(dbTab.engine, target.namespace, target.name);
              const sql =
                dbTab.engine === "sqlite" ? `DELETE FROM ${qTbl};` : `TRUNCATE TABLE ${qTbl};`;
              openConfirmDialog({
                title: t("db.truncateTable"),
                message: t("db.truncateTableConfirm", { table: target.name }),
                detail: sql,
                confirmLabel: t("db.truncateTable"),
                tone: "danger",
                onConfirm: async () => {
                  try {
                    await api.dbExecuteQuery(dbTab.runtimeId, sql, target.namespace);
                    pushToast("success", t("db.alterSuccess"));
                    if (selectedObj?.name === target.name) void loadObjectData(target, 0);
                  } catch (err) {
                    pushToast("error", String(err));
                  }
                },
              });
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-warning hover:bg-hover"
          >
            <Eraser className="h-3.5 w-3.5" />
            <span>{t("db.truncateTable")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const target = objCtxMenu.obj;
              setObjCtxMenu(null);
              const qTbl = qualifyTableName(dbTab.engine, target.namespace, target.name);
              const sql = `DROP ${target.kind === "view" ? "VIEW" : "TABLE"} ${qTbl};`;
              openConfirmDialog({
                title: t("db.dropTable"),
                message: t("db.dropTableConfirm", { table: target.name }),
                detail: sql,
                confirmLabel: t("common.delete"),
                tone: "danger",
                onConfirm: async () => {
                  try {
                    await api.dbExecuteQuery(dbTab.runtimeId, sql, target.namespace);
                    if (selectedObj?.name === target.name) {
                      navReqIdRef.current += 1;
                      loadedSourceRef.current = null;
                      setLoadedSource(null);
                      setSelectedObj(null);
                      setPreviewResult(null);
                    }
                    void loadObjects(selectedNs);
                    pushToast("success", t("db.alterSuccess"));
                  } catch (err) {
                    pushToast("error", String(err));
                  }
                },
              });
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-error hover:bg-hover"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{t("db.dropTable")}</span>
          </button>
        </div>
      )}

      {/* Rename Table Mini Dialog */}
      {renamingTableObj && (
        <div
          onClick={() => setRenamingTableObj(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              const nextName = renameTableInput.trim();
              if (!nextName || nextName === renamingTableObj.name) {
                setRenamingTableObj(null);
                return;
              }
              const oldQ = qualifyTableName(
                dbTab.engine,
                renamingTableObj.namespace,
                renamingTableObj.name
              );
              const newId =
                dbTab.engine === "mysql" || dbTab.engine === "mariadb"
                  ? qualifyTableName(dbTab.engine, renamingTableObj.namespace, nextName)
                  : quoteSqlIdentifier(dbTab.engine, nextName);
              const sql = `ALTER TABLE ${oldQ} RENAME TO ${newId};`;
              try {
                await api.dbExecuteQuery(dbTab.runtimeId, sql, renamingTableObj.namespace);
                setRenamingTableObj(null);
                void loadObjects(selectedNs);
                pushToast("success", t("db.alterSuccess"));
              } catch (err) {
                pushToast("error", String(err));
              }
            }}
            className="w-full max-w-sm space-y-3 rounded-lg border border-border bg-panel p-4 shadow-2xl"
          >
            <div className="text-sm font-semibold text-text-primary">{t("db.renameTable")}</div>
            <input
              autoFocus
              value={renameTableInput}
              onChange={(e) => setRenameTableInput(e.target.value)}
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenamingTableObj(null)}
                className="rounded-sm border border-border bg-app px-3 py-1 text-xs text-text-secondary hover:bg-hover"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="rounded-sm bg-accent px-3 py-1 text-xs font-medium text-white hover:bg-accent-hover"
              >
                {t("common.confirm")}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Create Database Mini Dialog */}
      {createDbOpen && isSql && (
        <div
          onClick={() => setCreateDbOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              const name = newDbName.trim();
              if (!name) return;
              const sql = `CREATE DATABASE ${quoteSqlIdentifier(dbTab.engine, name)};`;
              try {
                await api.dbExecuteQuery(dbTab.runtimeId, sql, null);
                setCreateDbOpen(false);
                const list = await refreshNamespaces();
                if (list?.some((n) => n.name === name)) {
                  setSelectedNs(name);
                }
                pushToast("success", t("db.alterSuccess"));
              } catch (err) {
                pushToast("error", String(err));
              }
            }}
            className="w-full max-w-sm space-y-3 rounded-lg border border-border bg-panel p-4 shadow-2xl"
          >
            <div className="text-sm font-semibold text-text-primary">{t("db.createDatabase")}</div>
            <input
              autoFocus
              required
              value={newDbName}
              onChange={(e) => setNewDbName(e.target.value)}
              placeholder="my_database"
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreateDbOpen(false)}
                className="rounded-sm border border-border bg-app px-3 py-1 text-xs text-text-secondary hover:bg-hover"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="rounded-sm bg-accent px-3 py-1 text-xs font-medium text-white hover:bg-accent-hover"
              >
                {t("common.create")}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Parameterized SQL Variables Modal (:param / {{param}}) */}
      {sqlParamPrompt && (
        <div
          onClick={() => setSqlParamPrompt(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const substituted = substituteSqlParams(sqlParamPrompt.sql, sqlParamPrompt.values);
              setSqlParamPrompt(null);
              void handleExecuteQuery({ query: substituted, skipParams: true });
            }}
            className="w-full max-w-md space-y-3 rounded-lg border border-border bg-panel p-4 shadow-2xl"
          >
            <div className="text-sm font-semibold text-text-primary">{t("db.sqlParamsTitle")}</div>
            <div className="max-h-64 space-y-2 overflow-y-auto">
              {sqlParamPrompt.params.map((p, idx) => (
                <label key={p} className="block space-y-1 text-xs">
                  <span className="font-mono font-semibold text-accent">{p}</span>
                  <input
                    autoFocus={idx === 0}
                    type="text"
                    value={sqlParamPrompt.values[p] ?? ""}
                    onChange={(e) =>
                      setSqlParamPrompt({
                        ...sqlParamPrompt,
                        values: { ...sqlParamPrompt.values, [p]: e.target.value },
                      })
                    }
                    placeholder="NULL / value"
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
                  />
                </label>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSqlParamPrompt(null)}
                className="rounded-sm border border-border bg-app px-3 py-1 text-xs text-text-secondary hover:bg-hover"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="inline-flex items-center gap-1 rounded-sm bg-accent px-3 py-1 text-xs font-medium text-white hover:bg-accent-hover"
              >
                <Play className="h-3 w-3" />
                <span>{t("db.sqlParamsRun")}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Visual Create Table Modal */}
      {isSql && createTableOpen && (
        <Suspense fallback={null}>
          <DbCreateTableModal
            open={createTableOpen}
            onClose={() => setCreateTableOpen(false)}
            runtimeId={dbTab.runtimeId}
            engine={dbTab.engine}
            namespace={selectedNs}
            existingTables={objects}
            onCreated={async (tableName) => {
              const refreshed = await api
                .dbListObjects(dbTab.runtimeId, selectedNs)
                .catch(() => objects);
              setObjects(refreshed);
              const found = refreshed.find(
                (o) => o.name.toLowerCase() === tableName.toLowerCase()
              );
              if (found) handleSelectObject(found);
            }}
          />
        </Suspense>
      )}

      {/* Interactive ER Diagram Modal */}
      {isSql && erModalOpen && (
        <Suspense fallback={null}>
          <DbErDiagramModal
            open={erModalOpen}
            onClose={() => setErModalOpen(false)}
            runtimeId={dbTab.runtimeId}
            namespace={selectedNs}
          />
        </Suspense>
      )}

      {/* Global Find in Database Modal */}
      {isSql && findInDbOpen && (
        <Suspense fallback={null}>
          <DbFindInDatabaseModal
            open={findInDbOpen}
            onClose={() => setFindInDbOpen(false)}
            runtimeId={dbTab.runtimeId}
            namespace={selectedNs}
            onJumpToHit={(table, kw, matchedCols) => {
              const targetObj =
                objects.find((o) => o.name.toLowerCase() === table.toLowerCase()) ??
                ({ name: table, namespace: selectedNs, kind: "table" } as DbObjectItem);
              const escaped = kw.replace(/'/g, "''");
              const whereParts = matchedCols.map((c) => {
                const qCol = quoteSqlIdentifier(dbTab.engine, c);
                if (dbTab.engine === "postgres") {
                  return `CAST(${qCol} AS TEXT) ILIKE '%${escaped}%'`;
                }
                const castType = dbTab.engine === "sqlite" ? "TEXT" : "CHAR";
                return `LOWER(CAST(${qCol} AS ${castType})) LIKE LOWER('%${escaped}%')`;
              });
              const whereClause = whereParts.join(" OR ");
              guardUnsavedGridChanges(() => {
                setSelectedObj(targetObj);
                setActiveView("data");
                setServerWhere(whereClause);
                setServerOrderBy("");
                setServerOrderDir("ASC");
                void loadObjectData(targetObj, 0, {
                  whereClause,
                  orderBy: "",
                  orderDir: "ASC",
                });
              });
            }}
          />
        </Suspense>
      )}

      {/* Save Query Result as View / New Table Modal */}
      {saveAsModal && isSql && (
        <div
          onClick={() => setSaveAsModal(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              const targetName = saveAsModal.name.trim();
              if (!targetName) return;
              const targetNs = saveAsModal.targetNamespace.trim();
              const sourceNs = saveAsModal.sourceNamespace.trim();
              const qTarget = qualifyTableName(dbTab.engine, targetNs, targetName);
              const ddl =
                saveAsModal.mode === "view"
                  ? `CREATE VIEW ${qTarget} AS\n${saveAsModal.sql};`
                  : `CREATE TABLE ${qTarget} AS\n${saveAsModal.sql};`;
              try {
                // Execute in the original query's sourceNamespace so unqualified tables resolve against the original schema (#4)
                await api.dbExecuteQuery(dbTab.runtimeId, ddl, sourceNs || null);
                setSaveAsModal(null);
                pushToast("success", t("db.alterSuccess"));
                await loadObjects(targetNs || selectedNs);
              } catch (err) {
                pushToast("error", String(err));
              }
            }}
            className="w-full max-w-lg space-y-3 rounded-lg border border-border bg-panel p-4 shadow-2xl"
          >
            <div className="text-sm font-semibold text-text-primary">
              {saveAsModal.mode === "view" ? t("db.saveAsView") : t("db.saveAsTable")}
            </div>
            {dbTab.engine !== "sqlite" && (
              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <label className="space-y-1">
                  <span className="text-text-muted">查询执行模式（源）</span>
                  <input
                    value={saveAsModal.sourceNamespace}
                    onChange={(e) =>
                      setSaveAsModal({ ...saveAsModal, sourceNamespace: e.target.value })
                    }
                    className="w-full rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-text-muted">保存目标模式</span>
                  <input
                    value={saveAsModal.targetNamespace}
                    onChange={(e) =>
                      setSaveAsModal({ ...saveAsModal, targetNamespace: e.target.value })
                    }
                    className="w-full rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
                  />
                </label>
              </div>
            )}
            <input
              autoFocus
              required
              value={saveAsModal.name}
              onChange={(e) => setSaveAsModal({ ...saveAsModal, name: e.target.value })}
              placeholder={saveAsModal.mode === "view" ? "v_result" : "t_result"}
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
            />
            <pre className="max-h-36 overflow-auto rounded-sm border border-border bg-app p-2 font-mono text-[11px] text-accent">
              {saveAsModal.mode === "view"
                ? `CREATE VIEW ${qualifyTableName(dbTab.engine, saveAsModal.targetNamespace.trim(), saveAsModal.name.trim() || "v_result")} AS\n${saveAsModal.sql};`
                : `CREATE TABLE ${qualifyTableName(dbTab.engine, saveAsModal.targetNamespace.trim(), saveAsModal.name.trim() || "t_result")} AS\n${saveAsModal.sql};`}
            </pre>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSaveAsModal(null)}
                className="rounded-sm border border-border bg-app px-3 py-1 text-xs text-text-secondary hover:bg-hover"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="rounded-sm bg-accent px-3 py-1 text-xs font-medium text-white hover:bg-accent-hover"
              >
                {t("common.create")}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Explicit Target Table & Column Selector for Query Result SQL Export (#6/#9/#10) */}
      {sqlExportModal &&
        (() => {
          const selectedIndices = sqlExportModal.selectedCols
            .map((checked, idx) => (checked ? idx : -1))
            .filter((idx) => idx >= 0);
          const selectedTargetNames = selectedIndices.map(
            (idx) => sqlExportModal.targetColNames[idx] ?? sqlExportModal.res.columns[idx] ?? ""
          );
          const hasEmptyTargetCol = selectedTargetNames.some((n) => n.length === 0);
          const duplicateExportCols = findDuplicateSqlExportColumns(
            selectedTargetNames,
            dbTab.engine
          );
          const duplicateOrigIdxSet = new Set<number>();
          for (const d of duplicateExportCols) {
            for (const pos of d.indices) {
              const orig = selectedIndices[pos];
              if (orig !== undefined) duplicateOrigIdxSet.add(orig);
            }
          }
          const exportBlocked =
            !sqlExportModal.targetTable.trim() ||
            selectedIndices.length === 0 ||
            hasEmptyTargetCol ||
            duplicateExportCols.length > 0;

          return (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
              onClick={() => setSqlExportModal(null)}
            >
              <form
                onClick={(e) => e.stopPropagation()}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (exportBlocked) return;
                  const target = sqlExportModal.targetTable;
                  const filtered = filterExportColumnsAndRows(
                    selectedTargetNames.length === sqlExportModal.res.columns.length
                      ? sqlExportModal.targetColNames
                      : sqlExportModal.res.columns,
                    sqlExportModal.res.rows,
                    selectedIndices
                  );
                  try {
                    const sql = buildSqlInserts(
                      dbTab.engine,
                      sqlExportModal.targetNamespace.trim(),
                      target,
                      selectedTargetNames,
                      filtered.rows
                    );
                    downloadTextFile(
                      `${target.trim()}-${Date.now()}.sql`,
                      sql,
                      "text/sql;charset=utf-8"
                    );
                    setSqlExportModal(null);
                  } catch (err) {
                    pushToast("error", String(err));
                  }
                }}
                className="w-full max-w-md space-y-3 rounded-lg border border-border bg-panel p-4 shadow-2xl"
              >
                <div className="text-sm font-semibold text-text-primary">
                  导出查询结果为 SQL INSERT
                </div>
                <p className="text-[11px] leading-relaxed text-text-secondary">
                  查询控制台的结果可能来自任意表、联表或聚合查询，请明确确认要写入的目标模式、目标表名与唯一导出列名（默认绑定查询执行时的模式，不随左侧切换漂移）。
                </p>
                {dbTab.engine !== "sqlite" && (
                  <div className="space-y-1">
                    <label className="block text-[11px] font-medium text-text-secondary">
                      目标模式 / 数据库（源查询：{sqlExportModal.sourceNamespace || "默认"}）
                    </label>
                    <input
                      value={sqlExportModal.targetNamespace}
                      onChange={(e) =>
                        setSqlExportModal({ ...sqlExportModal, targetNamespace: e.target.value })
                      }
                      placeholder="留空则不带模式前缀"
                      className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
                    />
                  </div>
                )}
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-text-secondary">
                    目标表名
                  </label>
                  <input
                    autoFocus
                    required
                    list="nebula-sql-export-tables"
                    value={sqlExportModal.targetTable}
                    onChange={(e) =>
                      setSqlExportModal({ ...sqlExportModal, targetTable: e.target.value })
                    }
                    placeholder="请输入或选择目标表名..."
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
                  />
                  <datalist id="nebula-sql-export-tables">
                    {sqlTables.map((tbl) => (
                      <option key={tbl.name} value={tbl.name} />
                    ))}
                  </datalist>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] text-text-secondary">
                    <span>
                      导出列 ({selectedIndices.length}/{sqlExportModal.res.columns.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const allChecked = sqlExportModal.selectedCols.every(Boolean);
                        setSqlExportModal({
                          ...sqlExportModal,
                          selectedCols: sqlExportModal.res.columns.map(() => !allChecked),
                        });
                      }}
                      className="text-accent hover:underline"
                    >
                      {sqlExportModal.selectedCols.every(Boolean) ? "取消全选" : "全选"}
                    </button>
                  </div>
                  {duplicateExportCols.length > 0 && (
                    <div className="rounded-sm border border-error/40 bg-error/10 px-2 py-1 text-[11px] text-error">
                      存在重复目标列：
                      {duplicateExportCols.map((d) => `"${d.name}"`).join("、")}
                      。请取消勾选其中一列或修改下方目标列名。
                    </div>
                  )}
                  <div className="max-h-40 space-y-1 overflow-y-auto rounded-sm border border-border bg-app p-2">
                    {sqlExportModal.res.columns.map((col, idx) => {
                      const isDup = duplicateOrigIdxSet.has(idx);
                      const checked = sqlExportModal.selectedCols[idx] ?? true;
                      return (
                        <div
                          key={`${col}-${idx}`}
                          className="flex items-center gap-2 font-mono text-[11px] text-text-primary"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              const next = [...sqlExportModal.selectedCols];
                              next[idx] = e.target.checked;
                              setSqlExportModal({ ...sqlExportModal, selectedCols: next });
                            }}
                            className="accent-accent"
                          />
                          <span className="w-24 shrink-0 truncate text-text-muted" title={col}>
                            #{idx + 1} {col}
                          </span>
                          <input
                            type="text"
                            disabled={!checked}
                            value={sqlExportModal.targetColNames[idx] ?? col}
                            onChange={(e) => {
                              const nextNames = [...sqlExportModal.targetColNames];
                              nextNames[idx] = e.target.value;
                              setSqlExportModal({ ...sqlExportModal, targetColNames: nextNames });
                            }}
                            className={`min-w-0 flex-1 rounded-sm border bg-panel px-1.5 py-0.5 font-mono text-[11px] text-text-primary focus:border-accent focus:outline-none disabled:opacity-40 ${
                              isDup ? "border-error text-error" : "border-border"
                            }`}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setSqlExportModal(null)}
                    className="rounded-sm border border-border bg-app px-3 py-1 text-xs text-text-secondary hover:bg-hover"
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="submit"
                    disabled={exportBlocked}
                    className="rounded-sm bg-accent px-3 py-1 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                  >
                    导出 SQL ({sqlExportModal.res.rows.length} 行)
                  </button>
                </div>
              </form>
            </div>
          );
        })()}

      {/* Logical SQL Dump Modal */}
      {isSql && dumpModalOpen && (
        <Suspense fallback={null}>
          <DbDumpModal
            open={dumpModalOpen}
            onClose={() => setDumpModalOpen(false)}
            runtimeId={dbTab.runtimeId}
            namespace={selectedNs}
            tables={objects}
          />
        </Suspense>
      )}

      {/* Data Import Modal (JSON / CSV / XLSX / SQL) */}
      {(isSql || isMongo) && importModalOpen && (
        <Suspense fallback={null}>
          <DbImportModal
            open={importModalOpen}
            onClose={() => setImportModalOpen(false)}
            runtimeId={dbTab.runtimeId}
            engine={dbTab.engine}
            namespace={selectedNs}
            objects={objects}
            defaultTable={selectedObj?.name ?? null}
            manualTxActive={txActive}
            onImported={async (targetTable) => {
              try {
                const refreshed = await api.dbListObjects(dbTab.runtimeId, selectedNs);
                setObjects(refreshed);
                if (targetTable) {
                  const found =
                    refreshed.find((o) => o.name === targetTable) ??
                    refreshed.find((o) => o.name.toLowerCase() === targetTable.toLowerCase());
                  if (found) {
                    handleSelectObject(found);
                  } else if (
                    selectedObj &&
                    (selectedObj.name === targetTable ||
                      selectedObj.name.toLowerCase() === targetTable.toLowerCase())
                  ) {
                    void loadObjectData(selectedObj, 0);
                  }
                }
              } catch {
                void loadObjects(selectedNs);
              }
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
