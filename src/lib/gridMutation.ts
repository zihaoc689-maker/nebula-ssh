import type { DbColumnInfo, DbEngine } from "../types";
import { formatSqlLiteral, quoteSqlIdentifier } from "./exportUtils.ts";

const EXACT_INT_OR_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const FLOAT_SCI_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)[eE][+-]?\d+$/;

/** Sentinel string representing explicit SQL NULL inside Grid edit/insert drafts (#8). */
export const GRID_NULL_SENTINEL = "\u0000__NEBULA_GRID_NULL__";
/** Prefix representing an explicit literal string (e.g. literal "NULL", "", "  ") that must NEVER be coerced to SQL NULL (#8). */
export const GRID_LITERAL_PREFIX = "\u0000__NEBULA_GRID_LIT__:";

export function isGridNullSentinel(value: string | undefined): boolean {
  return value === GRID_NULL_SENTINEL;
}

export function isGridLiteralEncoded(value: string | undefined): boolean {
  return typeof value === "string" && value.startsWith(GRID_LITERAL_PREFIX);
}

export function encodeGridLiteral(text: string): string {
  return `${GRID_LITERAL_PREFIX}${text}`;
}

export function decodeGridDraftValue(value: string): { isNull: boolean; text: string } {
  if (value === GRID_NULL_SENTINEL) {
    return { isNull: true, text: "" };
  }
  if (value.startsWith(GRID_LITERAL_PREFIX)) {
    return { isNull: false, text: value.slice(GRID_LITERAL_PREFIX.length) };
  }
  return { isNull: false, text: value };
}

export function isNumericSqlType(dataType?: string | null): boolean {
  if (!dataType) return false;
  const t = dataType.toUpperCase();
  if (
    t.includes("CHAR") ||
    t.includes("TEXT") ||
    t.includes("CLOB") ||
    t.includes("BLOB") ||
    t.includes("BIN") ||
    t.includes("JSON") ||
    t.includes("UUID") ||
    t.includes("DATE") ||
    t.includes("TIME") ||
    t.includes("BOOL") ||
    t.includes("ENUM") ||
    t.includes("SET") ||
    t.includes("INET") ||
    t.includes("POINT")
  ) {
    return false;
  }
  return (
    t.includes("INT") ||
    t.includes("SERIAL") ||
    t.includes("DECIMAL") ||
    t.includes("NUMERIC") ||
    t.includes("DEC") ||
    t.includes("FIXED") ||
    t.includes("FLOAT") ||
    t.includes("DOUBLE") ||
    t.includes("REAL") ||
    t.includes("NUMBER") ||
    t.includes("MONEY")
  );
}

/**
 * Format a grid cell's user input into an exact SQL literal without losing precision on
 * 64-bit integers (> Number.MAX_SAFE_INTEGER) or high-precision DECIMAL strings.
 */
export function formatGridCellSqlLiteral(
  rawValue: string,
  origValue: unknown,
  colDataType?: string | null,
  engine?: DbEngine
): string {
  if (rawValue === GRID_NULL_SENTINEL) {
    return "NULL";
  }
  const isExplicitLiteral = rawValue.startsWith(GRID_LITERAL_PREFIX);
  const text = isExplicitLiteral ? rawValue.slice(GRID_LITERAL_PREFIX.length) : rawValue;
  const trimmed = text.trim();
  if (!isExplicitLiteral && trimmed.toUpperCase() === "NULL") {
    return "NULL";
  }

  const expectNumeric = typeof origValue === "number" || isNumericSqlType(colDataType);
  if (expectNumeric && trimmed !== "") {
    if (EXACT_INT_OR_DECIMAL_RE.test(trimmed)) {
      // Preserve validated exact digits verbatim — NEVER coerce through IEEE-754 Number()
      return trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
    }
    if (FLOAT_SCI_RE.test(trimmed) && Number.isFinite(Number(trimmed))) {
      return trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
    }
  }

  return formatSqlLiteral(text, engine);
}

function formatWhereKeyLiteral(
  value: unknown,
  colDataType?: string | null,
  engine?: DbEngine
): string {
  if (typeof value === "string" && isNumericSqlType(colDataType)) {
    const trimmed = value.trim();
    if (EXACT_INT_OR_DECIMAL_RE.test(trimmed)) {
      return trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
    }
  }
  return formatSqlLiteral(value, engine);
}

/**
 * Build a reliable WHERE clause for a single row from candidate key sets (PK first, then unique indexes).
 * Returns null if no candidate key set has all non-NULL values on this row.
 */
function columnMetaLookupKey(engine: DbEngine, colName: string): string {
  return engine === "postgres" ? colName : colName.toLowerCase();
}

export function buildGridRowWhereClause(
  engine: DbEngine,
  origRow: unknown[],
  columns: string[],
  candidateKeySets: string[][],
  colTypeByName?: Map<string, string>
): string | null {
  for (const keySet of candidateKeySets) {
    if (keySet.length === 0) continue;
    const parts: string[] = [];
    let allPresentAndNonNull = true;
    for (const colName of keySet) {
      const idx = columns.indexOf(colName);
      if (idx < 0) {
        allPresentAndNonNull = false;
        break;
      }
      const v = origRow[idx];
      if (v === null || v === undefined) {
        allPresentAndNonNull = false;
        break;
      }
      const colIdent = quoteSqlIdentifier(engine, colName);
      const colType = colTypeByName?.get(columnMetaLookupKey(engine, colName)) ?? null;
      parts.push(`${colIdent} = ${formatWhereKeyLiteral(v, colType, engine)}`);
    }
    if (allPresentAndNonNull && parts.length > 0) {
      return parts.join(" AND ");
    }
  }
  return null;
}

