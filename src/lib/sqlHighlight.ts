import type { AppTheme } from "../types";
import { getTerminalScheme } from "./themes.ts";

export type SqlTokenType =
  | "keyword"
  | "function"
  | "type"
  | "string"
  | "ident"
  | "number"
  | "comment"
  | "operator"
  | "plain";

export interface SqlToken {
  type: SqlTokenType;
  text: string;
}

export interface SqlSyntaxPalette {
  keyword: string;
  function: string;
  type: string;
  string: string;
  ident: string;
  number: string;
  comment: string;
  operator: string;
  plain: string;
}

export const SQL_KEYWORDS: readonly string[] = [
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "TABLE",
  "VIEW",
  "INDEX",
  "DATABASE",
  "SCHEMA",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "OUTER",
  "CROSS",
  "ON",
  "USING",
  "AS",
  "DISTINCT",
  "ALL",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "ORDER",
  "BY",
  "GROUP",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "NEXT",
  "ROWS",
  "ONLY",
  "ASC",
  "DESC",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "TRUE",
  "FALSE",
  "LIKE",
  "ILIKE",
  "RLIKE",
  "REGEXP",
  "BETWEEN",
  "EXISTS",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "REFERENCES",
  "UNIQUE",
  "CHECK",
  "DEFAULT",
  "AUTO_INCREMENT",
  "CONSTRAINT",
  "CASCADE",
  "RESTRICT",
  "IF",
  "ADD",
  "COLUMN",
  "MODIFY",
  "CHANGE",
  "RENAME",
  "TO",
  "SHOW",
  "TABLES",
  "DATABASES",
  "COLUMNS",
  "DESCRIBE",
  "EXPLAIN",
  "ANALYZE",
  "WITH",
  "RECURSIVE",
  "OVER",
  "PARTITION",
  "WINDOW",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "TRANSACTION",
  "USE",
  "ENGINE",
  "CHARSET",
  "COLLATE",
  "COMMENT",
  "REPLACE",
  "DUPLICATE",
  "CONFLICT",
  "DO",
  "NOTHING",
  "RETURNING",
  "TOP",
  "PREWHERE",
  "FINAL",
  "SAMPLE",
  "FORMAT",
];

export const SQL_FUNCTIONS: readonly string[] = [
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "COALESCE",
  "IFNULL",
  "NULLIF",
  "CONCAT",
  "CONCAT_WS",
  "SUBSTRING",
  "SUBSTR",
  "LENGTH",
  "CHAR_LENGTH",
  "LOWER",
  "UPPER",
  "TRIM",
  "LTRIM",
  "RTRIM",
  "REPLACE",
  "LEFT",
  "RIGHT",
  "ROUND",
  "FLOOR",
  "CEIL",
  "ABS",
  "MOD",
  "CAST",
  "CONVERT",
  "NOW",
  "CURRENT_TIMESTAMP",
  "CURRENT_DATE",
  "DATE_FORMAT",
  "DATE_TRUNC",
  "DATEDIFF",
  "DATE_ADD",
  "DATE_SUB",
  "YEAR",
  "MONTH",
  "DAY",
  "HOUR",
  "MINUTE",
  "SECOND",
  "UNIX_TIMESTAMP",
  "FROM_UNIXTIME",
  "GROUP_CONCAT",
  "STRING_AGG",
  "ARRAY_AGG",
  "JSON_EXTRACT",
  "JSON_OBJECT",
  "JSON_ARRAY",
  "JSONB_BUILD_OBJECT",
  "ROW_NUMBER",
  "RANK",
  "DENSE_RANK",
  "LAG",
  "LEAD",
  "FIRST_VALUE",
  "LAST_VALUE",
  "UNIQ",
  "TOSTART",
  "TOSTRING",
  "TOINT64",
  "TODATE",
  "TODATETIME",
];

export const SQL_TYPES: readonly string[] = [
  "INT",
  "INTEGER",
  "BIGINT",
  "SMALLINT",
  "TINYINT",
  "INT8",
  "INT16",
  "INT32",
  "INT64",
  "UINT8",
  "UINT16",
  "UINT32",
  "UINT64",
  "FLOAT",
  "FLOAT32",
  "FLOAT64",
  "DOUBLE",
  "DECIMAL",
  "NUMERIC",
  "REAL",
  "BOOL",
  "BOOLEAN",
  "CHAR",
  "VARCHAR",
  "NVARCHAR",
  "TEXT",
  "MEDIUMTEXT",
  "LONGTEXT",
  "STRING",
  "BLOB",
  "BYTEA",
  "BINARY",
  "VARBINARY",
  "DATE",
  "TIME",
  "DATETIME",
  "DATETIME64",
  "TIMESTAMP",
  "TIMESTAMPTZ",
  "JSON",
  "JSONB",
  "UUID",
  "ENUM",
  "ARRAY",
  "MAP",
  "TUPLE",
  "NULLABLE",
];

