import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Replace, Search, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import {
  getSqlSyntaxPalette,
  SQL_FUNCTIONS,
  SQL_KEYWORDS,
  SQL_TYPES,
  tokenizeSql,
} from "../../lib/sqlHighlight";
import { extractStatementAtCursor } from "../../lib/sqlParams";
import { useAppStore } from "../../store/useAppStore";
import type { DbColumnInfo, DbEngine, DbObjectItem } from "../../types";

type SuggestionKind = "table" | "column" | "function" | "keyword" | "type";

interface SqlSuggestion {
  label: string;
  insertText: string;
  kind: SuggestionKind;
  detail?: string;
  score: number;
}

interface SqlCodeEditorProps {
  value: string;
  onChange: (next: string) => void;
  onExecute: (selectedSql?: string) => void;
  executing?: boolean;
  onSelectionChange?: (selectedSql: string) => void;
  placeholder?: string;
  fontSizePx: number;
  engine: DbEngine;
  tables: DbObjectItem[];
  activeTableName?: string | null;
  activeTableColumns: DbColumnInfo[];
  onRequestTableColumns?: (tableName: string) => Promise<DbColumnInfo[]>;
}

const TABLE_CONTEXT_KEYWORDS = new Set([
  "FROM",
  "JOIN",
  "INTO",
  "UPDATE",
  "TABLE",
  "TRUNCATE",
  "DESCRIBE",
  "DESC",
]);

const COLUMN_CONTEXT_KEYWORDS = new Set([
  "SELECT",
  "WHERE",
  "AND",
  "OR",
  "ON",
  "SET",
  "BY",
  "HAVING",
  "DISTINCT",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
]);

