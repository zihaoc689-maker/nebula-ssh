import React from "react";
import { Copy, KeyRound, Layers, Table2 } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { useAppStore } from "../../store/useAppStore";

export const DbSchemaSidePanel: React.FC = () => {
  const { t } = useI18n();
  const activeTab = useAppStore((s) => s.getActiveTab());
  const ctx = useAppStore((s) => (activeTab ? s.dbWorkspaceCtxByTab[activeTab.id] : undefined));
  const pushToast = useAppStore((s) => s.pushToast);

  const dbTab = activeTab?.kind === "database" ? activeTab.dbTab : null;
  if (!activeTab || !dbTab) {
    return (
      <div className="p-4 text-center text-xs text-text-muted">{t("dbPanel.noActiveDb")}</div>
    );
  }

  const selectedObj = ctx?.selectedObj ?? null;
  const columns = ctx?.columnsSchema ?? [];
  const redisDetail = ctx?.redisDetail ?? null;

  const copyText = (text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      pushToast("success", t("common.copied"));
    });
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3 text-xs">
      {/* Redis Key Meta */}
      {dbTab.engine === "redis" ? (
        <div className="space-y-2 rounded-md border border-border bg-app p-3">
          <div className="flex items-center gap-1.5 font-semibold text-text-primary">
            <KeyRound className="h-3.5 w-3.5 text-accent" />
            <span>{t("dbPanel.redisKeyMeta")}</span>
          </div>
          {!redisDetail ? (
            <div className="py-4 text-center text-[0.6875rem] text-text-muted">
              {t("dbPanel.selectObjectHint")}
            </div>
          ) : (
            <dl className="select-text grid grid-cols-3 gap-y-2 text-[0.6875rem]">
              <dt className="text-text-muted">Key</dt>
              <dd className="col-span-2 break-all font-mono text-text-primary">
                {redisDetail.key}
              </dd>
              <dt className="text-text-muted">{t("db.type")}</dt>
              <dd className="col-span-2">
                <span className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[0.625rem] font-semibold uppercase text-accent">
                  {redisDetail.keyType}
                </span>
              </dd>
              <dt className="text-text-muted">TTL</dt>
              <dd className="col-span-2 font-mono text-text-secondary">
                {redisDetail.ttlSecs < 0 ? t("db.ttlNoExpire") : `${redisDetail.ttlSecs}s`}
              </dd>
              {redisDetail.sizeHint != null && (
                <>
                  <dt className="text-text-muted">{t("db.size")}</dt>
                  <dd className="col-span-2 font-mono text-text-secondary">
                    {redisDetail.sizeHint}
                  </dd>
                </>
              )}
            </dl>
          )}
        </div>
      ) : (
        /* Selected Table / Collection / Index Columns */
        <div className="flex min-h-0 flex-1 flex-col space-y-2 rounded-md border border-border bg-app p-2.5">
          <div className="flex items-center justify-between gap-1">
            <div className="flex min-w-0 items-center gap-1.5 font-semibold text-text-primary">
              <Table2 className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="truncate">
                {selectedObj ? selectedObj.name : t("dbPanel.objectColumns")}
              </span>
            </div>
            {columns.length > 0 && (
              <span className="shrink-0 rounded-sm bg-panel px-1.5 py-0.5 font-mono text-[0.625rem] text-text-muted">
                {columns.length}
              </span>
            )}
          </div>

          {!selectedObj ? (
            <div className="py-8 text-center text-[0.6875rem] text-text-muted">
              {t("dbPanel.selectObjectHint")}
            </div>
          ) : columns.length === 0 ? (
            <div className="py-8 text-center text-[0.6875rem] text-text-muted">
              <Layers className="mx-auto mb-1.5 h-4 w-4 opacity-50" />
              {t("dbPanel.noColumnsInfo")}
            </div>
          ) : (
            <div className="select-text space-y-1 overflow-y-auto pr-0.5">
              {columns.map((col) => {
                const isPk =
                  col.keyKind?.toUpperCase() === "PRI" || col.keyKind?.toUpperCase() === "PK";
                return (
                  <div
                    key={col.name}
                    className="group flex items-center justify-between gap-1.5 rounded-sm bg-panel/80 px-2 py-1.5 hover:bg-hover"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1 font-mono text-[0.6875rem] font-medium text-text-primary">
                        {isPk && (
                          <span className="rounded-sm bg-warning/20 px-1 text-[0.5625rem] font-bold text-warning">
                            PK
                          </span>
                        )}
                        <span className="truncate" title={col.name}>
                          {col.name}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[0.625rem] text-text-muted">
                        <span className="truncate text-accent/90">{col.dataType}</span>
                        {!col.nullable && <span>NOT NULL</span>}
                        {col.defaultValue != null && (
                          <span className="truncate opacity-80">= {col.defaultValue}</span>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyText(col.name)}
                      title={t("dbPanel.copyColumn")}
                      className="shrink-0 rounded-sm p-1 text-text-muted opacity-0 hover:bg-app hover:text-text-primary group-hover:opacity-100"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