export function canLocateGridRow(
  origRow: unknown[] | undefined,
  columns: string[],
  candidateKeySets: string[][]
): boolean {
  if (!origRow) return false;
  for (const keySet of candidateKeySets) {
    if (keySet.length === 0) continue;
    let ok = true;
    for (const colName of keySet) {
      const idx = columns.indexOf(colName);
      if (idx < 0 || origRow[idx] === null || origRow[idx] === undefined) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export interface GridBlockedRow {
  rowIdx: number;
  kind: "update" | "delete" | "insert";
  reason: string;
}

export interface GridSavePlan {
  statements: string[];
  blockedRows: GridBlockedRow[];
}

export function buildGridSavePlan(params: {
  engine: DbEngine;
  namespace?: string | null;
  tableName: string;
  columns: string[];
  rows: unknown[][];
  columnsSchema: DbColumnInfo[];
  candidateKeySets: string[][];
  editedCells: Record<string, string>;
  insertedRows: Record<string, string>[];
  deletedRowIdxs: number[];
}): GridSavePlan {
  const {
    engine,
    namespace,
    tableName,
    columns,
    rows,
    columnsSchema,
    candidateKeySets,
    editedCells,
    insertedRows,
    deletedRowIdxs,
  } = params;

  const qTable =
    namespace && engine !== "sqlite"
      ? `${quoteSqlIdentifier(engine, namespace)}.${quoteSqlIdentifier(engine, tableName)}`
      : quoteSqlIdentifier(engine, tableName);

  const colTypeByName = new Map<string, string>();
  for (const c of columnsSchema) {
    colTypeByName.set(columnMetaLookupKey(engine, c.name), c.dataType);
  }

  const statements: string[] = [];
  const blockedRows: GridBlockedRow[] = [];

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
    const origRow = rows[rIdx];
    if (!origRow) {
      blockedRows.push({
        rowIdx: rIdx,
        kind: "update",
        reason: `Row #${rIdx + 1} is no longer present in the loaded page`,
      });
      continue;
    }
    const where = buildGridRowWhereClause(engine, origRow, columns, candidateKeySets, colTypeByName);
    if (!where) {
      blockedRows.push({
        rowIdx: rIdx,
        kind: "update",
        reason: `Row #${rIdx + 1} has NULL in its identifying unique key and cannot be safely updated`,
      });
      continue;
    }
    const setClauses = changes
      .map(({ colIdx, value }) => {
        const colName = columns[colIdx];
        if (!colName) return null;
        const colType = colTypeByName.get(columnMetaLookupKey(engine, colName)) ?? null;
        const literal = formatGridCellSqlLiteral(value, origRow[colIdx], colType, engine);
        return `${quoteSqlIdentifier(engine, colName)} = ${literal}`;
      })
      .filter((s): s is string => Boolean(s));

    if (setClauses.length > 0) {
      statements.push(`UPDATE ${qTable} SET ${setClauses.join(", ")} WHERE ${where};`);
    }
  }

  // 2) INSERT statements
  // Omitted keys (or undefined values) mean "unset -> let DB apply DEFAULT".
  // Present keys (including "", "  ", GRID_NULL_SENTINEL, and literal "NULL") are emitted explicitly (#8).
  // All-default rows (entries.length === 0) emit dialect-appropriate default-row SQL or report as blocked (#12).
  insertedRows.forEach((draft, insIdx) => {
    const entries = Object.entries(draft).filter(
      (pair): pair is [string, string] => pair[1] !== undefined
    );
    if (entries.length === 0) {
      if (engine === "sqlite" || engine === "postgres") {
        statements.push(`INSERT INTO ${qTable} DEFAULT VALUES;`);
      } else if (engine === "mysql" || engine === "mariadb") {
        statements.push(`INSERT INTO ${qTable} () VALUES ();`);
      } else {
        blockedRows.push({
          rowIdx: insIdx,
          kind: "insert",
          reason: `New row #${insIdx + 1} has no values specified and engine "${engine}" does not support all-default INSERT syntax`,
        });
      }
      return;
    }
    const cols = entries.map(([c]) => quoteSqlIdentifier(engine, c)).join(", ");
    const vals = entries
      .map(([c, v]) => {
        const colType = colTypeByName.get(columnMetaLookupKey(engine, c)) ?? null;
        return formatGridCellSqlLiteral(v, undefined, colType, engine);
      })
      .join(", ");
    statements.push(`INSERT INTO ${qTable} (${cols}) VALUES (${vals});`);
  });

  // 3) DELETE statements
  for (const rIdx of deletedRowIdxs) {
    const origRow = rows[rIdx];
    if (!origRow) {
      blockedRows.push({
        rowIdx: rIdx,
        kind: "delete",
        reason: `Row #${rIdx + 1} is no longer present in the loaded page`,
      });
      continue;
    }
    const where = buildGridRowWhereClause(engine, origRow, columns, candidateKeySets, colTypeByName);
    if (!where) {
      blockedRows.push({
        rowIdx: rIdx,
        kind: "delete",
        reason: `Row #${rIdx + 1} has NULL in its identifying unique key and cannot be safely deleted`,
      });
      continue;
    }
    statements.push(`DELETE FROM ${qTable} WHERE ${where};`);
  }

  return { statements, blockedRows };
}
