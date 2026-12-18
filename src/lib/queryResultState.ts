import type { DbQueryResult } from "../types";

export interface QueryResultEntryLike {
  sql: string;
  result?: DbQueryResult | null;
  error?: string | null;
}

export interface QueryTabExecutionState<TEntry extends QueryResultEntryLike = QueryResultEntryLike> {
  result: DbQueryResult | null;
  results: TEntry[];
  activeResultIdx: number;
  error: string | null;
  executedSql?: string | null;
  executedNamespace?: string | null;
  executedRuntimeId?: string | null;
}

export type QueryResultStaleReason = "runtime_changed" | "namespace_changed" | "sql_changed" | null;

/**
 * Reset previous single/multi results and error at the start of a new query execution (#7).
 */
export function applyQueryStart<T extends QueryTabExecutionState>(tab: T): T {
  return {
    ...tab,
    result: null,
    results: [],
    activeResultIdx: 0,
    error: null,
    executedSql: null,
    executedNamespace: null,
    executedRuntimeId: null,
  };
}

export function applyQuerySingleResult<T extends QueryTabExecutionState>(
  tab: T,
  nextRes: DbQueryResult | null,
  meta?: {
    executedSql?: string | null;
    executedNamespace?: string | null;
    executedRuntimeId?: string | null;
  }
): T {
  return {
    ...tab,
    result: nextRes,
    results: [],
    activeResultIdx: 0,
    error: null,
    executedSql: meta?.executedSql ?? null,
    executedNamespace: meta?.executedNamespace ?? null,
    executedRuntimeId: meta?.executedRuntimeId ?? null,
  };
}

export function applyQueryBatchResults<
  TEntry extends QueryResultEntryLike,
  T extends QueryTabExecutionState<TEntry>,
>(
  tab: T,
  entries: TEntry[],
  meta?: { executedNamespace?: string | null; executedRuntimeId?: string | null }
): T {
  return {
    ...tab,
    results: entries,
    activeResultIdx: 0,
    result: entries[0]?.result ?? null,
    error: entries[0]?.error ?? null,
    executedSql: entries[0]?.sql ?? null,
    executedNamespace: meta?.executedNamespace ?? null,
    executedRuntimeId: meta?.executedRuntimeId ?? null,
  };
}

/**
 * Record an execution failure atomically, clearing any stale single or multi-statement
 * results from prior executions so the UI always displays the current error and disables
 * exporting stale data (#7).
 */
export function applyQueryFailure<T extends QueryTabExecutionState>(
  tab: T,
  errorMsg: string | null
): T {
  if (errorMsg === null) {
    return { ...tab, error: null };
  }
  return {
    ...tab,
    result: null,
    results: [],
    activeResultIdx: 0,
    error: errorMsg,
    executedSql: null,
    executedNamespace: null,
    executedRuntimeId: null,
  };
}

export function resolveActiveQueryView<TEntry extends QueryResultEntryLike>(
  tab: QueryTabExecutionState<TEntry>,
  currentEditorSql?: string | null,
  currentNamespace?: string | null,
  currentRuntimeId?: string | null
): {
  activeResultEntry: TEntry | null;
  queryResult: DbQueryResult | null;
  queryError: string | null;
  executedSql: string | null;
  executedNamespace: string | null;
  executedRuntimeId: string | null;
  isStale: boolean;
  staleReason: QueryResultStaleReason;
} {
  const executedNamespace = tab.executedNamespace ?? null;
  const executedRuntimeId = tab.executedRuntimeId ?? null;
  const computeStale = (
    res: DbQueryResult | null,
    executedSql: string | null,
    checkSqlDiff: boolean
  ): { isStale: boolean; staleReason: QueryResultStaleReason } => {
    if (!res) return { isStale: false, staleReason: null };
    if (
      executedRuntimeId &&
      typeof currentRuntimeId === "string" &&
      currentRuntimeId &&
      currentRuntimeId !== executedRuntimeId
    ) {
      return { isStale: true, staleReason: "runtime_changed" };
    }
    if (
      executedNamespace !== null &&
      typeof currentNamespace === "string" &&
      currentNamespace !== executedNamespace
    ) {
      return { isStale: true, staleReason: "namespace_changed" };
    }
    if (
      checkSqlDiff &&
      executedSql &&
      typeof currentEditorSql === "string" &&
      currentEditorSql.trim() !== executedSql.trim()
    ) {
      return { isStale: true, staleReason: "sql_changed" };
    }
    return { isStale: false, staleReason: null };
  };

  if (tab.results.length > 0) {
    const entry = tab.results[tab.activeResultIdx] ?? tab.results[0] ?? null;
    const err = entry?.error ?? null;
    const executedSql = entry?.sql ?? tab.executedSql ?? null;
    const res = err ? null : (entry?.result ?? null);
    const { isStale, staleReason } = computeStale(res, executedSql, false);
    return {
      activeResultEntry: entry,
      queryResult: res,
      queryError: err,
      executedSql,
      executedNamespace,
      executedRuntimeId,
      isStale,
      staleReason,
    };
  }
  const res = tab.error ? null : tab.result;
  const executedSql = tab.executedSql ?? null;
  const { isStale, staleReason } = computeStale(res, executedSql, true);
  return {
    activeResultEntry: null,
    queryResult: res,
    queryError: tab.error,
    executedSql,
    executedNamespace,
    executedRuntimeId,
    isStale,
    staleReason,
  };
}

