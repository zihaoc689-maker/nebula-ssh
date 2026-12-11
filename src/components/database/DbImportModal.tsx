import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Code2,
  Database,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Loader2,
  Plus,
  Table2,
  Upload,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { isSqlEngine } from "../../lib/dbEngines";
import {
  buildBatchInsertSqls,
  buildCreateTableSql,
  inferImportColumns,
  parseImportFile,
  qualifyTableName,
  type ImportColumnSpec,
  type ParsedImportFile,
} from "../../lib/importUtils";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { DbColumnInfo, DbEngine, DbObjectItem } from "../../types";
import { AnimatedModal } from "../modals/AnimatedModal";

interface DbImportModalProps {
  open: boolean;
  onClose: () => void;
  runtimeId: string;
  engine: DbEngine;
  namespace: string;
  objects: DbObjectItem[];
  defaultTable?: string | null;
  onImported: (targetTable?: string) => Promise<void> | void;
}

type ImportTargetMode = "existing" | "create";

const SQL_TYPE_SUGGESTIONS: Record<string, string[]> = {
  mysql: [
    "INTEGER",
    "BIGINT",
    "DOUBLE",
    "DECIMAL(18,4)",
    "VARCHAR(255)",
    "TEXT",
    "LONGTEXT",
    "TINYINT(1)",
    "DATETIME",
    "DATE",
    "TIMESTAMP",
    "JSON",
  ],
  postgres: [
    "INTEGER",
    "BIGINT",
    "DOUBLE PRECISION",
    "NUMERIC",
    "VARCHAR(255)",
    "TEXT",
    "BOOLEAN",
    "TIMESTAMP",
    "DATE",
    "JSONB",
  ],
  sqlite: ["INTEGER", "REAL", "TEXT", "BLOB", "NUMERIC"],
};

function formatPreviewCell(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "object") return JSON.stringify(val);
  const s = String(val);
  return s.length > 48 ? `${s.slice(0, 48)}…` : s;
}

