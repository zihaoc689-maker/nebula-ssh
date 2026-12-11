// Extracts & substitutes parameterized SQL placeholders (:param and {{param}})
// safely while ignoring string literals, comments, and Postgres `::type` casts.

export function extractSqlParams(sql: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = i + 1 < len ? sql[i + 1]! : "";

    // Skip single / double / backtick quoted strings
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < len) {
        if (sql[i] === "\\" && i + 1 < len) {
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
    if ((ch === "-" && next === "-") || ch === "#") {
      i += ch === "#" ? 1 : 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    // Skip block comments
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = i + 1 < len ? i + 2 : len;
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
  values: Record<string, string>
): string {
  const formatVal = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.toUpperCase() === "NULL") return "NULL";
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
    if (trimmed.toUpperCase() === "TRUE" || trimmed.toUpperCase() === "FALSE") {
      return trimmed.toUpperCase();
    }
    if ((trimmed.startsWith("'") && trimmed.endsWith("'")) && trimmed.length >= 2) {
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

    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      let j = i + 1;
      while (j < len) {
        if (sql[j] === "\\" && j + 1 < len) {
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

    if ((ch === "-" && next === "-") || ch === "#") {
      let j = i + (ch === "#" ? 1 : 2);
      while (j < len && sql[j] !== "\n") j++;
      out += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j + 1 < len && !(sql[j] === "*" && sql[j + 1] === "/")) j++;
      j = j + 1 < len ? j + 2 : len;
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

/** Split a multi-statement SQL script into individual statements, ignoring semicolons inside quotes/comments */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLine = false;
  let inBlock = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? "";
    if (inLine) {
      if (ch === "\n") inLine = false;
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\" && next) i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "-" && next === "-") {
      inLine = true;
      i++;
      continue;
    }
    if (ch === "#") {
      inLine = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      continue;
    }
    if (ch === ";") {
      const text = sql.slice(start, i).trim();
      if (text) out.push(text);
      start = i + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** Given a full SQL script and cursor offset, returns the single statement enclosing the cursor */
export function extractStatementAtCursor(sql: string, cursorOffset: number): string {
  const ranges: { start: number; end: number; text: string }[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLine = false;
  let inBlock = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? "";
    if (inLine) {
      if (ch === "\n") inLine = false;
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\" && next) i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "-" && next === "-") {
      inLine = true;
      i++;
      continue;
    }
    if (ch === "#") {
      inLine = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      continue;
    }
    if (ch === ";") {
      const text = sql.slice(start, i).trim();
      if (text) ranges.push({ start, end: i + 1, text });
      start = i + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) ranges.push({ start, end: sql.length, text: tail });

  const hit = ranges.find((r) => cursorOffset >= r.start && cursorOffset <= r.end);
  return hit?.text ?? ranges[ranges.length - 1]?.text ?? sql.trim();
}
