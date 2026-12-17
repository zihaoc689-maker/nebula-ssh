import React, { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, FileJson, Sparkles, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import {
  buildForeignKeyMatchPairs,
  groupForeignKeysByColumn,
  type DbForeignKeyGroup,
} from "../../lib/fkNavigation";
import type { DbColumnInfo, DbForeignKeyInfo, DbKeyMatchPair } from "../../types";

interface DbRowInspectorDrawerProps {
  open: boolean;
  onClose: () => void;
  rowIndexLabel: number;
  columns: string[];
  row: unknown[];
  schemaColumns: DbColumnInfo[];
  foreignKeys: DbForeignKeyInfo[];
  editable: boolean;
  editedRowValues: Record<number, string>;
  onUpdateCell?: (colIdx: number, nextValue: string) => void;
  onJumpForeignKey?: (group: DbForeignKeyGroup, pairs: DbKeyMatchPair[]) => void;
}

function toDisplayString(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val, null, 2);
  return String(val);
}

function tryPrettyJson(text: string): string | null {
  const t = text.trim();
  if (!t || (!t.startsWith("{") && !t.startsWith("["))) return null;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return null;
  }
}

export const DbRowInspectorDrawer: React.FC<DbRowInspectorDrawerProps> = ({
  open,
  onClose,
  rowIndexLabel,
  columns,
  row,
  schemaColumns,
  foreignKeys,
  editable,
  editedRowValues,
  onUpdateCell,
  onJumpForeignKey,
}) => {
  const { t } = useI18n();
  const buildDrafts = () => {
    const init: Record<number, string> = {};
    columns.forEach((_, idx) => {
      init[idx] =
        idx in editedRowValues ? editedRowValues[idx]! : toDisplayString(row[idx]);
    });
    return init;
  };

  const [localDrafts, setLocalDrafts] = useState<Record<number, string>>(buildDrafts);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  useEffect(() => {
    if (!open) return;
    const next = buildDrafts();
    setLocalDrafts((prev) => {
      const keys = Object.keys(next);
      if (
        keys.length === Object.keys(prev).length &&
        keys.every((k) => prev[Number(k)] === next[Number(k)])
      ) {
        return prev;
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rowIndexLabel, columns, row, editedRowValues]);

  if (!open) return null;

  const schemaByName = new Map(schemaColumns.map((c) => [c.name, c]));
  const fkGroupsByCol = groupForeignKeysByColumn(foreignKeys);

  return (
    <div className="flex h-full w-[18.5rem] shrink-0 flex-col border-l border-border bg-sidebar text-xs">
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-2.5">
        <div className="flex min-w-0 items-center gap-1.5 font-semibold text-text-primary">
          <FileJson className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate">
            {t("db.rowInspector")} #{rowIndexLabel}
          </span>
          <span className="shrink-0 rounded-sm bg-panel px-1 py-0.5 font-mono text-[0.65rem] font-normal text-text-muted">
            {columns.length}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-sm p-0.5 text-text-muted hover:bg-hover hover:text-text-primary"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
        {columns.map((col, idx) => {
          const colMeta = schemaByName.get(col);
          const fkGroups = fkGroupsByCol.get(col.toLowerCase()) ?? [];
          const rawVal = row[idx];
          const valStr = localDrafts[idx] ?? "";
          const isNull = !(idx in editedRowValues) && (rawVal === null || rawVal === undefined);
          const isMultiline =
            valStr.length > 64 ||
            valStr.includes("\n") ||
            (colMeta?.dataType.toLowerCase().includes("text") ?? false) ||
            (colMeta?.dataType.toLowerCase().includes("json") ?? false);

          return (
            <div
              key={`${col}-${idx}`}
              className="group/field space-y-1 rounded-sm border border-border/75 bg-app px-2 py-1.5"
            >
              <div className="flex items-center justify-between gap-1">
                <div className="flex min-w-0 items-center gap-1">
                  <span className="truncate font-mono text-xs font-semibold leading-tight text-text-primary">
                    {col}
                  </span>
                  {colMeta?.keyKind && (
                    <span className="shrink-0 rounded-sm bg-warning/20 px-1 py-0.2 text-[0.625rem] font-bold leading-tight text-warning">
                      {colMeta.keyKind}
                    </span>
                  )}
                  {colMeta && (
                    <span className="truncate font-mono text-[0.6875rem] leading-tight text-text-muted">
                      {colMeta.dataType}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5 opacity-75 transition-opacity group-hover/field:opacity-100">
                  {tryPrettyJson(valStr) && (
                    <button
                      type="button"
                      title="Format JSON"
                      onClick={() => {
                        const pretty = tryPrettyJson(valStr);
                        if (pretty) {
                          setLocalDrafts((prev) => ({ ...prev, [idx]: pretty }));
                          if (editable) onUpdateCell?.(idx, pretty);
                        }
                      }}
                      className="rounded-sm p-0.5 text-text-muted hover:bg-hover hover:text-accent"
                    >
                      <Sparkles className="h-3 w-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    title={t("common.copy")}
                    onClick={() => {
                      void navigator.clipboard.writeText(valStr).catch(() => {});
                      setCopiedIdx(idx);
                      setTimeout(() => setCopiedIdx(null), 1200);
                    }}
                    className="rounded-sm p-0.5 text-text-muted hover:bg-hover hover:text-text-primary"
                  >
                    {copiedIdx === idx ? (
                      <Check className="h-3 w-3 text-success" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </div>
              </div>

              {fkGroups.length > 0 && rawVal !== null && rawVal !== undefined && onJumpForeignKey && (
                <div className="flex flex-wrap gap-1">
                  {fkGroups.map((grp) => {
                    const pairs = buildForeignKeyMatchPairs(grp, columns, row);
                    if (!pairs) return null;
                    const tableLabel = grp.refSchema ? `${grp.refSchema}.${grp.refTable}` : grp.refTable;
                    const condLabel = pairs.map((p) => `${p.column}=${String(p.value)}`).join(", ");
                    return (
                      <button
                        key={`${grp.name}-${tableLabel}`}
                        type="button"
                        onClick={() => onJumpForeignKey(grp, pairs)}
                        className="inline-flex items-center gap-1 rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[0.6875rem] leading-tight text-accent hover:bg-accent hover:text-white"
                      >
                        <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                        <span className="truncate">
                          FK → {tableLabel} ({condLabel})
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {isMultiline ? (
                <textarea
                  rows={Math.min(6, Math.max(2, valStr.split("\n").length))}
                  readOnly={!editable}
                  value={valStr}
                  placeholder={isNull ? "NULL" : ""}
                  onChange={(e) => {
                    const next = e.target.value;
                    setLocalDrafts((prev) => ({ ...prev, [idx]: next }));
                    if (editable) onUpdateCell?.(idx, next);
                  }}
                  className="w-full resize-y select-text rounded-sm border border-border bg-panel px-1.5 py-1 font-mono text-xs leading-snug text-text-primary focus:border-accent focus:outline-none"
                />
              ) : (
                <input
                  type="text"
                  readOnly={!editable}
                  value={valStr}
                  placeholder={isNull ? "NULL" : ""}
                  onChange={(e) => {
                    const next = e.target.value;
                    setLocalDrafts((prev) => ({ ...prev, [idx]: next }));
                    if (editable) onUpdateCell?.(idx, next);
                  }}
                  className="w-full select-text rounded-sm border border-border bg-panel px-1.5 py-0.5 font-mono text-xs leading-snug text-text-primary focus:border-accent focus:outline-none"
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
