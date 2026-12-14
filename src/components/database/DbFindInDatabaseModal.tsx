import React, { useState } from "react";
import { ArrowRight, Database, Loader2, Search, Table2, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { DbSearchHit } from "../../types";
import { AnimatedModal } from "../modals/AnimatedModal";

interface DbFindInDatabaseModalProps {
  open: boolean;
  onClose: () => void;
  runtimeId: string;
  namespace: string;
  onJumpToHit: (table: string, keyword: string, matchedColumns: string[]) => void;
}

function formatVal(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export const DbFindInDatabaseModal: React.FC<DbFindInDatabaseModalProps> = ({
  open,
  onClose,
  runtimeId,
  namespace,
  onJumpToHit,
}) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);

  const [keyword, setKeyword] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchedKw, setSearchedKw] = useState("");
  const [hits, setHits] = useState<DbSearchHit[]>([]);

  const handleSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const kw = keyword.trim();
    if (!kw || searching) return;
    setSearching(true);
    setSearchedKw(kw);
    try {
      const res = await api.dbSearchDatabase(runtimeId, namespace, kw, 5);
      setHits(res);
    } catch (err) {
      pushToast("error", String(err));
      setHits([]);
    } finally {
      setSearching(false);
    }
  };

  const totalMatches = hits.reduce((acc, h) => acc + h.matchedRows, 0);

  return (
    <AnimatedModal open={open} onBackdropClick={searching ? undefined : onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-border bg-panel text-xs shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Search className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-text-primary">{t("db.findInDbTitle")}</h3>
            {namespace && (
              <span className="inline-flex items-center gap-1 rounded-sm bg-app px-1.5 py-0.5 font-mono text-[11px] text-accent">
                <Database className="h-3 w-3" />
                {namespace}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={searching}
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Search Input */}
        <form
          onSubmit={(e) => void handleSearch(e)}
          className="flex shrink-0 items-center gap-2 border-b border-border bg-app/50 px-4 py-3"
        >
          <div className="flex flex-1 items-center rounded-sm border border-border bg-panel px-2.5 focus-within:border-accent">
            <Search className="mr-2 h-3.5 w-3.5 text-text-muted" />
            <input
              autoFocus
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder={t("db.findInDbPlaceholder")}
              className="h-8 w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={searching || !keyword.trim()}
            className="inline-flex h-8 items-center gap-1.5 rounded-sm bg-accent px-4 font-medium text-white hover:bg-accent-hover disabled:opacity-45"
          >
            {searching ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search className="h-3.5 w-3.5" />
            )}
            <span>{t("common.search")}</span>
          </button>
        </form>

        {/* Summary */}
        {searchedKw && !searching && (
          <div className="flex shrink-0 items-center justify-between border-b border-border/60 bg-sidebar px-4 py-1.5 text-[11px] text-text-secondary">
            <span>
              {t("db.findInDbSummary", {
                tables: hits.length,
                rows: totalMatches,
                keyword: searchedKw,
              })}
            </span>
          </div>
        )}

        {/* Results */}
        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-4">
          {searching ? (
            <div className="flex flex-col items-center justify-center gap-2 py-14 text-text-muted">
              <Loader2 className="h-6 w-6 animate-spin text-accent" />
              <span>{t("db.findInDbScanning")}</span>
            </div>
          ) : hits.length === 0 ? (
            <div className="py-12 text-center text-text-muted">
              {searchedKw ? t("db.findInDbNoResult") : t("db.findInDbHint")}
            </div>
          ) : (
            hits.map((hit) => (
              <div
                key={hit.table}
                className="overflow-hidden rounded-md border border-border bg-app/70"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-sidebar px-3 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <Table2 className="h-3.5 w-3.5 shrink-0 text-accent" />
                    <span className="font-mono font-semibold text-text-primary">{hit.table}</span>
                    <span className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-accent">
                      {hit.matchedRows} {t("db.rowsShort")}
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      {hit.matchedColumns.slice(0, 5).map((col) => (
                        <span
                          key={col}
                          className="rounded-sm bg-panel px-1.5 py-0.5 font-mono text-[10px] text-warning"
                        >
                          {col}
                        </span>
                      ))}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onJumpToHit(hit.table, searchedKw, hit.matchedColumns);
                      onClose();
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover"
                  >
                    <span>{t("db.findInDbJump")}</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </div>

                {hit.sampleRows.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left font-mono text-[11px]">
                      <thead className="bg-panel/60 text-text-muted">
                        <tr>
                          {hit.sampleColumns.slice(0, 8).map((c) => (
                            <th
                              key={c}
                              className="whitespace-nowrap border-b border-r border-border/50 px-2 py-1 font-medium"
                            >
                              {c}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {hit.sampleRows.map((row, rIdx) => (
                          <tr
                            key={rIdx}
                            className="border-b border-border/40 last:border-b-0 hover:bg-hover/40"
                          >
                            {hit.sampleColumns.slice(0, 8).map((colName, cIdx) => {
                              const str = formatVal(row[cIdx]);
                              const matched =
                                searchedKw &&
                                str.toLowerCase().includes(searchedKw.toLowerCase());
                              return (
                                <td
                                  key={colName}
                                  title={str}
                                  className={`max-w-[180px] truncate border-r border-border/40 px-2 py-1 ${
                                    matched
                                      ? "bg-accent/20 font-semibold text-accent"
                                      : "text-text-secondary"
                                  }`}
                                >
                                  {str}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </AnimatedModal>
  );
};
