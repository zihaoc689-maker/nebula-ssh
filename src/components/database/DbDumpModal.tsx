import React, { useEffect, useState } from "react";
import { Download, FileCode2, Loader2, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { DbObjectItem } from "../../types";
import { AnimatedModal } from "../modals/AnimatedModal";

interface DbDumpModalProps {
  open: boolean;
  onClose: () => void;
  runtimeId: string;
  namespace: string;
  tables: DbObjectItem[];
}

export const DbDumpModal: React.FC<DbDumpModalProps> = ({
  open,
  onClose,
  runtimeId,
  namespace,
  tables,
}) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);

  const onlyTables = tables.filter((o) => o.kind !== "view");
  const [selected, setSelected] = useState<string[]>([]);
  const [mode, setMode] = useState<"both" | "schema" | "data">("both");
  const [dumping, setDumping] = useState(false);

  useEffect(() => {
    if (open) {
      setSelected(onlyTables.map((o) => o.name));
      setMode("both");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, namespace]);

  const handleDump = async () => {
    if (selected.length === 0) return;
    setDumping(true);
    try {
      const result = await api.dbDumpSql(
        runtimeId,
        namespace,
        selected,
        mode !== "data",
        mode !== "schema"
      );
      const defaultName = `${namespace || "dump"}-${new Date().toISOString().slice(0, 10)}.sql`;
      const savePath = await api.pickSavePath(t("db.dumpSqlTitle"), defaultName);
      if (savePath) {
        await api.saveTextFile(savePath, result.sql);
        const perTableSummary = result.tableStats
          .slice(0, 6)
          .map((s) => `${s.table}: ${s.rowsExported}`)
          .join(" · ");
        const extra =
          result.tableStats.length > 6 ? ` (+${result.tableStats.length - 6})` : "";
        pushToast(
          "success",
          `${t("db.dumpSqlSuccess", { count: result.tableStats.length })}（共 ${result.totalRows} 行）`,
          {
            detail: `${savePath}\n${perTableSummary}${extra}`,
            actionLabel: t("sidebar.openFileLocation"),
            durationMs: 9000,
            onClick: () => void api.revealInFolder(savePath),
          }
        );
        onClose();
      }
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setDumping(false);
    }
  };

  return (
    <AnimatedModal open={open} onBackdropClick={dumping ? undefined : onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-border bg-panel text-xs shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <FileCode2 className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-text-primary">{t("db.dumpSqlTitle")}</h3>
            <span className="rounded-sm bg-app px-1.5 py-0.5 font-mono text-[11px] text-text-muted">
              {namespace}
            </span>
          </div>
          <button
            type="button"
            disabled={dumping}
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {/* Dump Mode */}
          <div className="grid grid-cols-3 gap-1.5">
            {(
              [
                { id: "both", label: t("db.dumpBoth") },
                { id: "schema", label: t("db.dumpSchemaOnly") },
                { id: "data", label: t("db.dumpDataOnly") },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setMode(opt.id)}
                className={`rounded-md border py-1.5 font-medium ${
                  mode === opt.id
                    ? "border-accent bg-accent/15 text-accent"
                    : "border-border bg-app text-text-secondary hover:bg-hover"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Table selection */}
          <div className="overflow-hidden rounded-md border border-border bg-app">
            <div className="flex items-center justify-between border-b border-border bg-sidebar px-3 py-1.5">
              <span className="font-medium text-text-secondary">
                {t("db.tables")} ({selected.length}/{onlyTables.length})
              </span>
              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => setSelected(onlyTables.map((o) => o.name))}
                  className="text-accent hover:underline"
                >
                  {t("db.selectAll")}
                </button>
                <button
                  type="button"
                  onClick={() => setSelected([])}
                  className="text-text-muted hover:text-text-primary"
                >
                  {t("common.clear")}
                </button>
              </div>
            </div>
            <div className="max-h-60 divide-y divide-border/40 overflow-y-auto p-1">
              {onlyTables.map((tbl) => {
                const checked = selected.includes(tbl.name);
                return (
                  <label
                    key={tbl.name}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1 hover:bg-hover"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setSelected((prev) =>
                            e.target.checked
                              ? [...prev, tbl.name]
                              : prev.filter((x) => x !== tbl.name)
                          )
                        }
                        className="accent-accent"
                      />
                      <span className="truncate font-mono text-text-primary">{tbl.name}</span>
                    </span>
                    {tbl.rowCount !== null && tbl.rowCount !== undefined && (
                      <span className="shrink-0 font-mono text-[10px] text-text-muted">
                        {tbl.rowCount}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-2.5">
          <button
            type="button"
            disabled={dumping}
            onClick={onClose}
            className="rounded-sm border border-border bg-app px-3 py-1.5 text-text-secondary hover:bg-hover"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={dumping || selected.length === 0}
            onClick={() => void handleDump()}
            className="inline-flex items-center gap-1.5 rounded-sm bg-accent px-4 py-1.5 font-medium text-white hover:bg-accent-hover disabled:opacity-40"
          >
            {dumping ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            <span>{t("db.dumpExportBtn")}</span>
          </button>
        </div>
      </div>
    </AnimatedModal>
  );
};