export const DbImportModal: React.FC<DbImportModalProps> = ({
  open,
  onClose,
  runtimeId,
  engine,
  namespace,
  objects,
  defaultTable,
  onImported,
}) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);

  const isSql = isSqlEngine(engine);
  const isMongo = engine === "mongodb";

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cancelRequestedRef = useRef(false);
  const wasOpenRef = useRef(false);
  const [rawFile, setRawFile] = useState<File | null>(null);
  const [parsed, setParsed] = useState<ParsedImportFile | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const [hasHeader, setHasHeader] = useState(true);
  const [sheetIdx, setSheetIdx] = useState(0);

  const [targetMode, setTargetMode] = useState<ImportTargetMode>(
    defaultTable ? "existing" : "create"
  );
  const [existingTable, setExistingTable] = useState(defaultTable ?? "");
  const [newTableName, setNewTableName] = useState("");
  const [truncateBefore, setTruncateBefore] = useState(false);
  const [continueOnError, setContinueOnError] = useState(false);

  const [targetColumns, setTargetColumns] = useState<DbColumnInfo[]>([]);
  const [loadingTargetSchema, setLoadingTargetSchema] = useState(false);
  const [colSpecs, setColSpecs] = useState<ImportColumnSpec[]>([]);
  const [showDdlPreview, setShowDdlPreview] = useState(false);

  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const tableObjects = useMemo(
    () => objects.filter((o) => o.kind !== "view"),
    [objects]
  );

  // Reset modal state ONLY when transitioning from closed -> open
  // (never wipe file/config/error when parent refreshes `objects` or `defaultTable` while modal is open!)
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setRawFile(null);
    setParsed(null);
    setParseError(null);
    setImportError(null);
    setProgress(null);
    setSheetIdx(0);
    setHasHeader(true);
    setTruncateBefore(false);
    setContinueOnError(false);
    setShowDdlPreview(false);
    const initialExisting = defaultTable || tableObjects[0]?.name || "";
    setExistingTable(initialExisting);
    setTargetMode(defaultTable ? "existing" : "create");
  }, [open, defaultTable, tableObjects]);

  const activeSheet = useMemo(
    () => parsed?.sheets[sheetIdx] ?? parsed?.sheets[0] ?? null,
    [parsed, sheetIdx]
  );

  const doParseFile = useCallback(
    async (file: File, headerFlag: boolean) => {
      setParsing(true);
      setParseError(null);
      setImportError(null);
      try {
        const res = await parseImportFile(file, headerFlag);
        setParsed(res);
        setSheetIdx(0);
        setNewTableName(res.suggestedTableName);
        if (res.format === "sql" && !isSql) {
          setParseError(t("db.importSqlOnly"));
        }
      } catch (err) {
        setParsed(null);
        setParseError(String(err));
      } finally {
        setParsing(false);
      }
    },
    [isSql, t]
  );

  const handleFilePicked = (file: File | null) => {
    if (!file) return;
    setRawFile(file);
    void doParseFile(file, hasHeader);
  };

  // Re-parse CSV / XLSX when header toggle changes
  useEffect(() => {
    if (!rawFile || !parsed) return;
    if (parsed.format === "csv" || parsed.format === "xlsx") {
      void doParseFile(rawFile, hasHeader);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasHeader]);

  // Load target table schema when importing into an existing SQL table
  useEffect(() => {
    if (!open || !isSql || targetMode !== "existing" || !existingTable) {
      setTargetColumns([]);
      return;
    }
    let cancelled = false;
    setLoadingTargetSchema(true);
    void api
      .dbDescribeObject(runtimeId, namespace, existingTable)
      .then((cols: DbColumnInfo[]) => {
        if (!cancelled) setTargetColumns(cols);
      })
      .catch(() => {
        if (!cancelled) setTargetColumns([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingTargetSchema(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, isSql, targetMode, existingTable, runtimeId, namespace]);

  // Infer or map column specs whenever active sheet / targetMode / targetColumns changes
  useEffect(() => {
    if (!activeSheet || activeSheet.columns.length === 0) {
      setColSpecs([]);
      return;
    }
    const inferred = inferImportColumns(activeSheet.columns, activeSheet.rows, engine);

    if (targetMode === "existing" && isSql && targetColumns.length > 0) {
      const targetByLower = new Map<string, DbColumnInfo>();
      for (const tc of targetColumns) {
        targetByLower.set(tc.name.toLowerCase(), tc);
      }
      setColSpecs(
        inferred.map((spec) => {
          const matched = targetByLower.get(spec.sourceName.toLowerCase());
          return {
            ...spec,
            targetName: matched ? matched.name : "",
            sqlType: matched ? matched.dataType : spec.sqlType,
            included: Boolean(matched),
          };
        })
      );
    } else {
      setColSpecs(inferred);
    }
  }, [activeSheet, targetMode, targetColumns, engine, isSql]);

  const ddlPreview = useMemo(() => {
    if (!isSql || targetMode !== "create" || !newTableName.trim() || colSpecs.length === 0) {
      return "";
    }
    return buildCreateTableSql(engine, namespace, newTableName.trim(), colSpecs);
  }, [isSql, targetMode, newTableName, colSpecs, engine, namespace]);

  const activeColCount = useMemo(
    () => colSpecs.filter((c) => c.included && c.targetName.trim().length > 0).length,
    [colSpecs]
  );

  const canRunImport = useMemo(() => {
    if (!parsed || parsing || importing || parseError) return false;
    if (parsed.format === "sql") {
      return isSql && parsed.sqlStatements.length > 0;
    }
    if (!activeSheet || activeSheet.columns.length === 0) return false;
    if (targetMode === "existing") {
      if (!existingTable.trim()) return false;
      if (isSql && activeColCount === 0) return false;
    } else {
      if (!newTableName.trim()) return false;
      if (isSql && activeColCount === 0) return false;
    }
    return true;
  }, [
    parsed,
    parsing,
    importing,
    parseError,
    isSql,
    activeSheet,
    targetMode,
    existingTable,
    newTableName,
    activeColCount,
  ]);

  const handleExecuteImport = async () => {
    if (!parsed || !canRunImport) return;
    cancelRequestedRef.current = false;
    setImporting(true);
    setImportError(null);

    let createdTableQualified: string | null = null;
    let txActive = false;

    const cleanupFailedSqlImport = async () => {
      if (txActive) {
        await api.dbTxRollback(runtimeId).catch(() => {});
        txActive = false;
      }
      if (createdTableQualified) {
        await api
          .dbExecuteQuery(runtimeId, `DROP TABLE IF EXISTS ${createdTableQualified};`, namespace)
          .catch(() => {});
        createdTableQualified = null;
      }
    };

    try {
      // 1) SQL script execution
      if (parsed.format === "sql") {
        const stmts = parsed.sqlStatements;
        setProgress({ done: 0, total: stmts.length });
        let okCount = 0;
        let failCount = 0;
        let firstErr: string | null = null;
        for (let i = 0; i < stmts.length; i++) {
          if (cancelRequestedRef.current) {
            throw new Error(t("db.importCancelled"));
          }
          try {
            await api.dbExecuteQuery(runtimeId, stmts[i]!, namespace);
            okCount++;
          } catch (err) {
            failCount++;
            if (!firstErr) firstErr = `#${i + 1}: ${String(err)}`;
            if (!continueOnError) {
              throw new Error(firstErr);
            }
          }
          setProgress({ done: i + 1, total: stmts.length });
        }
        if (failCount > 0 && okCount === 0 && firstErr) {
          throw new Error(firstErr);
        }
        pushToast(
          failCount > 0 ? "warning" : "success",
          failCount > 0
            ? t("db.importSqlPartial", { ok: okCount, fail: failCount })
            : t("db.importSqlSuccess", { count: okCount })
        );
        await onImported();
        onClose();
        return;
      }

      if (!activeSheet) return;
      const targetTable = targetMode === "existing" ? existingTable.trim() : newTableName.trim();

      // 2) MongoDB document import (JSON / CSV / XLSX -> collection)
      if (isMongo) {
        const activeCols = colSpecs.filter((c) => c.included && c.targetName.trim());
        const total = activeSheet.rows.length;
        setProgress({ done: 0, total });
        for (let i = 0; i < total; i++) {
          if (cancelRequestedRef.current) {
            throw new Error(t("db.importCancelled"));
          }
          const row = activeSheet.rows[i]!;
          const doc: Record<string, unknown> = {};
          for (const col of activeCols) {
            doc[col.targetName.trim()] = row[col.sourceIndex] ?? null;
          }
          await api.dbMongoInsertDoc(runtimeId, namespace, targetTable, JSON.stringify(doc));
          if (i % 10 === 9 || i === total - 1) {
            setProgress({ done: i + 1, total });
          }
        }
        pushToast("success", t("db.importSuccess", { rows: total, table: targetTable }));
        await onImported(targetTable);
        onClose();
        return;
      }

      // 3) SQL Engines (MySQL / MariaDB / PostgreSQL / SQLite) with Atomic Rollback & Cleanup
      const batchSqls = buildBatchInsertSqls(
        engine,
        namespace,
        targetTable,
        colSpecs,
        activeSheet.rows,
        100
      );
      const totalSteps =
        (targetMode === "create" ? 1 : 0) +
        (targetMode === "existing" && truncateBefore ? 1 : 0) +
        batchSqls.length;
      let doneSteps = 0;
      setProgress({ done: 0, total: Math.max(1, totalSteps) });

      const qualified = qualifyTableName(engine, namespace, targetTable);

      if (targetMode === "create") {
        const ddl = buildCreateTableSql(engine, namespace, targetTable, colSpecs);
        await api.dbExecuteQuery(runtimeId, ddl, namespace);
        createdTableQualified = qualified;
        doneSteps++;
        setProgress({ done: doneSteps, total: Math.max(1, totalSteps) });
      }

      // Wrap DELETE (if truncateBefore) + all INSERT batches inside a transaction
      await api.dbTxBegin(runtimeId, namespace || null);
      txActive = true;

      if (targetMode === "existing" && truncateBefore) {
        await api.dbExecuteQuery(runtimeId, `DELETE FROM ${qualified};`, namespace);
        doneSteps++;
        setProgress({ done: doneSteps, total: Math.max(1, totalSteps) });
      }

      for (const sql of batchSqls) {
        if (cancelRequestedRef.current) {
          throw new Error(t("db.importCancelled"));
        }
        await api.dbExecuteQuery(runtimeId, sql, namespace);
        doneSteps++;
        setProgress({ done: doneSteps, total: Math.max(1, totalSteps) });
      }

      await api.dbTxCommit(runtimeId);
      txActive = false;
      createdTableQualified = null;

      pushToast(
        "success",
        t("db.importSuccess", { rows: activeSheet.rows.length, table: targetTable })
      );
      await onImported(targetTable);
      onClose();
    } catch (err) {
      const hadSqlChanges = txActive || Boolean(createdTableQualified);
      await cleanupFailedSqlImport();
      const baseMsg = String(err);
      const displayErr = hadSqlChanges ? `${baseMsg}\n(${t("db.importRolledBack")})` : baseMsg;
      setImportError(displayErr);
      pushToast("error", baseMsg);
      if (hadSqlChanges) {
        // Refresh table list in case the workspace needs to stay consistent (non-blocking, safe)
        try {
          await onImported();
        } catch {
          // ignore refresh errors so error banner stays visible
        }
      }
    } finally {
      setImporting(false);
    }
  };

  const typeOptions =
    SQL_TYPE_SUGGESTIONS[engine === "mariadb" ? "mysql" : engine] ?? SQL_TYPE_SUGGESTIONS.mysql!;

  const formatIcon = (fmt: ParsedImportFile["format"]) => {
    switch (fmt) {
      case "json":
        return <FileJson className="h-4 w-4 text-warning" />;
      case "xlsx":
        return <FileSpreadsheet className="h-4 w-4 text-success" />;
      case "sql":
        return <FileCode2 className="h-4 w-4 text-accent" />;
      default:
        return <FileText className="h-4 w-4 text-accent" />;
    }
  };

  return (
    <AnimatedModal
      open={open}
      onBackdropClick={importing || importError ? undefined : onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[84vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-border bg-panel text-xs shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Upload className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-text-primary">{t("db.importTitle")}</h3>
            {namespace && (
              <span className="rounded-sm bg-app px-1.5 py-0.5 font-mono text-[11px] text-text-muted">
                {namespace}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {/* File Dropzone / Picker */}
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.csv,.tsv,.xlsx,.sql"
            className="hidden"
            onChange={(e) => {
              handleFilePicked(e.target.files?.[0] ?? null);
              e.target.value = "";
            }}
          />

          <div
            onClick={() => !importing && fileInputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (importing) return;
              const f = e.dataTransfer.files?.[0] ?? null;
              handleFilePicked(f);
            }}
            className={`flex cursor-pointer items-center justify-between gap-3 rounded-md border border-dashed px-4 py-3 transition-colors ${
              dragOver
                ? "border-accent bg-accent/10"
                : "border-border bg-app hover:border-accent/60 hover:bg-hover/40"
            }`}
          >
            <div className="flex min-w-0 items-center gap-3">
              {parsing ? (
                <Loader2 className="h-5 w-5 shrink-0 animate-spin text-accent" />
              ) : parsed ? (
                formatIcon(parsed.format)
              ) : (
                <Upload className="h-5 w-5 shrink-0 text-text-muted" />
              )}
              <div className="min-w-0">
                <div className="truncate font-medium text-text-primary">
                  {rawFile ? rawFile.name : t("db.importDropHint")}
                </div>
                <div className="mt-0.5 text-[11px] text-text-muted">
                  {parsed
                    ? parsed.format === "sql"
                      ? t("db.importSqlParsed", { count: parsed.sqlStatements.length })
                      : t("db.importFileSummary", {
                          format: parsed.format.toUpperCase(),
                          cols: activeSheet?.columns.length ?? 0,
                          rows: activeSheet?.rows.length ?? 0,
                        })
                    : t("db.importSupportedFormats")}
                </div>
              </div>
            </div>
            <button
              type="button"
              disabled={importing}
              onClick={(e) => {
                e.stopPropagation();
                fileInputRef.current?.click();
              }}
              className="shrink-0 rounded-sm border border-border bg-panel px-2.5 py-1 text-[11px] font-medium text-text-primary hover:bg-hover"
            >
              {rawFile ? t("db.importChangeFile") : t("db.importChooseFile")}
            </button>
          </div>

          {parseError && (
            <div className="flex items-start gap-2 rounded-md border border-error/40 bg-error/10 p-2.5 text-[11px] text-error">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="break-all">{parseError}</span>
            </div>
          )}

          {/* Format Options: CSV/XLSX header toggle & Sheet switcher */}
          {parsed && (parsed.format === "csv" || parsed.format === "xlsx") && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-app px-3 py-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-text-secondary">
                <input
                  type="checkbox"
                  checked={hasHeader}
                  disabled={importing}
                  onChange={(e) => setHasHeader(e.target.checked)}
                  className="accent-accent"
                />
                <span>{t("db.importFirstRowHeader")}</span>
              </label>

              {parsed.format === "xlsx" && parsed.sheets.length > 1 && (
                <div className="flex items-center gap-1.5">
                  <span className="text-text-muted">{t("db.importSheet")}:</span>
                  <select
                    value={sheetIdx}
                    disabled={importing}
                    onChange={(e) => setSheetIdx(Number(e.target.value))}
                    className="rounded-sm border border-border bg-panel px-2 py-0.5 text-xs text-text-primary"
                  >
                    {parsed.sheets.map((sh, idx) => (
                      <option key={`${sh.name}-${idx}`} value={idx}>
                        {sh.name} ({sh.rows.length})
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          )}

          {/* SQL Script Mode */}
          {parsed && parsed.format === "sql" && !parseError && (
            <div className="space-y-2.5 rounded-md border border-border bg-app p-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 font-medium text-text-primary">
                  <Code2 className="h-3.5 w-3.5 text-accent" />
                  <span>{t("db.importSqlPreview")}</span>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-text-secondary">
                  <input
                    type="checkbox"
                    checked={continueOnError}
                    disabled={importing}
                    onChange={(e) => setContinueOnError(e.target.checked)}
                    className="accent-accent"
                  />
                  <span>{t("db.importContinueOnError")}</span>
                </label>
              </div>
              <pre className="max-h-56 overflow-auto rounded-sm border border-border bg-panel p-2.5 font-mono text-[11px] text-text-secondary">
                {parsed.rawSqlPreview}
                {(parsed.rawSqlPreview?.length ?? 0) >= 6000 ? "\n-- ..." : ""}
              </pre>
            </div>
          )}

          {/* Tabular Mode (JSON / CSV / XLSX) */}
          {parsed && parsed.format !== "sql" && activeSheet && !parseError && (
            <>
              {/* Target Mode Tabs: Existing Table vs Create New Table */}
              <div className="space-y-2.5 rounded-md border border-border bg-app p-3">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => setTargetMode("existing")}
                    className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border py-1.5 font-medium transition-colors ${
                      targetMode === "existing"
                        ? "border-accent bg-accent/15 text-accent"
                        : "border-border bg-panel text-text-secondary hover:bg-hover hover:text-text-primary"
                    }`}
                  >
                    <Table2 className="h-3.5 w-3.5" />
                    <span>{t("db.importModeExisting")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => setTargetMode("create")}
                    className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border py-1.5 font-medium transition-colors ${
                      targetMode === "create"
                        ? "border-accent bg-accent/15 text-accent"
                        : "border-border bg-panel text-text-secondary hover:bg-hover hover:text-text-primary"
                    }`}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{t("db.importModeCreate")}</span>
                  </button>
                </div>

                {targetMode === "existing" ? (
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="flex min-w-[200px] flex-1 items-center gap-2">
                      <Database className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                      <select
                        value={existingTable}
                        disabled={importing}
                        onChange={(e) => setExistingTable(e.target.value)}
                        className="w-full rounded-sm border border-border bg-panel px-2.5 py-1.5 font-mono text-xs text-text-primary"
                      >
                        <option value="">{t("db.importSelectTable")}</option>
                        {tableObjects.map((o) => (
                          <option key={o.name} value={o.name}>
                            {o.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    {isSql && (
                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-warning">
                        <input
                          type="checkbox"
                          checked={truncateBefore}
                          disabled={importing}
                          onChange={(e) => setTruncateBefore(e.target.checked)}
                          className="accent-accent"
                        />
                        <span>{t("db.importTruncateBefore")}</span>
                      </label>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-text-muted">{t("db.importNewTableName")}:</span>
                    <input
                      type="text"
                      value={newTableName}
                      disabled={importing}
                      onChange={(e) => setNewTableName(e.target.value)}
                      placeholder="imported_table"
                      className="min-w-[180px] flex-1 rounded-sm border border-border bg-panel px-2.5 py-1.5 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
                    />
                    {isSql && (
                      <button
                        type="button"
                        onClick={() => setShowDdlPreview((v) => !v)}
                        className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2 py-1 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
                      >
                        <Code2 className="h-3 w-3" />
                        <span>{t("db.importPreviewDdl")}</span>
                      </button>
                    )}
                  </div>
                )}

                {showDdlPreview && ddlPreview && (
                  <pre className="max-h-36 overflow-auto rounded-sm border border-border bg-panel p-2 font-mono text-[11px] text-accent">
                    {ddlPreview}
                  </pre>
                )}
              </div>

              {/* Column Mapping (Existing) OR Schema Designer (Create) */}
              <div className="overflow-hidden rounded-md border border-border bg-app">
                <div className="flex items-center justify-between border-b border-border bg-sidebar px-3 py-1.5 text-[11px] font-medium text-text-secondary">
                  <span>
                    {targetMode === "existing"
                      ? t("db.importColumnMapping")
                      : t("db.importColumnSchema")}{" "}
                    ({activeColCount}/{colSpecs.length})
                  </span>
                  {loadingTargetSchema && (
                    <span className="inline-flex items-center gap-1 text-text-muted">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {t("common.loading")}
                    </span>
                  )}
                </div>

                <datalist id="nebula-import-sql-types">
                  {typeOptions.map((tp) => (
                    <option key={tp} value={tp} />
                  ))}
                </datalist>

                <div className="max-h-48 overflow-y-auto">
                  <table className="w-full border-collapse text-left text-[11px]">
                    <thead className="sticky top-0 bg-panel text-text-muted">
                      <tr>
                        <th className="w-8 border-b border-border px-2 py-1.5 text-center">
                          <Check className="mx-auto h-3 w-3" />
                        </th>
                        <th className="border-b border-border px-2 py-1.5">
                          {t("db.importSourceCol")}
                        </th>
                        <th className="border-b border-border px-2 py-1.5">
                          {t("db.importTargetCol")}
                        </th>
                        {isSql && targetMode === "create" && (
                          <>
                            <th className="border-b border-border px-2 py-1.5">
                              {t("db.colType")}
                            </th>
                            <th className="w-12 border-b border-border px-2 py-1.5 text-center">
                              NULL
                            </th>
                            <th className="w-12 border-b border-border px-2 py-1.5 text-center">
                              PK
                            </th>
                          </>
                        )}
                        <th className="border-b border-border px-2 py-1.5">
                          {t("db.importSample")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {colSpecs.map((col, idx) => (
                        <tr
                          key={`${col.sourceName}-${idx}`}
                          className="border-b border-border/50 last:border-b-0"
                        >
                          <td className="px-2 py-1 text-center">
                            <input
                              type="checkbox"
                              checked={col.included}
                              disabled={importing}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setColSpecs((prev) =>
                                  prev.map((c, i) => (i === idx ? { ...c, included: checked } : c))
                                );
                              }}
                              className="accent-accent"
                            />
                          </td>
                          <td className="px-2 py-1 font-mono text-text-secondary">
                            {col.sourceName}
                          </td>
                          <td className="px-2 py-1">
                            {targetMode === "existing" && isSql && targetColumns.length > 0 ? (
                              <select
                                value={col.targetName}
                                disabled={importing}
                                onChange={(e) => {
                                  const nextName = e.target.value;
                                  const matched = targetColumns.find((tc) => tc.name === nextName);
                                  setColSpecs((prev) =>
                                    prev.map((c, i) =>
                                      i === idx
                                        ? {
                                            ...c,
                                            targetName: nextName,
                                            sqlType: matched?.dataType ?? c.sqlType,
                                            included: Boolean(nextName),
                                          }
                                        : c
                                    )
                                  );
                                }}
                                className="w-full rounded-sm border border-border bg-panel px-1.5 py-0.5 font-mono text-[11px] text-text-primary"
                              >
                                <option value="">-- {t("db.importSkipCol")} --</option>
                                {targetColumns.map((tc) => (
                                  <option key={tc.name} value={tc.name}>
                                    {tc.name} ({tc.dataType})
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type="text"
                                value={col.targetName}
                                disabled={importing}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setColSpecs((prev) =>
                                    prev.map((c, i) => (i === idx ? { ...c, targetName: val } : c))
                                  );
                                }}
                                className="w-full rounded-sm border border-border bg-panel px-1.5 py-0.5 font-mono text-[11px] text-text-primary"
                              />
                            )}
                          </td>
                          {isSql && targetMode === "create" && (
                            <>
                              <td className="px-2 py-1">
                                <input
                                  type="text"
                                  list="nebula-import-sql-types"
                                  value={col.sqlType}
                                  disabled={importing}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setColSpecs((prev) =>
                                      prev.map((c, i) => (i === idx ? { ...c, sqlType: val } : c))
                                    );
                                  }}
                                  className="w-28 rounded-sm border border-border bg-panel px-1.5 py-0.5 font-mono text-[11px] text-accent"
                                />
                              </td>
                              <td className="px-2 py-1 text-center">
                                <input
                                  type="checkbox"
                                  checked={col.nullable && !col.primaryKey}
                                  disabled={importing || col.primaryKey}
                                  onChange={(e) => {
                                    const checked = e.target.checked;
                                    setColSpecs((prev) =>
                                      prev.map((c, i) =>
                                        i === idx ? { ...c, nullable: checked } : c
                                      )
                                    );
                                  }}
                                  className="accent-accent"
                                />
                              </td>
                              <td className="px-2 py-1 text-center">
                                <input
                                  type="checkbox"
                                  checked={col.primaryKey}
                                  disabled={importing}
                                  onChange={(e) => {
                                    const checked = e.target.checked;
                                    setColSpecs((prev) =>
                                      prev.map((c, i) =>
                                        i === idx
                                          ? {
                                              ...c,
                                              primaryKey: checked,
                                              nullable: checked ? false : c.nullable,
                                            }
                                          : c
                                      )
                                    );
                                  }}
                                  className="accent-accent"
                                />
                              </td>
                            </>
                          )}
                          <td className="max-w-[160px] truncate px-2 py-1 font-mono text-text-muted">
                            {formatPreviewCell(activeSheet.rows[0]?.[col.sourceIndex])}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Compact Data Preview (first 5 rows) */}
              {activeSheet.rows.length > 0 && (
                <div className="overflow-hidden rounded-md border border-border bg-app">
                  <div className="border-b border-border bg-sidebar px-3 py-1 text-[11px] font-medium text-text-muted">
                    {t("db.importDataPreview", {
                      shown: Math.min(5, activeSheet.rows.length),
                      total: activeSheet.rows.length,
                    })}
                  </div>
                  <div className="max-h-36 overflow-auto">
                    <table className="w-full border-collapse text-left font-mono text-[10.5px]">
                      <thead className="sticky top-0 bg-panel text-text-secondary">
                        <tr>
                          {activeSheet.columns.map((c, i) => (
                            <th
                              key={`${c}-${i}`}
                              className="whitespace-nowrap border-b border-r border-border px-2 py-1"
                            >
                              {c}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {activeSheet.rows.slice(0, 5).map((r, rIdx) => (
                          <tr key={rIdx} className="border-b border-border/50 last:border-b-0">
                            {activeSheet.columns.map((_, cIdx) => (
                              <td
                                key={cIdx}
                                className="max-w-[180px] truncate whitespace-nowrap border-r border-border/40 px-2 py-1 text-text-primary"
                              >
                                {formatPreviewCell(r[cIdx])}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}

        </div>

        {/* Sticky Import Error & Progress Bar (always visible above footer without scrolling) */}
        {(importError || (importing && progress)) && (
          <div className="shrink-0 space-y-2 border-t border-border bg-sidebar/60 px-4 py-2.5">
            {importError && (
              <div className="flex max-h-28 items-start gap-2 overflow-y-auto rounded-md border border-error/40 bg-error/10 p-2.5 text-[11px] text-error">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="select-text whitespace-pre-wrap break-all font-mono">
                  {importError}
                </span>
              </div>
            )}
            {importing && progress && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-text-secondary">
                  <span className="inline-flex items-center gap-1.5">
                    <Loader2 className="h-3 w-3 animate-spin text-accent" />
                    {t("db.importingProgress")}
                  </span>
                  <span className="font-mono">
                    {progress.done} / {progress.total}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-app">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-150"
                    style={{
                      width: `${Math.min(100, Math.round((progress.done / Math.max(1, progress.total)) * 100))}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-2.5">
          <button
            type="button"
            onClick={() => {
              if (importing) {
                cancelRequestedRef.current = true;
                void api.dbCancelQuery(runtimeId).catch(() => {});
              } else {
                onClose();
              }
            }}
            className="rounded-sm border border-border bg-app px-3 py-1.5 text-xs text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={!canRunImport}
            onClick={() => void handleExecuteImport()}
            className="inline-flex items-center gap-1.5 rounded-sm bg-accent px-4 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-40"
          >
            {importing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            <span>{t("db.importStart")}</span>
          </button>
        </div>
      </div>
    </AnimatedModal>
  );
};
