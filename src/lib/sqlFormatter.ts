import { SQL_KEYWORDS } from "./sqlHighlight";

const KEYWORD_SET = new Set(SQL_KEYWORDS);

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

/** Lightweight SQL formatter preserving string literals, quoted identifiers, and comments */
export function formatSql(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return input;

  // Tokenize while keeping strings, quoted idents, comments intact
  const rawTokens: { kind: "protected" | "word" | "symbol" | "ws"; text: string }[] = [];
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

    if ((ch === "-" && next === "-") || ch === "#") {
      let j = i + (ch === "#" ? 1 : 2);
      while (j < len && trimmed[j] !== "\n") j++;
      rawTokens.push({ kind: "protected", text: trimmed.slice(i, j) });
      i = j;
      continue;
    }

    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j + 1 < len && !(trimmed[j] === "*" && trimmed[j + 1] === "/")) j++;
      j = j + 1 < len ? j + 2 : len;
      rawTokens.push({ kind: "protected", text: trimmed.slice(i, j) });
      i = j;
      continue;
    }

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

  // Collapse whitespace tokens and rebuild formatted output
  const tokens = rawTokens.filter((t) => t.kind !== "ws");
  let out = "";
  let parenDepth = 0;

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    const prev = idx > 0 ? tokens[idx - 1] : null;
    const next = idx + 1 < tokens.length ? tokens[idx + 1] : null;

    if (tok.kind === "symbol") {
      if (tok.text === "(") {
        parenDepth++;
        if (prev && prev.kind === "word" && !KEYWORD_SET.has(prev.text)) {
          out += "(";
        } else {
          out += out.endsWith("\n") || out.endsWith(" ") || !out ? "(" : " (";
        }
      } else if (tok.text === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
        out = out.trimEnd() + ")";
      } else if (tok.text === ",") {
        out = out.trimEnd() + (parenDepth === 0 ? ",\n  " : ", ");
      } else if (tok.text === ";") {
        out = out.trimEnd() + ";\n\n";
      } else if (tok.text === ".") {
        out = out.trimEnd() + ".";
      } else {
        const noSpaceBefore = prev?.kind === "symbol" && (prev.text === "(" || prev.text === ".");
        out += noSpaceBefore || !out || out.endsWith("\n") ? tok.text : ` ${tok.text}`;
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
      out.endsWith(".");
    out += gluePrev ? tok.text : ` ${tok.text}`;

    if (tok.kind === "protected" && (tok.text.startsWith("--") || tok.text.startsWith("#"))) {
      if (next) out += "\n";
    }
  }

  return out.trim() + "\n";
}
