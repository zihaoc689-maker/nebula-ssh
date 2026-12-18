import { deduplicateColumnNames, escapeCsvCell } from "./exportUtils.ts";
import { encodeGridLiteral, GRID_NULL_SENTINEL } from "./gridMutation.ts";

export interface GridClipboardCell {
  isNull: boolean;
  text: string;
}

export interface GridInternalClipboardPayload {
  tsv: string;
  html: string;
  token: string;
  typedMatrix: GridClipboardCell[][];
}

function escapeHtmlCell(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function extractNebulaGridTokenFromHtml(html: string | null | undefined): string | null {
  if (!html) return null;
  const m = /data-nebula-grid-token="([^"]+)"/.exec(html);
  return m?.[1] ?? null;
}

export interface VisibleColumnEntry {
  name: string;
  origColIdx: number;
}

export interface GridSelectionBounds {
  minR: number;
  maxR: number;
  minC: number;
  maxC: number;
}

export function computeVisibleColumnEntries(
  columns: string[],
  hiddenCols: string[],
  frozenCols: string[]
): VisibleColumnEntry[] {
  const hiddenSet = new Set(hiddenCols);
  const allVisible = columns
    .map((name, origColIdx) => ({ name, origColIdx }))
    .filter((c) => !hiddenSet.has(c.name));
  const frozenEntries = frozenCols
    .map((name) => allVisible.find((c) => c.name === name))
    .filter((c): c is VisibleColumnEntry => Boolean(c));
  const frozenSet = new Set(frozenEntries.map((c) => c.name));
  const unfrozenEntries = allVisible.filter((c) => !frozenSet.has(c.name));
  return [...frozenEntries, ...unfrozenEntries];
}

