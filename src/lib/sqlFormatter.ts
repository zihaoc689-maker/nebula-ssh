import { SQL_KEYWORDS } from "./sqlHighlight.ts";

const KEYWORD_SET = new Set(SQL_KEYWORDS);

/** Keywords that can be directly followed by `(` with no space (types & SQL functions) */
const TIGHT_PAREN_WORDS = new Set([
  "VARCHAR",
  "NVARCHAR",
  "CHAR",
  "NCHAR",
  "VARBINARY",
  "BINARY",
  "INT",
  "INTEGER",
  "TINYINT",
  "SMALLINT",
  "MEDIUMINT",
  "BIGINT",
  "DECIMAL",
  "NUMERIC",
  "FLOAT",
  "DOUBLE",
  "REAL",
  "BIT",
  "ENUM",
  "SET",
  "DATETIME",
  "TIMESTAMP",
  "TIME",
  "YEAR",
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "COALESCE",
  "IFNULL",
  "NULLIF",
  "IF",
  "CAST",
  "CONVERT",
  "CONCAT",
  "SUBSTRING",
  "SUBSTR",
  "TRIM",
  "UPPER",
  "LOWER",
  "LENGTH",
  "CHAR_LENGTH",
  "ROUND",
  "FLOOR",
  "CEIL",
  "ABS",
  "NOW",
  "DATE_FORMAT",
  "JSON_EXTRACT",
  "JSON_OBJECT",
  "JSON_ARRAY",
  "ROW_NUMBER",
  "RANK",
  "DENSE_RANK",
  "GROUP_CONCAT",
  "STRING_AGG",
  "ARRAY_AGG",
  "EXISTS",
]);

const NEWLINE_BEFORE_MULTI = [
  "LEFT OUTER JOIN",
  "RIGHT OUTER JOIN",
  "FULL OUTER JOIN",
  "LEFT JOIN",
  "RIGHT JOIN",
  "INNER JOIN",
  "OUTER JOIN",
  "CROSS JOIN",
  "ORDER BY",
  "GROUP BY",
  "UNION ALL",
  "INSERT INTO",
  "DELETE FROM",
  "ON DUPLICATE KEY UPDATE",
];

const NEWLINE_BEFORE_SINGLE = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "JOIN",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "VALUES",
  "SET",
  "UNION",
  "EXCEPT",
  "INTERSECT",
  "RETURNING",
]);

const INDENT_NEWLINE_SINGLE = new Set(["AND", "OR", "ON"]);

// Ordered longest-first so 3-char operators match before 2-char prefixes
const MULTI_CHAR_OPS = [
  "<=>",
  "->>",
  "#>>",
  "!~*",
  "<<",
  ">>",
  "<=",
  ">=",
  "<>",
  "!=",
  ":=",
  "||",
  "&&",
  "::",
  "->",
  "#>",
  "@>",
  "<@",
  "?&",
  "?|",
  "~*",
  "!~",
];

const EXPLAINABLE_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "INSERT",
  "REPLACE",
  "UPDATE",
  "DELETE",
  "TABLE",
  "VALUES",
]);

export type SqlToken = {
  kind: "protected" | "word" | "number" | "operator" | "symbol" | "ws";
  text: string;
};

/** Extract the first meaningful SQL keyword (skipping leading whitespace and comments) */
export function extractFirstSqlKeyword(sql: string): string | null {
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i]!;
    const next = i + 1 < len ? sql[i + 1]! : "";
    if (/\s/.test(ch) || ch === "(") {
      i++;
      continue;
    }
    if ((ch === "-" && next === "-") || ch === "#") {
      i += ch === "#" ? 1 : 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = i + 1 < len ? i + 2 : len;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_]/.test(sql[j]!)) j++;
      return sql.slice(i, j).toUpperCase();
    }
    return null;
  }
  return null;
}

export function validateExplainSql(sql: string): {
  ok: boolean;
  alreadyExplain?: boolean;
  firstKeyword: string | null;
} {
  const kw = extractFirstSqlKeyword(sql);
  if (!kw) return { ok: false, firstKeyword: null };
  if (kw === "EXPLAIN") return { ok: true, alreadyExplain: true, firstKeyword: kw };
  return { ok: EXPLAINABLE_KEYWORDS.has(kw), firstKeyword: kw };
}

