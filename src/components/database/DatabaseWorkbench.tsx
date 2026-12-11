import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Database,
  Download,
  Eye,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Filter,
  KeyRound,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Route,
  Save,
  Search,
  Sparkles,
  Table2,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { getDbEngineMeta, isSqlEngine } from "../../lib/dbEngines";
import {
  buildSqlInserts,
  buildXlsxBytes,
  formatSqlLiteral,
  quoteSqlIdentifier,
  triggerBinaryDownload,
} from "../../lib/exportUtils";
import { detectDangerousDbQuery, getEnvMeta } from "../../lib/safety";
import { formatSql } from "../../lib/sqlFormatter";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import { DbImportModal } from "./DbImportModal";
import { SqlCodeEditor } from "./SqlCodeEditor";
import type {
  DatabaseTabModel,
  DbColumnInfo,
  DbObjectItem,
  DbQueryResult,
  RedisKeyDetail,
} from "../../types";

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
  const [selectedNs, setSelectedNs] = useState<string>(
    dbTab.database || dbTab.namespaces[0]?.name || (isRedis ? "db0" : "")
  );
  const [objects, setObjects] = useState<DbObjectItem[]>([]);
  const [objectFilter, setObjectFilter] = useState("");
  const [redisPattern, setRedisPattern] = useState("*");
  const [loadingObjects, setLoadingObjects] = useState(false);
  const [selectedObj, setSelectedObj] = useState<DbObjectItem | null>(null);

  // Main view mode
  const [activeView, setActiveView] = useState<"data" | "structure" | "query">("data");
  const [resultFormat, setResultFormat] = useState<"table" | "json">("table");

  // Data preview + pagination + columns + client-side sort/filter + inline edits
  const [page, setPage] = useState(0);
  const pageSize = 100;
  const [previewResult, setPreviewResult] = useState<DbQueryResult | null>(null);
  const [columnsSchema, setColumnsSchema] = useState<DbColumnInfo[]>([]);
  const [loadingData, setLoadingData] = useState(false);
  const [mongoFilter, setMongoFilter] = useState("{}");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [gridFilter, setGridFilter] = useState("");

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

  // Mongo insert drawer & Data Import modal
  const [mongoInsertOpen, setMongoInsertOpen] = useState(false);
  const [mongoInsertText, setMongoInsertText] = useState('{\n  "name": "example"\n}');
  const [importModalOpen, setImportModalOpen] = useState(false);

  // Multi-tab Query console state
  const queryTabCounterRef = useRef(1);
  const [queryTabs, setQueryTabs] = useState<
    { id: string; title: string; sql: string; result: DbQueryResult | null; error: string | null }[]
  >(() => [{ id: "q-1", title: "Query 1", sql: meta.sampleQuery, result: null, error: null }]);
  const [activeQueryTabId, setActiveQueryTabId] = useState("q-1");
  const [selectedSqlText, setSelectedSqlText] = useState("");
  const activeQueryTab = useMemo(
    () => queryTabs.find((q) => q.id === activeQueryTabId) ?? queryTabs[0]!,
    [queryTabs, activeQueryTabId]
  );
  const queryText = activeQueryTab.sql;
  const queryResult = activeQueryTab.result;
  const queryError = activeQueryTab.error;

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
        prev.map((q) => (q.id === activeQueryTab.id ? { ...q, result: nextRes } : q))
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

  const addQueryTab = () => {
    queryTabCounterRef.current += 1;
    const id = `q-${queryTabCounterRef.current}`;
    const title = `Query ${queryTabCounterRef.current}`;
    setQueryTabs((prev) => [...prev, { id, title, sql: "", result: null, error: null }]);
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
    };
    window.addEventListener("mouseup", onMouseUp);
    window.addEventListener("click", onWindowClick);
    return () => {
      window.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("click", onWindowClick);
    };
  }, []);

  // Sync default namespace once connected
  useEffect(() => {
    if (dbTab.state === "connected" && dbTab.namespaces.length > 0) {
      const hasCurrent = dbTab.namespaces.some((n) => n.name === selectedNs);
      if (!selectedNs || !hasCurrent) {
        const preferred =
          dbTab.namespaces.find((n) => n.name === dbTab.database)?.name ??
          dbTab.namespaces.find((n) => n.name === "public")?.name ??
          dbTab.namespaces[0]!.name;
        setSelectedNs(preferred);
      }
    }
  }, [dbTab.state, dbTab.namespaces, dbTab.database, selectedNs]);

  const loadObjects = useCallback(
    async (ns: string, pat?: string) => {
      if (dbTab.state !== "connected" || !ns) return;
      setLoadingObjects(true);
      try {
        const list = await api.dbListObjects(dbTab.runtimeId, ns, pat);
        setObjects(list);
      } catch (err) {
        pushToast("error", String(err));
      } finally {
        setLoadingObjects(false);
      }
    },
    [dbTab.state, dbTab.runtimeId, pushToast]
  );

  useEffect(() => {
    if (dbTab.state === "connected" && selectedNs) {
      void loadObjects(selectedNs, isRedis ? redisPattern : undefined);
    }
  }, [dbTab.state, selectedNs, isRedis, redisPattern, loadObjects]);

  const loadObjectData = useCallback(
    async (obj: DbObjectItem, nextPage = 0, customFilter?: string) => {
      if (dbTab.state !== "connected") return;
      setLoadingData(true);
      setQueryError(null);
      setCellSelection(null);
      resetPendingEdits();
      setSortCol(null);
      setGridFilter("");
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
        } else {
          const res = await api.dbPreviewObject(dbTab.runtimeId, obj.namespace, obj.name, {
            limit: pageSize,
            offset: nextPage * pageSize,
            filterJson: isMongo ? customFilter ?? mongoFilter : undefined,
          });
          setPreviewResult(res);
          setPage(nextPage);
          if (isSql || isEs) {
            const cols = await api
              .dbDescribeObject(dbTab.runtimeId, obj.namespace, obj.name)
              .catch(() => [] as DbColumnInfo[]);
            setColumnsSchema(cols);
          }
        }
      } catch (err) {
        pushToast("error", String(err));
      } finally {
        setLoadingData(false);
      }
    },
    [dbTab.state, dbTab.runtimeId, isRedis, isMongo, isSql, isEs, mongoFilter, pushToast]
  );

  const handleSelectObject = (obj: DbObjectItem) => {
    setSelectedObj(obj);
    setActiveView("data");
    setCellSelection(null);
    if (isEs) {
      setEsMethod("POST");
      setEsPath(`/${obj.name}/_search`);
      setEsBody(JSON.stringify({ query: { match_all: {} }, size: 50 }, null, 2));
    }
    void loadObjectData(obj, 0);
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

      let histQueryText = "";
      try {
        let res: DbQueryResult;
        if (isEs) {
          const method = override?.esMethod ?? esMethod;
          const path = (override?.esPath ?? esPath).trim() || "/";
          const body = override?.esBody ?? esBody;
          histQueryText = body.trim() ? `${method} ${path}\n${body.trim()}` : `${method} ${path}`;
          res = await api.dbEsRequest(dbTab.runtimeId, method, path, body.trim() ? body : null);
          const histItem = `${method} ${path}`;
          setRecentQueries((prev) => [histItem, ...prev.filter((x) => x !== histItem)].slice(0, 12));
        } else {
          const q = (override?.query ?? queryText).trim();
          if (!q) return;
          histQueryText = q;
          res = await api.dbExecuteQuery(dbTab.runtimeId, q, selectedNs || null);
          setRecentQueries((prev) => [q, ...prev.filter((x) => x !== q)].slice(0, 12));
        }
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
      esMethod,
      esPath,
      esBody,
      queryText,
      selectedNs,
      addDbQueryHistory,
      setQueryError,
      setQueryResult,
    ]
  );

  const handleExecuteQuery = useCallback(
    async (override?: { query?: string; esMethod?: string; esPath?: string; esBody?: string }) => {
      if (dbTab.state !== "connected") return;
      const effectiveQuery = isEs
        ? `${override?.esMethod ?? esMethod} ${(override?.esPath ?? esPath).trim() || "/"}`
        : (override?.query ?? (selectedSqlText.trim() || queryText)).trim();
      if (!effectiveQuery) return;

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

  const handleDeleteRedisKey = (key: string) => {
    openConfirmDialog({
      title: t("db.deleteKeyTitle"),
      message: t("db.deleteKeyConfirm", { key }),
      detail: `${selectedNs || "db0"} · ${key}`,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await api.dbRedisDeleteKey(dbTab.runtimeId, selectedNs || "db0", key);
          pushToast("success", t("db.keyDeleted"));
          if (selectedObj?.name === key) {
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

  const activeGridResult = activeView === "query" ? queryResult : previewResult;
  const normSel = useMemo(() => normalizeSelection(cellSelection), [cellSelection]);

  // Clear selection when switching tabs/modes
  useEffect(() => {
    setCellSelection(null);
    setGridContextMenu(null);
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

  // Keyboard shortcuts for Data Grid: Ctrl+C copy selection, Ctrl+A select all, Esc clear
  const handleGridKeyDown = (e: React.KeyboardEvent, res: DbQueryResult | null) => {
    if (!res || res.rows.length === 0 || res.columns.length === 0) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "c" && normSel) {
      e.preventDefault();
      void copySelection(res, "tsv");
    } else if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setCellSelection({
        startRow: 0,
        startCol: 0,
        endRow: res.rows.length - 1,
        endCol: res.columns.length - 1,
      });
    } else if (e.key === "Escape") {
      setCellSelection(null);
      setGridContextMenu(null);
    }
  };

  const filteredObjects = objects.filter((o) =>
    objectFilter.trim()
      ? o.name.toLowerCase().includes(objectFilter.trim().toLowerCase())
      : true
  );

  const objectSectionTitle = isRedis
    ? t("db.keys")
    : isMongo
      ? t("db.collections")
      : isEs
        ? t("db.indices")
        : t("db.tables");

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

    return (
      <div
        tabIndex={0}
        onKeyDown={(e) => handleGridKeyDown(e, displayRes)}
        className="relative h-full select-none overflow-auto focus:outline-none"
      >
        <table
          style={{ fontSize: `${gridFontPx}px` }}
          className="w-full border-collapse text-left font-mono"
        >
          <thead className="sticky top-0 z-10 bg-sidebar text-text-secondary">
            <tr>
              <th
                title={t("db.selectAll")}
                onClick={() =>
                  setCellSelection({
                    startRow: 0,
                    startCol: 0,
                    endRow: Math.max(0, displayRes.rows.length - 1),
                    endCol: res.columns.length - 1,
                  })
                }
                style={{ padding: `${cellPadY}px ${cellPadX}px` }}
                className="w-10 cursor-pointer border-b border-r border-border text-center text-[10px] text-text-muted hover:bg-hover hover:text-accent"
              >
                #
              </th>
              {res.columns.map((col, cIdx) => {
                const colSelected =
                  normSel !== null && cIdx >= normSel.minC && cIdx <= normSel.maxC;
                const isSorted = sortCol === cIdx;
                return (
                  <th
                    key={col}
                    onClick={() =>
                      setCellSelection({
                        startRow: 0,
                        startCol: cIdx,
                        endRow: Math.max(0, displayRes.rows.length - 1),
                        endCol: cIdx,
                      })
                    }
                    style={{ padding: `${cellPadY}px ${cellPadX}px` }}
                    className={`max-w-[260px] cursor-pointer border-b border-r border-border font-semibold hover:bg-hover ${
                      colSelected ? "bg-accent/15 text-accent" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate">{col}</span>
                      <button
                        type="button"
                        title={t("db.sortColTip")}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSort(cIdx);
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
                    style={{ padding: `${cellPadY}px ${cellPadX}px` }}
                    className="border-r border-border/50 text-center text-[10px] font-bold text-success"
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
                  {res.columns.map((colName) => (
                    <td
                      key={colName}
                      style={{ padding: "2px 4px" }}
                      className="border-r border-border/50"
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
                  ))}
                </tr>
              ))}

            {indexedRows.map(({ row, origIdx }, rIdx) => {
              const rowSelected =
                normSel !== null && rIdx >= normSel.minR && rIdx <= normSel.maxR;
              const isDeleted = editable && deletedRowIdxs.includes(origIdx);
              return (
                <tr
                  key={origIdx}
                  style={
                    isDeleted
                      ? { backgroundColor: "color-mix(in srgb, var(--error) 12%, transparent)" }
                      : undefined
                  }
                  className={`border-b border-border/50 hover:bg-hover/40 ${
                    isDeleted ? "line-through opacity-70" : ""
                  }`}
                >
                  <td
                    onClick={() =>
                      setCellSelection({
                        startRow: rIdx,
                        startCol: 0,
                        endRow: rIdx,
                        endCol: res.columns.length - 1,
                      })
                    }
                    style={{ padding: `${cellPadY}px ${cellPadX}px` }}
                    className={`cursor-pointer border-r border-border/50 text-center text-[10px] hover:bg-hover ${
                      rowSelected ? "bg-accent/15 font-semibold text-accent" : "text-text-muted"
                    }`}
                  >
                    {page * pageSize + origIdx + 1}
                  </td>
                  {row.map((cell, cIdx) => {
                    const editKey = `${origIdx}:${cIdx}`;
                    const hasEdit = editable && editKey in editedCells;
                    const displayVal = hasEdit ? editedCells[editKey]! : cell;
                    const isNull =
                      !hasEdit && (cell === null || cell === undefined);
                    const text = hasEdit ? editedCells[editKey]! : formatCell(cell);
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
                    const boxShadows: string[] = [];
                    if (inSelection && normSel) {
                      if (rIdx === normSel.minR) boxShadows.push("inset 0 1.5px 0 0 var(--accent)");
                      if (rIdx === normSel.maxR) boxShadows.push("inset 0 -1.5px 0 0 var(--accent)");
                      if (cIdx === normSel.minC) boxShadows.push("inset 1.5px 0 0 0 var(--accent)");
                      if (cIdx === normSel.maxC) boxShadows.push("inset -1.5px 0 0 0 var(--accent)");
                    }

                    return (
                      <td
                        key={cIdx}
                        title={text}
                        onMouseDown={(e) => {
                          if (e.button !== 0 || isEditingThis) return;
                          e.currentTarget.closest<HTMLElement>("[tabindex]")?.focus();
                          setGridContextMenu(null);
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
                        }}
                        onMouseEnter={() => {
                          if (!isDraggingCellsRef.current) return;
                          setCellSelection((prev) =>
                            prev ? { ...prev, endRow: rIdx, endCol: cIdx } : prev
                          );
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          if (!inSelection) {
                            setCellSelection({
                              startRow: rIdx,
                              startCol: cIdx,
                              endRow: rIdx,
                              endCol: cIdx,
                            });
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
                          boxShadow: boxShadows.length > 0 ? boxShadows.join(", ") : undefined,
                          backgroundColor: hasEdit
                            ? "color-mix(in srgb, var(--warning) 20%, transparent)"
                            : inSelection
                              ? "color-mix(in srgb, var(--accent) 20%, transparent)"
                              : undefined,
                        }}
                        className={`max-w-[340px] cursor-cell truncate border-r border-border/50 ${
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
                        ) : (
                          text
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className="relative flex h-full w-full flex-col overflow-hidden bg-app text-xs"
    >
      {/* Floating Zoom HUD (bottom-right to avoid overlapping toolbar controls) */}
      {zoomToastVisible && (
        <div className="pointer-events-none absolute bottom-3 right-4 z-30 rounded-md border border-border bg-panel/95 px-2.5 py-1 font-mono text-[11px] font-medium text-text-primary shadow-lg">
          {zoomPercent}%
        </div>
      )}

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
              <button
                type="button"
                onClick={() => void reconnectDbTab(tabId)}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3.5 py-1.5 font-medium text-white hover:bg-accent-hover"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t("common.reconnect")}
              </button>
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
                <button
                  type="button"
                  title={t("common.refresh")}
                  onClick={() => void loadObjects(selectedNs, isRedis ? redisPattern : undefined)}
                  className="rounded-sm p-0.5 hover:bg-hover hover:text-text-primary"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingObjects ? "animate-spin" : ""}`} />
                </button>
              </div>
              <select
                value={selectedNs}
                onChange={(e) => {
                  setSelectedNs(e.target.value);
                  setSelectedObj(null);
                  setPreviewResult(null);
                  setRedisDetail(null);
                  setCellSelection(null);
                }}
                className="w-full rounded-sm border border-border bg-app px-2 py-1.5 font-mono text-[12.5px] text-text-primary"
              >
                {dbTab.namespaces.map((ns) => (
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
            <div className="flex h-8 shrink-0 items-center justify-between border-b border-border/60 px-2.5 text-[11.5px] font-semibold uppercase tracking-wider text-text-muted">
              <span>
                {objectSectionTitle} ({filteredObjects.length})
              </span>
              {isRedis ? (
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
                  className="inline-flex items-center gap-0.5 rounded-sm bg-accent/15 px-1.5 py-0.5 text-[11px] text-accent hover:bg-accent hover:text-white"
                >
                  <Plus className="h-3 w-3" />
                  <span>{t("db.newKey")}</span>
                </button>
              ) : (isSql || isMongo) ? (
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

            {/* Object Items */}
            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {filteredObjects.map((obj) => {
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
              })}

              {filteredObjects.length === 0 && !loadingObjects && (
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
                  /* Redis Key-Value Inspector & Editor */
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
                    {redisDetail || creatingRedisKey ? (
                      <div className="flex min-h-0 flex-1 flex-col gap-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-1 items-center gap-2">
                            <input
                              type="text"
                              disabled={!creatingRedisKey}
                              value={redisKeyInput}
                              onChange={(e) => setRedisKeyInput(e.target.value)}
                              placeholder={t("db.keyName")}
                              className="min-w-0 flex-1 select-text rounded-sm border border-border bg-panel px-2.5 py-1.5 font-mono text-xs text-text-primary disabled:opacity-80"
                            />
                            <select
                              disabled={!creatingRedisKey}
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
                            {!creatingRedisKey && redisDetail && (
                              <button
                                type="button"
                                onClick={() => void handleDeleteRedisKey(redisDetail.key)}
                                className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2.5 py-1.5 text-error hover:bg-hover"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>{t("common.delete")}</span>
                              </button>
                            )}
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
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-panel/50 px-3 py-1.5">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="truncate font-mono font-semibold text-text-primary">
                          {selectedObj ? `${selectedObj.namespace}.${selectedObj.name}` : "—"}
                        </span>
                        {isMongo && selectedObj && (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void loadObjectData(selectedObj, 0, mongoFilter);
                            }}
                            className="flex max-w-md flex-1 items-center gap-1"
                          >
                            <input
                              type="text"
                              value={mongoFilter}
                              onChange={(e) => setMongoFilter(e.target.value)}
                              placeholder={t("db.filterPlaceholder")}
                              className="h-6 flex-1 rounded-sm border border-border bg-app px-2 font-mono text-[11px] text-text-primary"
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
                          </form>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        {previewResult && resultFormat === "table" && (
                          <div className="relative flex items-center">
                            <Filter className="pointer-events-none absolute left-1.5 h-3 w-3 text-text-muted" />
                            <input
                              type="text"
                              value={gridFilter}
                              onChange={(e) => setGridFilter(e.target.value)}
                              placeholder={t("db.quickFilterRows")}
                              className="h-6 w-32 rounded-sm border border-border bg-app pl-5 pr-1.5 text-[11px] text-text-primary placeholder:text-text-muted focus:w-44 focus:border-accent focus:outline-none"
                            />
                          </div>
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
                            {t("db.rowsInfo", {
                              rows: previewResult.affectedRows,
                              ms: previewResult.executionMs,
                            })}
                          </span>
                        )}
                        <div className="flex rounded-sm border border-border bg-app p-0.5 text-[11px]">
                          <button
                            type="button"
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
                            onClick={() => setResultFormat("json")}
                            className={`rounded-sm px-1.5 py-0.5 ${
                              resultFormat === "json"
                                ? "bg-hover text-accent"
                                : "text-text-muted hover:text-text-primary"
                            }`}
                          >
                            <FileJson className="h-3 w-3" />
                          </button>
                        </div>
                        {selectedObj && (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={page === 0 || loadingData}
                              onClick={() => void loadObjectData(selectedObj, Math.max(0, page - 1))}
                              className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover disabled:opacity-40"
                              title={t("db.prevPage")}
                            >
                              <ChevronLeft className="h-3 w-3" />
                            </button>
                            <span className="font-mono text-[11px] text-text-secondary">
                              {t("db.pageInfo", { page: page + 1 })}
                            </span>
                            <button
                              type="button"
                              disabled={
                                loadingData || (previewResult?.rows.length ?? 0) < pageSize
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

                    <div className="min-h-0 flex-1 overflow-hidden">
                      {renderDataGrid(previewResult, loadingData)}
                    </div>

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

            {/* STRUCTURE / COLUMNS VIEW */}
            {activeView === "structure" && (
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
                        <th className="border-b border-border px-3 py-2">{t("db.colExtra")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {columnsSchema.map((col) => (
                        <tr key={col.name} className="border-b border-border/50 hover:bg-hover/50">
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
                          <td className="px-3 py-1.5 text-text-muted">{col.extra ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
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
                        <div className="flex items-center gap-2">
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
                    </div>
                  )}
                </div>

                <div className="min-h-0 flex-1 overflow-hidden">
                  {renderDataGrid(queryResult, runningQuery)}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Data Import Modal (JSON / CSV / XLSX / SQL) */}
      {(isSql || isMongo) && (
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
                } else if (selectedObj && selectedObj.name.toLowerCase() === targetTable.toLowerCase()) {
                  void loadObjectData(selectedObj, 0);
                }
              }
            } catch {
              void loadObjects(selectedNs);
            }
          }}
        />
      )}
    </div>
  );
};
