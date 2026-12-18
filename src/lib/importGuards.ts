import type { ImportColumnSpec } from "./importUtils.ts";

export interface DuplicateImportTargetColumn {
  targetName: string;
  normalizedKey: string;
  sourceNames: string[];
  indices: number[];
}

export function makeImportSchemaKey(
  runtimeId: string,
  namespace: string,
  tableName: string
): string {
  // Never trim database-returned identifiers: "sample" and "sample " are distinct tables (#2).
  return `${runtimeId}\u0000${namespace}\u0000${tableName}`;
}

/**
 * Resolve the exact SQL/collection target table name:
 * - "existing": preserve database-returned identifier verbatim (including leading/trailing spaces).
 * - "create": trim user-typed new table name.
 */
export function resolveImportTargetTableName(
  targetMode: "existing" | "create",
  existingTable: string,
  newTableName: string
): string {
  return targetMode === "existing" ? existingTable : newTableName.trim();
}

/**
 * Format an identifier with visible quotes when leading/trailing whitespace could make two
 * table names (e.g. "sample" vs "sample ") look identical in UI selectors or confirmation labels.
 */
export function formatDisplayTableIdentifier(name: string): string {
  if (name.length === 0) return "";
  if (name !== name.trim() || /[\t\r\n]/.test(name)) {
    return JSON.stringify(name);
  }
  return name;
}

/**
 * Reconcile existing column specs when toggling `emptyStringAsNull`:
 * - Always preserves manual `targetName`, `included`, `primaryKey`, and `nullable`.
 * - In existing SQL table mode, target column types come from the DB schema so specs are untouched.
 * - In create-table mode, only refreshes inferred default `sqlType`/`isBoolean` for columns
 *   whose type the user has not manually customized (#9).
 */
export function reconcileImportColumnsOnEmptyNullChange(
  prevSpecs: ImportColumnSpec[],
  nextInferred: ImportColumnSpec[],
  targetMode: "existing" | "create",
  isSql: boolean,
  customTypeSourceIndices: ReadonlySet<number>
): ImportColumnSpec[] {
  if (prevSpecs.length === 0) return prevSpecs;
  if (targetMode === "existing" && isSql) {
    return prevSpecs;
  }
  const inferredBySource = new Map<number, ImportColumnSpec>();
  for (const spec of nextInferred) {
    inferredBySource.set(spec.sourceIndex, spec);
  }
  return prevSpecs.map((col) => {
    if (customTypeSourceIndices.has(col.sourceIndex)) {
      return col;
    }
    const fresh = inferredBySource.get(col.sourceIndex);
    if (!fresh) return col;
    return {
      ...col,
      sqlType: fresh.sqlType,
      isBoolean: fresh.isBoolean,
    };
  });
}

export function shouldAbortImportBeforeCommit(cancelRequested: boolean): boolean {
  return cancelRequested;
}

/**
 * Detect any target column mapped more than once across included columns
 * (case-insensitive to match SQL identifier resolution and avoid silent key overwrites in MongoDB).
 * When `preserveExactTargetNames` is true (importing into an existing SQL table),
 * leading/trailing spaces in database-returned column names are preserved verbatim so
 * distinct columns like `"id"` and `"id "` are neither collapsed nor misreported as duplicates (#6).
 */
export function findDuplicateImportTargetColumns(
  colSpecs: Pick<ImportColumnSpec, "included" | "sourceName" | "targetName">[],
  opts?: { preserveExactTargetNames?: boolean }
): DuplicateImportTargetColumn[] {
  const preserveExact = Boolean(opts?.preserveExactTargetNames);
  const groups = new Map<
    string,
    { targetName: string; sourceNames: string[]; indices: number[] }
  >();
  colSpecs.forEach((col, idx) => {
    if (!col.included) return;
    const resolved = preserveExact ? col.targetName : col.targetName.trim();
    if (resolved.length === 0) return;
    const key = resolved.toLowerCase();
    const existing = groups.get(key);
    if (existing) {
      existing.sourceNames.push(col.sourceName);
      existing.indices.push(idx);
    } else {
      groups.set(key, {
        targetName: resolved,
        sourceNames: [col.sourceName],
        indices: [idx],
      });
    }
  });

  const duplicates: DuplicateImportTargetColumn[] = [];
  for (const [normalizedKey, grp] of groups.entries()) {
    if (grp.indices.length > 1) {
      duplicates.push({
        targetName: grp.targetName,
        normalizedKey,
        sourceNames: grp.sourceNames,
        indices: grp.indices,
      });
    }
  }
  return duplicates;
}

export function formatDuplicateTargetColumnsMessage(
  duplicates: DuplicateImportTargetColumn[]
): string {
  if (duplicates.length === 0) return "";
  const details = duplicates
    .map((d) => `${formatDisplayTableIdentifier(d.targetName)} (${d.sourceNames.join(", ")})`)
    .join("；");
  return `存在重复的目标列映射，请调整后重试：${details}`;
}

export interface ImportExecutionValidationInput {
  hasParsed: boolean;
  parsing: boolean;
  importing: boolean;
  importStarting: boolean;
  hasParseError: boolean;
  parseVersionMismatch?: boolean;
  isSql: boolean;
  isSqlFormat: boolean;
  sqlStatementCount: number;
  hasSheet: boolean;
  sheetColumnCount: number;
  dataRowCount: number;
  targetMode: "existing" | "create";
  existingTable: string;
  newTableName: string;
  truncateBefore: boolean;
  loadingTargetSchema: boolean;
  schemaLoadError: string | null;
  loadedSchemaKey: string | null;
  expectedSchemaKey: string | null;
  colSpecs: Pick<ImportColumnSpec, "included" | "sourceName" | "targetName">[];
}

