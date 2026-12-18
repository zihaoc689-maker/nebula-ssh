// Extracts & substitutes parameterized SQL placeholders (:param and {{param}}),
// and splits multi-statement SQL scripts with dialect-aware quoting/comment support.

export type SqlDialect = "mysql" | "postgres" | "sqlite" | "generic";

export interface SqlStatementRange {
  /** Inclusive start offset in the source SQL string */
  start: number;
  /** Exclusive end offset in the source SQL string (points right after `;`, or `sql.length` for final statement) */
  end: number;
  /** Trimmed SQL statement text without trailing semicolon */
  text: string;
}

export function normalizeSqlDialect(dialect?: string | null): SqlDialect {
  const lower = (dialect ?? "").trim().toLowerCase();
  if (lower === "mysql" || lower === "mariadb") return "mysql";
  if (lower === "postgres" || lower === "postgresql" || lower === "pg") return "postgres";
  if (lower === "sqlite" || lower === "sqlite3") return "sqlite";
  return "generic";
}

function matchDollarQuoteTag(sql: string, pos: number): string | null {
  if (sql[pos] !== "$") return null;
  let j = pos + 1;
  if (j < sql.length && sql[j] === "$") {
    return "$$";
  }
  if (j < sql.length && /[A-Za-z_]/.test(sql[j]!)) {
    j++;
    while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j]!)) j++;
    if (j < sql.length && sql[j] === "$") {
      return sql.slice(pos, j + 1);
    }
  }
  return null;
}

function isPgEscapeSingleQuote(sql: string, quoteIdx: number): boolean {
  if (quoteIdx <= 0) return false;
  const prev = sql[quoteIdx - 1]!;
  if (prev !== "E" && prev !== "e") return false;
  if (quoteIdx === 1) return true;
  return !/[A-Za-z0-9_$]/.test(sql[quoteIdx - 2]!);
}