function extractLeadingSqlWords(sql: string, maxWords = 8): {
  words: string[];
  hasEquals: boolean;
} {
  const words: string[] = [];
  let hasEquals = false;
  let i = 0;
  const n = sql.length;

  while (i < n && words.length < maxWords) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // Line comment --
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }
    // MySQL # line comment
    if (ch === "#") {
      const nl = sql.indexOf("\n", i + 1);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }
    // Block comment /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    // Skip quoted string/identifier literals so words inside strings never confuse classification
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < n) {
        if (sql[i] === "\\" && quote !== '"') {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          i++;
          if (sql[i] === quote) {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === ";") {
      break;
    }
    if (ch === "=") {
      hasEquals = true;
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_]/.test(sql[i]!)) i++;
      words.push(sql.slice(start, i).toUpperCase());
      continue;
    }
    i++;
  }

  return { words, hasEquals };
}

function isProvablyReadOnlySqlStatement(sql: string): boolean {
  const { words, hasEquals } = extractLeadingSqlWords(sql, 12);
  if (words.length === 0) return true;
  const first = words[0]!;
  if (first === "SELECT") {
    // SELECT ... INTO creates/writes a table or file; treat conservatively as mutating
    return !words.includes("INTO");
  }
  if (first === "EXPLAIN") {
    // EXPLAIN ANALYZE executes the underlying statement (which may be UPDATE/DELETE/INSERT)
    return !words.includes("ANALYZE");
  }
  if (first === "SHOW" || first === "DESCRIBE" || first === "DESC" || first === "VALUES" || first === "TABLE") {
    return true;
  }
  if (first === "PRAGMA") {
    return !hasEquals;
  }
  if (first === "BEGIN" || first === "SAVEPOINT") {
    return true;
  }
  if (first === "START" && words[1] === "TRANSACTION") {
    return true;
  }
  // Conservatively treat WITH (CTEs can wrap UPDATE/DELETE/INSERT/MERGE), DML, DDL, ROLLBACK,
  // COMMIT, CALL, DO, EXEC, and any unrecognized statement as potentially mutating (#1).
  return false;
}

/**
 * Detect whether statements executed in the SQL console may have rolled back a transaction
 * or mutated rows/keys in the database so any open Data Grid preview MUST be locked and
 * invalidated instead of allowing edits against stale row PKs (#2 / Round 10 #1).
 */
export function classifyConsoleSqlPreviewImpact(
  statements: string[],
  txTransitionedFromActiveToInactive = false
): { invalidatesPreview: boolean; reason: string | null } {
  for (const raw of statements) {
    const { words } = extractLeadingSqlWords(raw, 4);
    if (words.length === 0) continue;
    const firstWord = words[0]!;
    if (firstWord === "ROLLBACK") {
      return {
        invalidatesPreview: true,
        reason: "控制台执行了事务回滚（ROLLBACK），当前表格预览中的行主键可能已失效，请刷新表数据后再编辑。",
      };
    }
    if (!isProvablyReadOnlySqlStatement(raw)) {
      return {
        invalidatesPreview: true,
        reason: `控制台执行了可能修改数据的语句（${firstWord}），当前表格预览已失效，请刷新表数据后再编辑或保存。`,
      };
    }
  }
  if (txTransitionedFromActiveToInactive) {
    return {
      invalidatesPreview: true,
      reason: "当前手动事务已结束，表格预览中的行快照可能已失效，请刷新表数据后再编辑。",
    };
  }
  return { invalidatesPreview: false, reason: null };
}

/**
 * Resolve execution & target namespaces when exporting or saving a query result as a view/table (#4).
 * Always defaults to the namespace where the query actually executed (never silently adopting
 * a newly switched schema) and blocks stale results from a disconnected/reconnected instance.
 */
