import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

/** Extract simple `FROM/JOIN tableName [AS] alias` pairs from the SQL text */
function extractTableAliases(sql: string): Map<string, string> {
  const map = new Map<string, string>();
  const re =
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+[`"]?([A-Za-z_][A-Za-z0-9_$]*)[`"]?(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_$]*))?/gi;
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
        const stmt = extractStatementAtCursor(value, start);
        onExecute(stmt || undefined);
      }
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
      className="relative flex h-full w-full overflow-hidden bg-app"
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

        {/* Subtle editor hint badge */}
        <div className="pointer-events-none absolute bottom-1.5 right-2.5 rounded-sm bg-panel/85 px-1.5 py-0.5 text-[10px] text-text-muted backdrop-blur-sm">
          {engine.toUpperCase()} · {t("db.sqlEditorHint")}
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
  );
};
