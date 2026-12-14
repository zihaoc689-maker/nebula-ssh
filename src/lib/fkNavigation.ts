import type { DbColumnInfo, DbForeignKeyInfo, DbKeyMatchPair } from "../types";

export interface DbForeignKeyGroup {
  name: string;
  refSchema: string | null;
  refTable: string;
  /** Ordered column pairs within this FK constraint */
  columns: { column: string; refColumn: string }[];
  onDelete?: string | null;
  onUpdate?: string | null;
}

/**
 * Group flat `DbForeignKeyInfo[]` by constraint name while preserving ordinal order.
 * Supports composite foreign keys AND multiple FKs referencing different tables from the same column.
 */
export function groupForeignKeysByColumn(
  fks: DbForeignKeyInfo[]
): Map<string, DbForeignKeyGroup[]> {
  const byConstraint = new Map<string, { entries: DbForeignKeyInfo[] }>();
  for (const fk of fks) {
    const key = `${fk.name}\0${fk.refSchema ?? ""}\0${fk.refTable}`;
    const bucket = byConstraint.get(key) ?? { entries: [] };
    bucket.entries.push(fk);
    byConstraint.set(key, bucket);
  }

  const byCol = new Map<string, DbForeignKeyGroup[]>();
  for (const { entries } of byConstraint.values()) {
    entries.sort((a, b) => (a.ordinalPosition ?? 1) - (b.ordinalPosition ?? 1));
    const first = entries[0]!;
    const group: DbForeignKeyGroup = {
      name: first.name,
      refSchema: first.refSchema ?? null,
      refTable: first.refTable,
      columns: entries.map((e) => ({ column: e.column, refColumn: e.refColumn })),
      onDelete: first.onDelete,
      onUpdate: first.onUpdate,
    };
    for (const pair of group.columns) {
      const k = pair.column.toLowerCase();
      const list = byCol.get(k) ?? [];
      list.push(group);
      byCol.set(k, list);
    }
  }
  return byCol;
}

/**
 * Extract all `(refColumn, value)` pairs for a (possibly composite) FK from a source row.
 * Returns null if any key column value is null/undefined (SQL MATCH SIMPLE).
 */
export function buildForeignKeyMatchPairs(
  group: DbForeignKeyGroup,
  rowColumns: string[],
  rowValues: unknown[]
): DbKeyMatchPair[] | null {
  const pairs: DbKeyMatchPair[] = [];
  for (const { column, refColumn } of group.columns) {
    const idx = rowColumns.findIndex((c) => c.toLowerCase() === column.toLowerCase());
    if (idx < 0) return null;
    const val = rowValues[idx];
    if (val === null || val === undefined) return null;
    pairs.push({ column: refColumn, value: val });
  }
  return pairs.length > 0 ? pairs : null;
}

const STRICT_INT_RE = /^[+-]?\d+$/;
const STRICT_DEC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/** Normalize a strict decimal string without IEEE-754 precision loss. */
export function canonicalDecimal(input: string): string | null {
  if (!input || input.trim() !== input || !STRICT_DEC_RE.test(input)) return null;
  const neg = input.startsWith("-");
  const body = input.replace(/^[+-]/, "");
  const [intRaw = "", fracRaw = ""] = body.split(".");
  const normInt = intRaw.replace(/^0+/, "") || "0";
  const normFrac = fracRaw.replace(/0+$/, "");
  const isZero = normInt === "0" && normFrac === "";
  const sign = neg && !isZero ? "-" : "";
  return normFrac ? `${sign}${normInt}.${normFrac}` : `${sign}${normInt}`;
}

function isNumericSqlType(dataType?: string): boolean {
  if (!dataType) return false;
  const dt = dataType.toLowerCase();
  return (
    dt.includes("int") ||
    dt.includes("decimal") ||
    dt.includes("numeric") ||
    dt.includes("float") ||
    dt.includes("double") ||
    dt === "real"
  );
}

/**
 * Precision-safe cell value comparison:
 * - Never calls `Number()` on arbitrary strings (avoids `"" == 0`, `"00123" == "123"`, `"0x10" == 16`, and >2^53 rounding).
 * - Uses BigInt for safe/unsafe integers and canonical decimal strings for exact numeric equality.
 */
export function cellMatchesValue(
  cell: unknown,
  target: unknown,
  columnMeta?: Pick<DbColumnInfo, "dataType">
): boolean {
  if (cell === target) return true;
  if (cell === null || cell === undefined || target === null || target === undefined) return false;

  const dt = columnMeta?.dataType?.toLowerCase() ?? "";

  if (typeof cell === "boolean" || typeof target === "boolean") {
    if (typeof cell === "boolean" && typeof target === "boolean") return cell === target;
    if (dt.includes("bool") || dt === "tinyint(1)") {
      const toBool = (v: unknown): boolean | null => {
        if (typeof v === "boolean") return v;
        if (v === 1 || v === "1" || v === "true") return true;
        if (v === 0 || v === "0" || v === "false") return false;
        return null;
      };
      const b1 = toBool(cell);
      const b2 = toBool(target);
      return b1 !== null && b1 === b2;
    }
    return false;
  }

  if (typeof cell === "string" && typeof target === "string") {
    if (cell === target) return true;
    if (dt === "uuid") return cell.toLowerCase() === target.toLowerCase();
    if (isNumericSqlType(dt)) {
      if (STRICT_INT_RE.test(cell) && STRICT_INT_RE.test(target)) {
        try {
          return BigInt(cell) === BigInt(target);
        } catch {
          return false;
        }
      }
      const d1 = canonicalDecimal(cell);
      const d2 = canonicalDecimal(target);
      return d1 !== null && d1 === d2;
    }
    return false;
  }

  if (typeof cell === "number" && typeof target === "number") {
    return Number.isFinite(cell) && Number.isFinite(target) && cell === target;
  }

  if (
    (typeof cell === "number" && typeof target === "string") ||
    (typeof cell === "string" && typeof target === "number")
  ) {
    const num = typeof cell === "number" ? cell : (target as number);
    const str = typeof cell === "string" ? cell : (target as string);
    if (!Number.isFinite(num)) return false;
    if (!isNumericSqlType(dt) && /^0\d+/.test(str.replace(/^[+-]/, ""))) return false;
    if (Number.isInteger(num) && STRICT_INT_RE.test(str)) {
      try {
        return BigInt(num) === BigInt(str);
      } catch {
        return false;
      }
    }
    const d1 = canonicalDecimal(String(num));
    const d2 = canonicalDecimal(str);
    return d1 !== null && d1 === d2;
  }

  return false;
}
