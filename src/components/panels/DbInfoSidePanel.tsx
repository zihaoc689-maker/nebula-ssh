import React from "react";
import {
  Database,
  FileText,
  Pencil,
  RefreshCw,
  Route,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { getDbEngineMeta } from "../../lib/dbEngines";
import { formatSslModeShort } from "../../lib/dbTls";
import { getEnvMeta } from "../../lib/safety";
import { useAppStore } from "../../store/useAppStore";

export const DbInfoSidePanel: React.FC = () => {
  const { t } = useI18n();
  const activeTab = useAppStore((s) => s.getActiveTab());
  const dbConnections = useAppStore((s) => s.dbConnections);
  const sessions = useAppStore((s) => s.sessions);
  const ctx = useAppStore((s) => (activeTab ? s.dbWorkspaceCtxByTab[activeTab.id] : undefined));
  const reconnectDbTab = useAppStore((s) => s.reconnectDbTab);
  const openDbModal = useAppStore((s) => s.openDbModal);

  const dbTab = activeTab?.kind === "database" ? activeTab.dbTab : null;
  if (!activeTab || !dbTab) {
    return (
      <div className="p-4 text-center text-xs text-text-muted">{t("dbPanel.noActiveDb")}</div>
    );
  }

  const meta = getDbEngineMeta(dbTab.engine);
  const isFileBased = dbTab.engine === "sqlite";
  const savedConn = dbConnections.find((c) => c.id === dbTab.dbId) ?? null;
  const tunnelSession = dbTab.sshTunnelSessionId
    ? sessions.find((s) => s.id === dbTab.sshTunnelSessionId) ?? null
    : null;
  const envMeta = getEnvMeta(dbTab.environment);

  const stateColor =
    dbTab.state === "connected"
      ? "bg-success"
      : dbTab.state === "connecting"
        ? "bg-warning animate-pulse"
        : dbTab.state === "error"
          ? "bg-error"
          : "bg-text-muted";

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3 text-xs">
      {/* Main Connection Card */}
      <div className="select-text space-y-2.5 rounded-md border border-border bg-app p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 font-semibold text-text-primary">
            <span
              className="inline-flex h-5 items-center rounded-sm px-1.5 text-[0.625rem] font-bold text-white"
              style={{ backgroundColor: meta.badgeColor }}
            >
              {meta.shortName}
            </span>
            <span className="truncate">{dbTab.name}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className={`h-2 w-2 rounded-full ${stateColor}`} />
            <span className="text-[0.6875rem] capitalize text-text-secondary">{dbTab.state}</span>
          </div>
        </div>

        <dl className="grid grid-cols-3 gap-y-1.5 pt-1 text-[0.6875rem]">
          <dt className="text-text-muted">{t("db.engine")}</dt>
          <dd className="col-span-2 font-medium text-text-primary">
            {meta.name} ({meta.category === "sql" ? t("db.relational") : t("db.nosql")})
          </dd>

          {isFileBased ? (
            <>
              <dt className="text-text-muted">{t("db.filePath")}</dt>
              <dd className="col-span-2 break-all font-mono text-text-primary">
                {dbTab.filePath || "-"}
              </dd>
            </>
          ) : (
            <>
              <dt className="text-text-muted">{t("connInfo.host")}</dt>
              <dd className="col-span-2 font-mono text-text-primary">
                {dbTab.host}:{dbTab.port}
              </dd>
            </>
          )}

          {savedConn && !isFileBased && (
            <>
              <dt className="text-text-muted">{t("connInfo.username")}</dt>
              <dd className="col-span-2 font-mono text-text-primary">
                {savedConn.username || "-"}
              </dd>
            </>
          )}

          {!isFileBased && (
            <>
              <dt className="text-text-muted">TLS / SSL</dt>
              <dd className="col-span-2 flex flex-wrap items-center gap-1 text-text-primary">
                {dbTab.tlsInfo ? (
                  dbTab.tlsInfo.state === "encrypted" ? (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-success" />
                      <span className="font-medium text-success">{t("db.tlsStatusEncrypted")}</span>
                    </>
                  ) : dbTab.tlsInfo.state === "temporary_override" ? (
                    <>
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning" />
                      <span className="font-medium text-warning">
                        {dbTab.tlsInfo.active
                          ? t("db.tlsStatusTempTls")
                          : t("db.tlsStatusTempPlaintext")}
                      </span>
                    </>
                  ) : dbTab.tlsInfo.state === "downgraded_plaintext" ? (
                    <>
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning" />
                      <span className="font-medium text-warning">{t("db.tlsStatusDowngraded")}</span>
                    </>
                  ) : dbTab.tlsInfo.state === "unknown" ? (
                    <>
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                      <span className="text-text-muted">{t("db.tlsStatusUnknown")}</span>
                    </>
                  ) : (
                    <>
                      <ShieldOff className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                      <span className="text-text-muted">{t("db.tlsStatusPlaintext")}</span>
                    </>
                  )
                ) : savedConn ? (
                  <>
                    <ShieldOff className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                    <span className="text-text-muted">
                      {formatSslModeShort(
                        savedConn.sslMode ?? (savedConn.useTls ? "required" : "disabled")
                      )}
                    </span>
                  </>
                ) : (
                  <span className="text-text-muted">-</span>
                )}
              </dd>

              {dbTab.tlsInfo && dbTab.tlsInfo.state !== "not_applicable" && (
                <>
                  <dt className="text-text-muted">{t("db.tlsConfiguredMode")}</dt>
                  <dd className="col-span-2 font-mono text-text-secondary">
                    {formatSslModeShort(dbTab.tlsInfo.configuredMode)}
                    {dbTab.tlsInfo.effectiveMode !== dbTab.tlsInfo.configuredMode && (
                      <span className="ml-1 text-warning">
                        → {formatSslModeShort(dbTab.tlsInfo.effectiveMode)}
                      </span>
                    )}
                  </dd>

                  {(dbTab.tlsInfo.protocolVersion || dbTab.tlsInfo.cipher) && (
                    <>
                      <dt className="text-text-muted">{t("db.tlsProtocolCipher")}</dt>
                      <dd className="col-span-2 break-all font-mono text-[0.65rem] text-text-secondary">
                        {[dbTab.tlsInfo.protocolVersion, dbTab.tlsInfo.cipher]
                          .filter(Boolean)
                          .join(" · ")}
                      </dd>
                    </>
                  )}
                </>
              )}
            </>
          )}

          {dbTab.serverVersion && (
            <>
              <dt className="text-text-muted">{t("dbPanel.serverVersion")}</dt>
              <dd className="col-span-2 break-all font-mono text-text-secondary">
                {dbTab.serverVersion}
              </dd>
            </>
          )}

          {tunnelSession && (
            <>
              <dt className="text-text-muted">{t("db.sshTunnelShort")}</dt>
              <dd className="col-span-2 flex items-center gap-1 font-mono text-accent">
                <Route className="h-3 w-3 shrink-0" />
                <span className="truncate">
                  {tunnelSession.name} ({tunnelSession.host})
                </span>
              </dd>
            </>
          )}

          {envMeta && (
            <>
              <dt className="text-text-muted">{t("env.label")}</dt>
              <dd className="col-span-2">
                <span
                  className="inline-block rounded-sm px-1.5 py-0.5 text-[0.625rem] font-bold text-white"
                  style={{ backgroundColor: envMeta.color }}
                >
                  {envMeta.shortLabel}
                </span>
              </dd>
            </>
          )}
        </dl>

        {dbTab.tlsInfo?.temporaryOverride && (
          <div className="space-y-1.5 rounded-sm border border-warning/40 bg-warning/10 px-2 py-1.5 text-[0.6875rem] text-warning">
            <div>{t("db.tlsTempOverrideNotice")}</div>
            <button
              type="button"
              onClick={() => void reconnectDbTab(activeTab.id)}
              className="inline-flex items-center gap-1 rounded-sm bg-warning/20 px-2 py-0.5 text-[0.65rem] font-medium text-warning hover:bg-warning/30"
            >
              <RefreshCw className="h-3 w-3" />
              {t("db.tlsReconnectSavedPolicy")}
            </button>
          </div>
        )}

        {dbTab.tlsInfo?.state === "downgraded_plaintext" && (
          <div className="rounded-sm border border-warning/40 bg-warning/10 px-2 py-1.5 text-[0.6875rem] text-warning">
            {t("db.tlsDowngradedNotice")}
          </div>
        )}

        {dbTab.errorMessage && (
          <div className="rounded-sm bg-error/10 px-2 py-1.5 text-[0.6875rem] text-error">
            {dbTab.errorMessage}
          </div>
        )}
      </div>

      {/* Live Workspace Stats */}
      <div className="space-y-2 rounded-md border border-border bg-app p-3">
        <div className="flex items-center gap-1.5 font-semibold text-text-primary">
          <Database className="h-3.5 w-3.5 text-accent" />
          <span>{t("dbPanel.workspaceStatus")}</span>
        </div>
        <dl className="grid grid-cols-3 gap-y-1.5 text-[0.6875rem]">
          <dt className="text-text-muted">{t("dbPanel.activeNamespace")}</dt>
          <dd className="col-span-2 truncate font-mono text-text-primary">
            {ctx?.selectedNs || dbTab.database || "-"}
          </dd>
          <dt className="text-text-muted">{t("dbPanel.namespaceCount")}</dt>
          <dd className="col-span-2 font-mono text-text-secondary">{dbTab.namespaces.length}</dd>
          <dt className="text-text-muted">{t("dbPanel.objectCount")}</dt>
          <dd className="col-span-2 font-mono text-text-secondary">{ctx?.objects.length ?? 0}</dd>
          {ctx?.selectedObj && (
            <>
              <dt className="text-text-muted">{t("dbPanel.selectedObject")}</dt>
              <dd className="col-span-2 truncate font-mono text-accent">
                {ctx.selectedObj.name}
              </dd>
            </>
          )}
        </dl>
      </div>

      {/* Notes */}
      {savedConn?.notes && (
        <div className="select-text space-y-1.5 rounded-md border border-border bg-app p-3">
          <div className="flex items-center gap-1.5 font-semibold text-text-primary">
            <FileText className="h-3.5 w-3.5 text-accent" />
            <span>{t("sessionModal.notes")}</span>
          </div>
          <p className="whitespace-pre-wrap text-[0.6875rem] text-text-secondary">{savedConn.notes}</p>
        </div>
      )}

      {/* Actions */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void reconnectDbTab(activeTab.id)}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-sm bg-accent py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t("common.reconnect")}
        </button>
        {savedConn && (
          <button
            type="button"
            onClick={() => openDbModal(savedConn)}
            className="inline-flex items-center justify-center gap-1.5 rounded-sm border border-border bg-panel px-3 py-1.5 text-xs text-text-primary hover:bg-hover"
          >
            <Pencil className="h-3.5 w-3.5" />
            {t("common.edit")}
          </button>
        )}
      </div>
    </div>
  );
};
