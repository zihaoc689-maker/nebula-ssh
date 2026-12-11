import type { DbEngine } from "../types";
import { formatSqlLiteral, quoteSqlIdentifier } from "./exportUtils";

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

export function parseCsvMatrix(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  if (!clean.trim()) return [];
  const delim = detectCsvDelimiter(clean);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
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
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") {
      rows.push(row);
    }
  }
  return rows;
}

export function parseCsvText(text: string, hasHeader = true): ParsedSheetData {
  const matrix = parseCsvMatrix(text);
  if (matrix.length === 0) {
    return { name: "CSV", columns: [], rows: [] };
  }
  const maxCols = matrix.reduce((m, r) => Math.max(m, r.length), 0);
  const headerRow = hasHeader ? matrix[0]! : [];
  const dataRows = hasHeader ? matrix.slice(1) : matrix;
  const columns = normalizeHeaders(headerRow, maxCols);
  const rows: unknown[][] = dataRows.map((r) =>
    columns.map((_, idx) => {
      const v = r[idx];
      return v === undefined || v === "" ? null : v;
    })
  );
  return { name: "CSV", columns, rows };
}

// ==================== JSON Parser ====================

export function parseJsonText(text: string): ParsedSheetData {
  const clean = text.replace(/^\uFEFF/, "").trim();
  if (!clean) return { name: "JSON", columns: [], rows: [] };
  const parsed: unknown = JSON.parse(clean);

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
          const num = Number(vText);
          val = Number.isFinite(num) ? num : vText;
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
        return v === undefined || v === "" ? null : v;
      })
    );
    sheets.push({ name: spec.name, columns, rows });
  }
  return sheets;
}

// ==================== SQL Script Splitter ====================

export function splitSqlStatements(sql: string): string[] {
  const clean = sql.replace(/^\uFEFF/, "");
  const statements: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag: string | null = null;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    const next = clean[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        buf += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (dollarTag !== null) {
      if (clean.startsWith(dollarTag, i)) {
        buf += dollarTag;
        i += dollarTag.length - 1;
        dollarTag = null;
      } else {
        buf += ch;
      }
      continue;
    }
    if (inSingle) {
      buf += ch;
      if (ch === "\\" && next) {
        buf += next;
        i++;
      } else if (ch === "'") {
        if (next === "'") {
          buf += next;
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      buf += ch;
      if (ch === '"' && next === '"') {
        buf += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inBacktick) {
      buf += ch;
      if (ch === "`") inBacktick = false;
      continue;
    }

    // Comments
    if (ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "#") {
      inLineComment = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    // Quotes & Postgres dollar quotes
    if (ch === "'") {
      inSingle = true;
      buf += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      buf += ch;
      continue;
    }
    if (ch === "$") {
      const m = clean.slice(i).match(/^\$[A-Za-z0-9_]*\$/);
      if (m) {
        dollarTag = m[0];
        buf += dollarTag;
        i += dollarTag.length - 1;
        continue;
      }
    }

    if (ch === ";") {
      const trimmed = buf.trim();
      if (trimmed) statements.push(trimmed);
      buf = "";
      continue;
    }
    buf += ch;
  }

  const tail = buf.trim();
  if (tail) statements.push(tail);
  return statements;
}

// ==================== Master File Parser ====================

export async function parseImportFile(
  file: File,
  hasHeader = true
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
  const sqlStatements = splitSqlStatements(text);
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
  engine: DbEngine
): ImportColumnSpec[] {
  const isMysqlLike = engine === "mysql" || engine === "mariadb";

  return columns.map((colName, idx) => {
    let hasNull = false;
    let nonNullCount = 0;
    let allBool = true;
    let allInt = true;
    let needsBigInt = false;
    let allFloat = true;
    let allDate = true;
    let maxLen = 0;
    let hasNewline = false;

    // Scan ALL rows (not just first 200) so late-row nulls, longer strings, or mixed types never break INSERT
    for (let r = 0; r < rows.length; r++) {
      const val = rows[r]![idx];
      if (
        val === null ||
        val === undefined ||
        (typeof val === "string" && val.trim() === "")
      ) {
        hasNull = true;
        continue;
      }
      nonNullCount++;

      if (typeof val === "boolean") {
        allInt = false;
        allFloat = false;
        allDate = false;
        continue;
      }
      if (typeof val === "number") {
        allBool = false;
        allDate = false;
        if (!Number.isInteger(val)) {
          allInt = false;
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
      if (allBool && lower !== "true" && lower !== "false") {
        allBool = false;
      }
      if (allInt) {
        if (!/^-?\d+$/.test(trimmed)) {
          allInt = false;
        } else if (Math.abs(Number(trimmed)) > 2147483647) {
          needsBigInt = true;
        }
      }
      if (allFloat && !/^-?\d+(\.\d+)?$/.test(trimmed)) {
        allFloat = false;
      }
      if (allDate && !ISO_DATE_RE.test(trimmed)) {
        allDate = false;
      }
    }

    let sqlType: string;
    if (nonNullCount === 0) {
      sqlType = engine === "sqlite" ? "TEXT" : "VARCHAR(255)";
    } else if (allBool) {
      sqlType = isMysqlLike ? "TINYINT(1)" : engine === "postgres" ? "BOOLEAN" : "INTEGER";
    } else if (allInt) {
      sqlType =
        engine === "sqlite" ? "INTEGER" : needsBigInt ? "BIGINT" : "INTEGER";
    } else if (allFloat) {
      sqlType =
        engine === "postgres" ? "DOUBLE PRECISION" : engine === "sqlite" ? "REAL" : "DOUBLE";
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
      if (/^-?\d+(\.\d+)?$/.test(t)) {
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
  batchSize = 100
): string[] {
  const activeCols = cols.filter((c) => c.included && c.targetName.trim().length > 0);
  if (activeCols.length === 0 || rows.length === 0) return [];

  const qualified = qualifyTableName(engine, namespace, tableName);
  const colList = activeCols.map((c) => quoteSqlIdentifier(engine, c.targetName.trim())).join(", ");
  const stmts: string[] = [];

  for (let start = 0; start < rows.length; start += batchSize) {
    const chunk = rows.slice(start, start + batchSize);
    const tuples = chunk.map((row) => {
      const vals = activeCols.map((c) => {
        const raw = row[c.sourceIndex];
        const coerced = coerceValueForSql(raw, c.sqlType);
        return formatSqlLiteral(coerced);
      });
      return `(${vals.join(", ")})`;
    });
    stmts.push(`INSERT INTO ${qualified} (${colList}) VALUES\n${tuples.join(",\n")};`);
  }
  return stmts;
}
