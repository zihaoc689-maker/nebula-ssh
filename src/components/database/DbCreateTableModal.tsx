import React, { useMemo, useState } from "react";
import { Check, Code2, Loader2, Plus, Table2, Trash2, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { formatSqlLiteral, quoteSqlIdentifier } from "../../lib/exportUtils";
import { qualifyTableName } from "../../lib/importUtils";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { DbEngine, DbObjectItem } from "../../types";
import { AnimatedModal } from "../modals/AnimatedModal";

interface CreateTableModalProps {
  open: boolean;
  onClose: () => void;
  runtimeId: string;
  engine: DbEngine;
  namespace: string;
  existingTables: DbObjectItem[];
  onCreated: (tableName: string) => Promise<void> | void;
}

interface DraftCol {
  id: string;
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
  autoIncrement: boolean;
  defaultValue: string;
  comment: string;
}

interface DraftFk {
  id: string;
  column: string;
  refTable: string;
  refColumn: string;
  onDelete: string;
}

const DEFAULT_TYPES: Record<string, string[]> = {
  mysql: [
    "INT UNSIGNED",
    "BIGINT UNSIGNED",
    "VARCHAR(255)",
    "TEXT",
    "DECIMAL(18,4)",
    "DOUBLE",
    "TINYINT(1)",
    "DATETIME",
    "TIMESTAMP",
    "JSON",
  ],
  mariadb: [
    "INT UNSIGNED",
    "BIGINT UNSIGNED",
    "VARCHAR(255)",
    "TEXT",
    "DECIMAL(18,4)",
    "DOUBLE",
    "TINYINT(1)",
    "DATETIME",
    "JSON",
  ],
  postgres: [
    "SERIAL",
    "BIGSERIAL",
    "INTEGER",
    "BIGINT",
    "VARCHAR(255)",
    "TEXT",
    "NUMERIC(18,4)",
    "DOUBLE PRECISION",
    "BOOLEAN",
    "TIMESTAMP",
    "JSONB",
  ],
  sqlite: ["INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC"],
};

export const DbCreateTableModal: React.FC<CreateTableModalProps> = ({
  open,
  onClose,
  runtimeId,
  engine,
  namespace,
  existingTables,
  onCreated,
}) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);

  const [tableName, setTableName] = useState("new_table");
  const [cols, setCols] = useState<DraftCol[]>(() => [
    {
      id: "c1",
      name: "id",
      dataType: engine === "postgres" ? "BIGSERIAL" : engine === "sqlite" ? "INTEGER" : "BIGINT UNSIGNED",
      nullable: false,
      primaryKey: true,
      autoIncrement: engine !== "postgres",
      defaultValue: "",
      comment: "",
    },
    {
      id: "c2",
      name: "name",
      dataType: engine === "sqlite" ? "TEXT" : "VARCHAR(255)",
      nullable: false,
      primaryKey: false,
      autoIncrement: false,
      defaultValue: "",
      comment: "",
    },
    {
      id: "c3",
      name: "created_at",
      dataType: engine === "sqlite" ? "TEXT" : engine === "postgres" ? "TIMESTAMP" : "DATETIME",
      nullable: true,
      primaryKey: false,
      autoIncrement: false,
      defaultValue: "",
      comment: "",
    },
  ]);
  const [fks, setFks] = useState<DraftFk[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const typeList = DEFAULT_TYPES[engine] ?? DEFAULT_TYPES.mysql!;

  const ddl = useMemo(() => {
    const cleanTbl = tableName.trim() || "new_table";
    const qTbl = qualifyTableName(engine, namespace, cleanTbl);
    const validCols = cols.filter((c) => c.name.trim());
    const pks = validCols.filter((c) => c.primaryKey);

    const lines = validCols.map((c) => {
      const qCol = quoteSqlIdentifier(engine, c.name.trim());
      const parts = [qCol, c.dataType.trim() || "VARCHAR(255)"];
      if (!c.nullable || c.primaryKey) parts.push("NOT NULL");
      if (c.autoIncrement) {
        if (engine === "mysql" || engine === "mariadb") parts.push("AUTO_INCREMENT");
        else if (engine === "sqlite" && c.primaryKey && pks.length === 1) {
          parts.push("PRIMARY KEY AUTOINCREMENT");
        }
      }
      if (c.defaultValue.trim()) {
        const d = c.defaultValue.trim();
        const isExpr =
          d.toUpperCase() === "CURRENT_TIMESTAMP" ||
          d.toUpperCase() === "NULL" ||
          /^-?\d+(\.\d+)?$/.test(d);
        parts.push(`DEFAULT ${isExpr ? d : formatSqlLiteral(d)}`);
      }
      if (c.comment.trim() && (engine === "mysql" || engine === "mariadb")) {
        parts.push(`COMMENT ${formatSqlLiteral(c.comment.trim())}`);
      }
      return `  ${parts.join(" ")}`;
    });

    const sqliteInlinePk =
      engine === "sqlite" && pks.length === 1 && pks[0]!.autoIncrement;
    if (pks.length > 0 && !sqliteInlinePk) {
      lines.push(
        `  PRIMARY KEY (${pks.map((p) => quoteSqlIdentifier(engine, p.name.trim())).join(", ")})`
      );
    }

    for (const fk of fks) {
      if (!fk.column || !fk.refTable || !fk.refColumn) continue;
      const onDel = fk.onDelete ? ` ON DELETE ${fk.onDelete}` : "";
      lines.push(
        `  FOREIGN KEY (${quoteSqlIdentifier(engine, fk.column)}) REFERENCES ${quoteSqlIdentifier(
          engine,
          fk.refTable
        )} (${quoteSqlIdentifier(engine, fk.refColumn)})${onDel}`
      );
    }

    const tail = engine === "mysql" || engine === "mariadb" ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;" : ";";
    return `CREATE TABLE ${qTbl} (\n${lines.join(",\n")}\n)${tail}`;
  }, [engine, namespace, tableName, cols, fks]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tableName.trim() || cols.every((c) => !c.name.trim())) return;
    setSubmitting(true);
    try {
      await api.dbExecuteQuery(runtimeId, ddl, namespace);
      pushToast("success", t("db.createTableSuccess", { table: tableName.trim() }));
      await onCreated(tableName.trim());
      onClose();
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AnimatedModal open={open} onBackdropClick={submitting ? undefined : onClose}>
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-border bg-panel text-xs shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Table2 className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-text-primary">{t("db.createTableTitle")}</h3>
            {namespace && (
              <span className="rounded-sm bg-app px-1.5 py-0.5 font-mono text-[11px] text-text-muted">
                {namespace}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          <div className="flex items-center gap-2">
            <span className="font-medium text-text-secondary">{t("db.importNewTableName")}:</span>
            <input
              type="text"
              required
              value={tableName}
              onChange={(e) => setTableName(e.target.value)}
              className="w-64 rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
            />
          </div>

          {/* Columns Designer */}
          <div className="overflow-hidden rounded-md border border-border bg-app">
            <div className="flex items-center justify-between border-b border-border bg-sidebar px-3 py-1.5">
              <span className="font-medium text-text-secondary">{t("db.tabStructure")}</span>
              <button
                type="button"
                onClick={() =>
                  setCols((prev) => [
                    ...prev,
                    {
                      id: `c-${Date.now()}`,
                      name: `col_${prev.length + 1}`,
                      dataType: engine === "sqlite" ? "TEXT" : "VARCHAR(255)",
                      nullable: true,
                      primaryKey: false,
                      autoIncrement: false,
                      defaultValue: "",
                      comment: "",
                    },
                  ])
                }
                className="inline-flex items-center gap-1 rounded-sm bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent hover:text-white"
              >
                <Plus className="h-3 w-3" />
                <span>{t("db.addColumn")}</span>
              </button>
            </div>
            <datalist id="nebula-create-tbl-types">
              {typeList.map((tp) => (
                <option key={tp} value={tp} />
              ))}
            </datalist>
            <div className="max-h-52 overflow-auto">
              <table className="w-full border-collapse text-left text-[11px]">
                <thead className="sticky top-0 bg-panel text-text-muted">
                  <tr>
                    <th className="border-b border-border px-2 py-1.5">{t("db.colName")}</th>
                    <th className="border-b border-border px-2 py-1.5">{t("db.colType")}</th>
                    <th className="w-12 border-b border-border px-2 py-1.5 text-center">NULL</th>
                    <th className="w-12 border-b border-border px-2 py-1.5 text-center">PK</th>
                    <th className="w-12 border-b border-border px-2 py-1.5 text-center">AI</th>
                    <th className="border-b border-border px-2 py-1.5">{t("db.colDefault")}</th>
                    <th className="border-b border-border px-2 py-1.5">{t("db.colComment")}</th>
                    <th className="w-8 border-b border-border px-1 py-1.5" />
                  </tr>
                </thead>
                <tbody>
                  {cols.map((c, idx) => (
                    <tr key={c.id} className="border-b border-border/50 last:border-b-0">
                      <td className="px-1.5 py-1">
                        <input
                          value={c.name}
                          onChange={(e) =>
                            setCols((p) =>
                              p.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x))
                            )
                          }
                          className="w-full rounded-sm border border-border bg-panel px-1.5 py-0.5 font-mono text-text-primary"
                        />
                      </td>
                      <td className="px-1.5 py-1">
                        <input
                          list="nebula-create-tbl-types"
                          value={c.dataType}
                          onChange={(e) =>
                            setCols((p) =>
                              p.map((x, i) => (i === idx ? { ...x, dataType: e.target.value } : x))
                            )
                          }
                          className="w-32 rounded-sm border border-border bg-panel px-1.5 py-0.5 font-mono text-accent"
                        />
                      </td>
                      <td className="px-1.5 py-1 text-center">
                        <input
                          type="checkbox"
                          checked={c.nullable && !c.primaryKey}
                          disabled={c.primaryKey}
                          onChange={(e) =>
                            setCols((p) =>
                              p.map((x, i) =>
                                i === idx ? { ...x, nullable: e.target.checked } : x
                              )
                            )
                          }
                          className="accent-accent"
                        />
                      </td>
                      <td className="px-1.5 py-1 text-center">
                        <input
                          type="checkbox"
                          checked={c.primaryKey}
                          onChange={(e) =>
                            setCols((p) =>
                              p.map((x, i) =>
                                i === idx
                                  ? {
                                      ...x,
                                      primaryKey: e.target.checked,
                                      nullable: e.target.checked ? false : x.nullable,
                                    }
                                  : x
                              )
                            )
                          }
                          className="accent-accent"
                        />
                      </td>
                      <td className="px-1.5 py-1 text-center">
                        <input
                          type="checkbox"
                          checked={c.autoIncrement}
                          onChange={(e) =>
                            setCols((p) =>
                              p.map((x, i) =>
                                i === idx ? { ...x, autoIncrement: e.target.checked } : x
                              )
                            )
                          }
                          className="accent-accent"
                        />
                      </td>
                      <td className="px-1.5 py-1">
                        <input
                          value={c.defaultValue}
                          onChange={(e) =>
                            setCols((p) =>
                              p.map((x, i) =>
                                i === idx ? { ...x, defaultValue: e.target.value } : x
                              )
                            )
                          }
                          placeholder="NULL"
                          className="w-24 rounded-sm border border-border bg-panel px-1.5 py-0.5 font-mono text-text-primary"
                        />
                      </td>
                      <td className="px-1.5 py-1">
                        <input
                          value={c.comment}
                          onChange={(e) =>
                            setCols((p) =>
                              p.map((x, i) => (i === idx ? { ...x, comment: e.target.value } : x))
                            )
                          }
                          className="w-28 rounded-sm border border-border bg-panel px-1.5 py-0.5 text-text-primary"
                        />
                      </td>
                      <td className="px-1 py-1 text-center">
                        <button
                          type="button"
                          onClick={() => setCols((p) => p.filter((_, i) => i !== idx))}
                          className="rounded-sm p-0.5 text-text-muted hover:text-error"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Foreign Keys */}
          <div className="overflow-hidden rounded-md border border-border bg-app">
            <div className="flex items-center justify-between border-b border-border bg-sidebar px-3 py-1.5">
              <span className="font-medium text-text-secondary">{t("db.foreignKeys")}</span>
              <button
                type="button"
                onClick={() =>
                  setFks((prev) => [
                    ...prev,
                    {
                      id: `fk-${Date.now()}`,
                      column: cols[0]?.name ?? "",
                      refTable: existingTables[0]?.name ?? "",
                      refColumn: "id",
                      onDelete: "CASCADE",
                    },
                  ])
                }
                className="inline-flex items-center gap-1 rounded-sm bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent hover:text-white"
              >
                <Plus className="h-3 w-3" />
                <span>{t("db.addForeignKey")}</span>
              </button>
            </div>
            {fks.length > 0 && (
              <div className="space-y-1.5 p-2">
                {fks.map((fk, idx) => (
                  <div key={fk.id} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <select
                      value={fk.column}
                      onChange={(e) =>
                        setFks((p) =>
                          p.map((x, i) => (i === idx ? { ...x, column: e.target.value } : x))
                        )
                      }
                      className="rounded-sm border border-border bg-panel px-1.5 py-1 font-mono text-text-primary"
                    >
                      {cols.map((c) => (
                        <option key={c.id} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                    <span className="text-text-muted">→</span>
                    <input
                      list="nebula-fk-ref-tables"
                      value={fk.refTable}
                      onChange={(e) =>
                        setFks((p) =>
                          p.map((x, i) => (i === idx ? { ...x, refTable: e.target.value } : x))
                        )
                      }
                      placeholder="ref_table"
                      className="w-32 rounded-sm border border-border bg-panel px-1.5 py-1 font-mono text-text-primary"
                    />
                    <input
                      value={fk.refColumn}
                      onChange={(e) =>
                        setFks((p) =>
                          p.map((x, i) => (i === idx ? { ...x, refColumn: e.target.value } : x))
                        )
                      }
                      placeholder="id"
                      className="w-24 rounded-sm border border-border bg-panel px-1.5 py-1 font-mono text-text-primary"
                    />
                    <select
                      value={fk.onDelete}
                      onChange={(e) =>
                        setFks((p) =>
                          p.map((x, i) => (i === idx ? { ...x, onDelete: e.target.value } : x))
                        )
                      }
                      className="rounded-sm border border-border bg-panel px-1.5 py-1 text-text-secondary"
                    >
                      <option value="">ON DELETE (default)</option>
                      <option value="CASCADE">ON DELETE CASCADE</option>
                      <option value="SET NULL">ON DELETE SET NULL</option>
                      <option value="RESTRICT">ON DELETE RESTRICT</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => setFks((p) => p.filter((_, i) => i !== idx))}
                      className="rounded-sm p-1 text-text-muted hover:text-error"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                ))}
                <datalist id="nebula-fk-ref-tables">
                  {existingTables.map((tb) => (
                    <option key={tb.name} value={tb.name} />
                  ))}
                </datalist>
              </div>
            )}
          </div>

          {/* Live DDL Preview */}
          <div className="space-y-1">
            <div className="flex items-center gap-1 text-[11px] font-medium text-text-secondary">
              <Code2 className="h-3 w-3 text-accent" />
              <span>DDL Preview</span>
            </div>
            <pre className="max-h-36 overflow-auto rounded-md border border-border bg-app p-2.5 font-mono text-[11px] text-accent">
              {ddl}
            </pre>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-2.5">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="rounded-sm border border-border bg-app px-3 py-1.5 text-text-secondary hover:bg-hover"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={submitting || !tableName.trim()}
            className="inline-flex items-center gap-1.5 rounded-sm bg-accent px-4 py-1.5 font-medium text-white hover:bg-accent-hover disabled:opacity-40"
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            <span>{t("common.create")}</span>
          </button>
        </div>
      </form>
    </AnimatedModal>
  );
};
