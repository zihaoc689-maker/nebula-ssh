import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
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
import { getDbEngineMeta, isSqlEngine } from "../../lib/dbEngines";
import { classifyDbTlsError, formatSslModeShort, getTlsRecoveryPolicy } from "../../lib/dbTls";
import {
  buildSqlInserts,
  buildXlsxBytes,
  formatSqlLiteral,
  quoteSqlIdentifier,
  triggerBinaryDownload,
} from "../../lib/exportUtils";
import {
  buildForeignKeyMatchPairs,
  groupForeignKeysByColumn,
  type DbForeignKeyGroup,
} from "../../lib/fkNavigation";
import { qualifyTableName } from "../../lib/importUtils";
import { detectDangerousDbQuery, getEnvMeta } from "../../lib/safety";
import { formatSql, validateExplainSql } from "../../lib/sqlFormatter";
import { extractSqlParams, splitSqlStatements, substituteSqlParams } from "../../lib/sqlParams";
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

function parseClipboardTsv(text: string): string[][] {
  const clean = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  // Strip trailing completely empty line caused by Excel's trailing newline
  while (rows.length > 0 && rows[rows.length - 1]!.every((c) => c === "")) {
    rows.pop();
  }
  return rows;
}

interface RedisTreeNode {
  name: string;
  fullPath: string;
  children: Map<string, RedisTreeNode>;
  item?: DbObjectItem;
  count: number;
}

function buildRedisTree(items: DbObjectItem[]): RedisTreeNode {
  const root: RedisTreeNode = { name: "", fullPath: "", children: new Map(), count: 0 };
  for (const item of items) {
    const parts = item.name.split(":").filter(Boolean);
    if (parts.length <= 1) {
      root.children.set(`__leaf__${item.name}`, {
        name: item.name,
        fullPath: item.name,
        children: new Map(),
        item,
        count: 1,
      });
      root.count++;
      continue;
    }
    let cur = root;
    cur.count++;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const isLast = i === parts.length - 1;
      const prefix = parts.slice(0, i + 1).join(":");
      const mapKey = isLast ? `__leaf__${item.name}` : `dir:${part}`;
      let child = cur.children.get(mapKey);
      if (!child) {
        child = {
          name: isLast ? part : `${part}:`,
          fullPath: isLast ? item.name : prefix,
          children: new Map(),
          item: isLast ? item : undefined,
          count: 0,
        };
        cur.children.set(mapKey, child);
      }
      child.count++;
      cur = child;
    }
  }
  return root;
}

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

const SQL_DRAFTS_STORAGE_KEY = "nebula_db_sql_drafts_v1";
const SAVED_SQL_STORAGE_KEY = "nebula_db_saved_queries_v1";

function loadSqlDrafts(scopeKey: string): { id: string; title: string; sql: string }[] | null {
  try {
    const raw = localStorage.getItem(SQL_DRAFTS_STORAGE_KEY);
    if (!raw) return null;
    const all = JSON.parse(raw) as Record<string, { id: string; title: string; sql: string }[]>;
    const list = all[scopeKey];
    return Array.isArray(list) && list.length > 0 ? list : null;
  } catch {
    return null;
  }
}

