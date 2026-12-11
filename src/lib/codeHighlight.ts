import type { AppTheme } from "../types";
import { getTerminalScheme } from "./themes";

export type CodeTokenType =
  | "keyword"
  | "string"
  | "number"
  | "comment"
  | "key"
  | "tag"
  | "plain";

export interface CodeToken {
  type: CodeTokenType;
  text: string;
}

export type CodeLang =
  | "json"
  | "yaml"
  | "shell"
  | "sql"
  | "js"
  | "python"
  | "conf"
  | "markup"
  | "plain";

export function detectCodeLang(fileName: string): CodeLang {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".json") || lower.endsWith(".jsonc")) return "json";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "yaml";
  if (
    lower.endsWith(".sh") ||
    lower.endsWith(".bash") ||
    lower.endsWith(".zsh") ||
    lower === ".bashrc" ||
    lower === ".zshrc" ||
    lower === ".profile"
  ) {
    return "shell";
  }
  if (lower.endsWith(".sql")) return "sql";
  if (
    lower.endsWith(".js") ||
    lower.endsWith(".ts") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".rs") ||
    lower.endsWith(".go") ||
    lower.endsWith(".java") ||
    lower.endsWith(".c") ||
    lower.endsWith(".cpp")
  ) {
    return "js";
  }
  if (lower.endsWith(".py")) return "python";
  if (
    lower.endsWith(".conf") ||
    lower.endsWith(".ini") ||
    lower.endsWith(".toml") ||
    lower.endsWith(".env") ||
    lower.endsWith(".cfg") ||
    lower.endsWith(".service") ||
    lower === "dockerfile" ||
    lower === "nginx.conf"
  ) {
    return "conf";
  }
  if (lower.endsWith(".xml") || lower.endsWith(".html") || lower.endsWith(".svg")) return "markup";
  return "plain";
}

export function getCodePalette(uiTheme: AppTheme): Record<CodeTokenType, string> {
  const t = getTerminalScheme(uiTheme).theme;
  return {
    keyword: t.magenta ?? "var(--accent)",
    string: t.green ?? "var(--success)",
    number: t.red ?? "var(--warning)",
    comment: t.brightBlack ?? "var(--text-muted)",
    key: t.cyan ?? "var(--accent)",
    tag: t.blue ?? "var(--accent)",
    plain: t.foreground ?? "var(--text-primary)",
  };
}

const GENERIC_KW = new Set([
  "if",
  "else",
  "elif",
  "fi",
  "then",
  "for",
  "while",
  "do",
  "done",
  "case",
  "esac",
  "in",
  "function",
  "def",
  "class",
  "return",
  "import",
  "from",
  "export",
  "default",
  "const",
  "let",
  "var",
  "fn",
  "pub",
  "struct",
  "enum",
  "impl",
  "async",
  "await",
  "try",
  "catch",
  "except",
  "finally",
  "true",
  "false",
  "null",
  "None",
  "True",
  "False",
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "UPDATE",
  "DELETE",
  "CREATE",
  "TABLE",
  "LIMIT",
  "ORDER",
  "GROUP",
  "BY",
  "JOIN",
  "AND",
  "OR",
  "server",
  "location",
  "upstream",
  "http",
  "listen",
  "proxy_pass",
  "root",
  "include",
  "FROM",
  "RUN",
  "COPY",
  "WORKDIR",
  "ENV",
  "EXPOSE",
  "CMD",
  "ENTRYPOINT",
]);

export function tokenizeCode(code: string, lang: CodeLang): CodeToken[] {
  if (lang === "plain") return [{ type: "plain", text: code }];
  const tokens: CodeToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i]!;
    const next = i + 1 < len ? code[i + 1]! : "";

    // Hash or double-slash or -- comments
    if (
      (ch === "#" && (lang === "shell" || lang === "yaml" || lang === "python" || lang === "conf")) ||
      (ch === "/" && next === "/" && (lang === "js" || lang === "json")) ||
      (ch === "-" && next === "-" && lang === "sql")
    ) {
      let j = i + 1;
      while (j < len && code[j] !== "\n") j++;
      tokens.push({ type: "comment", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Block comments /* ... */
    if (ch === "/" && next === "*" && (lang === "js" || lang === "sql")) {
      let j = i + 2;
      while (j + 1 < len && !(code[j] === "*" && code[j + 1] === "/")) j++;
      j = j + 1 < len ? j + 2 : len;
      tokens.push({ type: "comment", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'" || (ch === "`" && lang === "js")) {
      const q = ch;
      let j = i + 1;
      while (j < len && code[j] !== "\n") {
        if (code[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (code[j] === q) {
          j++;
          break;
        }
        j++;
      }
      const str = code.slice(i, j);
      // In JSON, `"key":` -> highlight as key
      let k = j;
      while (k < len && (code[k] === " " || code[k] === "\t")) k++;
      const isJsonKey = lang === "json" && q === '"' && code[k] === ":";
      tokens.push({ type: isJsonKey ? "key" : "string", text: str });
      i = j;
      continue;
    }

    // Markup tags
    if (lang === "markup" && ch === "<") {
      let j = i + 1;
      while (j < len && code[j] !== ">" && code[j] !== "\n") j++;
      if (j < len && code[j] === ">") j++;
      tokens.push({ type: "tag", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[0-9._xXa-fA-F]/.test(code[j]!)) j++;
      tokens.push({ type: "number", text: code.slice(i, j) });
      i = j;
      continue;
    }

    // Words / Keys / Keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$-]/.test(code[j]!)) j++;
      const word = code.slice(i, j);
      let k = j;
      while (k < len && (code[k] === " " || code[k] === "\t")) k++;
      const isYamlOrConfKey =
        (lang === "yaml" || lang === "conf") && (code[k] === ":" || code[k] === "=");
      if (ch === "$" && lang === "shell") {
        tokens.push({ type: "key", text: word });
      } else if (isYamlOrConfKey) {
        tokens.push({ type: "key", text: word });
      } else if (GENERIC_KW.has(word) || (lang === "sql" && GENERIC_KW.has(word.toUpperCase()))) {
        tokens.push({ type: "keyword", text: word });
      } else {
        tokens.push({ type: "plain", text: word });
      }
      i = j;
      continue;
    }

    // Batch plain chars
    let j = i + 1;
    while (j < len && !/[A-Za-z0-9_$"'\`#/\-<]/.test(code[j]!)) j++;
    tokens.push({ type: "plain", text: code.slice(i, j) });
    i = j;
  }

  return tokens;
}