const KEYWORD_SET = new Set(SQL_KEYWORDS);
const FUNCTION_SET = new Set(SQL_FUNCTIONS);
const TYPE_SET = new Set(SQL_TYPES);

export function getSqlSyntaxPalette(uiThemeId: AppTheme): SqlSyntaxPalette {
  const scheme = getTerminalScheme(uiThemeId);
  const t = scheme.theme;
  return {
    keyword: t.magenta ?? "var(--accent)",
    function: t.blue ?? "var(--accent)",
    type: t.cyan ?? "var(--accent)",
    string: t.green ?? "var(--success)",
    ident: t.yellow ?? "var(--warning)",
    number: t.red ?? "var(--warning)",
    comment: t.brightBlack ?? "var(--text-muted)",
    operator: t.cyan ?? "var(--text-secondary)",
    plain: t.foreground ?? "var(--text-primary)",
  };
}

export function tokenizeSql(code: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i]!;
    const next = i + 1 < len ? code[i + 1]! : "";

    // Line comment: -- or #
    if ((ch === "-" && next === "-") || ch === "#") {
      let j = i + (ch === "#" ? 1 : 2);
      while (j < len && code[j] !== "\n") j++;
      tokens.push({ type: "comment", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j + 1 < len && !(code[j] === "*" && code[j + 1] === "/")) j++;
      j = j + 1 < len ? j + 2 : len;
      tokens.push({ type: "comment", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (code[j] === "'") {
          if (j + 1 < len && code[j + 1] === "'") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      tokens.push({ type: "string", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Quoted identifier: `...` or "..."
    if (ch === "`" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          if (j + 1 < len && code[j + 1] === quote) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      tokens.push({ type: "ident", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Numbers (hex or decimal/float)
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(next))) {
      let j = i;
      if (ch === "0" && (next === "x" || next === "X")) {
        j += 2;
        while (j < len && /[0-9a-fA-F]/.test(code[j]!)) j++;
      } else {
        while (j < len && /[0-9]/.test(code[j]!)) j++;
        if (j < len && code[j] === ".") {
          j++;
          while (j < len && /[0-9]/.test(code[j]!)) j++;
        }
        if (j < len && (code[j] === "e" || code[j] === "E")) {
          j++;
          if (j < len && (code[j] === "+" || code[j] === "-")) j++;
          while (j < len && /[0-9]/.test(code[j]!)) j++;
        }
      }
      tokens.push({ type: "number", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Identifiers / Keywords / Functions / Types
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(code[j]!)) j++;
      const word = code.slice(i, j);
      const upper = word.toUpperCase();
      // Check if followed by '(' (skipping optional spaces) to treat as function
      let k = j;
      while (k < len && (code[k] === " " || code[k] === "\t")) k++;
      const followedByParen = k < len && code[k] === "(";

      let type: SqlTokenType = "plain";
      if (KEYWORD_SET.has(upper)) {
        type = "keyword";
      } else if (FUNCTION_SET.has(upper) || followedByParen) {
        type = "function";
      } else if (TYPE_SET.has(upper)) {
        type = "type";
      }
      tokens.push({ type, text: word });
      i = j;
      continue;
    }

    // Operators & punctuation
    if (/[=<>!+\-*/%|&^~:;,.()]/.test(ch)) {
      let j = i + 1;
      const two = ch + next;
      if (
        two === "<=" ||
        two === ">=" ||
        two === "<>" ||
        two === "!=" ||
        two === "||" ||
        two === "::" ||
        two === "->" ||
        two === "->>"
      ) {
        j = i + 2;
      }
      tokens.push({ type: "operator", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Whitespace or other characters: batch consecutive plain chars
    let j = i + 1;
    while (
      j < len &&
      !/[A-Za-z0-9_'"`\-/#=<>!+*%&|^~:;,.()]/.test(code[j]!)
    ) {
      j++;
    }
    tokens.push({ type: "plain", text: code.slice(i, j) });
    i = j;
  }

  return tokens;
}
