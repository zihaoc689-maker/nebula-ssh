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
  RefreshCw,
  Table2,
  Upload,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { engineSupportsTransactions, isSqlEngine } from "../../lib/dbEngines";
import {
  createMonotonicVersionGate,
  createSyncExecutionLock,
  findDuplicateImportTargetColumns,
  formatDisplayTableIdentifier,
  formatDuplicateTargetColumnsMessage,
  makeImportSchemaKey,
  reconcileImportColumnsOnEmptyNullChange,
  resolveImportTargetTableName,
  shouldAbortImportBeforeCommit,
  validateImportExecutionPlan,
} from "../../lib/importGuards";
import {
  buildBatchInsertSqls,
  buildCreateTableSql,
  formatImportPreviewValue,
  inferImportColumns,
  parseImportFile,
  qualifyTableName,
  splitSqlStatements,
  type ImportColumnSpec,
  type ParsedImportFile,
} from "../../lib/importUtils";
import { planSqlScriptImport } from "../../lib/sqlImportPlanner";
import { api, isTauriRuntime } from "../../lib/tauri";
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
  manualTxActive?: boolean;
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

export const DbImportModal: React.FC<DbImportModalProps> = ({
  open,
  onClose,
  runtimeId,
  engine,
  namespace,
  objects,
  defaultTable,
  manualTxActive = false,
  onImported,
}) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);

  const isSql = isSqlEngine(engine);
  const supportsTx = engineSupportsTransactions(engine);
  const isMongo = engine === "mongodb";

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cancelRequestedRef = useRef(false);
  const activeImportQueryIdRef = useRef<string | null>(null);
  const wasOpenRef = useRef(false);
  const parseGateRef = useRef(createMonotonicVersionGate());
  const schemaGateRef = useRef(createMonotonicVersionGate());
  const startLockRef = useRef(createSyncExecutionLock());
  const [rawFile, setRawFile] = useState<File | null>(null);
  const [parsed, setParsed] = useState<ParsedImportFile | null>(null);
  const [parsedVersion, setParsedVersion] = useState(0);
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
  const [emptyStringAsNull, setEmptyStringAsNull] = useState(false);

  const [targetColumns, setTargetColumns] = useState<DbColumnInfo[]>([]);
  const [loadingTargetSchema, setLoadingTargetSchema] = useState(false);
  const [loadedSchemaKey, setLoadedSchemaKey] = useState<string | null>(null);
  const [schemaLoadError, setSchemaLoadError] = useState<string | null>(null);
  const [schemaRetryNonce, setSchemaRetryNonce] = useState(0);
  const [colSpecs, setColSpecs] = useState<ImportColumnSpec[]>([]);
  const [showDdlPreview, setShowDdlPreview] = useState(false);
  const [mappingResetNonce, setMappingResetNonce] = useState(0);
  const customTypeSourceIndicesRef = useRef<Set<number>>(new Set());
  const emptyStringAsNullRef = useRef(emptyStringAsNull);
  emptyStringAsNullRef.current = emptyStringAsNull;

  const [importStarting, setImportStarting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [committingTx, setCommittingTx] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const busyImporting = importing || importStarting;

  const tableObjects = useMemo(
    () => objects.filter((o) => o.kind !== "view"),
    [objects]
  );

  // Reset modal state ONLY when transitioning from closed -> open
  // (never wipe file/config/error when parent refreshes `objects` or `defaultTable` while modal is open!)
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const justClosed = !open && wasOpenRef.current;
    wasOpenRef.current = open;
    if (justClosed) {
      parseGateRef.current.invalidate();
      schemaGateRef.current.invalidate();
      return;
    }
    if (!justOpened) return;
    parseGateRef.current.invalidate();
    schemaGateRef.current.invalidate();
    setRawFile(null);
    setParsed(null);
    setParsedVersion(0);
    setParsing(false);
    setParseError(null);
    setImportError(null);
    setProgress(null);
    setSheetIdx(0);
    setHasHeader(true);
    setTruncateBefore(false);
    setContinueOnError(false);
    setEmptyStringAsNull(false);
    setShowDdlPreview(false);
    setTargetColumns([]);
    setLoadedSchemaKey(null);
    setSchemaLoadError(null);
    setLoadingTargetSchema(false);
    setColSpecs([]);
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
      const reqVer = parseGateRef.current.next();
      setParsing(true);
      setParseError(null);
      setImportError(null);
      try {
        const res = await parseImportFile(
          file,
          headerFlag,
          engine,
          engine === "sqlite" && isTauriRuntime()
            ? async (sqlText) => {
                try {
                  return await api.dbSplitSqliteStatements(sqlText);
                } catch {
                  return splitSqlStatements(sqlText, engine);
                }
              }
            : undefined
        );
        if (!parseGateRef.current.isCurrent(reqVer)) return;
        setParsed(res);
        setParsedVersion(reqVer);
        setSheetIdx(0);
        setNewTableName(res.suggestedTableName);
        setTruncateBefore(false);
        if (res.format === "sql" && !isSql) {
          setParseError(t("db.importSqlOnly"));
        }
      } catch (err) {
        if (!parseGateRef.current.isCurrent(reqVer)) return;
        setParsed(null);
        setParsedVersion(0);
        setParseError(String(err));
      } finally {
        if (parseGateRef.current.isCurrent(reqVer)) {
          setParsing(false);
        }
      }
    },
    [engine, isSql, t]
  );

  const handleFilePicked = (file: File | null) => {
    if (!file || busyImporting) return;
    setRawFile(file);
    setParsed(null);
    setParsedVersion(0);
    setColSpecs([]);
    setTruncateBefore(false);
    setParseError(null);
    setImportError(null);
    void doParseFile(file, hasHeader);
  };

  const expectedSchemaKey = useMemo(() => {
    if (!isSql || targetMode !== "existing" || existingTable.length === 0) return null;
    return makeImportSchemaKey(runtimeId, namespace, existingTable);
  }, [isSql, targetMode, existingTable, runtimeId, namespace]);

  // Load target table schema when importing into an existing SQL table (#7 / #2 preserve exact raw table name)
  useEffect(() => {
    const reqId = schemaGateRef.current.next();
    if (!open || !isSql || targetMode !== "existing" || existingTable.length === 0 || !expectedSchemaKey) {
      setTargetColumns([]);
      setLoadedSchemaKey(null);
      setSchemaLoadError(null);
      setLoadingTargetSchema(false);
      return;
    }
    // Immediately clear stale columns/mapping from previous table so old mapping can never run against new table
    setTargetColumns([]);
    setColSpecs([]);
    setLoadedSchemaKey(null);
    setSchemaLoadError(null);
    setLoadingTargetSchema(true);
    void api
      .dbDescribeObject(runtimeId, namespace, existingTable)
      .then((cols: DbColumnInfo[]) => {
        if (!schemaGateRef.current.isCurrent(reqId)) return;
        setTargetColumns(cols);
        setLoadedSchemaKey(expectedSchemaKey);
        setSchemaLoadError(null);
      })
      .catch((err) => {
        if (!schemaGateRef.current.isCurrent(reqId)) return;
        setTargetColumns([]);
        setLoadedSchemaKey(null);
        setSchemaLoadError(String(err));
      })
      .finally(() => {
        if (schemaGateRef.current.isCurrent(reqId)) {
          setLoadingTargetSchema(false);
        }
      });
    return () => {
      schemaGateRef.current.invalidate();
    };
  }, [open, isSql, targetMode, existingTable, expectedSchemaKey, runtimeId, namespace, schemaRetryNonce]);

  // Auto-clear truncateBefore when the active sheet has 0 data rows (#5)
  useEffect(() => {
    if (activeSheet && activeSheet.rows.length === 0 && truncateBefore) {
      setTruncateBefore(false);
    }
  }, [activeSheet, truncateBefore]);

  // Infer or map column specs ONLY when active sheet / targetMode / verified targetColumns / explicit reset changes (#9)
  useEffect(() => {
    customTypeSourceIndicesRef.current.clear();
    if (!activeSheet || activeSheet.columns.length === 0) {
      setColSpecs([]);
      return;
    }
    if (targetMode === "existing" && isSql) {
      // Never reuse or synthesize mappings until the selected target table's schema is loaded and verified (#7)
      if (!expectedSchemaKey || loadedSchemaKey !== expectedSchemaKey) {
        setColSpecs([]);
        return;
      }
    }
    const inferred = inferImportColumns(activeSheet.columns, activeSheet.rows, engine, {
      emptyStringAsNull: emptyStringAsNullRef.current,
    });

    if (targetMode === "existing" && isSql && targetColumns.length > 0) {
      const targetByExact = new Map<string, DbColumnInfo>();
      const targetByLower = new Map<string, DbColumnInfo>();
      for (const tc of targetColumns) {
        targetByExact.set(tc.name, tc);
        if (!targetByLower.has(tc.name.toLowerCase())) {
          targetByLower.set(tc.name.toLowerCase(), tc);
        }
      }
      setColSpecs(
        inferred.map((spec) => {
          const matched =
            targetByExact.get(spec.sourceName) ??
            targetByLower.get(spec.sourceName.toLowerCase());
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
  }, [
    activeSheet,
    targetMode,
    targetColumns,
    loadedSchemaKey,
    expectedSchemaKey,
    engine,
    isSql,
    mappingResetNonce,
  ]);

  // When toggling emptyStringAsNull, preserve all manual mappings/exclusions/PK/custom types (#9)
  useEffect(() => {
    if (!activeSheet || activeSheet.columns.length === 0) return;
    if (targetMode === "existing" && isSql) return;
    const freshInferred = inferImportColumns(activeSheet.columns, activeSheet.rows, engine, {
      emptyStringAsNull,
    });
    setColSpecs((prev) =>
      reconcileImportColumnsOnEmptyNullChange(
        prev,
        freshInferred,
        targetMode,
        isSql,
        customTypeSourceIndicesRef.current
      )
    );
  }, [emptyStringAsNull, activeSheet, targetMode, isSql, engine]);

  const activeColCount = useMemo(
    () =>
      colSpecs.filter(
        (c) =>
          c.included &&
          (targetMode === "existing" && isSql
            ? c.targetName.length > 0
            : c.targetName.trim().length > 0)
      ).length,
    [colSpecs, targetMode, isSql]
  );

  const importValidation = useMemo(
    () =>
      validateImportExecutionPlan({
        hasParsed: Boolean(parsed),
        parsing,
        importing,
        importStarting,
        hasParseError: Boolean(parseError),
        parseVersionMismatch: Boolean(parsed) && parsedVersion !== parseGateRef.current.current(),
        isSql,
        isSqlFormat: parsed?.format === "sql",
        sqlStatementCount: parsed?.sqlStatements.length ?? 0,
        hasSheet: Boolean(activeSheet),
        sheetColumnCount: activeSheet?.columns.length ?? 0,
        dataRowCount: activeSheet?.rows.length ?? 0,
        targetMode,
        existingTable,
        newTableName,
        truncateBefore,
        loadingTargetSchema,
        schemaLoadError,
        loadedSchemaKey,
        expectedSchemaKey,
        colSpecs,
      }),
    [
      parsed,
      parsing,
      importing,
      importStarting,
      parseError,
      parsedVersion,
      isSql,
      activeSheet,
      targetMode,
      existingTable,
      newTableName,
      truncateBefore,
      loadingTargetSchema,
      schemaLoadError,
      loadedSchemaKey,
      expectedSchemaKey,
      colSpecs,
    ]
  );

  const duplicateColIndices = useMemo(() => {
    const set = new Set<number>();
    for (const d of importValidation.duplicateTargets) {
      for (const idx of d.indices) set.add(idx);
    }
    return set;
  }, [importValidation.duplicateTargets]);

  const ddlPreview = useMemo(() => {
    if (
      !isSql ||
      targetMode !== "create" ||
      !newTableName.trim() ||
      colSpecs.length === 0 ||
      importValidation.duplicateTargets.length > 0
    ) {
      return "";
    }
    try {
      return buildCreateTableSql(engine, namespace, newTableName.trim(), colSpecs);
    } catch {
      return "";
    }
  }, [isSql, targetMode, newTableName, colSpecs, importValidation.duplicateTargets.length, engine, namespace]);

  const canRunImport = importValidation.ok;

  const handleExecuteImport = async () => {
    // Acquire synchronous non-reentrant lock BEFORE any await (including dbTxStatus) (#4)
    if (!parsed || !canRunImport) return;
    if (!startLockRef.current.tryAcquire()) return;
    const startParseVer = parseGateRef.current.current();
    setImportStarting(true);
    setImportError(null);

    let createdTableQualified: string | null = null;
    let txActive = false;
    let pendingPostTxStatements: string[] = [];
    const isMysqlFamily = engine === "mysql" || engine === "mariadb";

    const runTrackedQuery = async (sql: string) => {
      const qid = `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      activeImportQueryIdRef.current = qid;
      try {
        return await api.dbExecuteQuery(runtimeId, sql, namespace, qid);
      } finally {
        if (activeImportQueryIdRef.current === qid) {
          activeImportQueryIdRef.current = null;
        }
      }
    };

    const runPostTxStatements = async (): Promise<string[]> => {
      if (pendingPostTxStatements.length === 0) return [];
      const toRun = pendingPostTxStatements;
      pendingPostTxStatements = [];
      const errs: string[] = [];
      for (const s of toRun) {
        try {
          await runTrackedQuery(s);
        } catch (e) {
          errs.push(`${s}: ${String(e)}`);
        }
      }
      return errs;
    };

    const cleanupFailedSqlImport = async (): Promise<{
      rolledBack: boolean;
      rollbackError: string | null;
      tableDropped: boolean;
      dropError: string | null;
    }> => {
      let rolledBack = false;
      let rollbackError: string | null = null;
      let tableDropped = false;
      let dropError: string | null = null;

      if (txActive) {
        try {
          await api.dbTxRollback(runtimeId);
          rolledBack = true;
        } catch (rbErr) {
          rollbackError = String(rbErr);
        }
        txActive = false;
      }
      if (createdTableQualified) {
        try {
          await api.dbExecuteQuery(
            runtimeId,
            `DROP TABLE IF EXISTS ${createdTableQualified};`,
            namespace
          );
          tableDropped = true;
        } catch (dErr) {
          dropError = String(dErr);
        }
        createdTableQualified = null;
      }
      return { rolledBack, rollbackError, tableDropped, dropError };
    };

    try {
      if (supportsTx) {
        if (manualTxActive) {
          const msg =
            "当前连接存在未结束的手动事务，已拒绝执行导入以防误提交或误回滚你的修改。请先 COMMIT 或 ROLLBACK 后再导入。";
          setImportError(msg);
          pushToast("warning", msg);
          return;
        }
        const backendTxActive = await api.dbTxStatus(runtimeId).catch(() => false);
        if (backendTxActive) {
          const msg =
            "后端检测到当前连接存在活动的手动事务，已拒绝执行导入以保护外层事务。请先 COMMIT 或 ROLLBACK 后再导入。";
          setImportError(msg);
          pushToast("warning", msg);
          return;
        }
      }

      // Re-verify file parse version & schema consistency after async preflight (#3/#7)
      if (!parseGateRef.current.isCurrent(startParseVer)) {
        const msg = "导入文件已变更或正在重新解析，已取消本次导入。";
        setImportError(msg);
        pushToast("warning", msg);
        return;
      }
      if (
        parsed.format !== "sql" &&
        isSql &&
        targetMode === "existing" &&
        (!expectedSchemaKey || loadedSchemaKey !== expectedSchemaKey)
      ) {
        const msg = "目标表结构尚未就绪或已切换表，请等待加载完成后再开始导入。";
        setImportError(msg);
        pushToast("warning", msg);
        return;
      }

      cancelRequestedRef.current = false;
      setImporting(true);

      // 1) SQL script execution
      if (parsed.format === "sql") {
        const plan = planSqlScriptImport(parsed.sqlStatements, engine, continueOnError);
        if (plan.blockedReason) {
          throw new Error(plan.blockedReason);
        }
        const stmts = plan.bodyStatements;
        setProgress({ done: 0, total: Math.max(1, stmts.length) });
        let okCount = 0;
        let failCount = 0;
        let firstErr: string | null = null;

        // Run pre-transaction pragmas (e.g. SQLite PRAGMA foreign_keys = OFF) outside the transaction
        for (const preStmt of plan.preTxStatements) {
          await runTrackedQuery(preStmt);
        }
        pendingPostTxStatements = [...plan.postTxStatements];

        if (plan.useAppTransaction) {
          await api.dbTxBegin(runtimeId, namespace || null);
          txActive = true;
        }

        for (let i = 0; i < stmts.length; i++) {
          if (cancelRequestedRef.current) {
            throw new Error(
              `${t("db.importCancelled")}（已执行 ${okCount}/${stmts.length} 条）`
            );
          }
          try {
            await runTrackedQuery(stmts[i]!);
            okCount++;
          } catch (err) {
            failCount++;
            if (!firstErr) firstErr = `#${i + 1}: ${String(err)}`;
            if (!continueOnError) {
              const nonTxNote = !plan.useAppTransaction
                ? "（注意：当前引擎不支持多语句原子事务，此前已执行的语句可能已写入）"
                : isMysqlFamily && plan.containsDdl
                  ? "（注意：MySQL/MariaDB 的 DDL 语句会隐式提交，DDL 之前的更改可能无法回滚）"
                  : "";
              throw new Error(
                `脚本在第 ${i + 1}/${stmts.length} 条语句失败（此前成功 ${okCount} 条）：${String(err)}${nonTxNote}`
              );
            }
          }
          setProgress({ done: i + 1, total: Math.max(1, stmts.length) });
        }

        // Re-check cancellation AFTER the last statement completes and BEFORE committing (#8)
        if (shouldAbortImportBeforeCommit(cancelRequestedRef.current)) {
          const nonTxNote = !plan.useAppTransaction
            ? `（注意：当前引擎不支持事务，此前已执行 ${okCount} 条语句可能已生效）`
            : "";
          throw new Error(`${t("db.importCancelled")}（已执行 ${okCount}/${stmts.length} 条）${nonTxNote}`);
        }

        if (plan.useAppTransaction && txActive) {
          setCommittingTx(true);
          await api.dbTxCommit(runtimeId);
          txActive = false;
        }

        const postErrs = await runPostTxStatements();
        if (postErrs.length > 0) {
          pushToast(
            "warning",
            `导入已提交，但恢复会话设置失败：${postErrs.join("; ")}`
          );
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
      const targetTable = resolveImportTargetTableName(targetMode, existingTable, newTableName);

      // 2) MongoDB document import (JSON / CSV / XLSX -> collection)
      if (isMongo) {
        const dupTargets = findDuplicateImportTargetColumns(colSpecs);
        if (dupTargets.length > 0) {
          throw new Error(formatDuplicateTargetColumnsMessage(dupTargets));
        }
        const activeCols = colSpecs.filter((c) => c.included && c.targetName.trim());
        const total = activeSheet.rows.length;
        setProgress({ done: 0, total });
        for (let i = 0; i < total; i++) {
          if (cancelRequestedRef.current) {
            throw new Error(`${t("db.importCancelled")}（已写入 ${i}/${total} 条文档）`);
          }
          const row = activeSheet.rows[i]!;
          const doc: Record<string, unknown> = {};
          for (const col of activeCols) {
            const rawVal = row[col.sourceIndex];
            doc[col.targetName.trim()] =
              rawVal === undefined ||
              (emptyStringAsNull && typeof rawVal === "string" && rawVal.trim() === "")
                ? null
                : rawVal;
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

      // 3) SQL Engines (MySQL / MariaDB / PostgreSQL / SQLite) with Atomic Rollback & Honest Cleanup
      const preserveExactTargetNames = targetMode === "existing";
      const dupTargets = findDuplicateImportTargetColumns(colSpecs, {
        preserveExactTargetNames,
      });
      if (dupTargets.length > 0) {
        throw new Error(formatDuplicateTargetColumnsMessage(dupTargets));
      }
      const batchSqls = buildBatchInsertSqls(
        engine,
        namespace,
        targetTable,
        colSpecs,
        activeSheet.rows,
        100,
        { emptyStringAsNull, preserveExactTargetNames }
      );
      // Hard runtime guard: never execute DELETE on an existing table when there are 0 effective rows to write (#5)
      if (targetMode === "existing" && truncateBefore && batchSqls.length === 0) {
        throw new Error(
          "导入文件没有可写入的有效数据行（0 行），已阻止对已有表执行清空操作。"
        );
      }
      const totalSteps =
        (targetMode === "create" ? 1 : 0) +
        (targetMode === "existing" && truncateBefore ? 1 : 0) +
        batchSqls.length;
      let doneSteps = 0;
      setProgress({ done: 0, total: Math.max(1, totalSteps) });

      const qualified = qualifyTableName(engine, namespace, targetTable);

      if (targetMode === "create") {
        const ddl = buildCreateTableSql(engine, namespace, targetTable, colSpecs);
        await runTrackedQuery(ddl);
        createdTableQualified = qualified;
        doneSteps++;
        setProgress({ done: doneSteps, total: Math.max(1, totalSteps) });
      }

      // Wrap DELETE (if truncateBefore) + all INSERT batches inside a dedicated transaction when supported
      if (supportsTx) {
        await api.dbTxBegin(runtimeId, namespace || null);
        txActive = true;
      }

      if (targetMode === "existing" && truncateBefore) {
        await runTrackedQuery(`DELETE FROM ${qualified};`);
        doneSteps++;
        setProgress({ done: doneSteps, total: Math.max(1, totalSteps) });
      }

      let writtenRows = 0;
      for (let bIdx = 0; bIdx < batchSqls.length; bIdx++) {
        const sql = batchSqls[bIdx]!;
        if (cancelRequestedRef.current) {
          const nonTxNote = !supportsTx
            ? `（注意：当前引擎不支持事务，已写入 ${writtenRows} 行，无法自动回滚）`
            : "";
          throw new Error(`${t("db.importCancelled")}${nonTxNote}`);
        }
        await runTrackedQuery(sql);
        const batchStart = bIdx * 100;
        writtenRows = Math.min(activeSheet.rows.length, batchStart + 100);
        doneSteps++;
        setProgress({ done: doneSteps, total: Math.max(1, totalSteps) });
      }

      // Re-check cancellation AFTER the final batch resolves and BEFORE committing the transaction (#8)
      if (shouldAbortImportBeforeCommit(cancelRequestedRef.current)) {
        const nonTxNote = !supportsTx
          ? `（注意：当前引擎不支持事务，已写入 ${writtenRows} 行，无法自动回滚）`
          : "";
        throw new Error(`${t("db.importCancelled")}${nonTxNote}`);
      }

      if (supportsTx && txActive) {
        setCommittingTx(true);
        await api.dbTxCommit(runtimeId);
        txActive = false;
      }
      createdTableQualified = null;

      pushToast(
        "success",
        t("db.importSuccess", { rows: activeSheet.rows.length, table: targetTable })
      );
      await onImported(targetTable);
      onClose();
    } catch (err) {
      const hadTx = txActive;
      const hadCreatedTable = Boolean(createdTableQualified);
      const cleanup = await cleanupFailedSqlImport();
      const postErrs = await runPostTxStatements();
      const baseMsg = String(err);
      const statusNotes: string[] = [];
      if (hadTx) {
        if (cleanup.rolledBack) {
          statusNotes.push("事务已回滚");
        } else {
          statusNotes.push(`事务回滚失败：${cleanup.rollbackError || "未知错误"}`);
        }
      }
      if (hadCreatedTable) {
        if (cleanup.tableDropped) {
          statusNotes.push("新建表已清理删除");
        } else {
          statusNotes.push(`新建表清理失败（表可能仍存在）：${cleanup.dropError || "未知错误"}`);
        }
      }
      if (postErrs.length > 0) {
        statusNotes.push(`恢复会话设置失败：${postErrs.join("; ")}`);
      }
      const displayErr =
        statusNotes.length > 0 ? `${baseMsg}\n[${statusNotes.join("；")}]` : baseMsg;
      setImportError(displayErr);
      pushToast("error", displayErr);
      if (hadTx || hadCreatedTable) {
        try {
          await onImported();
        } catch {
          // ignore refresh errors so error banner stays visible
        }
      }
    } finally {
      startLockRef.current.release();
      setCommittingTx(false);
      setImportStarting(false);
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
      onBackdropClick={busyImporting || importError ? undefined : onClose}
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
            disabled={busyImporting}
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
            onClick={() => !busyImporting && fileInputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (busyImporting) return;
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
              disabled={busyImporting}
              onClick={(e) => {
                e.stopPropagation();
                fileInputRef.current?.click();
              }}
              className="shrink-0 rounded-sm border border-border bg-panel px-2.5 py-1 text-[11px] font-medium text-text-primary hover:bg-hover disabled:opacity-40"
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
                  disabled={busyImporting}
                  onChange={(e) => {
                    const nextHeader = e.target.checked;
                    setHasHeader(nextHeader);
                    setTruncateBefore(false);
                    if (rawFile && (parsed.format === "csv" || parsed.format === "xlsx")) {
                      void doParseFile(rawFile, nextHeader);
                    }
                  }}
                  className="accent-accent"
                />
                <span>{t("db.importFirstRowHeader")}</span>
              </label>

              {parsed.format === "xlsx" && parsed.sheets.length > 1 && (
                <div className="flex items-center gap-1.5">
                  <span className="text-text-muted">{t("db.importSheet")}:</span>
                  <select
                    value={sheetIdx}
                    disabled={busyImporting}
                    onChange={(e) => {
                      setSheetIdx(Number(e.target.value));
                      setTruncateBefore(false);
                    }}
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

          {/* Non-transactional engine warning (e.g. ClickHouse) */}
          {parsed && isSql && !supportsTx && !parseError && (
            <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-[11px] text-warning">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                当前引擎（{engine.toUpperCase()}）不支持多语句原子事务：导入将逐条直接执行，若中途失败已执行的语句不会自动回滚，请提前备份数据。
              </span>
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
                    disabled={busyImporting}
                    onClick={() => {
                      setTargetMode("existing");
                      setTruncateBefore(false);
                    }}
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
                    disabled={busyImporting}
                    onClick={() => {
                      setTargetMode("create");
                      setTruncateBefore(false);
                    }}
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
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="flex min-w-[200px] flex-1 items-center gap-2">
                        <Database className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                        <select
                          value={existingTable}
                          disabled={busyImporting}
                          onChange={(e) => {
                            setExistingTable(e.target.value);
                            setTruncateBefore(false);
                            setImportError(null);
                          }}
                          className="w-full rounded-sm border border-border bg-panel px-2.5 py-1.5 font-mono text-xs text-text-primary"
                        >
                          <option value="">{t("db.importSelectTable")}</option>
                          {tableObjects.map((o) => (
                            <option key={o.name} value={o.name}>
                              {formatDisplayTableIdentifier(o.name)}
                            </option>
                          ))}
                        </select>
                      </div>
                      {isSql && (
                        <label
                          className={`inline-flex items-center gap-1.5 text-[11px] ${
                            activeSheet.rows.length === 0
                              ? "cursor-not-allowed text-text-muted opacity-60"
                              : "cursor-pointer text-warning"
                          }`}
                          title={
                            activeSheet.rows.length === 0
                              ? "文件仅有表头（0 行有效数据），为防止误清空已有表已禁用此项"
                              : undefined
                          }
                        >
                          <input
                            type="checkbox"
                            checked={truncateBefore}
                            disabled={busyImporting || activeSheet.rows.length === 0}
                            onChange={(e) => setTruncateBefore(e.target.checked)}
                            className="accent-accent"
                          />
                          <span>{t("db.importTruncateBefore")}</span>
                        </label>
                      )}
                    </div>
                    {isSql && activeSheet.rows.length === 0 && (
                      <div className="flex items-start gap-1.5 rounded-sm border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                          当前文件仅有表头、无数据行（0 行）。已禁止“导入前清空目标表”以避免清空已有表；若需基于表头创建空表，请切换到“新建表”。
                        </span>
                      </div>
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

                <div className="flex flex-wrap items-center gap-3 border-t border-border/60 pt-2">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-text-secondary">
                    <input
                      type="checkbox"
                      checked={emptyStringAsNull}
                      disabled={importing}
                      onChange={(e) => setEmptyStringAsNull(e.target.checked)}
                      className="accent-accent"
                    />
                    <span>将空字符串和纯空格转为 NULL（默认保留原始空白文本）</span>
                  </label>
                </div>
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
                  <div className="flex items-center gap-2">
                    {loadingTargetSchema && (
                      <span className="inline-flex items-center gap-1 text-text-muted">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        {t("common.loading")}
                      </span>
                    )}
                    {!loadingTargetSchema && colSpecs.length > 0 && (
                      <button
                        type="button"
                        disabled={busyImporting}
                        onClick={() => setMappingResetNonce((n) => n + 1)}
                        className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-1.5 py-0.5 text-[10px] font-normal text-text-muted hover:bg-hover hover:text-text-primary disabled:opacity-40"
                      >
                        <RefreshCw className="h-2.5 w-2.5" />
                        <span>重置映射</span>
                      </button>
                    )}
                  </div>
                </div>

                {schemaLoadError && targetMode === "existing" && isSql && (
                  <div className="flex items-center justify-between gap-2 border-b border-error/40 bg-error/10 px-3 py-2 text-[11px] text-error">
                    <div className="flex min-w-0 items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span className="break-all">
                        加载目标表 “{existingTable}” 结构失败：{schemaLoadError}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={busyImporting || loadingTargetSchema}
                      onClick={() => setSchemaRetryNonce((n) => n + 1)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-error/40 bg-panel px-2 py-0.5 text-[11px] text-error hover:bg-hover"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>重试</span>
                    </button>
                  </div>
                )}

                {importValidation.duplicateTargets.length > 0 && (
                  <div className="flex items-start gap-2 border-b border-error/40 bg-error/10 px-3 py-2 text-[11px] text-error">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="break-all">
                      {formatDuplicateTargetColumnsMessage(importValidation.duplicateTargets)}
                    </span>
                  </div>
                )}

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
                                  className={`w-full rounded-sm border bg-panel px-1.5 py-0.5 font-mono text-[11px] text-text-primary ${
                                    duplicateColIndices.has(idx) ? "border-error text-error" : "border-border"
                                  }`}
                                >
                                  <option value="">-- {t("db.importSkipCol")} --</option>
                                  {targetColumns.map((tc) => (
                                    <option key={tc.name} value={tc.name}>
                                      {formatDisplayTableIdentifier(tc.name)} ({tc.dataType})
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <input
                                  type="text"
                                  value={col.targetName}
                                  disabled={busyImporting}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setColSpecs((prev) =>
                                      prev.map((c, i) => (i === idx ? { ...c, targetName: val } : c))
                                    );
                                  }}
                                  className={`w-full rounded-sm border bg-panel px-1.5 py-0.5 font-mono text-[11px] text-text-primary ${
                                    duplicateColIndices.has(idx) ? "border-error text-error" : "border-border"
                                  }`}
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
                                    customTypeSourceIndicesRef.current.add(col.sourceIndex);
                                    const nextUpper = val.trim().toUpperCase();
                                    const keepsBool =
                                      nextUpper.includes("BOOL") ||
                                      /^TINYINT\s*\(\s*1\s*\)$/i.test(nextUpper) ||
                                      (col.isBoolean && nextUpper.includes("INT"));
                                    setColSpecs((prev) =>
                                      prev.map((c, i) =>
                                        i === idx ? { ...c, sqlType: val, isBoolean: keepsBool } : c
                                      )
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
                            {(() => {
                              const pv = formatImportPreviewValue(
                                activeSheet.rows[0]?.[col.sourceIndex],
                                col,
                                emptyStringAsNull
                              );
                              return (
                                <span
                                  className={
                                    pv.kind === "null"
                                      ? "italic text-text-muted"
                                      : pv.kind === "empty" || pv.kind === "whitespace"
                                        ? "rounded-sm bg-hover px-1 text-warning"
                                        : ""
                                  }
                                >
                                  {pv.text}
                                </span>
                              );
                            })()}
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
                            {activeSheet.columns.map((_, cIdx) => {
                              const pv = formatImportPreviewValue(
                                r[cIdx],
                                colSpecs[cIdx],
                                emptyStringAsNull
                              );
                              return (
                                <td
                                  key={cIdx}
                                  className="max-w-[180px] truncate whitespace-nowrap border-r border-border/40 px-2 py-1 text-text-primary"
                                >
                                  <span
                                    className={
                                      pv.kind === "null"
                                        ? "italic text-text-muted"
                                        : pv.kind === "empty" || pv.kind === "whitespace"
                                          ? "rounded-sm bg-hover px-1 text-warning"
                                          : ""
                                    }
                                  >
                                    {pv.text}
                                  </span>
                                </td>
                              );
                            })}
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
                    {committingTx ? "正在提交事务（不可取消）..." : t("db.importingProgress")}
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
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-4 py-2.5">
          <div className="min-w-0 truncate text-[11px] text-text-muted">
            {parsed && parsed.format !== "sql" && activeSheet && !parseError && (
              <span>
                {targetMode === "existing"
                  ? `目标表：${existingTable.length > 0 ? formatDisplayTableIdentifier(existingTable) : "未选择"}`
                  : `新建表：${newTableName.trim() || "未命名"}`}
                {" · "}
                {targetMode === "existing" && truncateBefore
                  ? `清空后写入 ${activeSheet.rows.length} 行`
                  : `写入 ${activeSheet.rows.length} 行`}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (committingTx) return;
                if (importing) {
                  cancelRequestedRef.current = true;
                  if (activeImportQueryIdRef.current) {
                    void api.dbCancelQuery(runtimeId, activeImportQueryIdRef.current).catch(() => {});
                  }
                } else if (!importStarting) {
                  onClose();
                }
              }}
              disabled={(importStarting && !importing) || committingTx}
              className="rounded-sm border border-border bg-app px-3 py-1.5 text-xs text-text-secondary hover:bg-hover hover:text-text-primary disabled:opacity-40"
            >
              {committingTx ? "提交中..." : t("common.cancel")}
            </button>
            <button
              type="button"
              disabled={!canRunImport}
              onClick={() => void handleExecuteImport()}
              className="inline-flex items-center gap-1.5 rounded-sm bg-accent px-4 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-40"
            >
              {busyImporting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              <span>{t("db.importStart")}</span>
            </button>
          </div>
        </div>
      </div>
    </AnimatedModal>
  );
};
