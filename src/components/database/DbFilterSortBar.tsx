import React, { useState } from "react";
import { ArrowDown, ArrowUp, Filter, Play, Plus, RotateCcw, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { formatSqlLiteral, quoteSqlIdentifier } from "../../lib/exportUtils";
import type { DbColumnInfo, DbEngine } from "../../types";

export interface FilterRule {
  id: string;
  column: string;
  op:
    | "="
    | "!="
    | ">"
    | ">="
    | "<"
    | "<="
    | "LIKE"
    | "NOT LIKE"
    | "IN"
    | "IS NULL"
    | "IS NOT NULL";
  value: string;
}

interface DbFilterSortBarProps {
  engine: DbEngine;
  columns: DbColumnInfo[];
  rawWhere: string;
  orderBy: string;
  orderDir: "ASC" | "DESC";
  onApply: (whereClause: string, orderBy: string, orderDir: "ASC" | "DESC") => void;
  onReset: () => void;
}

function buildRuleSql(engine: DbEngine, rule: FilterRule): string | null {
  if (!rule.column) return null;
  const col = quoteSqlIdentifier(engine, rule.column);
  if (rule.op === "IS NULL" || rule.op === "IS NOT NULL") {
    return `${col} ${rule.op}`;
  }
  const v = rule.value.trim();
  if (!v) return null;
  if (rule.op === "IN") {
    const items = v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((item) => (/^-?\d+(\.\d+)?$/.test(item) ? item : formatSqlLiteral(item)));
    if (items.length === 0) return null;
    return `${col} IN (${items.join(", ")})`;
  }
  if (rule.op === "LIKE" || rule.op === "NOT LIKE") {
    const pattern = v.includes("%") || v.includes("_") ? v : `%${v}%`;
    return `${col} ${rule.op} ${formatSqlLiteral(pattern)}`;
  }
  const lit = /^-?\d+(\.\d+)?$/.test(v) ? v : formatSqlLiteral(v);
  return `${col} ${rule.op} ${lit}`;
}

export const DbFilterSortBar: React.FC<DbFilterSortBarProps> = ({
  engine,
  columns,
  rawWhere,
  orderBy,
  orderDir,
  onApply,
  onReset,
}) => {
  const { t } = useI18n();
  const [mode, setMode] = useState<"builder" | "raw">("builder");
  const [rules, setRules] = useState<FilterRule[]>([]);
  const [draftCol, setDraftCol] = useState("");
  const [draftOp, setDraftOp] = useState<FilterRule["op"]>("=");
  const [draftVal, setDraftVal] = useState("");
  const [rawInput, setRawInput] = useState(rawWhere);
  const [sortCol, setSortCol] = useState(orderBy);
  const [sortDir, setSortDir] = useState<"ASC" | "DESC">(orderDir);

  const effectiveCol = draftCol || columns[0]?.name || "";

  const computeCombinedWhere = (list: FilterRule[]): string => {
    return list
      .map((r) => buildRuleSql(engine, r))
      .filter((s): s is string => Boolean(s))
      .join(" AND ");
  };

  const handleAddRuleAndRun = (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === "raw") {
      onApply(rawInput.trim(), sortCol, sortDir);
      return;
    }
    const needsVal = draftOp !== "IS NULL" && draftOp !== "IS NOT NULL";
    let nextRules = rules;
    if (effectiveCol && (!needsVal || draftVal.trim())) {
      const rule: FilterRule = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        column: effectiveCol,
        op: draftOp,
        value: draftVal.trim(),
      };
      nextRules = [...rules, rule];
      setRules(nextRules);
      setDraftVal("");
    }
    const sql = computeCombinedWhere(nextRules);
    setRawInput(sql);
    onApply(sql, sortCol, sortDir);
  };

  const handleRemoveRule = (id: string) => {
    const next = rules.filter((r) => r.id !== id);
    setRules(next);
    const sql = computeCombinedWhere(next);
    setRawInput(sql);
    onApply(sql, sortCol, sortDir);
  };

  const handleResetAll = () => {
    setRules([]);
    setDraftVal("");
    setRawInput("");
    setSortCol("");
    setSortDir("ASC");
    onReset();
  };

  const hasActive = Boolean(rawWhere.trim() || orderBy.trim() || rules.length > 0);

  return (
    <div className="shrink-0 space-y-1.5 border-b border-border bg-sidebar/70 px-3 py-1.5 text-[11px]">
      <form onSubmit={handleAddRuleAndRun} className="flex flex-wrap items-center gap-1.5">
        <div className="flex rounded-sm border border-border bg-app p-0.5 text-[10px]">
          <button
            type="button"
            onClick={() => setMode("builder")}
            className={`rounded-sm px-1.5 py-0.5 ${
              mode === "builder" ? "bg-hover font-medium text-accent" : "text-text-muted"
            }`}
          >
            {t("db.filterVisual")}
          </button>
          <button
            type="button"
            onClick={() => {
              if (!rawInput && rules.length > 0) setRawInput(computeCombinedWhere(rules));
              setMode("raw");
            }}
            className={`rounded-sm px-1.5 py-0.5 ${
              mode === "raw" ? "bg-hover font-medium text-accent" : "text-text-muted"
            }`}
          >
            WHERE
          </button>
        </div>

        {mode === "builder" ? (
          <>
            <select
              value={effectiveCol}
              onChange={(e) => setDraftCol(e.target.value)}
              className="h-6 max-w-[140px] rounded-sm border border-border bg-app px-1.5 font-mono text-[11px] text-text-primary"
            >
              {columns.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
            <select
              value={draftOp}
              onChange={(e) => setDraftOp(e.target.value as FilterRule["op"])}
              className="h-6 rounded-sm border border-border bg-app px-1 font-mono text-[11px] text-accent"
            >
              <option value="=">=</option>
              <option value="!=">!=</option>
              <option value=">">&gt;</option>
              <option value=">=">&gt;=</option>
              <option value="<">&lt;</option>
              <option value="<=">&lt;=</option>
              <option value="LIKE">LIKE</option>
              <option value="NOT LIKE">NOT LIKE</option>
              <option value="IN">IN (a,b)</option>
              <option value="IS NULL">IS NULL</option>
              <option value="IS NOT NULL">IS NOT NULL</option>
            </select>
            {draftOp !== "IS NULL" && draftOp !== "IS NOT NULL" && (
              <input
                type="text"
                value={draftVal}
                onChange={(e) => setDraftVal(e.target.value)}
                placeholder={t("db.filterValuePlaceholder")}
                className="h-6 min-w-[120px] flex-1 rounded-sm border border-border bg-app px-2 font-mono text-[11px] text-text-primary placeholder:font-sans placeholder:text-text-muted focus:border-accent focus:outline-none"
              />
            )}
          </>
        ) : (
          <div className="flex min-w-[200px] flex-1 items-center rounded-sm border border-border bg-app px-2">
            <Filter className="mr-1.5 h-3 w-3 shrink-0 text-accent" />
            <input
              type="text"
              value={rawInput}
              onChange={(e) => setRawInput(e.target.value)}
              placeholder="status = 'active' AND id > 10"
              className="h-6 w-full bg-transparent font-mono text-[11px] text-text-primary placeholder:text-text-muted focus:outline-none"
            />
          </div>
        )}

        {/* Server-side ORDER BY */}
        <div className="flex items-center gap-1 border-l border-border pl-1.5">
          <span className="text-[10px] text-text-muted">ORDER</span>
          <select
            value={sortCol}
            onChange={(e) => {
              const nextCol = e.target.value;
              setSortCol(nextCol);
              const w = mode === "raw" ? rawInput.trim() : computeCombinedWhere(rules);
              onApply(w, nextCol, sortDir);
            }}
            className="h-6 max-w-[120px] rounded-sm border border-border bg-app px-1.5 font-mono text-[11px] text-text-primary"
          >
            <option value="">{t("common.none")}</option>
            {columns.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
          {sortCol && (
            <button
              type="button"
              onClick={() => {
                const nextDir = sortDir === "ASC" ? "DESC" : "ASC";
                setSortDir(nextDir);
                const w = mode === "raw" ? rawInput.trim() : computeCombinedWhere(rules);
                onApply(w, sortCol, nextDir);
              }}
              className="inline-flex h-6 items-center gap-0.5 rounded-sm border border-border bg-app px-1.5 font-mono text-[10px] text-accent hover:bg-hover"
            >
              {sortDir === "ASC" ? (
                <ArrowUp className="h-3 w-3" />
              ) : (
                <ArrowDown className="h-3 w-3" />
              )}
              <span>{sortDir}</span>
            </button>
          )}
        </div>

        <button
          type="submit"
          className="inline-flex h-6 items-center gap-1 rounded-sm bg-accent px-2 text-[11px] font-medium text-white hover:bg-accent-hover"
        >
          {mode === "builder" && draftVal.trim() ? (
            <Plus className="h-3 w-3" />
          ) : (
            <Play className="h-2.5 w-2.5" />
          )}
          <span>{t("db.applyFilter")}</span>
        </button>

        {hasActive && (
          <button
            type="button"
            title={t("common.reset")}
            onClick={handleResetAll}
            className="inline-flex h-6 items-center gap-1 rounded-sm border border-border bg-app px-1.5 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <RotateCcw className="h-3 w-3" />
          </button>
        )}
      </form>

      {mode === "builder" && rules.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {rules.map((r) => (
            <span
              key={r.id}
              className="inline-flex items-center gap-1 rounded-sm border border-accent/40 bg-accent/10 px-1.5 py-0.5 font-mono text-[10.5px] text-accent"
            >
              <span>
                {r.column} {r.op} {r.value}
              </span>
              <button
                type="button"
                onClick={() => handleRemoveRule(r.id)}
                className="hover:text-error"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
};
