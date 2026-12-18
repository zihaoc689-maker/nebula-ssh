import React, { useRef, useState } from "react";
import {
  CheckCircle2,
  Database,
  FolderOpen,
  Link,
  Loader2,
  PlugZap,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  X,
  XCircle,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { DB_ENGINES, getDbEngineMeta, parseDbConnectionUri } from "../../lib/dbEngines";
import { ENV_OPTIONS } from "../../lib/safety";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type {
  DbConnection,
  DbEngine,
  DbSecretInput,
  DbSslMode,
  DbTlsInfo,
  EnvTag,
} from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const DatabaseModal: React.FC = () => {
  const { t } = useI18n();
  const open = useAppStore((s) => s.dbModalOpen);
  const editing = useAppStore((s) => s.editingDbConnection);
  const defaultGroupId = useAppStore((s) => s.defaultGroupIdForNewDb);
  const saveDbConnection = useAppStore((s) => s.saveDbConnection);
  const closeDbModal = useAppStore((s) => s.closeDbModal);
  const pushToast = useAppStore((s) => s.pushToast);

  const snapshotRef = useRef<{ editing: DbConnection | null; groupId: string | null }>({
    editing,
    groupId: defaultGroupId,
  });
  if (open) {
    snapshotRef.current = { editing, groupId: defaultGroupId };
  }
  const activeEditing = open ? editing : snapshotRef.current.editing;
  const activeGroupId = open ? defaultGroupId : snapshotRef.current.groupId;

  return (
    <AnimatedModal open={open} onBackdropClick={closeDbModal}>
      <DatabaseModalInner
        key={activeEditing?.id ?? `new-db-${activeGroupId ?? "root"}`}
        editing={activeEditing}
        defaultGroupId={activeGroupId}
        onSave={async (conn, secrets) => {
          await saveDbConnection(conn, secrets);
          pushToast("success", t("db.saved"));
          closeDbModal();
        }}
        onClose={closeDbModal}
      />
    </AnimatedModal>
  );
};

const DatabaseModalInner: React.FC<{
  editing: DbConnection | null;
  defaultGroupId: string | null;
  onSave: (conn: DbConnection, secrets: DbSecretInput) => Promise<void>;
  onClose: () => void;
}> = ({ editing, defaultGroupId, onSave, onClose }) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);
  const sessions = useAppStore((s) => s.sessions);
  const dbGroups = useAppStore((s) => s.dbGroups);

  const initialEngine: DbEngine = editing?.engine ?? "mysql";
  const initialMeta = getDbEngineMeta(initialEngine);

  const [engine, setEngine] = useState<DbEngine>(initialEngine);
  const [name, setName] = useState(editing?.name ?? "");
  const [groupId, setGroupId] = useState<string>(editing?.groupId ?? defaultGroupId ?? "");
  const [environment, setEnvironment] = useState<EnvTag | "">(editing?.environment ?? "");
  const [sshTunnelSessionId, setSshTunnelSessionId] = useState<string>(
    editing?.sshTunnelSessionId ?? ""
  );
  const [host, setHost] = useState(editing?.host ?? "127.0.0.1");
  const [port, setPort] = useState(String(editing?.port ?? initialMeta.defaultPort));
  const [username, setUsername] = useState(editing?.username ?? initialMeta.defaultUser);
  const [passwordInput, setPasswordInput] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [database, setDatabase] = useState(editing?.database ?? initialMeta.defaultDb);
  const [filePath, setFilePath] = useState(editing?.filePath ?? "");
  const initialSslMode: DbSslMode =
    editing?.sslMode ?? (editing?.useTls ? "required" : "disabled");
  const [sslMode, setSslMode] = useState<DbSslMode>(initialSslMode);
  const [useTls, setUseTls] = useState(initialSslMode !== "disabled");
  const [redisDb, setRedisDb] = useState(String(editing?.redisDb ?? 0));
  const [authSource, setAuthSource] = useState(editing?.authSource ?? "");
  const [connectionUri, setConnectionUri] = useState(editing?.connectionUri ?? "");
  const [notes, setNotes] = useState(editing?.notes ?? "");
  const [uriInput, setUriInput] = useState(editing?.connectionUri ?? "");

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    tlsInfo?: DbTlsInfo | null;
  } | null>(null);

  const handleEngineSwitch = (next: DbEngine) => {
    const prevMeta = getDbEngineMeta(engine);
    const nextMeta = getDbEngineMeta(next);
    setEngine(next);
    if (next !== "mongodb") setConnectionUri("");
    setTestResult(null);
    if (!editing || Number(port) === prevMeta.defaultPort) {
      setPort(String(nextMeta.defaultPort));
    }
    if (!editing && (username === prevMeta.defaultUser || !username)) {
      setUsername(nextMeta.defaultUser);
    }
    if (!editing && (database === prevMeta.defaultDb || !database)) {
      setDatabase(nextMeta.defaultDb);
    }
    if (!editing) {
      setSslMode("disabled");
      setUseTls(false);
    }
  };

  const handleParseUri = () => {
    const parsed = parseDbConnectionUri(uriInput);
    if (!parsed) {
      pushToast("warning", t("db.uriInvalid"));
      return;
    }
    if (parsed.engine) setEngine(parsed.engine);
    if (parsed.host) setHost(parsed.host);
    if (parsed.port !== undefined) setPort(String(parsed.port));
    if (parsed.username !== undefined) setUsername(parsed.username);
    if (parsed.password !== undefined) {
      setPasswordInput(parsed.password);
      setClearPassword(false);
    }
    if (parsed.database !== undefined) setDatabase(parsed.database);
    if (parsed.authSource !== undefined) setAuthSource(parsed.authSource);
    setConnectionUri(parsed.connectionUri ?? "");
    if (parsed.filePath !== undefined) setFilePath(parsed.filePath);
    if (parsed.sslMode !== undefined) {
      setSslMode(parsed.sslMode);
      setUseTls(parsed.sslMode !== "disabled");
    } else if (parsed.useTls !== undefined) {
      setUseTls(parsed.useTls);
      setSslMode(parsed.useTls ? "preferred" : "disabled");
    }
    if (parsed.redisDb !== undefined) setRedisDb(String(parsed.redisDb));
    pushToast("success", t("db.uriParsed"));
  };

  const buildPayload = (): { conn: DbConnection; secrets: DbSecretInput } => {
    const meta = getDbEngineMeta(engine);
    const fallbackName =
      engine === "sqlite"
        ? filePath.split(/[\\/]/).pop() || "SQLite DB"
        : `${meta.name} (${host.trim() || "127.0.0.1"}:${Number(port) || meta.defaultPort})`;

    const isSqlSslEngine = engine === "mysql" || engine === "mariadb" || engine === "postgres";
    const resolvedSslMode: DbSslMode = isSqlSslEngine
      ? sslMode
      : useTls
        ? "required"
        : "disabled";
    const conn: DbConnection = {
      id: editing?.id ?? "",
      name: name.trim() || fallbackName,
      engine,
      host: host.trim() || "127.0.0.1",
      port: engine === "sqlite" ? 0 : Number(port) || meta.defaultPort,
      username: username.trim(),
      hasPassword: editing?.hasPassword ?? false,
      database: database.trim(),
      filePath: engine === "sqlite" ? filePath.trim() || null : null,
      useTls: resolvedSslMode !== "disabled",
      sslMode: resolvedSslMode,
      redisDb: Math.max(0, Number(redisDb) || 0),
      authSource: engine === "mongodb" ? authSource.trim() || null : null,
      connectionUri: engine === "mongodb" ? connectionUri.trim() || null : null,
      groupId: groupId || null,
      sshTunnelSessionId: engine === "sqlite" ? null : sshTunnelSessionId || null,
      environment: environment || null,
      notes: notes.trim() || null,
      sortOrder: editing?.sortOrder ?? 0,
      createdAt: editing?.createdAt ?? "",
      updatedAt: "",
    };
    const secrets: DbSecretInput = {
      password: passwordInput || undefined,
      clearPassword,
    };
    return { conn, secrets };
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const { conn, secrets } = buildPayload();
      const res = await api.testDbConnection(conn, secrets);
      setTestResult({ ok: res.ok, message: res.message, tlsInfo: res.tlsInfo ?? null });
    } catch (err) {
      setTestResult({ ok: false, message: String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (engine === "sqlite" && !filePath.trim()) return;
    if (engine !== "sqlite" && !host.trim()) return;
    setSaving(true);
    try {
      const { conn, secrets } = buildPayload();
      await onSave(conn, secrets);
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setSaving(false);
    }
  };

  const sqlEngines = DB_ENGINES.filter((e) => e.category === "sql");
  const nosqlEngines = DB_ENGINES.filter((e) => e.category === "nosql");

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Database className="h-4 w-4 text-accent" />
          <h3 className="text-sm font-semibold text-text-primary">
            {editing ? t("db.editConnection") : t("db.newConnection")}
          </h3>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Body */}
      <div
        style={{ scrollbarGutter: "stable" }}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs"
      >
        {/* Engine Selector */}
        <div className="space-y-2">
          <div className="font-medium text-text-primary">{t("db.engine")}</div>
          <div className="space-y-2 rounded-md border border-border bg-app p-2.5">
            <div>
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                {t("db.categorySql")}
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {sqlEngines.map((item) => {
                  const active = engine === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleEngineSwitch(item.id)}
                      className={`flex items-center justify-center gap-1.5 rounded-sm border px-2 py-1.5 font-medium ${
                        active
                          ? "border-accent bg-accent/15 text-text-primary ring-1 ring-accent"
                          : "border-border bg-panel text-text-secondary hover:bg-hover hover:text-text-primary"
                      }`}
                    >
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: item.badgeColor }}
                      />
                      <span className="truncate">{item.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="border-t border-border/70 pt-2">
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                {t("db.categoryNosql")}
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {nosqlEngines.map((item) => {
                  const active = engine === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleEngineSwitch(item.id)}
                      className={`flex items-center justify-center gap-1.5 rounded-sm border px-2 py-1.5 font-medium ${
                        active
                          ? "border-accent bg-accent/15 text-text-primary ring-1 ring-accent"
                          : "border-border bg-panel text-text-secondary hover:bg-hover hover:text-text-primary"
                      }`}
                    >
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: item.badgeColor }}
                      />
                      <span className="truncate">{item.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* URI Quick Parse */}
        <div className="space-y-1">
          <span className="text-text-secondary">{t("db.uriQuickFill")}</span>
          <div className="flex items-center gap-1.5">
            <div className="flex flex-1 items-center rounded-sm border border-border bg-app px-2">
              <Link className="mr-1.5 h-3.5 w-3.5 shrink-0 text-text-muted" />
              <input
                type="text"
                value={uriInput}
                onChange={(e) => setUriInput(e.target.value)}
                placeholder={t("db.uriPlaceholder")}
                className="h-7 w-full bg-transparent font-mono text-xs text-text-primary placeholder:font-sans placeholder:text-text-muted focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={handleParseUri}
              disabled={!uriInput.trim()}
              className="h-7 rounded-sm border border-border bg-app px-2.5 font-medium text-text-primary hover:bg-hover disabled:opacity-40"
            >
              {t("db.uriParseBtn")}
            </button>
          </div>
        </div>

        {/* Name */}
        <label className="block space-y-1">
          <span className="text-text-secondary">{t("db.name")}</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("db.namePlaceholder")}
            className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
          />
        </label>

        {/* SQLite File Picker vs Network DB fields */}
        {engine === "sqlite" ? (
          <label className="block space-y-1">
            <span className="text-text-secondary">{t("db.filePath")} *</span>
            <div className="flex items-center gap-1.5">
              <input
                required
                type="text"
                value={filePath}
                onChange={(e) => setFilePath(e.target.value)}
                placeholder={t("db.filePathPlaceholder")}
                className="flex-1 rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
              />
              <button
                type="button"
                onClick={async () => {
                  const picked = await api.pickFile(t("db.filePath"));
                  if (picked) setFilePath(picked);
                }}
                className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-secondary hover:bg-hover hover:text-text-primary"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {t("common.browse")}
              </button>
            </div>
          </label>
        ) : (
          <>
            <div className="grid grid-cols-4 gap-3">
              <label className="col-span-3 space-y-1">
                <span className="text-text-secondary">{t("db.host")} *</span>
                <input
                  required
                  type="text"
                  value={host}
                  onChange={(e) => {
                    setHost(e.target.value);
                    if (connectionUri) setConnectionUri("");
                  }}
                  placeholder="127.0.0.1"
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                />
              </label>
              <label className="space-y-1">
                <span className="text-text-secondary">{t("db.port")}</span>
                <input
                  type="number"
                  value={port}
                  onChange={(e) => {
                    setPort(e.target.value);
                    if (connectionUri) setConnectionUri("");
                  }}
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-text-secondary">{t("db.username")}</span>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                />
              </label>
              <div className="space-y-1">
                <span className="text-text-secondary">{t("db.password")}</span>
                <input
                  type="password"
                  value={passwordInput}
                  onChange={(e) => {
                    setPasswordInput(e.target.value);
                    setClearPassword(false);
                  }}
                  placeholder={
                    editing?.hasPassword
                      ? t("db.passwordSavedHint")
                      : t("db.passwordPlaceholder")
                  }
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                />
                {editing?.hasPassword && (
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-text-muted">
                    <input
                      type="checkbox"
                      checked={clearPassword}
                      onChange={(e) => setClearPassword(e.target.checked)}
                    />
                    {t("db.clearPassword")}
                  </label>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              {engine === "redis" ? (
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("db.redisDb")}</span>
                  <input
                    type="number"
                    min={0}
                    max={15}
                    value={redisDb}
                    onChange={(e) => setRedisDb(e.target.value)}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
              ) : engine !== "elasticsearch" ? (
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("db.database")}</span>
                  <input
                    type="text"
                    value={database}
                    onChange={(e) => setDatabase(e.target.value)}
                    placeholder={t("db.databasePlaceholder")}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
              ) : (
                <div />
              )}

              {engine === "mongodb" ? (
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("db.authSource")}</span>
                  <input
                    type="text"
                    value={authSource}
                    onChange={(e) => setAuthSource(e.target.value)}
                    placeholder="admin"
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
              ) : engine === "mysql" || engine === "mariadb" || engine === "postgres" ? (
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("db.sslMode")}</span>
                  <select
                    value={sslMode}
                    onChange={(e) => {
                      const nextMode = e.target.value as DbSslMode;
                      setSslMode(nextMode);
                      setUseTls(nextMode !== "disabled");
                    }}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                  >
                    <option value="disabled">{t("db.sslDisabled")}</option>
                    <option value="preferred">{t("db.sslPreferred")}</option>
                    <option value="required">{t("db.sslRequired")}</option>
                    <option value="verify_ca">{t("db.sslVerifyCa")}</option>
                    <option value="verify_identity">{t("db.sslVerifyIdentity")}</option>
                  </select>
                </label>
              ) : (
                <label className="flex cursor-pointer items-center gap-2 pt-5">
                  <input
                    type="checkbox"
                    checked={useTls}
                    onChange={(e) => {
                      setUseTls(e.target.checked);
                      setSslMode(e.target.checked ? "required" : "disabled");
                    }}
                    className="h-4 w-4 accent-accent"
                  />
                  <span className="text-text-primary">{t("db.useTls")}</span>
                </label>
              )}
            </div>

            {engine === "mongodb" && (
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={useTls}
                  onChange={(e) => setUseTls(e.target.checked)}
                  className="h-4 w-4 accent-accent"
                />
                <span className="text-text-primary">{t("db.useTls")}</span>
              </label>
            )}

            {/* SSH Tunnel Selector */}
            <div className="space-y-1.5 rounded-md border border-border bg-app p-2.5">
              <div className="flex items-center justify-between">
                <span className="font-medium text-text-primary">{t("db.sshTunnelTitle")}</span>
                <span className="text-[10.5px] text-text-muted">{t("db.sshTunnelHint")}</span>
              </div>
              <select
                value={sshTunnelSessionId}
                onChange={(e) => setSshTunnelSessionId(e.target.value)}
                className="w-full rounded-sm border border-border bg-panel px-2.5 py-1.5 text-text-primary"
              >
                <option value="">{t("db.sshTunnelNone")}</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.username}@{s.host}:{s.port})
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        {/* Group & Environment Tag */}
        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="text-text-secondary">{t("sessionModal.group")}</span>
            <select
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
            >
              <option value="">{t("sessionModal.groupRoot")}</option>
              {dbGroups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-text-secondary">{t("env.label")}</span>
            <select
              value={environment}
              onChange={(e) => setEnvironment(e.target.value as EnvTag | "")}
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
            >
              <option value="">{t("common.none")}</option>
              {ENV_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.shortLabel} — {t(`env.${opt.id}`)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label className="block space-y-1">
          <span className="text-text-secondary">{t("db.notes")}</span>
          <textarea
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
          />
        </label>
      </div>

      {/* Test result banner */}
      {testResult && (
        <div
          className={`flex flex-wrap items-center gap-2 border-t border-border px-4 py-2 text-xs ${
            testResult.ok ? "bg-success/10 text-success" : "bg-error/10 text-error"
          }`}
        >
          {testResult.ok ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <XCircle className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="min-w-0 flex-1 break-all">{testResult.message}</span>
          {testResult.ok &&
            testResult.tlsInfo &&
            testResult.tlsInfo.state !== "not_applicable" && (
              <span
                className={`inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                  testResult.tlsInfo.state === "encrypted"
                    ? "bg-success/20 text-success"
                    : testResult.tlsInfo.state === "downgraded_plaintext"
                      ? "bg-warning/20 text-warning"
                      : "bg-panel text-text-muted"
                }`}
              >
                {testResult.tlsInfo.state === "encrypted" ? (
                  <ShieldCheck className="h-3 w-3" />
                ) : testResult.tlsInfo.state === "downgraded_plaintext" ? (
                  <ShieldAlert className="h-3 w-3" />
                ) : (
                  <ShieldOff className="h-3 w-3" />
                )}
                <span>
                  {testResult.tlsInfo.state === "encrypted"
                    ? [testResult.tlsInfo.protocolVersion, testResult.tlsInfo.cipher]
                        .filter(Boolean)
                        .join(" · ") || t("db.tlsStatusEncrypted")
                    : testResult.tlsInfo.state === "downgraded_plaintext"
                      ? t("db.tlsStatusDowngraded")
                      : testResult.tlsInfo.state === "unknown"
                        ? t("db.tlsStatusUnknown")
                        : t("db.tlsStatusPlaintext")}
                </span>
              </span>
            )}
        </div>
      )}

      {/* Footer */}
      <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs">
        <button
          type="button"
          disabled={testing || saving}
          onClick={() => void handleTest()}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-app px-3 py-1.5 font-medium text-text-primary hover:bg-hover disabled:opacity-50"
        >
          {testing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
          ) : (
            <PlugZap className="h-3.5 w-3.5 text-accent" />
          )}
          <span>{testing ? t("db.testing") : t("db.testBtn")}</span>
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border bg-app px-3 py-1.5 font-medium text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={saving}
            className="rounded-md bg-accent px-4 py-1.5 font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            {saving ? t("editor.saving") : t("common.save")}
          </button>
        </div>
      </div>
    </form>
  );
};