/** Extract simple `FROM/JOIN [schema.]tableName [AS] alias` pairs from the SQL text */
function extractTableAliases(sql: string): Map<string, string> {
  const map = new Map<string, string>();
  const re =
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:[`"]?[A-Za-z_][A-Za-z0-9_$]*[`"]?\.)?[`"]?([A-Za-z_][A-Za-z0-9_$]*)[`"]?(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_$]*))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const tbl = m[1];
    const alias = m[2];
    if (!tbl) continue;
    map.set(tbl.toLowerCase(), tbl);
    if (alias) {
      const upperAlias = alias.toUpperCase();
      if (
        !TABLE_CONTEXT_KEYWORDS.has(upperAlias) &&
        !COLUMN_CONTEXT_KEYWORDS.has(upperAlias) &&
        upperAlias !== "INNER" &&
        upperAlias !== "LEFT" &&
        upperAlias !== "RIGHT" &&
        upperAlias !== "FULL" &&
        upperAlias !== "OUTER" &&
        upperAlias !== "CROSS" &&
        upperAlias !== "ORDER" &&
        upperAlias !== "GROUP" &&
        upperAlias !== "LIMIT" &&
        upperAlias !== "OFFSET" &&
        upperAlias !== "UNION"
      ) {
        map.set(alias.toLowerCase(), tbl);
      }
    }
  }
  return map;
}

function getPreviousKeyword(textBeforeToken: string): string {
  const cleaned = textBeforeToken
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trimEnd();
  // Strip trailing comma to inherit SELECT/GROUP BY context
  const noComma = cleaned.replace(/,\s*$/, "").trimEnd();
  const match = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(noComma);
  return match?.[1]?.toUpperCase() ?? "";
}

export const SqlCodeEditor: React.FC<SqlCodeEditorProps> = ({
  value,
  onChange,
  onExecute,
  executing = false,
  onSelectionChange,
  placeholder,
  fontSizePx,
  engine,
  tables,
  activeTableName,
  activeTableColumns,
  onRequestTableColumns,
}) => {
  const { t } = useI18n();
  const uiTheme = useAppStore((s) => s.settings.theme);
  const palette = useMemo(() => getSqlSyntaxPalette(uiTheme), [uiTheme]);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const popupListRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [caretPos, setCaretPos] = useState(0);
  const [popupOpen, setPopupOpen] = useState(false);
  const [forceOpen, setForceOpen] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [dotColumns, setDotColumns] = useState<Record<string, DbColumnInfo[]>>({});
  const requestedTablesRef = useRef<Set<string>>(new Set());

  // Inline Find & Replace state (Ctrl+H / Ctrl+F inside SQL editor)
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findMatchIdx, setFindMatchIdx] = useState(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  const findMatches = useMemo(() => {
    if (!findOpen || !findQuery) return [] as { start: number; end: number }[];
    const haystack = findCaseSensitive ? value : value.toLowerCase();
    const needle = findCaseSensitive ? findQuery : findQuery.toLowerCase();
    const out: { start: number; end: number }[] = [];
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, pos);
      if (idx < 0) break;
      out.push({ start: idx, end: idx + needle.length });
      pos = idx + Math.max(1, needle.length);
      if (out.length >= 1000) break;
    }
    return out;
  }, [findOpen, findQuery, findCaseSensitive, value]);

  const jumpToMatch = useCallback(
    (idx: number) => {
      if (findMatches.length === 0) return;
      const wrapped = ((idx % findMatches.length) + findMatches.length) % findMatches.length;
      setFindMatchIdx(wrapped);
      const m = findMatches[wrapped]!;
      const ta = textareaRef.current;
      if (ta) {
        ta.focus();
        ta.setSelectionRange(m.start, m.end);
      }
    },
    [findMatches]
  );

  const handleReplaceCurrent = () => {
    if (findMatches.length === 0) return;
    const clamped = Math.min(findMatchIdx, findMatches.length - 1);
    const m = findMatches[clamped]!;
    const next = `${value.slice(0, m.start)}${replaceText}${value.slice(m.end)}`;
    onChange(next);
  };

  const handleReplaceAll = () => {
    if (!findQuery || findMatches.length === 0) return;
    let out = "";
    let last = 0;
    for (const m of findMatches) {
      out += value.slice(last, m.start) + replaceText;
      last = m.end;
    }
    out += value.slice(last);
    onChange(out);
    setFindMatchIdx(0);
  };

  const toggleLineComment = (ta: HTMLTextAreaElement) => {
    const start = ta.selectionStart ?? 0;
    const end = ta.selectionEnd ?? 0;
    const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const nextNl = value.indexOf("\n", end);
    const lineEnd = nextNl === -1 ? value.length : nextNl;
    const block = value.slice(lineStart, lineEnd);
    const lines = block.split("\n");
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const allCommented =
      nonEmpty.length > 0 && nonEmpty.every((l) => /^\s*--/.test(l));
    const toggled = lines.map((line) => {
      if (allCommented) {
        return line.replace(/^(\s*)--\s?/, "$1");
      }
      return line.trim().length === 0 ? line : `-- ${line}`;
    });
    const replaced = toggled.join("\n");
    const next = `${value.slice(0, lineStart)}${replaced}${value.slice(lineEnd)}`;
    onChange(next);
    const nextEnd = lineStart + replaced.length;
    setCaretPos(nextEnd);
    requestAnimationFrame(() => {
      ta.setSelectionRange(lineStart, nextEnd);
    });
  };

  const lineHeightPx = Math.round(fontSizePx * 1.55);
  const tokens = useMemo(() => tokenizeSql(value), [value]);
  const lineCount = useMemo(() => Math.max(1, value.split("\n").length), [value]);

  const tableAliases = useMemo(() => extractTableAliases(value), [value]);

  // Analyze token at caret
  const caretContext = useMemo(() => {
    const before = value.slice(0, caretPos);
    // Match optional `tableOrAlias.` + prefix word
    const dotMatch = /([A-Za-z_][A-Za-z0-9_$]*)\.([A-Za-z0-9_$]*)$/.exec(before);
    if (dotMatch) {
      const qualifier = dotMatch[1] ?? "";
      const prefix = dotMatch[2] ?? "";
      return {
        mode: "dot" as const,
        qualifier,
        prefix,
        replaceStart: caretPos - prefix.length,
        prevKeyword: "",
      };
    }
    const wordMatch = /([A-Za-z_][A-Za-z0-9_$]*)$/.exec(before);
    const prefix = wordMatch?.[1] ?? "";
    const replaceStart = caretPos - prefix.length;
    const prevKeyword = getPreviousKeyword(before.slice(0, replaceStart));
    return {
      mode: "word" as const,
      qualifier: "",
      prefix,
      replaceStart,
      prevKeyword,
    };
  }, [value, caretPos]);

  // Lazily fetch columns for dot-qualified table or referenced table
  const resolvedDotTable = useMemo(() => {
    if (caretContext.mode !== "dot" || !caretContext.qualifier) return null;
    const lower = caretContext.qualifier.toLowerCase();
    const fromAlias = tableAliases.get(lower);
    if (fromAlias) return fromAlias;
    const exact = tables.find((tbl) => tbl.name.toLowerCase() === lower);
    return exact?.name ?? null;
  }, [caretContext, tableAliases, tables]);

  useEffect(() => {
    if (!resolvedDotTable || !onRequestTableColumns) return;
    const key = resolvedDotTable.toLowerCase();
    if (
      activeTableName &&
      activeTableName.toLowerCase() === key &&
      activeTableColumns.length > 0
    ) {
      return;
    }
    if (dotColumns[key] || requestedTablesRef.current.has(key)) return;
    requestedTablesRef.current.add(key);
    void onRequestTableColumns(resolvedDotTable)
      .then((cols) => {
        setDotColumns((prev) => ({ ...prev, [key]: cols }));
      })
      .catch(() => {
        requestedTablesRef.current.delete(key);
      });
  }, [resolvedDotTable, onRequestTableColumns, activeTableName, activeTableColumns, dotColumns]);

  // Build ranked completion candidates
  const suggestions = useMemo<SqlSuggestion[]>(() => {
    const prefix = caretContext.prefix;
    const lowerPrefix = prefix.toLowerCase();

    if (caretContext.mode === "word" && !forceOpen && prefix.length === 0) {
      return [];
    }

    const items: SqlSuggestion[] = [];
    const seen = new Set<string>();

    const matchScore = (candidate: string, baseBoost: number): number | null => {
      if (!lowerPrefix) return baseBoost;
      const lowerCand = candidate.toLowerCase();
      if (lowerCand === lowerPrefix) return null; // already typed completely
      if (lowerCand.startsWith(lowerPrefix)) return baseBoost + 100 - candidate.length * 0.1;
      if (lowerCand.includes(lowerPrefix)) return baseBoost + 40 - candidate.length * 0.1;
      return null;
    };

    const pushItem = (
      label: string,
      insertText: string,
      kind: SuggestionKind,
      baseBoost: number,
      detail?: string
    ) => {
      const dedupeKey = `${kind}:${label.toLowerCase()}`;
      if (seen.has(dedupeKey)) return;
      const score = matchScore(label, baseBoost);
      if (score === null) return;
      seen.add(dedupeKey);
      items.push({ label, insertText, kind, detail, score });
    };

    // Dot mode: suggest columns of the qualified table
    if (caretContext.mode === "dot") {
      const targetTable = resolvedDotTable;
      let cols: DbColumnInfo[] = [];
      if (targetTable) {
        const lower = targetTable.toLowerCase();
        if (activeTableName && activeTableName.toLowerCase() === lower) {
          cols = activeTableColumns;
        } else if (dotColumns[lower]) {
          cols = dotColumns[lower]!;
        }
      }
      if (cols.length === 0 && activeTableColumns.length > 0 && !targetTable) {
        cols = activeTableColumns;
      }
      for (const c of cols) {
        pushItem(c.name, c.name, "column", 300, c.dataType);
      }
      items.sort((a, b) => b.score - a.score);
      return items.slice(0, 30);
    }

    const inTableCtx = TABLE_CONTEXT_KEYWORDS.has(caretContext.prevKeyword);
    const inColCtx = COLUMN_CONTEXT_KEYWORDS.has(caretContext.prevKeyword);

    // Tables / Views
    const tableBoost = inTableCtx ? 260 : 120;
    for (const tbl of tables) {
      pushItem(tbl.name, tbl.name, "table", tableBoost, tbl.kind);
    }

    // Active table & referenced table columns
    const colBoost = inColCtx ? 240 : 140;
    for (const c of activeTableColumns) {
      pushItem(
        c.name,
        c.name,
        "column",
        colBoost,
        activeTableName ? `${activeTableName} · ${c.dataType}` : c.dataType
      );
    }
    for (const [tblKey, cols] of Object.entries(dotColumns)) {
      for (const c of cols) {
        pushItem(c.name, c.name, "column", colBoost - 15, `${tblKey} · ${c.dataType}`);
      }
    }

    // SQL Functions
    const fnBoost = inColCtx ? 150 : 90;
    for (const fn of SQL_FUNCTIONS) {
      pushItem(fn, `${fn}()`, "function", fnBoost, "func");
    }

    // SQL Keywords
    const kwBoost = inTableCtx ? 60 : 130;
    for (const kw of SQL_KEYWORDS) {
      pushItem(kw, kw, "keyword", kwBoost, "SQL");
    }

    // SQL Types
    for (const tp of SQL_TYPES) {
      pushItem(tp, tp, "type", 70, "type");
    }

    items.sort((a, b) => b.score - a.score);
    return items.slice(0, 28);
  }, [
    caretContext,
    forceOpen,
    resolvedDotTable,
    tables,
    activeTableName,
    activeTableColumns,
    dotColumns,
  ]);

  // Keep selected index valid
  useEffect(() => {
    setSelectedIdx(0);
  }, [caretContext.prefix, caretContext.mode, caretContext.qualifier, suggestions.length]);

  // Auto scroll active item in completion dropdown
  useEffect(() => {
    if (!popupOpen || !popupListRef.current) return;
    const el = popupListRef.current.children[selectedIdx] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIdx, popupOpen]);

  const showPopup = popupOpen && suggestions.length > 0;

  const syncScroll = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    if (preRef.current) {
      preRef.current.scrollTop = ta.scrollTop;
      preRef.current.scrollLeft = ta.scrollLeft;
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = ta.scrollTop;
    }
  }, []);

  const acceptSuggestion = useCallback(
    (item: SqlSuggestion) => {
      const ta = textareaRef.current;
      const start = caretContext.replaceStart;
      const before = value.slice(0, start);
      const after = value.slice(caretPos);
      const nextValue = `${before}${item.insertText}${after}`;
      const nextCaret =
        item.kind === "function" && item.insertText.endsWith("()")
          ? start + item.insertText.length - 1
          : start + item.insertText.length;

      onChange(nextValue);
      setPopupOpen(false);
      setForceOpen(false);
      setCaretPos(nextCaret);
      requestAnimationFrame(() => {
        if (ta) {
          ta.focus();
          ta.setSelectionRange(nextCaret, nextCaret);
          syncScroll();
        }
      });
    },
    [caretContext.replaceStart, caretPos, onChange, syncScroll, value]
  );

  // Calculate popup position near caret
  const popupCoords = useMemo(() => {
    const before = value.slice(0, caretPos);
    const lines = before.split("\n");
    const row = lines.length - 1;
    const col = lines[lines.length - 1]?.length ?? 0;
    const ta = textareaRef.current;
    const scrollTop = ta?.scrollTop ?? 0;
    const scrollLeft = ta?.scrollLeft ?? 0;
    const containerW = containerRef.current?.clientWidth ?? 520;
    const containerH = containerRef.current?.clientHeight ?? 140;
    const gutterW = 38;
    const charW = fontSizePx * 0.61;

    const rawTop = 10 + (row + 1) * lineHeightPx - scrollTop + 2;
    const rawLeft = gutterW + 10 + col * charW - scrollLeft;
    const left = Math.max(gutterW + 4, Math.min(rawLeft, Math.max(gutterW + 4, containerW - 300)));
    const preferAbove = rawTop + 170 > containerH && row > 0;
    const top = preferAbove ? Math.max(4, rawTop - lineHeightPx - 176) : Math.max(4, rawTop);
    return { top, left };
  }, [value, caretPos, fontSizePx, lineHeightPx]);

  const reportSelection = useCallback(
    (ta: HTMLTextAreaElement) => {
      if (!onSelectionChange) return;
      const start = ta.selectionStart ?? 0;
      const end = ta.selectionEnd ?? 0;
      onSelectionChange(end > start ? ta.value.slice(start, end) : "");
    },
    [onSelectionChange]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      if (executing) return;
      setPopupOpen(false);
      setForceOpen(false);
      const ta = e.currentTarget;
      const start = ta.selectionStart ?? 0;
      const end = ta.selectionEnd ?? 0;
      if (e.shiftKey) {
        // Ctrl/Cmd+Shift+Enter runs the entire script (multi-statement)
        onExecute(value.trim() || undefined);
      } else if (end > start) {
        onExecute(value.slice(start, end).trim() || undefined);
      } else {
        // Smart cursor statement execution: run the statement enclosing the cursor
        const stmt = extractStatementAtCursor(value, start, engine);
        onExecute(stmt || undefined);
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key === "/") {
      e.preventDefault();
      toggleLineComment(e.currentTarget);
      return;
    }

    if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "h" || e.key.toLowerCase() === "f")) {
      e.preventDefault();
      const ta = e.currentTarget;
      const sel =
        ta.selectionEnd > ta.selectionStart
          ? value.slice(ta.selectionStart, ta.selectionEnd)
          : "";
      if (sel && !sel.includes("\n")) {
        setFindQuery(sel);
      }
      setFindOpen(true);
      setTimeout(() => findInputRef.current?.focus(), 0);
      return;
    }

    if (e.ctrlKey && e.code === "Space") {
      e.preventDefault();
      const pos = e.currentTarget.selectionStart ?? value.length;
      setCaretPos(pos);
      setForceOpen(true);
      setPopupOpen(true);
      return;
    }

    if (showPopup) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIdx((i) => (i + 1) % suggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Tab" || e.key === "Enter") {
        const chosen = suggestions[selectedIdx];
        if (chosen) {
          e.preventDefault();
          acceptSuggestion(chosen);
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setPopupOpen(false);
        setForceOpen(false);
        return;
      }
    } else if (e.key === "Tab") {
      e.preventDefault();
      const ta = e.currentTarget;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const next = `${value.slice(0, start)}  ${value.slice(end)}`;
      onChange(next);
      const nextPos = start + 2;
      setCaretPos(nextPos);
      requestAnimationFrame(() => {
        ta.setSelectionRange(nextPos, nextPos);
      });
    }
  };

  const badgeStyle = (kind: SuggestionKind): { label: string; color: string } => {
    switch (kind) {
      case "table":
        return { label: "TBL", color: palette.ident };
      case "column":
        return { label: "COL", color: palette.type };
      case "function":
        return { label: "FN", color: palette.function };
      case "keyword":
        return { label: "KW", color: palette.keyword };
      case "type":
        return { label: "TYPE", color: palette.string };
    }
  };

  return (
    <div
      ref={containerRef}
      className="relative flex h-full w-full flex-col overflow-hidden bg-app"
    >
      {/* Inline Find & Replace Bar (Ctrl+H / Ctrl+F) */}
      {findOpen && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-sidebar px-2 py-1 text-[11px]">
          <div className="flex items-center rounded-sm border border-border bg-app px-1.5 focus-within:border-accent">
            <Search className="mr-1 h-3 w-3 text-text-muted" />
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              onChange={(e) => {
                setFindQuery(e.target.value);
                setFindMatchIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  jumpToMatch(e.shiftKey ? findMatchIdx - 1 : findMatchIdx + 1);
                } else if (e.key === "Escape") {
                  setFindOpen(false);
                  textareaRef.current?.focus();
                }
              }}
              placeholder={t("db.sqlFindPlaceholder")}
              className="h-5 w-32 bg-transparent font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:outline-none"
            />
          </div>
          <div className="flex items-center rounded-sm border border-border bg-app px-1.5 focus-within:border-accent">
            <Replace className="mr-1 h-3 w-3 text-text-muted" />
            <input
              type="text"
              value={replaceText}
              onChange={(e) => setReplaceText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleReplaceCurrent();
                } else if (e.key === "Escape") {
                  setFindOpen(false);
                  textareaRef.current?.focus();
                }
              }}
              placeholder={t("db.sqlReplacePlaceholder")}
              className="h-5 w-32 bg-transparent font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:outline-none"
            />
          </div>
          <button
            type="button"
            title="Match Case"
            onClick={() => setFindCaseSensitive((v) => !v)}
            className={`rounded-sm border px-1.5 py-0.5 font-mono text-[10px] ${
              findCaseSensitive
                ? "border-accent bg-accent/15 text-accent"
                : "border-border bg-app text-text-muted hover:text-text-primary"
            }`}
          >
            Aa
          </button>
          <span className="font-mono text-[10.5px] text-text-muted">
            {findMatches.length > 0
              ? `${Math.min(findMatchIdx + 1, findMatches.length)}/${findMatches.length}`
              : "0/0"}
          </span>
          <button
            type="button"
            onClick={() => jumpToMatch(findMatchIdx - 1)}
            disabled={findMatches.length === 0}
            className="rounded-sm border border-border bg-app p-0.5 text-text-secondary hover:bg-hover disabled:opacity-40"
          >
            <ChevronUp className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => jumpToMatch(findMatchIdx + 1)}
            disabled={findMatches.length === 0}
            className="rounded-sm border border-border bg-app p-0.5 text-text-secondary hover:bg-hover disabled:opacity-40"
          >
            <ChevronDown className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={handleReplaceCurrent}
            disabled={findMatches.length === 0}
            className="rounded-sm border border-border bg-app px-1.5 py-0.5 text-[10.5px] text-text-secondary hover:bg-hover hover:text-text-primary disabled:opacity-40"
          >
            {t("db.sqlReplaceOne")}
          </button>
          <button
            type="button"
            onClick={handleReplaceAll}
            disabled={findMatches.length === 0}
            className="rounded-sm bg-accent/15 px-1.5 py-0.5 text-[10.5px] font-medium text-accent hover:bg-accent hover:text-white disabled:opacity-40"
          >
            {t("db.sqlReplaceAll")}
          </button>
          <button
            type="button"
            onClick={() => {
              setFindOpen(false);
              textareaRef.current?.focus();
            }}
            className="ml-auto rounded-sm p-0.5 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      <div
        className="relative flex min-h-0 flex-1 overflow-hidden"
        style={{ fontSize: `${fontSizePx}px`, lineHeight: `${lineHeightPx}px` }}
      >
      {/* Line numbers gutter */}
      <div
        ref={gutterRef}
        aria-hidden="true"
        className="w-[38px] shrink-0 select-none overflow-hidden border-r border-border bg-sidebar/70 py-2.5 pr-2 text-right font-mono text-text-muted/70"
        style={{ fontSize: `${Math.max(10, fontSizePx - 1.5)}px`, lineHeight: `${lineHeightPx}px` }}
      >
        {Array.from({ length: lineCount }, (_, idx) => (
          <div key={idx}>{idx + 1}</div>
        ))}
      </div>

      {/* Synchronized Highlight Layer + Transparent Editable Textarea */}
      <div className="relative min-w-0 flex-1 overflow-hidden">
        <pre
          ref={preRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 m-0 overflow-hidden whitespace-pre px-2.5 py-2.5 font-mono"
          style={{
            fontSize: `${fontSizePx}px`,
            lineHeight: `${lineHeightPx}px`,
            tabSize: 2,
          }}
        >
          {value.length === 0 ? (
            <span className="text-text-muted/60">{placeholder}</span>
          ) : (
            tokens.map((tok, i) => (
              <span
                key={i}
                style={{
                  color: palette[tok.type],
                  fontWeight: tok.type === "keyword" ? 600 : undefined,
                  fontStyle: tok.type === "comment" ? "italic" : undefined,
                }}
              >
                {tok.text}
              </span>
            ))
          )}
          {"\n"}
        </pre>

        <textarea
          ref={textareaRef}
          value={value}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          onChange={(e) => {
            const nextVal = e.target.value;
            const pos = e.target.selectionStart ?? nextVal.length;
            onChange(nextVal);
            setCaretPos(pos);
            setForceOpen(false);
            const charBefore = pos > 0 ? nextVal[pos - 1] ?? "" : "";
            if (/[A-Za-z0-9_$.]/.test(charBefore)) {
              setPopupOpen(true);
            } else {
              setPopupOpen(false);
            }
          }}
          onScroll={syncScroll}
          onKeyDown={handleKeyDown}
          onSelect={(e) => reportSelection(e.currentTarget)}
          onKeyUp={(e) => reportSelection(e.currentTarget)}
          onMouseUp={(e) => reportSelection(e.currentTarget)}
          onClick={(e) => {
            setCaretPos(e.currentTarget.selectionStart ?? 0);
            reportSelection(e.currentTarget);
            setPopupOpen(false);
            setForceOpen(false);
          }}
          onBlur={() => {
            // Slight delay so mouse clicks inside popup fire first
            setTimeout(() => {
              setPopupOpen(false);
              setForceOpen(false);
            }, 140);
          }}
          className="select-text absolute inset-0 h-full w-full resize-none overflow-auto whitespace-pre bg-transparent px-2.5 py-2.5 font-mono text-transparent focus:outline-none"
          style={{
            fontSize: `${fontSizePx}px`,
            lineHeight: `${lineHeightPx}px`,
            caretColor: "var(--accent)",
            tabSize: 2,
          }}
        />

        {/* Subtle editor hint badge + Find/Replace toggle */}
        <div className="absolute bottom-1.5 right-2.5 flex items-center gap-1.5">
          <button
            type="button"
            title="Ctrl+H"
            onClick={() => {
              setFindOpen((v) => !v);
              setTimeout(() => findInputRef.current?.focus(), 0);
            }}
            className="rounded-sm bg-panel/85 p-1 text-text-muted backdrop-blur-sm hover:text-accent"
          >
            <Search className="h-3 w-3" />
          </button>
          <div className="pointer-events-none rounded-sm bg-panel/85 px-1.5 py-0.5 text-[10px] text-text-muted backdrop-blur-sm">
            {engine.toUpperCase()} · {t("db.sqlEditorHint")}
          </div>
        </div>
      </div>

      {/* Context-Aware Autocomplete Popover */}
      {showPopup && (
        <div
          style={{ top: popupCoords.top, left: popupCoords.left }}
          className="absolute z-40 w-[292px] overflow-hidden rounded-md border border-border bg-panel shadow-2xl"
        >
          <div
            ref={popupListRef}
            className="max-h-[176px] overflow-y-auto py-1 text-xs"
          >
            {suggestions.map((item, idx) => {
              const badge = badgeStyle(item.kind);
              const active = idx === selectedIdx;
              return (
                <button
                  key={`${item.kind}-${item.label}-${idx}`}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    acceptSuggestion(item);
                  }}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  style={{
                    backgroundColor: active
                      ? "color-mix(in srgb, var(--accent) 24%, var(--bg-hover))"
                      : undefined,
                    boxShadow: active ? "inset 3px 0 0 0 var(--accent)" : undefined,
                  }}
                  className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left font-mono transition-colors duration-75 ${
                    active ? "text-text-primary" : "text-text-secondary hover:bg-hover"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="inline-block w-9 shrink-0 rounded-sm px-1 py-0.5 text-center text-[9.5px] font-bold leading-none"
                      style={{
                        color: badge.color,
                        backgroundColor: "color-mix(in srgb, currentColor 18%, transparent)",
                      }}
                    >
                      {badge.label}
                    </span>
                    <span
                      className={`truncate text-[12px] ${
                        active ? "font-semibold text-text-primary" : "font-medium text-text-primary"
                      }`}
                    >
                      {item.label}
                    </span>
                  </div>
                  {item.detail && (
                    <span
                      className={`max-w-[116px] shrink-0 truncate text-[10.5px] ${
                        active ? "text-text-secondary" : "text-text-muted"
                      }`}
                    >
                      {item.detail}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="flex items-center justify-between border-t border-border bg-sidebar/80 px-2 py-0.5 text-[9.5px] text-text-muted">
            <span>↑↓ {t("db.acNavigate")}</span>
            <span>Tab / Enter {t("db.acAccept")}</span>
          </div>
        </div>
      )}
      </div>
    </div>
  );
};