export interface ImportExecutionValidationResult {
  ok: boolean;
  blockingReason: string | null;
  duplicateTargets: DuplicateImportTargetColumn[];
  emptyExistingTruncateBlocked: boolean;
  schemaNotReady: boolean;
}

export function validateImportExecutionPlan(
  input: ImportExecutionValidationInput
): ImportExecutionValidationResult {
  const preserveExactTargetNames = input.isSql && input.targetMode === "existing";
  const duplicateTargets = findDuplicateImportTargetColumns(input.colSpecs, {
    preserveExactTargetNames,
  });
  const emptyExistingTruncateBlocked =
    !input.isSqlFormat &&
    input.isSql &&
    input.targetMode === "existing" &&
    input.truncateBefore &&
    input.dataRowCount === 0;
  const schemaNotReady =
    !input.isSqlFormat &&
    input.isSql &&
    input.targetMode === "existing" &&
    input.existingTable.length > 0 &&
    (input.loadingTargetSchema ||
      Boolean(input.schemaLoadError) ||
      !input.loadedSchemaKey ||
      !input.expectedSchemaKey ||
      input.loadedSchemaKey !== input.expectedSchemaKey);

  if (
    !input.hasParsed ||
    input.parsing ||
    input.importing ||
    input.importStarting ||
    input.hasParseError ||
    input.parseVersionMismatch
  ) {
    return {
      ok: false,
      blockingReason: input.parseVersionMismatch ? "文件正在重新解析，请等待解析完成后再导入。" : null,
      duplicateTargets,
      emptyExistingTruncateBlocked,
      schemaNotReady,
    };
  }

  if (input.isSqlFormat) {
    return {
      ok: input.isSql && input.sqlStatementCount > 0,
      blockingReason: !input.isSql
        ? "SQL 脚本仅支持导入到关系型 SQL 数据库。"
        : input.sqlStatementCount === 0
          ? "未解析到可执行的 SQL 语句。"
          : null,
      duplicateTargets: [],
      emptyExistingTruncateBlocked: false,
      schemaNotReady: false,
    };
  }

  if (!input.hasSheet || input.sheetColumnCount === 0) {
    return {
      ok: false,
      blockingReason: "未解析到有效的数据列。",
      duplicateTargets,
      emptyExistingTruncateBlocked,
      schemaNotReady,
    };
  }

  if (input.targetMode === "existing") {
    if (input.existingTable.length === 0) {
      return {
        ok: false,
        blockingReason: "请先选择目标表。",
        duplicateTargets,
        emptyExistingTruncateBlocked,
        schemaNotReady,
      };
    }
    if (schemaNotReady) {
      return {
        ok: false,
        blockingReason: input.schemaLoadError
          ? `目标表结构加载失败：${input.schemaLoadError}`
          : "正在加载目标表结构，请稍候...",
        duplicateTargets,
        emptyExistingTruncateBlocked,
        schemaNotReady: true,
      };
    }
  } else if (!input.newTableName.trim()) {
    return {
      ok: false,
      blockingReason: "请先输入新建表名称。",
      duplicateTargets,
      emptyExistingTruncateBlocked,
      schemaNotReady,
    };
  }

  const activeColCount = input.colSpecs.filter(
    (c) =>
      c.included &&
      (preserveExactTargetNames ? c.targetName.length > 0 : c.targetName.trim().length > 0)
  ).length;
  if (activeColCount === 0) {
    return {
      ok: false,
      blockingReason: "请至少保留并映射一列目标字段。",
      duplicateTargets,
      emptyExistingTruncateBlocked,
      schemaNotReady,
    };
  }

  if (duplicateTargets.length > 0) {
    return {
      ok: false,
      blockingReason: formatDuplicateTargetColumnsMessage(duplicateTargets),
      duplicateTargets,
      emptyExistingTruncateBlocked,
      schemaNotReady,
    };
  }

  if (emptyExistingTruncateBlocked) {
    return {
      ok: false,
      blockingReason:
        "当前导入文件仅有表头（0 行有效数据），已禁止对已有表执行“导入前清空目标表”，防止误清空表数据。",
      duplicateTargets,
      emptyExistingTruncateBlocked: true,
      schemaNotReady,
    };
  }

  return {
    ok: true,
    blockingReason: null,
    duplicateTargets: [],
    emptyExistingTruncateBlocked: false,
    schemaNotReady: false,
  };
}

export interface MonotonicVersionGate {
  next(): number;
  current(): number;
  isCurrent(version: number): boolean;
  invalidate(): number;
}

/**
 * Monotonic version counter used to discard stale async parse or schema-load responses
 * when the user switches files, toggles header mode, or switches target tables rapidly.
 */
export function createMonotonicVersionGate(): MonotonicVersionGate {
  let version = 0;
  return {
    next() {
      version += 1;
      return version;
    },
    current() {
      return version;
    },
    isCurrent(v: number) {
      return v === version;
    },
    invalidate() {
      version += 1;
      return version;
    },
  };
}

export interface SyncExecutionLock {
  isLocked(): boolean;
  tryAcquire(): boolean;
  release(): void;
}

/**
 * Synchronous non-reentrant lock acquired before the first `await` (e.g. `dbTxStatus`)
 * so rapid double-clicks on "Start Import" can never launch two concurrent imports.
 */
export function createSyncExecutionLock(): SyncExecutionLock {
  let locked = false;
  return {
    isLocked() {
      return locked;
    },
    tryAcquire() {
      if (locked) return false;
      locked = true;
      return true;
    },
    release() {
      locked = false;
    },
  };
}
