import type { DbEngine } from "../types";
import { formatSqlLiteral, quoteSqlIdentifier } from "./exportUtils.ts";
import {
  findDuplicateImportTargetColumns,
  formatDuplicateTargetColumnsMessage,
} from "./importGuards.ts";
import { splitSqlStatements } from "./sqlParams.ts";

export { splitSqlStatements };

export type ImportFormat = "json" | "csv" | "xlsx" | "sql";

export interface ParsedSheetData {
  name: string;
  columns: string[];
  rows: unknown[][];
}

export interface ParsedImportFile {
  format: ImportFormat;
  fileName: string;
  suggestedTableName: string;
  /** For JSON / CSV / XLSX */
  sheets: ParsedSheetData[];
  /** For SQL */
  sqlStatements: string[];
  rawSqlPreview?: string;
}

export interface ImportColumnSpec {
  sourceIndex: number;
  sourceName: string;
  targetName: string;
  sqlType: string;
  nullable: boolean;
  primaryKey: boolean;
  included: boolean;
  /** True when column was inferred as boolean (so SQLite INTEGER / MySQL TINYINT(1) map true/false -> 1/0) */
  isBoolean?: boolean;
}

export interface ImportFormatOptions {
  isBoolean?: boolean;
  emptyStringAsNull?: boolean;
}

export function detectImportFormat(fileName: string): ImportFormat | null {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".csv") || lower.endsWith(".tsv")) return "csv";
  if (lower.endsWith(".xlsx")) return "xlsx";
  if (lower.endsWith(".sql")) return "sql";
  return null;
}

export function sanitizeTableName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, "").trim();
  const cleaned = base
    .replace(/[^\w\u4e00-\u9fff]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  if (!cleaned) return "imported_table";
  return /^\d/.test(cleaned) ? `t_${cleaned}` : cleaned;
}