export function computeDisplayedGridRows(
  columns: string[],
  rows: unknown[][],
  gridFilter: string,
  sortCol: number | null,
  sortDir: "asc" | "desc"
): { displayedRows: unknown[][]; origIdxs: number[] } {
  const formatFilterCell = (val: unknown): string => {
    if (val === null || val === undefined) return "NULL";
    if (typeof val === "object") return JSON.stringify(val);
    return String(val);
  };

  const filterLower = gridFilter.trim().toLowerCase();
  const indexed = rows
    .map((row, origIdx) => ({ row, origIdx }))
    .filter(({ row }) => {
      if (!filterLower) return true;
      return row.some((cell) => formatFilterCell(cell).toLowerCase().includes(filterLower));
    });

  if (sortCol !== null && sortCol >= 0 && sortCol < columns.length) {
    const col = sortCol;
    const mult = sortDir === "asc" ? 1 : -1;
    indexed.sort((a, b) => {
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

  return {
    displayedRows: indexed.map((x) => x.row),
    origIdxs: indexed.map((x) => x.origIdx),
  };
}

export interface GridPastePlanResult {
  drafts: Record<string, string>[];
  overflowCols: number;
  unmatchedHeaders: string[];
  duplicateHeaders: string[];
  error: string | null;
}

export function encodeTypedGridCellForDraft(cell: GridClipboardCell): string {
  if (cell.isNull) return GRID_NULL_SENTINEL;
  if (cell.text.trim().toUpperCase() === "NULL") {
    return encodeGridLiteral(cell.text);
  }
  return cell.text;
}

function encodeExternalPasteCellForDraft(rawText: string, emptyExternalAsNull = false): string {
  if (emptyExternalAsNull && rawText === "") {
    return GRID_NULL_SENTINEL;
  }
  if (rawText.trim().toUpperCase() === "NULL") {
    return encodeGridLiteral(rawText);
  }
  return rawText;
}

/**
 * Resolve lossless typed matrix ONLY when clipboard HTML carries the matching in-app
 * origin token AND plain text matches the latest in-app Grid copy.
 * Copying identical plain text from an external app has no matching token and therefore
 * NEVER inherits a stale in-app NULL cache (#15).
 */
export function resolveInternalPasteMatrix(
  clipboardText: string,
  internalPayload: GridInternalClipboardPayload | null,
  clipboardHtml?: string | null
): GridClipboardCell[][] | undefined {
  if (!internalPayload) return undefined;
  const token = extractNebulaGridTokenFromHtml(clipboardHtml);
  if (!token || token !== internalPayload.token) {
    return undefined;
  }
  const normalizeEol = (s: string) => s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalizeEol(clipboardText) === normalizeEol(internalPayload.tsv)) {
    return internalPayload.typedMatrix;
  }
  return undefined;
}

/**
 * Map pasted clipboard matrix onto table columns.
 * - Defaults to positional mapping (`treatFirstRowAsHeader = false`) so ordinary data rows whose
 *   values happen to look like column names are NEVER silently swallowed as headers (#7).
 * - Unpasted columns are omitted from each draft object so DB DEFAULT values apply cleanly, while
 *   explicit NULL, "", "  ", and literal "NULL" are preserved losslessly (#8).
 */
export function buildGridPasteDrafts(input: {
  matrix: string[][];
  typedMatrix?: GridClipboardCell[][];
  allColumns: string[];
  visibleColEntries: VisibleColumnEntry[];
  selectedOrigColIdx: number | null;
  treatFirstRowAsHeader?: boolean;
  /** Explicit rule for empty cells from external paste: false -> '' (default), true -> SQL NULL (#15). */
  emptyExternalAsNull?: boolean;
}): GridPastePlanResult {
  const {
    matrix,
    typedMatrix,
    allColumns,
    visibleColEntries,
    selectedOrigColIdx,
    treatFirstRowAsHeader = false,
    emptyExternalAsNull = false,
  } = input;

  const sourceRowCount = typedMatrix ? typedMatrix.length : matrix.length;
  if (sourceRowCount === 0 || allColumns.length === 0) {
    return { drafts: [], overflowCols: 0, unmatchedHeaders: [], duplicateHeaders: [], error: null };
  }

  let headerCols: (string | null)[] | null = null;
  const unmatchedHeaders: string[] = [];
  const duplicateHeaders: string[] = [];

  if (treatFirstRowAsHeader) {
    if (sourceRowCount < 2) {
      return {
        drafts: [],
        overflowCols: 0,
        unmatchedHeaders: [],
        duplicateHeaders: [],
        error: "已启用“首行作为列名”，但剪贴板仅包含 1 行，没有可粘贴的数据行。",
      };
    }
    const colExactMap = new Map<string, string>();
    const colLowerMap = new Map<string, string>();
    for (const c of allColumns) {
      colExactMap.set(c, c);
      if (!colLowerMap.has(c.toLowerCase())) {
        colLowerMap.set(c.toLowerCase(), c);
      }
    }
    const rawHeaderRow = typedMatrix
      ? typedMatrix[0]!.map((c) => (c.isNull ? "" : c.text))
      : matrix[0]!;
    const seenCols = new Set<string>();
    const dupSet = new Set<string>();
    let matchedCount = 0;
    headerCols = rawHeaderRow.map((h) => {
      const exact = colExactMap.get(h);
      const matched = exact ?? colLowerMap.get(h.trim().toLowerCase()) ?? null;
      if (!matched) {
        unmatchedHeaders.push(h || "(空列名)");
        return null;
      }
      matchedCount += 1;
      const key = matched.toLowerCase();
      if (seenCols.has(key)) {
        dupSet.add(matched);
      } else {
        seenCols.add(key);
      }
      return matched;
    });
    duplicateHeaders.push(...dupSet);
    if (matchedCount === 0) {
      return {
        drafts: [],
        overflowCols: 0,
        unmatchedHeaders,
        duplicateHeaders,
        error: "首行未匹配到当前表的任何列名，请关闭“首行作为列名”或检查表头。",
      };
    }
    if (duplicateHeaders.length > 0) {
      return {
        drafts: [],
        overflowCols: 0,
        unmatchedHeaders,
        duplicateHeaders,
        error: `首行包含重复列名，已阻止粘贴：${duplicateHeaders.join(", ")}`,
      };
    }
  }

  let startVisIdx = 0;
  if (!treatFirstRowAsHeader) {
    if (visibleColEntries.length === 0) {
      return {
        drafts: [],
        overflowCols: 0,
        unmatchedHeaders: [],
        duplicateHeaders: [],
        error: "当前没有可见列，无法执行粘贴。",
      };
    }
    if (selectedOrigColIdx !== null) {
      const foundVis = visibleColEntries.findIndex((e) => e.origColIdx === selectedOrigColIdx);
      if (foundVis < 0) {
        return {
          drafts: [],
          overflowCols: 0,
          unmatchedHeaders: [],
          duplicateHeaders: [],
          error: "当前选中列已隐藏，无法定位粘贴起点，请先选中可见列单元格后再粘贴。",
        };
      }
      startVisIdx = foundVis;
    }
  }

  let maxOverflow = 0;
  const drafts: Record<string, string>[] = [];
  const startRowIdx = treatFirstRowAsHeader ? 1 : 0;

  for (let r = startRowIdx; r < sourceRowCount; r++) {
    const typedRow = typedMatrix ? typedMatrix[r]! : null;
    const plainRow = typedRow ? null : matrix[r]!;
    const cellCount = typedRow ? typedRow.length : plainRow!.length;
    if (cellCount === 0) continue;

    const draft: Record<string, string> = {};
    if (headerCols) {
      for (let idx = 0; idx < cellCount; idx++) {
        const targetCol = headerCols[idx];
        if (!targetCol) continue;
        draft[targetCol] = typedRow
          ? encodeTypedGridCellForDraft(typedRow[idx]!)
          : encodeExternalPasteCellForDraft(plainRow![idx]!, emptyExternalAsNull);
      }
    } else {
      const available = visibleColEntries.length - startVisIdx;
      if (cellCount > available) {
        maxOverflow = Math.max(maxOverflow, cellCount - available);
      }
      for (let idx = 0; idx < cellCount; idx++) {
        const entry = visibleColEntries[startVisIdx + idx];
        if (!entry) continue;
        draft[entry.name] = typedRow
          ? encodeTypedGridCellForDraft(typedRow[idx]!)
          : encodeExternalPasteCellForDraft(plainRow![idx]!, emptyExternalAsNull);
      }
    }
    if (Object.keys(draft).length > 0) {
      drafts.push(draft);
    }
  }

  return {
    drafts,
    overflowCols: maxOverflow,
    unmatchedHeaders,
    duplicateHeaders,
    error: null,
  };
}

function formatCopyCellRaw(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

/**
 * Escape a single cell value for quote-aware RFC-4180-style TSV so tabs,
 * embedded quotes, and multiline newlines round-trip losslessly on paste.
 */
export function escapeTsvCell(val: unknown): string {
  const raw = formatCopyCellRaw(val);
  if (raw.includes("\t") || raw.includes('"') || raw.includes("\n") || raw.includes("\r")) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

/**
 * Parse quote-aware TSV clipboard text (compatible with Excel, Google Sheets,
 * and `escapeTsvCell`) while preserving embedded tabs, quotes, and newlines.
 */
export function parseClipboardTsv(text: string): string[][] {
  const clean = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let cellWasQuoted = false;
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
    } else if (ch === '"' && cell.length === 0 && !cellWasQuoted) {
      inQuotes = true;
      cellWasQuoted = true;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
      cellWasQuoted = false;
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      cellWasQuoted = false;
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0 || cellWasQuoted) {
    row.push(cell);
    rows.push(row);
  }
  // Strip trailing completely empty line caused by Excel's trailing newline
  while (rows.length > 0 && rows[rows.length - 1]!.every((c) => c === "")) {
    rows.pop();
  }
  return rows;
}

/**
 * Build both RFC-4180 TSV text and lossless typed cell matrix for in-app Grid copy/paste (#8).
 */
export function buildGridCopyPayload(input: {
  columns: string[];
  displayedRows: unknown[][];
  normSel: GridSelectionBounds;
  visibleColEntries?: VisibleColumnEntry[];
}): GridInternalClipboardPayload | null {
  const { columns, displayedRows, normSel, visibleColEntries } = input;
  const colEntries: VisibleColumnEntry[] =
    visibleColEntries ?? columns.map((name, origColIdx) => ({ name, origColIdx }));

  const clampedMaxR = Math.min(normSel.maxR, displayedRows.length - 1);
  const clampedMaxC = Math.min(normSel.maxC, colEntries.length - 1);
  if (normSel.minR < 0 || normSel.minC < 0 || normSel.minR > clampedMaxR || normSel.minC > clampedMaxC) {
    return null;
  }

  const selectedEntries = colEntries.slice(normSel.minC, clampedMaxC + 1);
  if (selectedEntries.length === 0) return null;

  const lines: string[] = [];
  const htmlRows: string[] = [];
  const typedMatrix: GridClipboardCell[][] = [];
  for (let r = normSel.minR; r <= clampedMaxR; r++) {
    const row = displayedRows[r] ?? [];
    const vals: string[] = [];
    const htmlCells: string[] = [];
    const typedRow: GridClipboardCell[] = [];
    for (const entry of selectedEntries) {
      const cell = row[entry.origColIdx];
      vals.push(escapeTsvCell(cell));
      if (cell === null || cell === undefined) {
        typedRow.push({ isNull: true, text: "" });
        htmlCells.push(`<td data-null="1"></td>`);
      } else {
        const rawText = formatCopyCellRaw(cell);
        typedRow.push({ isNull: false, text: rawText });
        htmlCells.push(`<td>${escapeHtmlCell(rawText)}</td>`);
      }
    }
    lines.push(vals.join("\t"));
    htmlRows.push(`<tr>${htmlCells.join("")}</tr>`);
    typedMatrix.push(typedRow);
  }
  const token = `ngc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const html = `<meta charset="utf-8"><table data-nebula-grid-token="${token}"><tbody>${htmlRows.join("")}</tbody></table>`;
  return { tsv: lines.join("\n"), html, token, typedMatrix };
}

/**
 * Format the selected rectangular cell range from the DISPLAYED (sorted/filtered) rows.
 * When `visibleColEntries` is supplied, `normSel.minC..normSel.maxC` index into
 * `visibleColEntries` (on-screen visual column order), so hidden columns are never
 * leaked and frozen columns copy in exact on-screen order.
 */
export function buildGridCopyText(input: {
  columns: string[];
  displayedRows: unknown[][];
  normSel: GridSelectionBounds;
  format: "tsv" | "csv" | "json";
  visibleColEntries?: VisibleColumnEntry[];
}): string | null {
  const { columns, displayedRows, normSel, format, visibleColEntries } = input;
  if (format === "tsv") {
    return buildGridCopyPayload({ columns, displayedRows, normSel, visibleColEntries })?.tsv ?? null;
  }

  const colEntries: VisibleColumnEntry[] =
    visibleColEntries ?? columns.map((name, origColIdx) => ({ name, origColIdx }));

  const clampedMaxR = Math.min(normSel.maxR, displayedRows.length - 1);
  const clampedMaxC = Math.min(normSel.maxC, colEntries.length - 1);
  if (normSel.minR < 0 || normSel.minC < 0 || normSel.minR > clampedMaxR || normSel.minC > clampedMaxC) {
    return null;
  }

  const selectedEntries = colEntries.slice(normSel.minC, clampedMaxC + 1);
  if (selectedEntries.length === 0) return null;

  if (format === "csv") {
    const lines: string[] = [];
    const headers = selectedEntries.map((entry) => escapeCsvCell(entry.name));
    lines.push(headers.join(","));
    for (let r = normSel.minR; r <= clampedMaxR; r++) {
      const row = displayedRows[r] ?? [];
      const vals = selectedEntries.map((entry) => escapeCsvCell(row[entry.origColIdx]));
      lines.push(vals.join(","));
    }
    return lines.join("\r\n");
  }

  const selectedCols = selectedEntries.map((entry, i) => entry.name ?? `col_${i}`);
  const uniqueSelCols = deduplicateColumnNames(selectedCols);
  const items: Record<string, unknown>[] = [];
  for (let r = normSel.minR; r <= clampedMaxR; r++) {
    const row = displayedRows[r] ?? [];
    const obj: Record<string, unknown> = {};
    selectedEntries.forEach((entry, idx) => {
      const colName = uniqueSelCols[idx]!;
      obj[colName] = row[entry.origColIdx] ?? null;
    });
    items.push(obj);
  }
  return JSON.stringify(items.length === 1 ? items[0] : items, null, 2);
}