function saveSqlDrafts(scopeKey: string, tabs: { id: string; title: string; sql: string }[]): void {
  try {
    const raw = localStorage.getItem(SQL_DRAFTS_STORAGE_KEY);
    const all = raw
      ? (JSON.parse(raw) as Record<string, { id: string; title: string; sql: string }[]>)
      : {};
    all[scopeKey] = tabs.slice(0, 12);
    localStorage.setItem(SQL_DRAFTS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore quota error
  }
}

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

function escapeCsvCell(val: unknown): string {
  const s = formatCopyCell(val);
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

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
  const isRedis = dbTab.engine === "redis";
  const isMongo = dbTab.engine === "mongodb";
  const isEs = dbTab.engine === "elasticsearch";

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
  const [fkBackStack, setFkBackStack] = useState<FkNavSnapshot[]>([]);
  const [fkMatchedRowOrigIdx, setFkMatchedRowOrigIdx] = useState<number | null>(null);
  const navReqIdRef = useRef(0);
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
  } | null>(null);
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
  } | null>(null);
  const [editedCells, setEditedCells] = useState<Record<string, string>>({});
  const [deletedRowIdxs, setDeletedRowIdxs] = useState<number[]>([]);
  const [insertedRows, setInsertedRows] = useState<Record<string, string>[]>([]);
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

  // Multi-tab Query console state (persisted per connection in localStorage)
  const draftScopeKey = dbTab.dbId.startsWith("quick-")
    ? `${dbTab.engine}:${dbTab.host}:${dbTab.port}`
    : dbTab.dbId;
  const queryTabCounterRef = useRef(1);
  const [queryTabs, setQueryTabs] = useState<
    {
      id: string;
      title: string;
      sql: string;
      result: DbQueryResult | null;
      error: string | null;
      results: QueryResultEntry[];
      activeResultIdx: number;
    }[]
  >(() => {
    const saved = loadSqlDrafts(draftScopeKey);
    if (saved && saved.length > 0) {
      queryTabCounterRef.current = saved.length;
      return saved.map((d) => ({
        ...d,
        result: null,
        error: null,
        results: [],
        activeResultIdx: 0,
      }));
    }
    return [
      {
        id: "q-1",
        title: "Query 1",
        sql: meta.sampleQuery,
        result: null,
        error: null,
        results: [],
        activeResultIdx: 0,
      },
    ];
  });
  const [activeQueryTabId, setActiveQueryTabId] = useState(() => queryTabs[0]?.id ?? "q-1");

  // Persist SQL multi-tab drafts automatically
  useEffect(() => {
    const timer = setTimeout(() => {
      saveSqlDrafts(
        draftScopeKey,
        queryTabs.map(({ id, title, sql }) => ({ id, title, sql }))
      );
    }, 400);
    return () => clearTimeout(timer);
  }, [draftScopeKey, queryTabs]);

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
  const activeResultEntry =
    activeQueryTab.results.length > 0
      ? activeQueryTab.results[activeQueryTab.activeResultIdx] ?? activeQueryTab.results[0]
      : null;
  const queryResult = activeResultEntry ? (activeResultEntry.result ?? null) : activeQueryTab.result;
  const queryError = activeResultEntry ? (activeResultEntry.error ?? null) : activeQueryTab.error;

  const setQueryText = useCallback(
    (nextSql: string) => {
      setQueryTabs((prev) =>
        prev.map((q) => (q.id === activeQueryTab.id ? { ...q, sql: nextSql } : q))
      );
    },
    [activeQueryTab.id]
  );
  const setQueryResult = useCallback(
    (nextRes: DbQueryResult | null) => {
      setQueryTabs((prev) =>
        prev.map((q) =>
          q.id === activeQueryTab.id
            ? { ...q, result: nextRes, results: [], activeResultIdx: 0 }
            : q
        )
      );
    },
    [activeQueryTab.id]
  );
  const setQueryError = useCallback(
    (nextErr: string | null) => {
      setQueryTabs((prev) =>
        prev.map((q) => (q.id === activeQueryTab.id ? { ...q, error: nextErr } : q))
      );
    },
    [activeQueryTab.id]
  );
  const setQueryResultsBatch = useCallback(
    (entries: QueryResultEntry[]) => {
      setQueryTabs((prev) =>
        prev.map((q) =>
          q.id === activeQueryTab.id
            ? {
                ...q,
                results: entries,
                activeResultIdx: 0,
                result: entries[0]?.result ?? null,
                error: entries[0]?.error ?? null,
              }
            : q
        )
      );
    },
    [activeQueryTab.id]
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
    queryTabCounterRef.current += 1;
    const id = `q-${queryTabCounterRef.current}`;
    const title = `Query ${queryTabCounterRef.current}`;
    setQueryTabs((prev) => [
      ...prev,
      { id, title, sql: "", result: null, error: null, results: [], activeResultIdx: 0 },
    ]);
    setActiveQueryTabId(id);
    setSelectedSqlText("");
  };

  const closeQueryTab = (id: string) => {
    if (queryTabs.length <= 1) return;
    const nextTabs = queryTabs.filter((q) => q.id !== id);
    setQueryTabs(nextTabs);
    if (activeQueryTabId === id) {
      setActiveQueryTabId(nextTabs[nextTabs.length - 1]!.id);
    }
    setSelectedSqlText("");
  };

  const [esMethod, setEsMethod] = useState("GET");
  const [esPath, setEsPath] = useState("/_cluster/health?pretty");
  const [esBody, setEsBody] = useState("");
  const [runningQuery, setRunningQuery] = useState(false);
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
  const canEditSqlTable =
    isSql && activeView === "data" && Boolean(selectedObj) && selectedObj?.kind !== "view";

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
        setSelectedNs(preferred);
        setSelectedObj(null);
        setPreviewResult(null);
        setFkBackStack([]);
        setFkMatchedRowOrigIdx(null);
      }
    }
  }, [dbTab.state, visibleNamespaces, dbTab.database, selectedNs]);

  const loadObjects = useCallback(
    async (ns: string, pat?: string) => {
      if (dbTab.state !== "connected" || !ns) return;
      setLoadingObjects(true);
      try {
        const list = await api.dbListObjects(dbTab.runtimeId, ns, pat);
        setObjects(list);
        if (isSql) {
          const rtns = await api.dbListRoutines(dbTab.runtimeId, ns).catch(() => [] as DbRoutineItem[]);
          setRoutines(rtns);
        } else {
          setRoutines([]);
        }
      } catch (err) {
        pushToast("error", String(err));
      } finally {
        setLoadingObjects(false);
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
      }
    ): Promise<DbQueryResult | null> => {
      if (dbTab.state !== "connected") return null;
      setLoadingData(true);
      setQueryError(null);
      setCellSelection(null);
      setInspectorRowOrigIdx(null);
      setFkMatchedRowOrigIdx(null);
      resetPendingEdits();
      setSortCol(null);
      setGridFilter("");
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
          const detail = await api.dbRedisGetKey(dbTab.runtimeId, obj.namespace, obj.name);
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
          const res = await api.dbPreviewObject(dbTab.runtimeId, obj.namespace, obj.name, {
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
          setPreviewResult(res);
          setPage(nextPage);
          setPageJumpInput("");
          if (isSql) {
            const metaInfo = await api
              .dbGetTableMetadata(dbTab.runtimeId, obj.namespace, obj.name)
              .catch(async () => {
                const cols = await api
                  .dbDescribeObject(dbTab.runtimeId, obj.namespace, obj.name)
                  .catch(() => [] as DbColumnInfo[]);
                return { columns: cols, indexes: [], foreignKeys: [] };
              });
            setColumnsSchema(metaInfo.columns);
            setTableIndexes(metaInfo.indexes);
            setTableForeignKeys(metaInfo.foreignKeys);
          } else if (isEs) {
            const cols = await api
              .dbDescribeObject(dbTab.runtimeId, obj.namespace, obj.name)
              .catch(() => [] as DbColumnInfo[]);
            setColumnsSchema(cols);
            setTableIndexes([]);
            setTableForeignKeys([]);
          }
          return res;
        }
      } catch (err) {
        pushToast("error", String(err));
        return null;
      } finally {
        setLoadingData(false);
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

  const handleSelectObject = (obj: DbObjectItem) => {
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

  const handleJumpForeignKey = async (
    group: DbForeignKeyGroup,
    pairs: DbKeyMatchPair[]
  ) => {
    if (pairs.length === 0) return;
    const reqId = ++navReqIdRef.current;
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
        dbTab.runtimeId,
        targetNs,
        group.refTable,
        pairs,
        pageSize
      );
      if (reqId !== navReqIdRef.current) return;

      if (targetNs && targetNs !== selectedNs) {
        if (hideSystemNs && isSystemNamespace(dbTab.engine, targetNs)) {
          setHideSystemNs(false);
        }
        skipNsResetRef.current = true;
        setSelectedNs(targetNs);
      }

      const targetObj: DbObjectItem =
        (targetNs === selectedNs
          ? objects.find((o) => o.name.toLowerCase() === group.refTable.toLowerCase())
          : undefined) ?? { name: group.refTable, namespace: targetNs, kind: "table" };

      if (snap) {
        setFkBackStack((prev) => [...prev.slice(-15), snap]);
      }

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
      resetPendingEdits();
      setPreviewResult(located.data);
      setPage(located.page);
      setPageJumpInput("");

      const metaInfo = await api
        .dbGetTableMetadata(dbTab.runtimeId, targetNs, group.refTable)
        .catch(async () => {
          const cols = await api
            .dbDescribeObject(dbTab.runtimeId, targetNs, group.refTable)
            .catch(() => [] as DbColumnInfo[]);
          return { columns: cols, indexes: [], foreignKeys: [] };
        });
      if (reqId !== navReqIdRef.current) return;
      setColumnsSchema(metaInfo.columns);
      setTableIndexes(metaInfo.indexes);
      setTableForeignKeys(metaInfo.foreignKeys);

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
      if (reqId === navReqIdRef.current) {
        pushToast("error", String(err));
      }
    } finally {
      if (reqId === navReqIdRef.current) {
        setLoadingData(false);
      }
    }
  };

  const handleFkGoBack = async () => {
    if (fkBackStack.length === 0) return;
    const reqId = ++navReqIdRef.current;
    const prev = fkBackStack[fkBackStack.length - 1]!;
    setFkBackStack((s) => s.slice(0, -1));

    if (prev.namespace && prev.namespace !== selectedNs) {
      skipNsResetRef.current = true;
      setSelectedNs(prev.namespace);
    }

    setSelectedObj(prev.obj);
    setActiveView("data");
    setPageSize(prev.pageSize);
    setServerWhere(prev.serverWhere);
    setServerOrderBy(prev.serverOrderBy);
    setServerOrderDir(prev.serverOrderDir);
    setColWidths(prev.colWidths);
    setFrozenCols(prev.frozenCols);
    setHiddenCols(prev.hiddenCols);
    setHeaderContextMenu(null);
    setFkMatchedRowOrigIdx(null);

    const res = await loadObjectData(prev.obj, prev.page, {
      limit: prev.pageSize,
      whereClause: prev.serverWhere,
      orderBy: prev.serverOrderBy,
      orderDir: prev.serverOrderDir,
    });
    if (reqId !== navReqIdRef.current) return;

    setGridFilter(prev.gridFilter);
    setSortCol(prev.sortCol);
    setSortDir(prev.sortDir);
    setFkMatchedRowOrigIdx(
      prev.fkMatchedRowOrigIdx !== null && res && prev.fkMatchedRowOrigIdx < res.rows.length
        ? prev.fkMatchedRowOrigIdx
        : null
    );
    setCellSelection(prev.cellSelection);
    setInspectorRowOrigIdx(
      prev.inspectorRowOrigIdx !== null && res && prev.inspectorRowOrigIdx < res.rows.length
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
      pushToast("success", "COMMIT");
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setTxBusy(false);
    }
  };

  const handleTxRollback = async () => {
    setTxBusy(true);
    try {
      await api.dbTxRollback(dbTab.runtimeId);
      setTxActive(false);
      pushToast("warning", "ROLLBACK");
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setTxBusy(false);
    }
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
      setRunningQuery(true);
      setQueryError(null);
      setCellSelection(null);
      setSortCol(null);
      setQueryFrozenCols([]);
      setQueryHiddenCols([]);
      setHeaderContextMenu(null);

      let histQueryText = "";
      try {
        if (isEs) {
          const method = override?.esMethod ?? esMethod;
          const path = (override?.esPath ?? esPath).trim() || "/";
          const body = override?.esBody ?? esBody;
          histQueryText = body.trim() ? `${method} ${path}\n${body.trim()}` : `${method} ${path}`;
          const res = await api.dbEsRequest(
            dbTab.runtimeId,
            method,
            path,
            body.trim() ? body : null
          );
          const histItem = `${method} ${path}`;
          setRecentQueries((prev) => [histItem, ...prev.filter((x) => x !== histItem)].slice(0, 12));
          setQueryResult(res);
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
          const stmts = isSql ? splitSqlStatements(q) : [q];
          if (isSql && stmts.length > 1) {
            const entries: QueryResultEntry[] = [];
            for (let idx = 0; idx < stmts.length; idx++) {
              const s = stmts[idx]!;
              try {
                const r = await api.dbExecuteQuery(dbTab.runtimeId, s, selectedNs || null);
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
            setQueryResultsBatch(entries);
          } else {
            const single = stmts[0] ?? q;
            const res = await api.dbExecuteQuery(dbTab.runtimeId, single, selectedNs || null);
            setQueryResult(res);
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
        const msg = String(err);
        setQueryError(msg);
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
        setRunningQuery(false);
      }
    },
    [
      dbTab.state,
      dbTab.runtimeId,
      dbTab.dbId,
      dbTab.name,
      dbTab.engine,
      isEs,
      isSql,
      esMethod,
      esPath,
      esBody,
      queryText,
      selectedNs,
      addDbQueryHistory,
      setQueryError,
      setQueryResult,
      setQueryResultsBatch,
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

  // Build SQL statements for pending inline edits / inserts / deletes
  const pendingSqlStatements = useMemo(() => {
    if (!canEditSqlTable || !selectedObj || !previewResult) return [] as string[];
    const stmts: string[] = [];
    const qTable =
      selectedObj.namespace && dbTab.engine !== "sqlite"
        ? `${quoteSqlIdentifier(dbTab.engine, selectedObj.namespace)}.${quoteSqlIdentifier(dbTab.engine, selectedObj.name)}`
        : quoteSqlIdentifier(dbTab.engine, selectedObj.name);

    const buildWhereClause = (origRow: unknown[]): { where: string; limitOne: boolean } | null => {
      const targetCols =
        pkColumns.length > 0
          ? pkColumns.map((pk) => pk.name)
          : previewResult.columns;
      const parts: string[] = [];
      for (const colName of targetCols) {
        const idx = previewResult.columns.indexOf(colName);
        if (idx < 0) continue;
        const v = origRow[idx];
        const colIdent = quoteSqlIdentifier(dbTab.engine, colName);
        parts.push(
          v === null || v === undefined ? `${colIdent} IS NULL` : `${colIdent} = ${formatSqlLiteral(v)}`
        );
      }
      if (parts.length === 0) return null;
      const limitOne =
        pkColumns.length === 0 && (dbTab.engine === "mysql" || dbTab.engine === "mariadb");
      return { where: parts.join(" AND "), limitOne };
    };

    // 1) UPDATE statements grouped by original row index
    const updatesByRow = new Map<number, { colIdx: number; value: string }[]>();
    for (const [k, val] of Object.entries(editedCells)) {
      const [rStr, cStr] = k.split(":");
      const rIdx = Number(rStr);
      const cIdx = Number(cStr);
      if (deletedRowIdxs.includes(rIdx)) continue;
      const list = updatesByRow.get(rIdx) ?? [];
      list.push({ colIdx: cIdx, value: val });
      updatesByRow.set(rIdx, list);
    }
    for (const [rIdx, changes] of updatesByRow.entries()) {
      const origRow = previewResult.rows[rIdx];
      if (!origRow) continue;
      const cond = buildWhereClause(origRow);
      if (!cond) continue;
      const setClauses = changes
        .map(({ colIdx, value }) => {
          const colName = previewResult.columns[colIdx];
          if (!colName) return null;
          const literal =
            value.toUpperCase() === "NULL"
              ? "NULL"
              : typeof origRow[colIdx] === "number" && value.trim() !== "" && Number.isFinite(Number(value))
                ? String(Number(value))
                : formatSqlLiteral(value);
          return `${quoteSqlIdentifier(dbTab.engine, colName)} = ${literal}`;
        })
        .filter(Boolean);
      if (setClauses.length > 0) {
        stmts.push(
          `UPDATE ${qTable} SET ${setClauses.join(", ")} WHERE ${cond.where}${cond.limitOne ? " LIMIT 1" : ""};`
        );
      }
    }

    // 2) INSERT statements
    for (const draft of insertedRows) {
      const entries = Object.entries(draft).filter(([, v]) => v.trim() !== "");
      if (entries.length === 0) continue;
      const cols = entries.map(([c]) => quoteSqlIdentifier(dbTab.engine, c)).join(", ");
      const vals = entries
        .map(([, v]) => (v.trim().toUpperCase() === "NULL" ? "NULL" : formatSqlLiteral(v)))
        .join(", ");
      stmts.push(`INSERT INTO ${qTable} (${cols}) VALUES (${vals});`);
    }

    // 3) DELETE statements
    for (const rIdx of deletedRowIdxs) {
      const origRow = previewResult.rows[rIdx];
      if (!origRow) continue;
      const cond = buildWhereClause(origRow);
      if (cond) {
        stmts.push(`DELETE FROM ${qTable} WHERE ${cond.where}${cond.limitOne ? " LIMIT 1" : ""};`);
      }
    }

    return stmts;
  }, [canEditSqlTable, selectedObj, previewResult, dbTab.engine, pkColumns, editedCells, insertedRows, deletedRowIdxs]);

  const pendingChangeCount =
    Object.keys(editedCells).length + insertedRows.length + deletedRowIdxs.length;

  const commitPendingEdits = async () => {
    if (pendingSqlStatements.length === 0 || !selectedObj) return;
    const runCommit = async () => {
      setCommittingEdits(true);
      try {
        const res = await api.dbExecuteBatch(
          dbTab.runtimeId,
          pendingSqlStatements,
          selectedNs || null
        );
        pushToast("success", res.message || t("db.editsCommitted"));
        resetPendingEdits();
        await loadObjectData(selectedObj, page);
      } catch (err) {
        pushToast("error", String(err));
      } finally {
        setCommittingEdits(false);
      }
    };

    if (dbTab.environment === "prod" || deletedRowIdxs.length > 0) {
      openConfirmDialog({
        title: t("db.commitEditsTitle"),
        message: t("db.commitEditsConfirm", { count: pendingSqlStatements.length }),
        detail: pendingSqlStatements.slice(0, 6).join("\n"),
        confirmLabel: t("db.commitEditsBtn"),
        tone: deletedRowIdxs.length > 0 || dbTab.environment === "prod" ? "danger" : "warning",
        onConfirm: runCommit,
      });
    } else {
      await runCommit();
    }
  };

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

  const handleSaveRedisKey = async () => {
    if (!redisKeyInput.trim()) return;
    try {
      let parsedVal: unknown = redisValueInput;
      if (redisTypeInput !== "string") {
        parsedVal = JSON.parse(redisValueInput);
      }
      const ttlNum = Number(redisTtlInput);
      await api.dbRedisSetKey(
        dbTab.runtimeId,
        selectedNs || "db0",
        redisKeyInput.trim(),
        redisTypeInput,
        parsedVal,
        Number.isFinite(ttlNum) ? ttlNum : -1
      );
      pushToast("success", t("db.keySaved"));
      setCreatingRedisKey(false);
      await loadObjects(selectedNs || "db0", redisPattern);
      const refreshed = await api.dbRedisGetKey(
        dbTab.runtimeId,
        selectedNs || "db0",
        redisKeyInput.trim()
      );
      setRedisDetail(refreshed);
    } catch (err) {
      pushToast("error", String(err));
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

  const handleExport = (res: DbQueryResult | null, fmt: "csv" | "json" | "sql" | "xlsx") => {
    if (!res) return;
    const tableName = selectedObj?.name || dbTab.name;
    const baseName = `${tableName}-${Date.now()}`;
    if (fmt === "json") {
      const payload =
        res.rawJson ??
        res.rows.map((r) => {
          const obj: Record<string, unknown> = {};
          res.columns.forEach((c, idx) => {
            obj[c] = r[idx];
          });
          return obj;
        });
      downloadTextFile(`${baseName}.json`, JSON.stringify(payload, null, 2), "application/json");
    } else if (fmt === "sql") {
      const sql = buildSqlInserts(dbTab.engine, selectedNs, tableName, res.columns, res.rows);
      downloadTextFile(`${baseName}.sql`, sql, "text/sql;charset=utf-8");
    } else if (fmt === "xlsx") {
      const bytes = buildXlsxBytes(tableName, res.columns, res.rows);
      triggerBinaryDownload(
        `${baseName}.xlsx`,
        bytes,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
    } else {
      const lines = [
        res.columns.map(escapeCsvCell).join(","),
        ...res.rows.map((r) => r.map(escapeCsvCell).join(",")),
      ];
      downloadTextFile(`${baseName}.csv`, lines.join("\n"), "text/csv;charset=utf-8");
    }
  };

  const handleDeleteRedisPrefix = (prefix: string) => {
    const pattern = `${prefix}:*`;
    openConfirmDialog({
      title: t("db.redisDeletePrefix"),
      message: `${t("db.redisDeletePrefix")}: ${pattern}`,
      detail: `${selectedNs || "db0"} · ${pattern}`,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          const deleted = await api.dbRedisDeletePattern(
            dbTab.runtimeId,
            selectedNs || "db0",
            pattern
          );
          pushToast("success", `${t("db.keyDeleted")} (${deleted})`);
          if (selectedObj?.name.startsWith(`${prefix}:`)) {
            setSelectedObj(null);
            setRedisDetail(null);
          }
          await loadObjects(selectedNs || "db0", redisPattern);
        } catch (err) {
          pushToast("error", String(err));
        }
      },
    });
  };

  const activeGridResult = activeView === "query" ? queryResult : previewResult;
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
      for (let c = normSel.minC; c <= normSel.maxC; c++) {
        if (c >= activeGridResult.columns.length) continue;
        count++;
        const v = row[c];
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
  }, [normSel, activeGridResult]);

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
    async (res: DbQueryResult | null, format: "tsv" | "csv" | "json") => {
      if (!res || !normSel) return;
      const clampedMaxR = Math.min(normSel.maxR, res.rows.length - 1);
      const clampedMaxC = Math.min(normSel.maxC, res.columns.length - 1);
      if (normSel.minR > clampedMaxR || normSel.minC > clampedMaxC) return;

      let text = "";
      if (format === "tsv") {
        const lines: string[] = [];
        for (let r = normSel.minR; r <= clampedMaxR; r++) {
          const row = res.rows[r] ?? [];
          const vals: string[] = [];
          for (let c = normSel.minC; c <= clampedMaxC; c++) {
            vals.push(formatCopyCell(row[c]).replace(/\r?\n/g, " "));
          }
          lines.push(vals.join("\t"));
        }
        text = lines.join("\n");
      } else if (format === "csv") {
        const lines: string[] = [];
        const headers: string[] = [];
        for (let c = normSel.minC; c <= clampedMaxC; c++) {
          headers.push(escapeCsvCell(res.columns[c]));
        }
        lines.push(headers.join(","));
        for (let r = normSel.minR; r <= clampedMaxR; r++) {
          const row = res.rows[r] ?? [];
          const vals: string[] = [];
          for (let c = normSel.minC; c <= clampedMaxC; c++) {
            vals.push(escapeCsvCell(row[c]));
          }
          lines.push(vals.join(","));
        }
        text = lines.join("\n");
      } else {
        const items: Record<string, unknown>[] = [];
        for (let r = normSel.minR; r <= clampedMaxR; r++) {
          const row = res.rows[r] ?? [];
          const obj: Record<string, unknown> = {};
          for (let c = normSel.minC; c <= clampedMaxC; c++) {
            const colName = res.columns[c] ?? `col_${c}`;
            obj[colName] = row[c] ?? null;
          }
          items.push(obj);
        }
        text = JSON.stringify(items.length === 1 ? items[0] : items, null, 2);
      }

      try {
        await navigator.clipboard.writeText(text);
        pushToast("info", t("db.copiedResult"));
      } catch {
        pushToast("warning", t("db.copiedResult"));
      }
    },
    [normSel, pushToast, t]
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
  const handleGridKeyDown = (e: React.KeyboardEvent, res: DbQueryResult | null) => {
    if (!res || res.rows.length === 0 || res.columns.length === 0) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    const inEditor = tag === "INPUT" || tag === "TEXTAREA";
    const mod = e.ctrlKey || e.metaKey;
    if (!inEditor && mod && e.key.toLowerCase() === "c" && normSel) {
      e.preventDefault();
      void copySelection(res, "tsv");
    } else if (!inEditor && mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setCellSelection({
        startRow: 0,
        startCol: 0,
        endRow: res.rows.length - 1,
        endCol: res.columns.length - 1,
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
      if (e.key === "ArrowRight") nextCol = Math.min(res.columns.length - 1, curCol + 1);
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
    () => (isRedis ? buildRedisTree(filteredObjects) : null),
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
      const jsonObj =
        res.rawJson ??
        res.rows.map((row) => {
          const o: Record<string, unknown> = {};
          res.columns.forEach((c, idx) => {
            o[c] = row[idx];
          });
          return o;
        });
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

    if (res.columns.length === 0 || (res.rows.length === 0 && insertedRows.length === 0)) {
      return (
        <div className="flex h-full items-center justify-center text-xs text-text-muted">
          {t("db.noRows")}
        </div>
      );
    }

    const filterLower = gridFilter.trim().toLowerCase();
    const indexedRows = res.rows
      .map((row, origIdx) => ({ row, origIdx }))
      .filter(({ row }) => {
        if (!filterLower) return true;
        return row.some((cell) => formatCell(cell).toLowerCase().includes(filterLower));
      });

    if (sortCol !== null && sortCol >= 0 && sortCol < res.columns.length) {
      const col = sortCol;
      const mult = sortDir === "asc" ? 1 : -1;
      indexedRows.sort((a, b) => {
        const va = a.row[col];
        const vb = b.row[col];
        const aNull = va === null || va === undefined;
        const bNull = vb === null || vb === undefined;
        if (aNull && bNull) return 0;
        if (aNull) return 1;
        if (bNull) return -1;
        if (typeof va === "number" && typeof vb === "number") return (va - vb) * mult;
        return String(va).localeCompare(String(vb), undefined, { numeric: true }) * mult;
      });
    }

    const displayRes: DbQueryResult = {
      ...res,
      rows: indexedRows.map((x) => x.row),
    };
    displayedOrigIdxsRef.current = indexedRows.map((x) => x.origIdx);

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

    const editable = canEditSqlTable && res === previewResult;
    const isDataTab = res === previewResult;
    const curHiddenCols = isDataTab ? hiddenCols : queryHiddenCols;
    const curFrozenCols = isDataTab ? frozenCols : queryFrozenCols;
    const hiddenSet = new Set(curHiddenCols);
    const allVisibleEntries = res.columns
      .map((name, origColIdx) => ({ name, origColIdx }))
      .filter((c) => !hiddenSet.has(c.name));
    const frozenEntries = curFrozenCols
      .map((name) => allVisibleEntries.find((c) => c.name === name))
      .filter((c): c is { name: string; origColIdx: number } => Boolean(c));
    const frozenSet = new Set(frozenEntries.map((c) => c.name));
    const unfrozenEntries = allVisibleEntries.filter((c) => !frozenSet.has(c.name));
    const visibleColEntries = [...frozenEntries, ...unfrozenEntries];
    const effectiveFrozen = frozenEntries.length;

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
      if (!editable) return;
      // Don't hijack paste inside an active cell input
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!text.trim()) return;
      const matrix = parseClipboardTsv(text);
      if (matrix.length === 0) return;
      e.preventDefault();

      // Auto-detect if first row is column headers (at least 2 matching column names)
      const colLowerMap = new Map<string, string>();
      res.columns.forEach((c) => colLowerMap.set(c.toLowerCase(), c));
      const firstRowMatches = matrix[0]!.filter((h) => colLowerMap.has(h.trim().toLowerCase()));
      const hasHeaderRow = firstRowMatches.length >= 2 && matrix.length > 1;
      const startColOffset = normSel ? Math.min(normSel.minC, Math.max(0, visibleColEntries.length - 1)) : 0;

      const dataRows = hasHeaderRow ? matrix.slice(1) : matrix;
      const headerCols = hasHeaderRow
        ? matrix[0]!.map((h) => colLowerMap.get(h.trim().toLowerCase()) ?? null)
        : null;

      const newDrafts: Record<string, string>[] = [];
      for (const vals of dataRows) {
        if (vals.every((v) => v.trim() === "")) continue;
        const draft: Record<string, string> = {};
        res.columns.forEach((c) => {
          draft[c] = "";
        });
        vals.forEach((cellVal, idx) => {
          if (headerCols) {
            const targetCol = headerCols[idx];
            if (targetCol) draft[targetCol] = cellVal;
          } else {
            const entry = visibleColEntries[startColOffset + idx];
            if (entry) draft[entry.name] = cellVal;
          }
        });
        newDrafts.push(draft);
      }

      if (newDrafts.length > 0) {
        setInsertedRows((prev) => [...newDrafts, ...prev]);
        pushToast("success", t("db.pastedRows", { count: newDrafts.length }));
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
        onKeyDown={(e) => handleGridKeyDown(e, displayRes)}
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
                    endCol: Math.max(0, res.columns.length - 1),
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
                  normSel !== null && origColIdx >= normSel.minC && origColIdx <= normSel.maxC;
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
                        startCol: origColIdx,
                        endRow: Math.max(0, displayRes.rows.length - 1),
                        endCol: origColIdx,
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
                        <input
                          type="text"
                          value={draftRow[colName] ?? ""}
                          placeholder="NULL"
                          onChange={(e) => {
                            const v = e.target.value;
                            setInsertedRows((prev) =>
                              prev.map((r, idx) => (idx === insIdx ? { ...r, [colName]: v } : r))
                            );
                          }}
                          className="w-full min-w-[60px] select-text rounded-sm border border-success/40 bg-app px-1.5 py-0.5 font-mono text-text-primary focus:border-accent focus:outline-none"
                        />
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
                        endCol: res.columns.length - 1,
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
                          endCol: res.columns.length - 1,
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
                              endCol: res.columns.length - 1,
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
                    const displayVal = hasEdit ? editedCells[editKey]! : cell;
                    const isNull =
                      !hasEdit && (cell === null || cell === undefined);
                    const text = hasEdit ? editedCells[editKey]! : formatCell(cell);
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
                      cIdx >= normSel.minC &&
                      cIdx <= normSel.maxC;
                    const isFrozen = visIdx < effectiveFrozen;
                    const isLastFrozen = isFrozen && visIdx === effectiveFrozen - 1;
                    const customW = colWidths[colName] ?? (isFrozen ? 140 : undefined);
                    const boxShadows: string[] = [];
                    if (inSelection && normSel) {
                      if (rIdx === normSel.minR) boxShadows.push("inset 0 1.5px 0 0 var(--accent)");
                      if (rIdx === normSel.maxR) boxShadows.push("inset 0 -1.5px 0 0 var(--accent)");
                      if (cIdx === normSel.minC) boxShadows.push("inset 1.5px 0 0 0 var(--accent)");
                      if (cIdx === normSel.maxC) boxShadows.push("inset -1.5px 0 0 0 var(--accent)");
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
                              endCol: cIdx,
                            });
                          } else {
                            isDraggingCellsRef.current = true;
                            setCellSelection({
                              startRow: rIdx,
                              startCol: cIdx,
                              endRow: rIdx,
                              endCol: cIdx,
                            });
                          }
                          if (res === previewResult && inspectorRowOrigIdx !== null) {
                            setInspectorRowOrigIdx(origIdx);
                          }
                        }}
                        onMouseEnter={() => {
                          if (!isDraggingCellsRef.current) return;
                          setCellSelection((prev) =>
                            prev ? { ...prev, endRow: rIdx, endCol: cIdx } : prev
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
                              startCol: cIdx,
                              endRow: rIdx,
                              endCol: cIdx,
                            });
                          }
                          if (res === previewResult && inspectorRowOrigIdx !== null) {
                            setInspectorRowOrigIdx(origIdx);
                          }
                          setGridContextMenu({ x: e.clientX, y: e.clientY });
                        }}
                        onDoubleClick={() => {
                          if (editable && !isDeleted) {
                            setEditingCell({
                              rowOrigIdx: origIdx,
                              colIdx: cIdx,
                              value: hasEdit
                                ? editedCells[editKey]!
                                : cell === null || cell === undefined
                                  ? "NULL"
                                  : formatCopyCell(cell),
                            });
                            return;
                          }
                          void navigator.clipboard.writeText(formatCopyCell(displayVal)).then(() => {
                            pushToast("info", t("db.copiedResult"));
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
                          <input
                            autoFocus
                            type="text"
                            value={editingCell.value}
                            onChange={(e) =>
                              setEditingCell({ ...editingCell, value: e.target.value })
                            }
                            onBlur={() => {
                              const origText =
                                cell === null || cell === undefined ? "NULL" : formatCopyCell(cell);
                              if (editingCell.value !== origText) {
                                setEditedCells((prev) => ({
                                  ...prev,
                                  [editKey]: editingCell.value,
                                }));
                              } else {
                                setEditedCells((prev) => {
                                  const next = { ...prev };
                                  delete next[editKey];
                                  return next;
                                });
                              }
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
                            className="w-full min-w-[72px] select-text rounded-sm border border-accent bg-app px-1.5 py-0.5 font-mono text-text-primary focus:outline-none"
                          />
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
                endCol: Math.max(0, activeGridResult.columns.length - 1),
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
            onClick={() => void reconnectDbTab(tabId)}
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
                  setSelectedNs(e.target.value);
                  setSelectedObj(null);
                  setPreviewResult(null);
                  setRedisDetail(null);
                  setCellSelection(null);
                  setInspectorRowOrigIdx(null);
                  setFkBackStack([]);
                  setFkMatchedRowOrigIdx(null);
                  setServerWhere("");
                  setServerOrderBy("");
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
                              title={`${t("db.redisDeletePrefix")} ${child.fullPath}:*`}
                              onClick={() => handleDeleteRedisPrefix(child.fullPath)}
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
                          runtimeId={dbTab.runtimeId}
                          namespace={selectedNs || "db0"}
                          detail={redisDetail}
                          onRefresh={async () => {
                            if (selectedObj) {
                              await loadObjectData(selectedObj, 0);
                            }
                          }}
                          onDeleted={async () => {
                            setSelectedObj(null);
                            setRedisDetail(null);
                            await loadObjects(selectedNs || "db0", redisPattern);
                          }}
                        />
                      </Suspense>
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
                                type="number"
                                value={redisTtlInput}
                                onChange={(e) => setRedisTtlInput(e.target.value)}
                                className="w-20 rounded-sm border border-border bg-panel px-2 py-1 font-mono text-xs text-text-primary"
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
                                const empty: Record<string, string> = {};
                                previewResult.columns.forEach((c) => {
                                  empty[c] = "";
                                });
                                setInsertedRows((prev) => [empty, ...prev]);
                              }}
                              className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] font-medium text-success hover:bg-hover"
                            >
                              <Plus className="h-3 w-3" />
                              <span>{t("db.addRow")}</span>
                            </button>
                            <button
                              type="button"
                              disabled={!normSel}
                              title={t("db.deleteRowTip")}
                              onClick={() => {
                                if (!normSel) return;
                                const toToggle: number[] = [];
                                for (let r = normSel.minR; r <= normSel.maxR; r++) {
                                  const origIdx = displayedOrigIdxsRef.current[r];
                                  if (origIdx !== undefined) {
                                    toToggle.push(origIdx);
                                  }
                                }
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
                                  setCellSelection({
                                    startRow: displayIdx,
                                    startCol: 0,
                                    endRow: displayIdx,
                                    endCol: previewResult.columns.length - 1,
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
                            <select
                              title={t("db.pageSizeTip")}
                              value={pageSize}
                              onChange={(e) => {
                                const nextSize = Number(e.target.value) || 100;
                                setPageSize(nextSize);
                                setGridScrollTop(0);
                                void loadObjectData(selectedObj, 0, { limit: nextSize });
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
                              onClick={() => void loadObjectData(selectedObj, Math.max(0, page - 1))}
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
                                void loadObjectData(selectedObj, target - 1);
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
                              onClick={() => void loadObjectData(selectedObj, page + 1)}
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
                            onSelect={(fmt) => handleExport(previewResult, fmt)}
                          />
                        )}
                      </div>
                    </div>

                    {/* Server-side Visual WHERE & ORDER BY Bar (SQL) */}
                    {isSql && selectedObj && (
                      <DbFilterSortBar
                        engine={dbTab.engine}
                        columns={columnsSchema}
                        rawWhere={serverWhere}
                        orderBy={serverOrderBy}
                        orderDir={serverOrderDir}
                        onApply={(w, ob, od) => {
                          setServerWhere(w);
                          setServerOrderBy(ob);
                          setServerOrderDir(od);
                          void loadObjectData(selectedObj, 0, {
                            whereClause: w,
                            orderBy: ob,
                            orderDir: od,
                          });
                        }}
                        onReset={() => {
                          setServerWhere("");
                          setServerOrderBy("");
                          setServerOrderDir("ASC");
                          void loadObjectData(selectedObj, 0, {
                            whereClause: "",
                            orderBy: "",
                            orderDir: "ASC",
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
                        {renderDataGrid(previewResult, loadingData)}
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
                              editable={canEditSqlTable}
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
                            <span className="text-text-muted">({t("db.doubleClickEditHint")})</span>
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
                              disabled={committingEdits || pendingSqlStatements.length === 0}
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
                          void api
                            .dbGetTableMetadata(
                              dbTab.runtimeId,
                              selectedObj.namespace,
                              selectedObj.name
                            )
                            .then((m) => {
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
                          {/* Manual Transaction Mode Controls (SQL) */}
                          {isSql && (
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
                              onClick={() => void api.dbCancelQuery(dbTab.runtimeId)}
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
                  {queryResult && (
                    <div className="flex items-center gap-1.5">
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
                        onSelect={(fmt) => handleExport(queryResult, fmt)}
                      />
                      {isSql && queryResult.columns.length > 0 && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              const baseSql = (
                                activeResultEntry?.sql ||
                                selectedSqlText.trim() ||
                                queryText.trim()
                              ).replace(/;+$/, "");
                              if (!baseSql) return;
                              setSaveAsModal({ mode: "view", name: "v_query_result", sql: baseSql });
                            }}
                            className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[10.5px] text-text-secondary hover:bg-hover hover:text-accent"
                          >
                            <Eye className="h-3 w-3" />
                            <span>{t("db.saveAsView")}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const baseSql = (
                                activeResultEntry?.sql ||
                                selectedSqlText.trim() ||
                                queryText.trim()
                              ).replace(/;+$/, "");
                              if (!baseSql) return;
                              setSaveAsModal({
                                mode: "table",
                                name: "t_query_result",
                                sql: baseSql,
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
                  await navigator.clipboard.writeText(ddl).catch(() => {});
                  setQueryText(ddl);
                  setActiveView("query");
                  pushToast("success", t("db.ddlCopied"));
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
              const qTarget = qualifyTableName(dbTab.engine, selectedNs, targetName);
              const ddl =
                saveAsModal.mode === "view"
                  ? `CREATE VIEW ${qTarget} AS\n${saveAsModal.sql};`
                  : `CREATE TABLE ${qTarget} AS\n${saveAsModal.sql};`;
              try {
                await api.dbExecuteQuery(dbTab.runtimeId, ddl, selectedNs || null);
                setSaveAsModal(null);
                pushToast("success", t("db.alterSuccess"));
                await loadObjects(selectedNs);
              } catch (err) {
                pushToast("error", String(err));
              }
            }}
            className="w-full max-w-lg space-y-3 rounded-lg border border-border bg-panel p-4 shadow-2xl"
          >
            <div className="text-sm font-semibold text-text-primary">
              {saveAsModal.mode === "view" ? t("db.saveAsView") : t("db.saveAsTable")}
            </div>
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
                ? `CREATE VIEW ${qualifyTableName(dbTab.engine, selectedNs, saveAsModal.name.trim() || "v_result")} AS\n${saveAsModal.sql};`
                : `CREATE TABLE ${qualifyTableName(dbTab.engine, selectedNs, saveAsModal.name.trim() || "t_result")} AS\n${saveAsModal.sql};`}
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
            onImported={async (targetTable) => {
              try {
                const refreshed = await api.dbListObjects(dbTab.runtimeId, selectedNs);
                setObjects(refreshed);
                if (targetTable) {
                  const found = refreshed.find(
                    (o) => o.name.toLowerCase() === targetTable.toLowerCase()
                  );
                  if (found) {
                    handleSelectObject(found);
                  } else if (
                    selectedObj &&
                    selectedObj.name.toLowerCase() === targetTable.toLowerCase()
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