function tokenizeSql(trimmed: string): SqlToken[] {
  const rawTokens: SqlToken[] = [];
  let i = 0;
  const len = trimmed.length;

  while (i < len) {
    const ch = trimmed[i]!;
    const next = i + 1 < len ? trimmed[i + 1]! : "";

    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < len && /\s/.test(trimmed[j]!)) j++;
      rawTokens.push({ kind: "ws", text: " " });
      i = j;
      continue;
    }

    // Line comments
    if ((ch === "-" && next === "-") || ch === "#") {
      let j = i + (ch === "#" ? 1 : 2);
      while (j < len && trimmed[j] !== "\n") j++;
      rawTokens.push({ kind: "protected", text: trimmed.slice(i, j) });
      i = j;
      continue;
    }

    // Block comments
    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j + 1 < len && !(trimmed[j] === "*" && trimmed[j + 1] === "/")) j++;
      j = j + 1 < len ? j + 2 : len;
      rawTokens.push({ kind: "protected", text: trimmed.slice(i, j) });
      i = j;
      continue;
    }

    // Quoted strings & identifiers
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      let j = i + 1;
      while (j < len) {
        if (trimmed[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (trimmed[j] === q) {
          if (j + 1 < len && trimmed[j + 1] === q) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      rawTokens.push({ kind: "protected", text: trimmed.slice(i, j) });
      i = j;
      continue;
    }

    // Template placeholder `{{param}}`
    if (ch === "{" && next === "{") {
      const end = trimmed.indexOf("}}", i + 2);
      if (end >= 0) {
        rawTokens.push({ kind: "protected", text: trimmed.slice(i, end + 2) });
        i = end + 2;
        continue;
      }
    }

    // PostgreSQL dollar-quoted strings `$$...$$` / `$tag$...$tag$` or positional/named `$1` / `$param`
    if (ch === "$") {
      const dqMatch = /^\$[A-Za-z0-9_]*\$/.exec(trimmed.slice(i));
      if (dqMatch) {
        const tag = dqMatch[0]!;
        const end = trimmed.indexOf(tag, i + tag.length);
        const stop = end >= 0 ? end + tag.length : len;
        rawTokens.push({ kind: "protected", text: trimmed.slice(i, stop) });
        i = stop;
        continue;
      }
      const dollarParam = /^\$(?:\d+|[A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed.slice(i));
      if (dollarParam) {
        rawTokens.push({ kind: "protected", text: dollarParam[0]! });
        i += dollarParam[0]!.length;
        continue;
      }
    }

    // Multi-char operators (checked BEFORE single-char `:param` / `@param` so `::`, `:=`, `@>` stay operators)
    const matchedOpBefore = MULTI_CHAR_OPS.find((op) => trimmed.startsWith(op, i));
    if (matchedOpBefore) {
      rawTokens.push({ kind: "operator", text: matchedOpBefore });
      i += matchedOpBefore.length;
      continue;
    }

    // Named parameter placeholders `:param` / `@param` / `@@sys_var`
    if (ch === ":" && /[A-Za-z_]/.test(next)) {
      let j = i + 2;
      while (j < len && /[A-Za-z0-9_]/.test(trimmed[j]!)) j++;
      rawTokens.push({ kind: "protected", text: trimmed.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === "@" && (next === "@" || /[A-Za-z_]/.test(next))) {
      let j = i + 1;
      if (trimmed[j] === "@") j++;
      if (j < len && /[A-Za-z_]/.test(trimmed[j]!)) {
        j++;
        while (j < len && /[A-Za-z0-9_.]/.test(trimmed[j]!)) j++;
        rawTokens.push({ kind: "protected", text: trimmed.slice(i, j) });
        i = j;
        continue;
      }
    }

    // Prefixed string/binary literals: x'41', X'41', b'101', e'...', n'...', u&'...', _utf8mb4'...'
    if (/[A-Za-z_]/.test(ch)) {
      const prefixMatch = /^(?:[xXbBeEnN]|[uU]&|_[A-Za-z0-9_]+)(?=')/.exec(trimmed.slice(i));
      if (prefixMatch) {
        const prefixLen = prefixMatch[0]!.length;
        let j = i + prefixLen + 1;
        while (j < len) {
          if (trimmed[j] === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (trimmed[j] === "'") {
            if (j + 1 < len && trimmed[j + 1] === "'") {
              j += 2;
              continue;
            }
            j++;
            break;
          }
          j++;
        }
        rawTokens.push({ kind: "protected", text: trimmed.slice(i, j) });
        i = j;
        continue;
      }
    }

    // Numbers (integers, decimals, scientific notation, hex literals)
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      if (ch === "0" && (next === "x" || next === "X")) {
        j += 1;
        while (j < len && /[0-9A-Fa-f]/.test(trimmed[j]!)) j++;
      } else {
        while (j < len && /[0-9]/.test(trimmed[j]!)) j++;
        if (j < len && trimmed[j] === "." && j + 1 < len && /[0-9]/.test(trimmed[j + 1]!)) {
          j++;
          while (j < len && /[0-9]/.test(trimmed[j]!)) j++;
        }
        if (j < len && (trimmed[j] === "e" || trimmed[j] === "E")) {
          let k = j + 1;
          if (k < len && (trimmed[k] === "+" || trimmed[k] === "-")) k++;
          if (k < len && /[0-9]/.test(trimmed[k]!)) {
            j = k + 1;
            while (j < len && /[0-9]/.test(trimmed[j]!)) j++;
          }
        }
      }
      rawTokens.push({ kind: "number", text: trimmed.slice(i, j) });
      i = j;
      continue;
    }

    // Words / identifiers / keywords
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(trimmed[j]!)) j++;
      const word = trimmed.slice(i, j);
      const upper = word.toUpperCase();
      rawTokens.push({
        kind: "word",
        text: KEYWORD_SET.has(upper) ? upper : word,
      });
      i = j;
      continue;
    }

    rawTokens.push({ kind: "symbol", text: ch });
    i++;
  }

  return rawTokens;
}

/** Detect whether an opening `(` at `idx` starts a CREATE TABLE (...) definition block */
function isCreateTableBlockStart(tokens: SqlToken[], idx: number): boolean {
  // Scan backwards within the current statement for CREATE [TEMPORARY] TABLE before any '(' or ';'
  let sawTable = false;
  for (let k = idx - 1; k >= 0; k--) {
    const t = tokens[k]!;
    if (t.kind === "symbol" && (t.text === ";" || t.text === "(" || t.text === ")")) {
      return false;
    }
    if (t.kind === "word") {
      if (t.text === "TABLE") {
        sawTable = true;
      } else if (t.text === "CREATE" && sawTable) {
        return true;
      } else if (
        sawTable &&
        t.text !== "TEMPORARY" &&
        t.text !== "TEMP" &&
        t.text !== "OR" &&
        t.text !== "REPLACE"
      ) {
        // Still scanning header tokens like IF NOT EXISTS or schema.table
      }
    }
  }
  return false;
}

/** Check if we are in the table-options tail after `CREATE TABLE (...)` (e.g. ENGINE=InnoDB) */
const TABLE_OPTION_KEYS = new Set([
  "ENGINE",
  "AUTO_INCREMENT",
  "CHARSET",
  "COLLATE",
  "ROW_FORMAT",
  "COMMENT",
  "KEY_BLOCK_SIZE",
  "PACK_KEYS",
  "STATS_PERSISTENT",
]);

/** Lightweight SQL formatter preserving strings, quoted identifiers, numbers, comments & DDL blocks */
export function formatSql(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return input;

  const tokens = tokenizeSql(trimmed).filter((t) => t.kind !== "ws");
  let out = "";
  const parenStack: ("ddlBlock" | "inline")[] = [];

  const isLineCommentToken = (t: SqlToken | null | undefined): boolean =>
    Boolean(t && t.kind === "protected" && (t.text.startsWith("--") || t.text.startsWith("#")));

  // Preserve the mandatory newline terminating a `--` or `#` line comment so punctuation
  // like `,`, `)`, `;`, `.`, `=`, `::` is never pulled back into the comment line (#17).
  const trimBeforePunctuation = (current: string, prevTok: SqlToken | null | undefined): string => {
    if (isLineCommentToken(prevTok)) {
      const withoutSpaces = current.replace(/[ \t]+$/, "");
      return withoutSpaces.endsWith("\n") ? withoutSpaces : `${withoutSpaces}\n`;
    }
    return current.trimEnd();
  };

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    const prev = idx > 0 ? tokens[idx - 1] : null;
    const next = idx + 1 < tokens.length ? tokens[idx + 1] : null;
    const parenDepth = parenStack.length;
    const inDirectDdlBlock = parenDepth === 1 && parenStack[0] === "ddlBlock";

    if (tok.kind === "symbol") {
      if (tok.text === "(") {
        if (parenDepth === 0 && isCreateTableBlockStart(tokens, idx)) {
          parenStack.push("ddlBlock");
          out = trimBeforePunctuation(out, prev) + (isLineCommentToken(prev) ? "(\n  " : " (\n  ");
        } else {
          parenStack.push("inline");
          const tightBefore =
            prev &&
            prev.kind === "word" &&
            (!KEYWORD_SET.has(prev.text) || TIGHT_PAREN_WORDS.has(prev.text));
          if (tightBefore) {
            out += "(";
          } else {
            out += out.endsWith("\n") || out.endsWith(" ") || !out ? "(" : " (";
          }
        }
      } else if (tok.text === ")") {
        const popped = parenStack.pop();
        if (popped === "ddlBlock") {
          out = trimBeforePunctuation(out, prev) + (isLineCommentToken(prev) ? ")" : "\n)");
        } else {
          out = trimBeforePunctuation(out, prev) + ")";
        }
      } else if (tok.text === ",") {
        if (parenDepth === 0 || inDirectDdlBlock) {
          out = trimBeforePunctuation(out, prev) + ",\n  ";
        } else {
          out = trimBeforePunctuation(out, prev) + ", ";
        }
      } else if (tok.text === ";") {
        parenStack.length = 0;
        out = trimBeforePunctuation(out, prev) + ";\n\n";
      } else if (tok.text === ".") {
        out = trimBeforePunctuation(out, prev) + ".";
      } else if (
        tok.text === "=" &&
        parenDepth === 0 &&
        prev?.kind === "word" &&
        TABLE_OPTION_KEYS.has(prev.text.toUpperCase())
      ) {
        // Keep MySQL table options compact: ENGINE=InnoDB AUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4
        out = trimBeforePunctuation(out, prev) + "=";
      } else {
        const noSpaceBefore =
          (prev?.kind === "symbol" && (prev.text === "(" || prev.text === ".")) ||
          !out ||
          out.endsWith("\n") ||
          out.endsWith("  ");
        out += noSpaceBefore ? tok.text : ` ${tok.text}`;
      }
      continue;
    }

    if (tok.kind === "operator") {
      if (tok.text === "::") {
        out = trimBeforePunctuation(out, prev) + "::";
      } else {
        const noSpaceBefore = !out || out.endsWith("\n") || out.endsWith("  ") || out.endsWith("(");
        out += noSpaceBefore ? tok.text : ` ${tok.text}`;
      }
      continue;
    }

    // Check multi-word clauses at top level
    if (tok.kind === "word" && parenDepth === 0) {
      let matchedMulti: string | null = null;
      let matchedWords = 0;
      for (const phrase of NEWLINE_BEFORE_MULTI) {
        const parts = phrase.split(" ");
        if (idx + parts.length <= tokens.length) {
          let ok = true;
          for (let k = 0; k < parts.length; k++) {
            if (tokens[idx + k]?.kind !== "word" || tokens[idx + k]?.text !== parts[k]) {
              ok = false;
              break;
            }
          }
          if (ok) {
            matchedMulti = phrase;
            matchedWords = parts.length;
            break;
          }
        }
      }

      if (matchedMulti) {
        if (out.trim().length > 0 && !out.endsWith("\n\n")) {
          out = out.trimEnd() + "\n";
        }
        out += matchedMulti;
        idx += matchedWords - 1;
        continue;
      }

      if (NEWLINE_BEFORE_SINGLE.has(tok.text)) {
        if (out.trim().length > 0 && !out.endsWith("\n\n")) {
          out = out.trimEnd() + "\n";
        }
        out += tok.text;
        if (tok.text === "SELECT") {
          out += "\n  ";
        }
        continue;
      }

      if (INDENT_NEWLINE_SINGLE.has(tok.text)) {
        out = out.trimEnd() + `\n  ${tok.text}`;
        continue;
      }
    }

    const gluePrev =
      !out ||
      out.endsWith("\n") ||
      out.endsWith("  ") ||
      out.endsWith("(") ||
      out.endsWith(".") ||
      out.endsWith("::") ||
      (prev?.kind === "symbol" &&
        prev.text === "=" &&
        out.endsWith("=") &&
        parenDepth === 0);
    out += gluePrev ? tok.text : ` ${tok.text}`;

    if (tok.kind === "protected" && (tok.text.startsWith("--") || tok.text.startsWith("#"))) {
      if (next) out += "\n";
    }
  }

  return out.trim() + "\n";
}