export function extractSqlParams(sql: string, dialect?: string | null): string[] {
  const d = normalizeSqlDialect(dialect);
  const names: string[] = [];
  const seen = new Set<string>();
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = i + 1 < len ? sql[i + 1]! : "";

    // Skip PostgreSQL dollar-quoted strings ($$...$$ or $tag$...$tag$)
    if (ch === "$" && (d === "postgres" || d === "generic")) {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        i = end >= 0 ? end + tag.length : len;
        continue;
      }
    }

    // Skip single / double / backtick quoted strings
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      const allowBackslash =
        q === "'" &&
        (d === "mysql" || d === "generic" || (d === "postgres" && isPgEscapeSingleQuote(sql, i)));
      i++;
      while (i < len) {
        if (allowBackslash && sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === q) {
          if (i + 1 < len && sql[i + 1] === q) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Skip line comments
    if (
      (ch === "-" && next === "-") ||
      (ch === "#" && (d === "mysql" || (d === "generic" && next !== ">" && next !== "-")))
    ) {
      i += ch === "#" ? 1 : 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    // Skip block comments (nested in PostgreSQL)
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (d === "postgres" && sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    // {{param}}
    if (ch === "{" && next === "{") {
      const end = sql.indexOf("}}", i + 2);
      if (end > i + 2) {
        const name = sql.slice(i + 2, end).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !seen.has(name)) {
          seen.add(name);
          names.push(name);
        }
        i = end + 2;
        continue;
      }
    }

    // Skip Postgres ::type cast and := assignment
    if (ch === ":" && (next === ":" || next === "=")) {
      i += 2;
      continue;
    }
    const prev = i > 0 ? sql[i - 1]! : " ";
    if (ch === ":" && !/[A-Za-z0-9_:]/.test(prev) && /[A-Za-z_]/.test(next)) {
      let j = i + 2;
      while (j < len && /[A-Za-z0-9_]/.test(sql[j]!)) j++;
      const name = sql.slice(i + 1, j);
      if (!seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
      i = j;
      continue;
    }

    i++;
  }
  return names;
}

export function substituteSqlParams(
  sql: string,
  values: Record<string, string>,
  dialect?: string | null
): string {
  const d = normalizeSqlDialect(dialect);
  const formatVal = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.toUpperCase() === "NULL") return "NULL";
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
    if (trimmed.toUpperCase() === "TRUE" || trimmed.toUpperCase() === "FALSE") {
      return trimmed.toUpperCase();
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
      return trimmed;
    }
    return `'${raw.replace(/'/g, "''")}'`;
  };

  let out = "";
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = i + 1 < len ? sql[i + 1]! : "";

    if (ch === "$" && (d === "postgres" || d === "generic")) {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end >= 0 ? end + tag.length : len;
        out += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      const allowBackslash =
        q === "'" &&
        (d === "mysql" || d === "generic" || (d === "postgres" && isPgEscapeSingleQuote(sql, i)));
      let j = i + 1;
      while (j < len) {
        if (allowBackslash && sql[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (sql[j] === q) {
          if (j + 1 < len && sql[j + 1] === q) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    if (
      (ch === "-" && next === "-") ||
      (ch === "#" && (d === "mysql" || (d === "generic" && next !== ">" && next !== "-")))
    ) {
      let j = i + (ch === "#" ? 1 : 2);
      while (j < len && sql[j] !== "\n") j++;
      out += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < len && depth > 0) {
        if (d === "postgres" && sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    if (ch === "{" && next === "{") {
      const end = sql.indexOf("}}", i + 2);
      if (end > i + 2) {
        const name = sql.slice(i + 2, end).trim();
        if (name in values) {
          out += formatVal(values[name]!);
          i = end + 2;
          continue;
        }
      }
    }

    if (ch === ":" && (next === ":" || next === "=")) {
      out += sql.slice(i, i + 2);
      i += 2;
      continue;
    }
    const prev = i > 0 ? sql[i - 1]! : " ";
    if (ch === ":" && !/[A-Za-z0-9_:]/.test(prev) && /[A-Za-z_]/.test(next)) {
      let j = i + 2;
      while (j < len && /[A-Za-z0-9_]/.test(sql[j]!)) j++;
      const name = sql.slice(i + 1, j);
      if (name in values) {
        out += formatVal(values[name]!);
        i = j;
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Peek the next ASCII identifier token after `fromIdx`, skipping whitespace and comments.
 * Returns empty string if the next significant token is not an identifier (e.g. `;` or `(`).
 */
function peekNextWordUpper(sql: string, fromIdx: number, dialect: SqlDialect): { word: string; nextChar: string } {
  let j = fromIdx;
  const len = sql.length;
  while (j < len) {
    const ch = sql[j]!;
    const next = sql[j + 1] ?? "";
    if (/\s/.test(ch)) {
      j++;
      continue;
    }
    if (ch === "-" && next === "-") {
      j += 2;
      while (j < len && sql[j] !== "\n") j++;
      continue;
    }
    if (ch === "#" && (dialect === "mysql" || (dialect === "generic" && next !== ">" && next !== "-"))) {
      j++;
      while (j < len && sql[j] !== "\n") j++;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      j += 2;
      while (j < len && depth > 0) {
        if (dialect === "postgres" && sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let k = j + 1;
      while (k < len && /[A-Za-z0-9_]/.test(sql[k]!)) k++;
      return { word: sql.slice(j, k).toUpperCase(), nextChar: ch };
    }
    return { word: "", nextChar: ch };
  }
  return { word: "", nextChar: "" };
}

/**
 * Split a multi-statement SQL script into individual executable statements with
 * half-open source ranges `[start, end)`, respecting quotes, doubled-quote escapes,
 * PostgreSQL `$tag$...$tag$` dollar-quoting, nested block comments, dialect rules,
 * SQLite/MySQL/PG compound blocks (`CREATE TRIGGER/PROCEDURE/FUNCTION ... BEGIN ... END`,
 * nested `CASE ... END`, MySQL `IF/LOOP/WHILE/REPEAT ... END ...`), and MySQL `DELIMITER`.
 */
export function splitSqlStatementsWithRanges(
  sql: string,
  dialect?: string | null
): SqlStatementRange[] {
  const d = normalizeSqlDialect(dialect);
  const ranges: SqlStatementRange[] = [];
  let start = 0;
  let hasCodeToken = false;
  let inSingle = false;
  let singleBackslashEscape = false;
  let inDouble = false;
  let inBacktick = false;
  let inBracket = false;
  let inLine = false;
  let blockDepth = 0;
  let dollarTag: string | null = null;

  // Compound statement tracking (triggers, routines, events, BEGIN ATOMIC)
  let firstKeyword = "";
  let prevKeyword = "";
  let stmtIsCompoundDef = false;
  let compoundDepth = 0;
  let delimiter = ";";

  const resetStmtState = (nextStart: number) => {
    start = nextStart;
    hasCodeToken = false;
    firstKeyword = "";
    prevKeyword = "";
    stmtIsCompoundDef = false;
    compoundDepth = 0;
  };

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? "";

    if (inLine) {
      if (ch === "\n") inLine = false;
      continue;
    }
    if (blockDepth > 0) {
      if (d === "postgres" && ch === "/" && next === "*") {
        blockDepth++;
        i++;
      } else if (ch === "*" && next === "/") {
        blockDepth--;
        i++;
      }
      continue;
    }
    if (dollarTag !== null) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length - 1;
        dollarTag = null;
      }
      continue;
    }
    if (inSingle) {
      if (singleBackslashEscape && ch === "\\" && i + 1 < sql.length) {
        i++;
      } else if (ch === "'") {
        if (next === "'") {
          i++;
        } else {
          inSingle = false;
          singleBackslashEscape = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (next === '"') i++;
        else inDouble = false;
      }
      continue;
    }
    if (inBacktick) {
      if (ch === "`") {
        if (next === "`") i++;
        else inBacktick = false;
      }
      continue;
    }
    if (inBracket) {
      if (ch === "]") {
        inBracket = false;
      }
      continue;
    }

    // Comments
    if (ch === "-" && next === "-") {
      inLine = true;
      i++;
      continue;
    }
    if (ch === "#" && (d === "mysql" || (d === "generic" && next !== ">" && next !== "-"))) {
      inLine = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      // MySQL conditional execution comments `/*!40101 ... */` are executable SQL.
      if (sql[i + 2] === "!") {
        hasCodeToken = true;
      }
      blockDepth = 1;
      i++;
      continue;
    }

    // Quotes & PostgreSQL dollar quotes
    if (ch === "'") {
      hasCodeToken = true;
      inSingle = true;
      singleBackslashEscape =
        d === "mysql" || d === "generic" || (d === "postgres" && isPgEscapeSingleQuote(sql, i));
      continue;
    }
    if (ch === '"') {
      hasCodeToken = true;
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      hasCodeToken = true;
      inBacktick = true;
      continue;
    }
    if (ch === "[" && (d === "sqlite" || d === "generic")) {
      hasCodeToken = true;
      inBracket = true;
      continue;
    }
    if (ch === "$" && (d === "postgres" || d === "generic")) {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        hasCodeToken = true;
        dollarTag = tag;
        i += tag.length - 1;
        continue;
      }
    }

    // MySQL `DELIMITER <token>` directive at statement start
    if (
      !hasCodeToken &&
      (d === "mysql" || d === "generic") &&
      (ch === "D" || ch === "d") &&
      /^DELIMITER[ \t]+([^\r\n]+)/i.test(sql.slice(i))
    ) {
      const lineEnd = sql.indexOf("\n", i);
      const rawLine = lineEnd >= 0 ? sql.slice(i, lineEnd) : sql.slice(i);
      const m = rawLine.match(/^DELIMITER[ \t]+([^\s]+)/i);
      if (m && m[1]) {
        delimiter = m[1];
        i = lineEnd >= 0 ? lineEnd : sql.length - 1;
        resetStmtState(i + 1);
        continue;
      }
    }

    // Check active statement delimiter (only split when outside compound BEGIN...END blocks)
    if (
      compoundDepth === 0 &&
      sql.startsWith(delimiter, i)
    ) {
      const text = sql.slice(start, i).replace(/^\uFEFF/, "").trim();
      if (text && hasCodeToken) {
        ranges.push({ start, end: i + delimiter.length, text });
      }
      i += delimiter.length - 1;
      resetStmtState(i + 1);
      continue;
    }

    // Keyword scanner for compound blocks (CREATE TRIGGER/PROCEDURE/FUNCTION/EVENT ... BEGIN ... END)
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j]!)) j++;
      const word = sql.slice(i, j).toUpperCase();
      hasCodeToken = true;

      if (!firstKeyword) {
        firstKeyword = word;
      }
      if (
        firstKeyword === "CREATE" &&
        (word === "TRIGGER" || word === "PROCEDURE" || word === "FUNCTION" || word === "EVENT")
      ) {
        stmtIsCompoundDef = true;
      }

      if (stmtIsCompoundDef || compoundDepth > 0) {
        if (word === "BEGIN") {
          const ahead = peekNextWordUpper(sql, j, d);
          const isTxnStart =
            ahead.nextChar === ";" ||
            ahead.word === "TRANSACTION" ||
            ahead.word === "DEFERRED" ||
            ahead.word === "IMMEDIATE" ||
            ahead.word === "EXCLUSIVE" ||
            ahead.word === "WORK";
          if (!isTxnStart) {
            compoundDepth++;
          }
        } else if (word === "CASE" && compoundDepth > 0 && prevKeyword !== "END") {
          compoundDepth++;
        } else if (
          (d === "mysql" || d === "generic") &&
          compoundDepth > 0 &&
          prevKeyword !== "END" &&
          (word === "IF" || word === "LOOP" || word === "WHILE" || word === "REPEAT")
        ) {
          const ahead = peekNextWordUpper(sql, j, d);
          if (word === "IF") {
            // Exclude `IF(...)` function calls and `IF [NOT] EXISTS` DDL clauses
            if (ahead.nextChar !== "(" && ahead.word !== "EXISTS" && ahead.word !== "NOT") {
              compoundDepth++;
            }
          } else {
            compoundDepth++;
          }
        } else if (word === "END" && compoundDepth > 0) {
          compoundDepth--;
        }
      }

      prevKeyword = word;
      i = j - 1;
      continue;
    }

    if (ch !== "\uFEFF" && !/\s/.test(ch)) {
      hasCodeToken = true;
    }
  }

  const tail = sql.slice(start).replace(/^\uFEFF/, "").trim();
  if (tail && hasCodeToken) {
    ranges.push({ start, end: sql.length, text: tail });
  }
  return ranges;
}

/** Split a multi-statement SQL script into individual statements, ignoring semicolons inside quotes/comments */
export function splitSqlStatements(sql: string, dialect?: string | null): string[] {
  return splitSqlStatementsWithRanges(sql, dialect).map((r) => r.text);
}

/**
 * Given a full SQL script and cursor offset, returns the single statement enclosing the cursor.
 * Uses half-open `[start, end)` ranges so placing the cursor immediately after a `;` at the start
 * of the next statement (e.g. `SELECT 1;|SELECT 2;`) selects the next statement, while EOF after
 * the final statement cleanly selects the last statement.
 */
export function extractStatementAtCursor(
  sql: string,
  cursorOffset: number,
  dialect?: string | null
): string {
  const ranges = splitSqlStatementsWithRanges(sql, dialect);
  if (ranges.length === 0) {
    return sql.replace(/^\uFEFF/, "").trim();
  }
  const clamped = Math.max(0, Math.min(cursorOffset, sql.length));
  const hit = ranges.find((r) => clamped >= r.start && clamped < r.end);
  if (hit) return hit.text;

  if (clamped >= ranges[ranges.length - 1]!.end) {
    return ranges[ranges.length - 1]!.text;
  }
  if (clamped < ranges[0]!.start) {
    return ranges[0]!.text;
  }
  const nextStmt = ranges.find((r) => r.start >= clamped);
  return nextStmt?.text ?? ranges[ranges.length - 1]!.text;
}