export function resolveQueryResultActionContext(input: {
  executedNamespace: string | null | undefined;
  currentNamespace: string;
  executedRuntimeId: string | null | undefined;
  currentRuntimeId: string;
}): {
  ok: boolean;
  error: string | null;
  sourceNamespace: string;
  targetNamespace: string;
  namespaceChanged: boolean;
} {
  if (
    input.executedRuntimeId &&
    input.currentRuntimeId &&
    input.executedRuntimeId !== input.currentRuntimeId
  ) {
    return {
      ok: false,
      error: "当前连接已重新建立或切换目标，旧查询结果已失效，请重新执行查询后再操作。",
      sourceNamespace: input.executedNamespace ?? input.currentNamespace,
      targetNamespace: input.executedNamespace ?? input.currentNamespace,
      namespaceChanged: false,
    };
  }
  const sourceNs = input.executedNamespace ?? input.currentNamespace;
  const namespaceChanged =
    input.executedNamespace !== null &&
    input.executedNamespace !== undefined &&
    input.executedNamespace !== input.currentNamespace;
  return {
    ok: true,
    error: null,
    sourceNamespace: sourceNs,
    targetNamespace: sourceNs,
    namespaceChanged,
  };
}

/**
 * Best-effort single-table hint from a simple SELECT query (ONLY used to pre-fill
 * an editable confirmation dialog, NEVER executed without user confirmation).
 */
export function inferSingleSourceTableFromSql(sql: string | null | undefined): string | null {
  if (!sql) return null;
  // Strip block and line comments for lightweight inspection
  const cleaned = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim();
  if (!/^SELECT\b/i.test(cleaned)) return null;
  if (/\b(JOIN|UNION|INTERSECT|EXCEPT)\b/i.test(cleaned)) return null;
  const fromMatch = /\bFROM\s+((?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][\w$]*))?)([\s\S]*)$/i.exec(
    cleaned
  );
  if (!fromMatch) return null;
  const rest = (fromMatch[2] ?? "").trimStart();
  // Reject comma joins (`FROM a, b`) or subqueries
  if (rest.startsWith(",")) return null;
  const rawIdent = fromMatch[1]!.trim();
  if (rawIdent.startsWith("(")) return null;
  // Take the last segment after `.` (table name without schema)
  const parts = rawIdent.split(".");
  const rawTable = parts[parts.length - 1]!.trim();
  if (
    (rawTable.startsWith("`") && rawTable.endsWith("`")) ||
    (rawTable.startsWith('"') && rawTable.endsWith('"')) ||
    (rawTable.startsWith("[") && rawTable.endsWith("]"))
  ) {
    return rawTable.slice(1, -1);
  }
  return rawTable || null;
}

export type SqlExportTargetDecision =
  | { autoExport: true; targetTable: string }
  | { autoExport: false; suggestedTable: string };

/**
 * Decide whether SQL INSERT export may automatically use the previewed table name
 * or must ask the user to explicitly confirm target table & columns (#6).
 */
export function resolveSqlExportTarget(input: {
  sourceKind: "preview" | "query";
  loadedSourceAligned: boolean;
  loadedTableName: string | null | undefined;
  executedSql?: string | null;
}): SqlExportTargetDecision {
  if (
    input.sourceKind === "preview" &&
    input.loadedSourceAligned &&
    typeof input.loadedTableName === "string" &&
    input.loadedTableName.length > 0
  ) {
    return { autoExport: true, targetTable: input.loadedTableName };
  }
  return {
    autoExport: false,
    suggestedTable:
      input.sourceKind === "query"
        ? (inferSingleSourceTableFromSql(input.executedSql) ?? "")
        : "",
  };
}

export function filterExportColumnsAndRows(
  columns: string[],
  rows: unknown[][],
  selectedColIndices: number[]
): { columns: string[]; rows: unknown[][] } {
  const validIndices = selectedColIndices.filter((i) => i >= 0 && i < columns.length);
  return {
    columns: validIndices.map((i) => columns[i]!),
    rows: rows.map((r) => validIndices.map((i) => r[i])),
  };
}

/**
 * Backfill empty preview `columns` from table schema metadata when MySQL / PostgreSQL
 * return 0 rows (sqlx only infers column names from the first row) so empty tables still
 * render headers and allow "+ Add Row" insertions (#13).
 */
export function hydrateEmptyPreviewColumns(
  res: DbQueryResult,
  columnsSchema: { name: string }[]
): DbQueryResult {
  if (res.columns.length > 0 || columnsSchema.length === 0) {
    return res;
  }
  return {
    ...res,
    columns: columnsSchema.map((c) => c.name),
  };
}