function normalizeHeaders(rawHeaders: unknown[], colCount: number): string[] {
  const used = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < colCount; i++) {
    const raw = rawHeaders[i];
    let name = raw === null || raw === undefined ? "" : String(raw).trim();
    if (!name) name = `col_${i + 1}`;
    let candidate = name;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${name}_${suffix++}`;
    }
    used.add(candidate.toLowerCase());
    out.push(candidate);
  }
  return out;
}

// ==================== CSV Parser (RFC 4180) ====================

function detectCsvDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  let inQuotes = false;
  const counts: Record<string, number> = { ",": 0, "\t": 0, ";": 0 };
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && ch in counts) {
      counts[ch]! += 1;
    }
  }
  if (counts["\t"]! > counts[","]! && counts["\t"]! >= counts[";"]!) return "\t";
  if (counts[";"]! > counts[","]!) return ";";
  return ",";
}

export interface CsvCell {
  value: string;
  quoted: boolean;
}

export function parseCsvCells(text: string): CsvCell[][] {
  const clean = text.replace(/^\uFEFF/, "");
  if (clean.length === 0) return [];
  const delim = detectCsvDelimiter(clean);
  const rows: CsvCell[][] = [];
  let row: CsvCell[] = [];
  let field = "";
  let fieldQuoted = false;
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
      fieldQuoted = true;
    } else if (ch === delim) {
      row.push({ value: field, quoted: fieldQuoted });
      field = "";
      fieldQuoted = false;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push({ value: field, quoted: fieldQuoted });
      field = "";
      fieldQuoted = false;
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  // At EOF, only push a trailing row if characters were seen after the last newline
  if (field.length > 0 || fieldQuoted || row.length > 0) {
    row.push({ value: field, quoted: fieldQuoted });
    rows.push(row);
  }
  return rows;
}

export function parseCsvMatrix(text: string): string[][] {
  const cells = parseCsvCells(text);
  const maxCols = cells.reduce((m, r) => Math.max(m, r.length), 0);
  const filtered =
    maxCols > 1
      ? cells.filter((r) => r.length > 1 || (r.length === 1 && (r[0]!.value !== "" || r[0]!.quoted)))
      : cells;
  return filtered.map((r) => r.map((c) => c.value));
}

export function parseCsvText(text: string, hasHeader = true): ParsedSheetData {
  const cellMatrix = parseCsvCells(text);
  if (cellMatrix.length === 0) {
    return { name: "CSV", columns: [], rows: [] };
  }
  const maxCols = cellMatrix.reduce((m, r) => Math.max(m, r.length), 0);
  const headerRow = hasHeader ? cellMatrix[0]!.map((c) => c.value) : [];
  const rawDataRows = hasHeader ? cellMatrix.slice(1) : cellMatrix;
  // In multi-column CSV, skip stray blank separator lines; in 1-column CSV, preserve unquoted empty lines as NULL rows.
  const dataRows =
    maxCols > 1
      ? rawDataRows.filter(
          (r) => r.length > 1 || (r.length === 1 && (r[0]!.value !== "" || r[0]!.quoted))
        )
      : rawDataRows;
  const columns = normalizeHeaders(headerRow, maxCols);
  const rows: unknown[][] = dataRows.map((r) =>
    columns.map((_, idx) => {
      const cell = r[idx];
      if (!cell) return null; // Missing column -> NULL
      if (cell.quoted) return cell.value; // Preserve quoted "" and quoted whitespace verbatim
      if (cell.value === "") return null; // Unquoted empty field (e.g. `1,,3` or 1-col empty line) -> NULL
      return cell.value; // Preserve unquoted whitespace / text
    })
  );
  return { name: "CSV", columns, rows };
}

// ==================== JSON Parser (Lossless Large Integer & Decimal Preservation) ====================

const JSON_EXACT_INT_RE = /^-?(?:0|[1-9]\d*)$/;

function isLosslessJsNumberLiteral(raw: string): boolean {
  const n = Number(raw);
  if (!Number.isFinite(n)) return false;
  if (JSON_EXACT_INT_RE.test(raw)) {
    return Number.isSafeInteger(n) && String(n) === raw;
  }
  // For decimals / scientific notation, require exact round-trip and <= 15 significant digits
  const sigDigits = raw.replace(/^-/, "").replace(/[eE][+-]?\d+$/, "").replace(".", "").replace(/^0+/, "");
  return sigDigits.length <= 15 && String(n) === raw;
}

/**
 * Preprocess RFC 8259 JSON text so unquoted JSON numbers that would lose precision under
 * IEEE-754 `JSON.parse` (such as 64-bit integers `9007199254740993` or high-precision
 * decimals `1234567890123456.78`) are wrapped as exact string literals before `JSON.parse`.
 */
export function preserveExactJsonNumbers(text: string): string {
  let out = "";
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i]!;

    // Copy string literals verbatim (never touch numbers inside quoted strings)
    if (ch === '"') {
      const start = i;
      i++;
      while (i < len) {
        const c = text[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        i++;
      }
      out += text.slice(start, i);
      continue;
    }

    // Detect JSON number token outside strings
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const prev = i > 0 ? text[i - 1]! : "";
      if (prev === "" || /[\s,:\[{]/.test(prev)) {
        const start = i;
        if (text[i] === "-") i++;
        if (i < len && text[i] === "0") {
          i++;
        } else if (i < len && text[i]! >= "1" && text[i]! <= "9") {
          while (i < len && text[i]! >= "0" && text[i]! <= "9") i++;
        } else {
          out += text.slice(start, i);
          continue;
        }
        if (i < len && text[i] === ".") {
          i++;
          while (i < len && text[i]! >= "0" && text[i]! <= "9") i++;
        }
        if (i < len && (text[i] === "e" || text[i] === "E")) {
          i++;
          if (i < len && (text[i] === "+" || text[i] === "-")) i++;
          while (i < len && text[i]! >= "0" && text[i]! <= "9") i++;
        }
        const raw = text.slice(start, i);
        const after = i < len ? text[i]! : "";
        if ((after === "" || /[\s,\]}]/.test(after)) && !isLosslessJsNumberLiteral(raw)) {
          out += `"${raw}"`;
        } else {
          out += raw;
        }
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

export function parseJsonText(text: string): ParsedSheetData {
  const clean = text.replace(/^\uFEFF/, "").trim();
  if (!clean) return { name: "JSON", columns: [], rows: [] };
  const parsed: unknown = JSON.parse(preserveExactJsonNumbers(clean));

  // Format 1: { columns: string[], rows: unknown[][] }
  if (
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as Record<string, unknown>).columns) &&
    Array.isArray((parsed as Record<string, unknown>).rows)
  ) {
    const obj = parsed as { columns: unknown[]; rows: unknown[][] };
    const cols = normalizeHeaders(obj.columns, obj.columns.length);
    const rows = obj.rows.map((r) =>
      Array.isArray(r) ? cols.map((_, i) => (r[i] === undefined ? null : r[i])) : cols.map(() => null)
    );
    return { name: "JSON", columns: cols, rows };
  }

  // Format 2: Array of arrays
  if (Array.isArray(parsed) && parsed.length > 0 && Array.isArray(parsed[0])) {
    const matrix = parsed as unknown[][];
    const maxCols = matrix.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
    const firstAllStr =
      matrix[0]!.length > 0 && matrix[0]!.every((c) => typeof c === "string" && c.trim().length > 0);
    const cols = normalizeHeaders(firstAllStr ? matrix[0]! : [], maxCols);
    const data = firstAllStr ? matrix.slice(1) : matrix;
    const rows = data.map((r) => cols.map((_, i) => (r[i] === undefined ? null : r[i])));
    return { name: "JSON", columns: cols, rows };
  }

  // Format 3: Array of objects OR single object
  const records: Record<string, unknown>[] = Array.isArray(parsed)
    ? parsed.map((item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : { value: item }
      )
    : parsed && typeof parsed === "object"
      ? [parsed as Record<string, unknown>]
      : [{ value: parsed }];

  if (records.length === 0) return { name: "JSON", columns: [], rows: [] };

  const keyOrder: string[] = [];
  const seen = new Set<string>();
  for (const rec of records) {
    for (const k of Object.keys(rec)) {
      if (!seen.has(k)) {
        seen.add(k);
        keyOrder.push(k);
      }
    }
  }
  const columns = normalizeHeaders(keyOrder, keyOrder.length);
  const rows: unknown[][] = records.map((rec) =>
    keyOrder.map((k) => {
      const val = rec[k];
      if (val === undefined) return null;
      return val;
    })
  );
  return { name: "JSON", columns, rows };
}

// ==================== Zero-Dep XLSX (OOXML ZIP) Parser ====================

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("Current runtime does not support DecompressionStream for deflated XLSX");
  }
  const ds = new DecompressionStream("deflate-raw");
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

async function unzipEntries(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate End of Central Directory signature (0x06054b50) from end
  let eocdPos = -1;
  const minPos = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error("Invalid XLSX archive (ZIP EOCD not found)");
  }

  const totalEntries = view.getUint16(eocdPos + 10, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  const dec = new TextDecoder("utf-8");
  const map = new Map<string, Uint8Array>();

  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);

    const name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || localOffset + 30 > bytes.length) continue;
    if (view.getUint32(localOffset, true) !== 0x04034b50) continue;

    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      map.set(name, rawSlice);
    } else if (method === 8) {
      map.set(name, await inflateRawBytes(rawSlice));
    }
  }
  return map;
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/\d+/g, "").toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function parseXmlDoc(bytes: Uint8Array): Document {
  const text = new TextDecoder("utf-8").decode(bytes);
  return new DOMParser().parseFromString(text, "application/xml");
}

function parseSharedStrings(doc: Document): string[] {
  const items = doc.getElementsByTagName("si");
  const out: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const si = items[i]!;
    const tNodes = si.getElementsByTagName("t");
    let combined = "";
    for (let j = 0; j < tNodes.length; j++) {
      combined += tNodes[j]!.textContent ?? "";
    }
    out.push(combined);
  }
  return out;
}

function parseWorksheetMatrix(doc: Document, sharedStrings: string[]): unknown[][] {
  const rowNodes = doc.getElementsByTagName("row");
  const matrix: unknown[][] = [];

  for (let i = 0; i < rowNodes.length; i++) {
    const rNode = rowNodes[i]!;
    const cNodes = rNode.getElementsByTagName("c");
    const rowVals: unknown[] = [];
    let fallbackCol = 0;

    for (let j = 0; j < cNodes.length; j++) {
      const c = cNodes[j]!;
      const ref = c.getAttribute("r");
      const colIdx = ref ? colRefToIndex(ref) : fallbackCol;
      fallbackCol = colIdx + 1;

      const cellType = c.getAttribute("t") ?? "";
      let val: unknown = null;

      if (cellType === "s") {
        const vText = c.getElementsByTagName("v")[0]?.textContent;
        const ssIdx = vText !== undefined && vText !== null ? Number(vText) : -1;
        val = ssIdx >= 0 && ssIdx < sharedStrings.length ? sharedStrings[ssIdx]! : "";
      } else if (cellType === "inlineStr") {
        const tNodes = c.getElementsByTagName("t");
        let combined = "";
        for (let k = 0; k < tNodes.length; k++) {
          combined += tNodes[k]!.textContent ?? "";
        }
        val = combined;
      } else if (cellType === "b") {
        const vText = c.getElementsByTagName("v")[0]?.textContent;
        val = vText === "1" || vText?.toLowerCase() === "true";
      } else if (cellType === "str" || cellType === "e") {
        val = c.getElementsByTagName("v")[0]?.textContent ?? "";
      } else {
        const vText = c.getElementsByTagName("v")[0]?.textContent;
        if (vText !== undefined && vText !== null && vText !== "") {
          if (isLosslessJsNumberLiteral(vText.trim())) {
            const num = Number(vText);
            val = Number.isFinite(num) ? num : vText;
          } else {
            val = vText;
          }
        }
      }

      while (rowVals.length < colIdx) rowVals.push(null);
      rowVals[colIdx] = val;
    }

    if (rowVals.some((v) => v !== null && v !== undefined && v !== "")) {
      matrix.push(rowVals);
    }
  }
  return matrix;
}

export async function parseXlsxBytes(bytes: Uint8Array, hasHeader = true): Promise<ParsedSheetData[]> {
  const entries = await unzipEntries(bytes);

  let sharedStrings: string[] = [];
  const ssBytes = entries.get("xl/sharedStrings.xml");
  if (ssBytes) {
    sharedStrings = parseSharedStrings(parseXmlDoc(ssBytes));
  }

  // Resolve sheet names -> target xml paths via workbook.xml + workbook.xml.rels
  const relMap = new Map<string, string>();
  const relsBytes = entries.get("xl/_rels/workbook.xml.rels");
  if (relsBytes) {
    const relsDoc = parseXmlDoc(relsBytes);
    const rels = relsDoc.getElementsByTagName("Relationship");
    for (let i = 0; i < rels.length; i++) {
      const r = rels[i]!;
      const id = r.getAttribute("Id");
      const target = r.getAttribute("Target");
      if (id && target) {
        const normalized = target.startsWith("/")
          ? target.slice(1)
          : target.startsWith("xl/")
            ? target
            : `xl/${target}`;
        relMap.set(id, normalized);
      }
    }
  }

  const sheetSpecs: { name: string; path: string }[] = [];
  const wbBytes = entries.get("xl/workbook.xml");
  if (wbBytes) {
    const wbDoc = parseXmlDoc(wbBytes);
    const sheetNodes = wbDoc.getElementsByTagName("sheet");
    for (let i = 0; i < sheetNodes.length; i++) {
      const s = sheetNodes[i]!;
      const name = s.getAttribute("name") || `Sheet${i + 1}`;
      const rId =
        s.getAttribute("r:id") ||
        s.getAttributeNS(
          "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
          "id"
        );
      const path = (rId && relMap.get(rId)) || `xl/worksheets/sheet${i + 1}.xml`;
      if (entries.has(path)) {
        sheetSpecs.push({ name, path });
      }
    }
  }

  if (sheetSpecs.length === 0) {
    for (const [k] of entries) {
      if (k.startsWith("xl/worksheets/") && k.endsWith(".xml")) {
        sheetSpecs.push({ name: k.split("/").pop()?.replace(/\.xml$/i, "") || "Sheet1", path: k });
      }
    }
  }

  const sheets: ParsedSheetData[] = [];
  for (const spec of sheetSpecs) {
    const xmlBytes = entries.get(spec.path);
    if (!xmlBytes) continue;
    const matrix = parseWorksheetMatrix(parseXmlDoc(xmlBytes), sharedStrings);
    if (matrix.length === 0) {
      sheets.push({ name: spec.name, columns: [], rows: [] });
      continue;
    }
    const maxCols = matrix.reduce((m, r) => Math.max(m, r.length), 0);
    const headerRow = hasHeader ? matrix[0]! : [];
    const dataRows = hasHeader ? matrix.slice(1) : matrix;
    const columns = normalizeHeaders(headerRow, maxCols);
    const rows = dataRows.map((r) =>
      columns.map((_, idx) => {
        const v = r[idx];
        return v === undefined ? null : v;
      })
    );
    sheets.push({ name: spec.name, columns, rows });
  }
  return sheets;
}

// ==================== SQL Script Splitter (delegated to sqlParams.ts) ====================

// ==================== Master File Parser ====================

export async function parseImportFile(
  file: File,
  hasHeader = true,
  dialect?: string | null,
  customSqlSplitter?: (sql: string) => Promise<string[]>
): Promise<ParsedImportFile> {
  const format = detectImportFormat(file.name);
  if (!format) {
    throw new Error(`Unsupported file format: ${file.name}`);
  }
  const suggestedTableName = sanitizeTableName(file.name);

  if (format === "xlsx") {
    const ab = await file.arrayBuffer();
    const sheets = await parseXlsxBytes(new Uint8Array(ab), hasHeader);
    return { format, fileName: file.name, suggestedTableName, sheets, sqlStatements: [] };
  }

  const text = await file.text();
  if (format === "csv") {
    const sheet = parseCsvText(text, hasHeader);
    return { format, fileName: file.name, suggestedTableName, sheets: [sheet], sqlStatements: [] };
  }
  if (format === "json") {
    const sheet = parseJsonText(text);
    return { format, fileName: file.name, suggestedTableName, sheets: [sheet], sqlStatements: [] };
  }

  // SQL
  const sqlStatements = customSqlSplitter
    ? await customSqlSplitter(text)
    : splitSqlStatements(text, dialect);
  return {
    format: "sql",
    fileName: file.name,
    suggestedTableName,
    sheets: [],
    sqlStatements,
    rawSqlPreview: text.slice(0, 6000),
  };
}

// ==================== SQL Schema Inference & Statement Builders ====================

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

export function inferImportColumns(
  columns: string[],
  rows: unknown[][],
  engine: DbEngine,
  opts?: { emptyStringAsNull?: boolean }
): ImportColumnSpec[] {
  const isMysqlLike = engine === "mysql" || engine === "mariadb";
  const emptyAsNull = Boolean(opts?.emptyStringAsNull);

  return columns.map((colName, idx) => {
    const INT32_MIN = -2147483648n;
    const INT32_MAX = 2147483647n;
    const INT64_MIN = -9223372036854775808n;
    const INT64_MAX = 9223372036854775807n;
    // Canonical integers: reject leading-zero codes such as "00123" or "-007"
    const CANONICAL_INT_RE = /^-?(?:0|[1-9]\d*)$/;
    const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

    let hasNull = false;
    let nonNullCount = 0;
    let allBool = true;
    let allInt = true;
    let needsBigInt = false;
    let allDecimal = true;
    let needsExactDecimal = false;
    let maxIntDigits = 1;
    let maxScale = 0;
    let allDate = true;
    let maxLen = 0;
    let hasNewline = false;

    // Scan ALL rows so late-row nulls, leading-zero codes, bigints, and high-precision decimals never lose precision
    for (let r = 0; r < rows.length; r++) {
      const val = rows[r]![idx];
      if (
        val === null ||
        val === undefined ||
        (emptyAsNull && typeof val === "string" && val.trim() === "")
      ) {
        hasNull = true;
        continue;
      }
      nonNullCount++;

      if (typeof val === "boolean") {
        allInt = false;
        allDecimal = false;
        allDate = false;
        continue;
      }
      if (typeof val === "number") {
        allBool = false;
        allDate = false;
        if (!Number.isFinite(val)) {
          allInt = false;
          allDecimal = false;
          continue;
        }
        const rawNum = String(val);
        if (!Number.isInteger(val)) {
          allInt = false;
          const dotIdx = rawNum.indexOf(".");
          if (dotIdx >= 0 && !/[eE]/.test(rawNum)) {
            maxIntDigits = Math.max(maxIntDigits, dotIdx - (rawNum.startsWith("-") ? 1 : 0));
            maxScale = Math.max(maxScale, rawNum.length - dotIdx - 1);
          }
        } else if (Math.abs(val) > 2147483647) {
          needsBigInt = true;
        }
        continue;
      }

      const str = typeof val === "object" ? JSON.stringify(val) : String(val);
      if (str.length > maxLen) maxLen = str.length;
      if (!hasNewline && str.includes("\n")) hasNewline = true;

      const trimmed = str.trim();
      const lower = trimmed.toLowerCase();
      if (trimmed === "") {
        // Explicit empty string or pure whitespace (when emptyStringAsNull is false) -> keep as text
        allBool = false;
        allInt = false;
        allDecimal = false;
        allDate = false;
        continue;
      }
      if (allBool && lower !== "true" && lower !== "false") {
        allBool = false;
      }
      if (allInt) {
        if (!CANONICAL_INT_RE.test(trimmed)) {
          allInt = false;
        } else {
          const bi = BigInt(trimmed);
          if (bi < INT64_MIN || bi > INT64_MAX) {
            // Exceeds 64-bit signed integer: treat as high-precision decimal / text instead of overflowing
            allInt = false;
            needsExactDecimal = true;
          } else if (bi < INT32_MIN || bi > INT32_MAX) {
            needsBigInt = true;
          }
        }
      }
      if (allDecimal) {
        if (!CANONICAL_DECIMAL_RE.test(trimmed)) {
          allDecimal = false;
        } else {
          const unsigned = trimmed.startsWith("-") ? trimmed.slice(1) : trimmed;
          const dotIdx = unsigned.indexOf(".");
          const intPart = dotIdx >= 0 ? unsigned.slice(0, dotIdx) : unsigned;
          const fracPart = dotIdx >= 0 ? unsigned.slice(dotIdx + 1) : "";
          maxIntDigits = Math.max(maxIntDigits, intPart.length);
          maxScale = Math.max(maxScale, fracPart.length);
          if (!isLosslessJsNumberLiteral(trimmed)) {
            needsExactDecimal = true;
          }
        }
      }
      if (allDate && !ISO_DATE_RE.test(trimmed)) {
        allDate = false;
      }
    }

    let sqlType: string;
    let inferredBoolean = false;
    if (nonNullCount === 0) {
      sqlType = engine === "sqlite" ? "TEXT" : "VARCHAR(255)";
    } else if (allBool) {
      inferredBoolean = true;
      sqlType = isMysqlLike ? "TINYINT(1)" : engine === "postgres" ? "BOOLEAN" : "INTEGER";
    } else if (allInt) {
      sqlType =
        engine === "sqlite" ? "INTEGER" : needsBigInt ? "BIGINT" : "INTEGER";
    } else if (allDecimal) {
      if (needsExactDecimal) {
        if (engine === "sqlite") {
          // SQLite has no fixed-point decimal storage class; REAL/NUMERIC would round via IEEE-754 float64.
          sqlType = "TEXT";
        } else {
          const scale = Math.min(30, maxScale);
          const precision = Math.min(65, Math.max(18, maxIntDigits + scale));
          sqlType =
            engine === "postgres"
              ? `NUMERIC(${precision},${scale})`
              : `DECIMAL(${precision},${scale})`;
        }
      } else {
        sqlType =
          engine === "postgres" ? "DOUBLE PRECISION" : engine === "sqlite" ? "REAL" : "DOUBLE";
      }
    } else if (allDate) {
      sqlType = isMysqlLike ? "DATETIME" : engine === "postgres" ? "TIMESTAMP" : "TEXT";
    } else if (maxLen > 180 || hasNewline || engine === "sqlite") {
      sqlType = "TEXT";
    } else {
      sqlType = "VARCHAR(255)";
    }

    const sanitizedName = colName.trim() || `col_${idx + 1}`;
    const isLikelyId =
      idx === 0 && sanitizedName.toLowerCase() === "id" && !hasNull && nonNullCount > 0 && allInt;

    return {
      sourceIndex: idx,
      sourceName: colName,
      targetName: sanitizedName,
      sqlType,
      // Default non-PK columns to NULLable so file imports don't unexpectedly fail NOT NULL constraints
      nullable: !isLikelyId,
      primaryKey: isLikelyId,
      included: true,
      isBoolean: inferredBoolean,
    };
  });
}

export function qualifyTableName(engine: DbEngine, namespace: string, tableName: string): string {
  if (namespace && engine !== "sqlite") {
    return `${quoteSqlIdentifier(engine, namespace)}.${quoteSqlIdentifier(engine, tableName)}`;
  }
  return quoteSqlIdentifier(engine, tableName);
}

export function buildCreateTableSql(
  engine: DbEngine,
  namespace: string,
  tableName: string,
  cols: ImportColumnSpec[]
): string {
  const duplicates = findDuplicateImportTargetColumns(cols);
  if (duplicates.length > 0) {
    throw new Error(formatDuplicateTargetColumnsMessage(duplicates));
  }
  const activeCols = cols.filter((c) => c.included && c.targetName.trim().length > 0);
  const qualified = qualifyTableName(engine, namespace, tableName);
  const pkCols = activeCols.filter((c) => c.primaryKey);

  const lines = activeCols.map((c) => {
    const colId = quoteSqlIdentifier(engine, c.targetName.trim());
    const typeStr = c.sqlType.trim() || (engine === "sqlite" ? "TEXT" : "VARCHAR(255)");
    const nullStr = c.nullable && !c.primaryKey ? "NULL" : "NOT NULL";
    return `  ${colId} ${typeStr} ${nullStr}`;
  });

  if (pkCols.length > 0) {
    const pkList = pkCols.map((c) => quoteSqlIdentifier(engine, c.targetName.trim())).join(", ");
    lines.push(`  PRIMARY KEY (${pkList})`);
  }

  return `CREATE TABLE ${qualified} (\n${lines.join(",\n")}\n);`;
}

const IMPORT_INT_RE = /^[+-]?\d+$/;
const IMPORT_DEC_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const IMPORT_FLOAT_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function canonicalizeDecimalLiteral(raw: string): string {
  let s = raw.trim();
  const neg = s.startsWith("-");
  if (s.startsWith("+") || s.startsWith("-")) s = s.slice(1);
  if (s.startsWith(".")) s = `0${s}`;
  const dot = s.indexOf(".");
  if (dot < 0) {
    const trimmedInt = s.replace(/^0+(?=\d)/, "");
    return `${neg && trimmedInt !== "0" ? "-" : ""}${trimmedInt}`;
  }
  const intPart = s.slice(0, dot).replace(/^0+(?=\d)/, "");
  const fracPart = s.slice(dot + 1).replace(/0+$/, "");
  if (!fracPart) {
    return `${neg && intPart !== "0" ? "-" : ""}${intPart}`;
  }
  return `${neg ? "-" : ""}${intPart}.${fracPart}`;
}

function isBooleanTargetSpec(sqlType: string, isBoolean?: boolean): boolean {
  const upper = sqlType.trim().toUpperCase();
  if (upper.includes("BOOL")) return true;
  if (/^TINYINT\s*\(\s*1\s*\)$/i.test(upper)) return true;
  return Boolean(isBoolean) && (upper.includes("INT") || upper.includes("BIT"));
}

function parseStrictBooleanValue(val: unknown): boolean | null {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") {
    if (val === 1) return true;
    if (val === 0) return false;
    return null;
  }
  const t = String(val).trim().toLowerCase();
  if (t === "true" || t === "1") return true;
  if (t === "false" || t === "0") return false;
  return null;
}

export function formatImportCellSqlLiteral(
  val: unknown,
  sqlType: string,
  engine: DbEngine,
  rowNumber: number,
  colName: string,
  options?: ImportFormatOptions
): string {
  if (val === null || val === undefined) return "NULL";
  if (options?.emptyStringAsNull && typeof val === "string" && val.trim() === "") {
    return "NULL";
  }

  const upper = sqlType.toUpperCase();
  const isTextLike =
    upper.includes("CHAR") ||
    upper.includes("TEXT") ||
    upper.includes("CLOB") ||
    upper.includes("STRING") ||
    upper.includes("JSON") ||
    upper.includes("UUID") ||
    upper.includes("DATE") ||
    upper.includes("TIME") ||
    upper.includes("ENUM") ||
    upper.includes("SET") ||
    upper.includes("BLOB") ||
    upper.includes("BIN");

  if (!isTextLike) {
    if (isBooleanTargetSpec(sqlType, options?.isBoolean)) {
      const boolVal = parseStrictBooleanValue(val);
      if (boolVal === null) {
        throw new Error(
          `第 ${rowNumber} 行，列 "${colName}" 的值 "${String(val)}" 无法转换为布尔类型 (${sqlType})`
        );
      }
      if (upper.includes("BOOL")) {
        return boolVal ? "TRUE" : "FALSE";
      }
      // SQLite INTEGER / MySQL TINYINT(1) boolean columns store 1 / 0
      return boolVal ? "1" : "0";
    }

    const isIntType = upper.includes("INT") || upper.includes("SERIAL");
    const isDecimalType =
      upper.includes("DECIMAL") ||
      upper.includes("NUMERIC") ||
      upper.includes("DEC") ||
      upper.includes("FIXED");
    const isFloatType =
      upper.includes("FLOAT") || upper.includes("DOUBLE") || upper.includes("REAL");

    if (isIntType) {
      if (typeof val === "boolean") {
        throw new Error(
          `第 ${rowNumber} 行，列 "${colName}" 的值 "${String(val)}" 不是有效整数（目标类型 ${sqlType}）`
        );
      }
      if (typeof val === "number") {
        if (!Number.isSafeInteger(val)) {
          throw new Error(
            `第 ${rowNumber} 行，列 "${colName}" 的数值 ${val} 超出 JavaScript 安全整数范围，无法保证导入精度`
          );
        }
        return String(val);
      }
      const t = String(val).trim();
      if (!IMPORT_INT_RE.test(t)) {
        throw new Error(
          `第 ${rowNumber} 行，列 "${colName}" 的值 "${t}" 不是有效整数（目标类型 ${sqlType}）`
        );
      }
      const bi = BigInt(t);
      const isUnsigned = upper.includes("UNSIGNED") || upper.startsWith("UINT");
      const baseType = upper.replace(/\(.*\)/g, "").trim();
      let minBound = isUnsigned ? 0n : -9223372036854775808n;
      let maxBound = isUnsigned ? 18446744073709551615n : 9223372036854775807n;
      let bitLabel = "64 位";
      if (engine !== "sqlite") {
        if (/\bTINYINT\b|\bU?INT8\b/.test(baseType) && !/\bINT8\b/.test(baseType)) {
          minBound = isUnsigned ? 0n : -128n;
          maxBound = isUnsigned ? 255n : 127n;
          bitLabel = "8 位";
        } else if (/\bSMALLINT\b|\bINT2\b|\bSMALLSERIAL\b/.test(baseType)) {
          minBound = isUnsigned ? 0n : -32768n;
          maxBound = isUnsigned ? 65535n : 32767n;
          bitLabel = "16 位";
        } else if (/\bMEDIUMINT\b/.test(baseType)) {
          minBound = isUnsigned ? 0n : -8388608n;
          maxBound = isUnsigned ? 16777215n : 8388607n;
          bitLabel = "24 位";
        } else if (
          !/\bBIGINT\b|\bINT8\b|\bBIGSERIAL\b|\bU?INT64\b/.test(baseType) &&
          /\bINT\b|\bINTEGER\b|\bINT4\b|\bSERIAL\b|\bU?INT32\b/.test(baseType)
        ) {
          minBound = isUnsigned ? 0n : -2147483648n;
          maxBound = isUnsigned ? 4294967295n : 2147483647n;
          bitLabel = "32 位";
        }
      }
      if (bi < minBound || bi > maxBound) {
        throw new Error(
          `第 ${rowNumber} 行，列 "${colName}" 的整数 "${t}" 超出目标类型 ${sqlType} 的 ${bitLabel}精确范围`
        );
      }
      return bi.toString();
    }

    if (isDecimalType) {
      const t = typeof val === "number" ? String(val) : String(val).trim();
      if (!IMPORT_DEC_RE.test(t)) {
        throw new Error(
          `第 ${rowNumber} 行，列 "${colName}" 的值 "${t}" 不是有效精确小数（目标类型 ${sqlType}）`
        );
      }
      if (engine === "sqlite") {
        const canonical = canonicalizeDecimalLiteral(t);
        if (canonical.includes(".") && String(Number(canonical)) !== canonical) {
          throw new Error(
            `第 ${rowNumber} 行，列 "${colName}" 的高精度小数 "${t}" 在 SQLite ${sqlType} 中会被 IEEE-754 浮点舍入为 ${Number(canonical)}；请将该列改为 TEXT 以保留原始精度`
          );
        }
      }
      return t.startsWith("+") ? t.slice(1) : t;
    }

    if (isFloatType) {
      const t = typeof val === "number" ? String(val) : String(val).trim();
      if (!IMPORT_FLOAT_RE.test(t) || !Number.isFinite(Number(t))) {
        throw new Error(
          `第 ${rowNumber} 行，列 "${colName}" 的值 "${t}" 不是有效浮点数（目标类型 ${sqlType}）`
        );
      }
      if (IMPORT_DEC_RE.test(t)) {
        const canonical = canonicalizeDecimalLiteral(t);
        if (String(Number(canonical)) !== canonical) {
          throw new Error(
            `第 ${rowNumber} 行，列 "${colName}" 的值 "${t}" 写入浮点类型 ${sqlType} 会丢失精度（将被舍入为 ${Number(canonical)}）；请改为 ${engine === "sqlite" ? "TEXT" : "DECIMAL/NUMERIC"}`
          );
        }
      }
      return t.startsWith("+") ? t.slice(1) : t;
    }
  }

  return formatSqlLiteral(val, engine);
}

/**
 * Format how an import cell will actually be written so the preview matches the final SQL/document output.
 */
export function formatImportPreviewValue(
  val: unknown,
  colSpec?: Pick<ImportColumnSpec, "sqlType" | "isBoolean">,
  emptyStringAsNull = false
): { text: string; kind: "null" | "empty" | "whitespace" | "normal" } {
  if (val === null || val === undefined) {
    return { text: "NULL", kind: "null" };
  }
  if (typeof val === "string") {
    if (emptyStringAsNull && val.trim() === "") {
      return { text: "NULL", kind: "null" };
    }
    if (val === "") {
      return { text: '""', kind: "empty" };
    }
    if (val.trim() === "") {
      return { text: JSON.stringify(val), kind: "whitespace" };
    }
  }
  if (colSpec && isBooleanTargetSpec(colSpec.sqlType, colSpec.isBoolean)) {
    const parsedBool = parseStrictBooleanValue(val);
    if (parsedBool !== null) {
      const upper = colSpec.sqlType.toUpperCase();
      return {
        text: upper.includes("BOOL") ? (parsedBool ? "TRUE" : "FALSE") : parsedBool ? "1" : "0",
        kind: "normal",
      };
    }
  }
  const s = typeof val === "object" ? JSON.stringify(val) : String(val);
  return { text: s.length > 48 ? `${s.slice(0, 48)}…` : s, kind: "normal" };
}

export function coerceValueForSql(val: unknown, sqlType: string): unknown {
  if (val === null || val === undefined || val === "") return null;
  const upper = sqlType.toUpperCase();
  if (typeof val === "string") {
    const t = val.trim();
    if (!t) return null;
    if (upper.includes("BOOL")) {
      if (t.toLowerCase() === "true" || t === "1") return true;
      if (t.toLowerCase() === "false" || t === "0") return false;
    }
    if (
      upper.includes("INT") ||
      upper.includes("FLOAT") ||
      upper.includes("DOUBLE") ||
      upper.includes("REAL") ||
      upper.includes("DECIMAL") ||
      upper.includes("NUMERIC")
    ) {
      if (IMPORT_DEC_RE.test(t) && isLosslessJsNumberLiteral(t)) {
        const n = Number(t);
        if (Number.isFinite(n)) return n;
      }
    }
  }
  return val;
}

export function buildBatchInsertSqls(
  engine: DbEngine,
  namespace: string,
  tableName: string,
  cols: ImportColumnSpec[],
  rows: unknown[][],
  batchSize = 100,
  opts?: { emptyStringAsNull?: boolean; preserveExactTargetNames?: boolean }
): string[] {
  const preserveExact = Boolean(opts?.preserveExactTargetNames);
  const resolveColName = (name: string) => (preserveExact ? name : name.trim());
  const duplicates = findDuplicateImportTargetColumns(cols, {
    preserveExactTargetNames: preserveExact,
  });
  if (duplicates.length > 0) {
    throw new Error(formatDuplicateTargetColumnsMessage(duplicates));
  }
  const activeCols = cols.filter((c) => c.included && resolveColName(c.targetName).length > 0);
  if (activeCols.length === 0 || rows.length === 0) return [];

  const qualified = qualifyTableName(engine, namespace, tableName);
  const colList = activeCols
    .map((c) => quoteSqlIdentifier(engine, resolveColName(c.targetName)))
    .join(", ");
  const stmts: string[] = [];

  for (let start = 0; start < rows.length; start += batchSize) {
    const chunk = rows.slice(start, start + batchSize);
    const tuples = chunk.map((row, offset) => {
      const rowNumber = start + offset + 1;
      const vals = activeCols.map((c) => {
        const raw = row[c.sourceIndex];
        return formatImportCellSqlLiteral(
          raw,
          c.sqlType,
          engine,
          rowNumber,
          resolveColName(c.targetName),
          {
            isBoolean: c.isBoolean,
            emptyStringAsNull: opts?.emptyStringAsNull,
          }
        );
      });
      return `(${vals.join(", ")})`;
    });
    stmts.push(`INSERT INTO ${qualified} (${colList}) VALUES\n${tuples.join(",\n")};`);
  }
  return stmts;
}
