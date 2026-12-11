import React, { useRef, useState } from "react";
import {
  CheckCircle2,
  FolderOpen,
  Loader2,
  Network,
  PlugZap,
  Plus,
  Route,
  Shield,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { ENV_OPTIONS } from "../../lib/safety";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type {
  AuthMethod,
  EnvTag,
  HopSecretInput,
  PortForwardKind,
  PortForwardRule,
  ProxyJumpHop,
  Session,
} from "../../types";
import { AnimatedModal } from "./AnimatedModal";

interface HopDraft extends ProxyJumpHop {
  passwordInput: string;
  clearPassword: boolean;
  passphraseInput: string;
  clearPassphrase: boolean;
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const SessionModal: React.FC = () => {
  const { t } = useI18n();
  const open = useAppStore((s) => s.sessionModalOpen);
  const editing = useAppStore((s) => s.editingSession);
  const defaultGroupId = useAppStore((s) => s.defaultGroupIdForNewSession);
  const groups = useAppStore((s) => s.groups);
  const settings = useAppStore((s) => s.settings);
  const saveSession = useAppStore((s) => s.saveSession);
  const closeSessionModal = useAppStore((s) => s.closeSessionModal);
  const pushToast = useAppStore((s) => s.pushToast);

  // Preserve last props while closing so exit animation never flickers or remounts inner form
  const snapshotRef = useRef<{ editing: Session | null; groupId: string | null }>({
    editing,
    groupId: defaultGroupId,
  });
  if (open) {
    snapshotRef.current = { editing, groupId: defaultGroupId };
  }
  const activeEditing = open ? editing : snapshotRef.current.editing;
  const activeGroupId = open ? defaultGroupId : snapshotRef.current.groupId;

  return (
    <AnimatedModal open={open} onBackdropClick={closeSessionModal}>
      <SessionModalInner
        key={activeEditing?.id ?? `new-${activeGroupId ?? "root"}`}
        editing={activeEditing}
        defaultGroupId={activeGroupId}
        groups={groups}
        defaultReconnectAttempts={settings.defaultReconnectAttempts}
        defaultReconnectIntervalMs={settings.defaultReconnectIntervalMs}
        onSave={async (session, secrets) => {
          await saveSession(session, secrets);
          pushToast("success", t("sessionModal.saved"));
          closeSessionModal();
        }}
        onClose={closeSessionModal}
      />
    </AnimatedModal>
  );
};

interface InnerProps {
  editing: Session | null;
  defaultGroupId: string | null;
  groups: { id: string; name: string }[];
  defaultReconnectAttempts: number;
  defaultReconnectIntervalMs: number;
  onSave: (
    session: Session,
    secrets: {
      password?: string;
      clearPassword?: boolean;
      passphrase?: string;
      clearPassphrase?: boolean;
      hopSecrets: HopSecretInput[];
    }
  ) => Promise<void>;
  onClose: () => void;
}

const SessionModalInner: React.FC<InnerProps> = ({
  editing,
  defaultGroupId,
  groups,
  defaultReconnectAttempts,
  defaultReconnectIntervalMs,
  onSave,
  onClose,
}) => {
  const { t } = useI18n();
  const [tab, setTab] = useState<"basic" | "proxy" | "forwards">("basic");
  const [name, setName] = useState(editing?.name ?? "");
  const [groupId, setGroupId] = useState<string>(editing?.groupId ?? defaultGroupId ?? "");
  const [host, setHost] = useState(editing?.host ?? "");
  const [port, setPort] = useState(String(editing?.port ?? 22));
  const [username, setUsername] = useState(editing?.username ?? "root");
  const [authMethod, setAuthMethod] = useState<AuthMethod>(editing?.authMethod ?? "password");
  const [privateKeyPath, setPrivateKeyPath] = useState(editing?.privateKeyPath ?? "");
  const [passwordInput, setPasswordInput] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [passphraseInput, setPassphraseInput] = useState("");
  const [clearPassphrase, setClearPassphrase] = useState(false);
  const [reconnectAttempts, setReconnectAttempts] = useState(
    String(editing?.reconnectAttempts ?? defaultReconnectAttempts)
  );
  const [reconnectIntervalMs, setReconnectIntervalMs] = useState(
    String(editing?.reconnectIntervalMs ?? defaultReconnectIntervalMs)
  );
  const [keepaliveSec, setKeepaliveSec] = useState(String(editing?.keepaliveIntervalSec ?? 30));
  const [environment, setEnvironment] = useState<EnvTag | "">(editing?.environment ?? "");
  const [notes, setNotes] = useState(editing?.notes ?? "");

  const [hops, setHops] = useState<HopDraft[]>(
    () =>
      editing?.proxyJumps.map((h) => ({
        ...h,
        passwordInput: "",
        clearPassword: false,
        passphraseInput: "",
        clearPassphrase: false,
      })) ?? []
  );

  const [forwards, setForwards] = useState<PortForwardRule[]>(() => editing?.portForwards ?? []);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  const pickKeyFile = async (onPicked: (path: string) => void) => {
    const selected = await api.pickFile(t("sessionModal.privateKeyPath"));
    if (selected) onPicked(selected);
  };

  const addHop = () => {
    setHops((prev) => [
      ...prev,
      {
        id: newId(),
        host: "",
        port: 22,
        username: "root",
        authMethod: "agent",
        privateKeyPath: "",
        hasPassword: false,
        hasPassphrase: false,
        passwordInput: "",
        clearPassword: false,
        passphraseInput: "",
        clearPassphrase: false,
      },
    ]);
  };

  const addForward = () => {
    setForwards((prev) => [
      ...prev,
      {
        id: newId(),
        name: `Tunnel ${prev.length + 1}`,
        kind: "local",
        bindHost: "127.0.0.1",
        bindPort: 8080 + prev.length,
        targetHost: "127.0.0.1",
        targetPort: 80,
        autoStart: true,
      },
    ]);
  };

  const buildPayload = () => {
    const cleanHops: ProxyJumpHop[] = hops
      .filter((h) => h.host.trim())
      .map((h) => ({
        id: h.id,
        host: h.host.trim(),
        port: Number(h.port) || 22,
        username: h.username.trim() || "root",
        authMethod: h.authMethod,
        privateKeyPath: h.privateKeyPath?.trim() || null,
        hasPassword: h.hasPassword,
        hasPassphrase: h.hasPassphrase,
      }));

    const hopSecrets: HopSecretInput[] = hops
      .filter((h) => h.host.trim())
      .map((h) => ({
        hopId: h.id,
        password: h.passwordInput || undefined,
        clearPassword: h.clearPassword,
        passphrase: h.passphraseInput || undefined,
        clearPassphrase: h.clearPassphrase,
      }));

    const session: Session = {
      id: editing?.id ?? "",
      name: name.trim() || `${username.trim()}@${host.trim()}`,
      groupId: groupId || null,
      sortOrder: editing?.sortOrder ?? 0,
      host: host.trim(),
      port: Number(port) || 22,
      username: username.trim(),
      authMethod,
      privateKeyPath: privateKeyPath.trim() || null,
      hasPassword: editing?.hasPassword ?? false,
      hasPassphrase: editing?.hasPassphrase ?? false,
      proxyJumps: cleanHops,
      portForwards: forwards,
      reconnectAttempts: Math.max(0, Number(reconnectAttempts) || 0),
      reconnectIntervalMs: Math.max(500, Number(reconnectIntervalMs) || 2000),
      keepaliveIntervalSec: Math.max(0, Number(keepaliveSec) || 30),
      environment: environment || null,
      notes: notes.trim() || null,
      createdAt: editing?.createdAt ?? "",
      updatedAt: "",
    };

    const secrets = {
      password: passwordInput || undefined,
      clearPassword,
      passphrase: passphraseInput || undefined,
      clearPassphrase,
      hopSecrets,
    };

    return { session, secrets };
  };

  const handleTestConnection = async () => {
    if (!host.trim() || !username.trim()) {
      setTestResult({ ok: false, message: t("sessionModal.validationHost") });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const { session, secrets } = buildPayload();
      const res = await api.testSessionConnection(session, secrets);
      setTestResult({ ok: res.ok, message: res.message });
    } catch (err) {
      setTestResult({ ok: false, message: String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!host.trim() || !username.trim()) return;
    setSaving(true);
    try {
      const { session, secrets } = buildPayload();
      await onSave(session, secrets);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl"
    >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold text-text-primary">
            {editing ? t("sessionModal.editTitle") : t("sessionModal.createTitle")}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Section Tabs */}
        <div className="flex items-center gap-1 border-b border-border bg-sidebar px-4 py-1.5 text-xs">
          {(
            [
              ["basic", t("sessionModal.tabBasic"), <Shield key="i1" className="h-3.5 w-3.5" />],
              [
                "proxy",
                t("sessionModal.tabProxy", { count: hops.length }),
                <Route key="i2" className="h-3.5 w-3.5" />,
              ],
              [
                "forwards",
                t("sessionModal.tabForward", { count: forwards.length }),
                <Network key="i3" className="h-3.5 w-3.5" />,
              ],
            ] as const
          ).map(([id, label, icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-sm px-2.5 py-1 font-medium ${
                tab === id
                  ? "bg-panel text-accent"
                  : "text-text-secondary hover:bg-hover hover:text-text-primary"
              }`}
            >
              {icon}
              <span>{label}</span>
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs">
          {tab === "basic" && (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-3">
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("sessionModal.name")}</span>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t("sessionModal.namePlaceholder")}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("sessionModal.group")}</span>
                  <select
                    value={groupId}
                    onChange={(e) => setGroupId(e.target.value)}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                  >
                    <option value="">{t("sessionModal.groupRoot")}</option>
                    {groups.map((g) => (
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

              <div className="grid grid-cols-4 gap-3">
                <label className="col-span-2 space-y-1">
                  <span className="text-text-secondary">{t("sessionModal.host")} *</span>
                  <input
                    required
                    type="text"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="192.168.1.100 / example.com"
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("sessionModal.port")}</span>
                  <input
                    type="number"
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("sessionModal.username")} *</span>
                  <input
                    required
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
              </div>

              <div className="space-y-2 rounded-md border border-border bg-app p-3">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-text-primary">{t("sessionModal.authMethod")}</span>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      ["password", t("auth.password")],
                      ["publicKey", t("auth.publicKey")],
                      ["agent", t("auth.agent")],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setAuthMethod(m)}
                      className={`rounded-sm border px-2 py-1.5 text-center font-medium ${
                        authMethod === m
                          ? "border-accent bg-accent/15 text-accent"
                          : "border-border bg-panel text-text-secondary hover:bg-hover"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {authMethod === "password" && (
                  <div className="pt-1 space-y-1.5">
                    <input
                      type="password"
                      value={passwordInput}
                      onChange={(e) => {
                        setPasswordInput(e.target.value);
                        setClearPassword(false);
                      }}
                      placeholder={
                        editing?.hasPassword
                          ? t("sessionModal.passwordSavedHint")
                          : t("sessionModal.passwordPlaceholder")
                      }
                      className="w-full rounded-sm border border-border bg-panel px-2.5 py-1.5 text-text-primary"
                    />
                    {editing?.hasPassword && (
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-text-muted">
                        <input
                          type="checkbox"
                          checked={clearPassword}
                          onChange={(e) => setClearPassword(e.target.checked)}
                        />
                        {t("sessionModal.clearSavedPassword")}
                      </label>
                    )}
                  </div>
                )}

                {authMethod === "publicKey" && (
                  <div className="pt-1 space-y-2">
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={privateKeyPath}
                        onChange={(e) => setPrivateKeyPath(e.target.value)}
                        placeholder="~/.ssh/id_ed25519"
                        className="flex-1 rounded-sm border border-border bg-panel px-2.5 py-1.5 font-mono text-text-primary"
                      />
                      <button
                        type="button"
                        onClick={() => void pickKeyFile(setPrivateKeyPath)}
                        className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2.5 py-1.5 text-text-secondary hover:bg-hover hover:text-text-primary"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        {t("common.browse")}
                      </button>
                    </div>
                    <input
                      type="password"
                      value={passphraseInput}
                      onChange={(e) => {
                        setPassphraseInput(e.target.value);
                        setClearPassphrase(false);
                      }}
                      placeholder={
                        editing?.hasPassphrase
                          ? t("sessionModal.passphraseSavedHint")
                          : t("sessionModal.passphrasePlaceholder")
                      }
                      className="w-full rounded-sm border border-border bg-panel px-2.5 py-1.5 text-text-primary"
                    />
                    {editing?.hasPassphrase && (
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-text-muted">
                        <input
                          type="checkbox"
                          checked={clearPassphrase}
                          onChange={(e) => setClearPassphrase(e.target.checked)}
                        />
                        {t("sessionModal.clearSavedPassphrase")}
                      </label>
                    )}
                  </div>
                )}

                {authMethod === "agent" && (
                  <p className="pt-1 text-[11px] text-text-muted">
                    {t("sessionModal.agentHint")}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-3 gap-3">
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("sessionModal.reconnectAttempts")}</span>
                  <input
                    type="number"
                    min={0}
                    max={20}
                    value={reconnectAttempts}
                    onChange={(e) => setReconnectAttempts(e.target.value)}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("sessionModal.reconnectInterval")}</span>
                  <input
                    type="number"
                    min={500}
                    step={500}
                    value={reconnectIntervalMs}
                    onChange={(e) => setReconnectIntervalMs(e.target.value)}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("sessionModal.keepalive")}</span>
                  <input
                    type="number"
                    min={0}
                    value={keepaliveSec}
                    onChange={(e) => setKeepaliveSec(e.target.value)}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-text-secondary">{t("sessionModal.notes")}</span>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={t("sessionModal.notesPlaceholder")}
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                />
              </label>
            </div>
          )}

          {tab === "proxy" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-text-secondary">{t("sessionModal.proxyDesc")}</p>
                <button
                  type="button"
                  onClick={addHop}
                  className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1 font-medium text-white hover:bg-accent-hover"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t("sessionModal.addHop")}
                </button>
              </div>

              {hops.map((hop, idx) => (
                <div
                  key={hop.id}
                  className="space-y-2 rounded-md border border-border bg-app p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-accent">
                      {t("sessionModal.hopLabel", { index: idx + 1 })}
                    </span>
                    <button
                      type="button"
                      onClick={() => setHops((prev) => prev.filter((x) => x.id !== hop.id))}
                      className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-error"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-4 gap-2">
                    <input
                      type="text"
                      value={hop.host}
                      onChange={(e) =>
                        setHops((prev) =>
                          prev.map((x) => (x.id === hop.id ? { ...x, host: e.target.value } : x))
                        )
                      }
                      placeholder={t("sessionModal.host")}
                      className="col-span-2 rounded-sm border border-border bg-panel px-2 py-1 font-mono text-text-primary"
                    />
                    <input
                      type="number"
                      value={hop.port}
                      onChange={(e) =>
                        setHops((prev) =>
                          prev.map((x) =>
                            x.id === hop.id ? { ...x, port: Number(e.target.value) || 22 } : x
                          )
                        )
                      }
                      placeholder={t("sessionModal.port")}
                      className="rounded-sm border border-border bg-panel px-2 py-1 font-mono text-text-primary"
                    />
                    <input
                      type="text"
                      value={hop.username}
                      onChange={(e) =>
                        setHops((prev) =>
                          prev.map((x) =>
                            x.id === hop.id ? { ...x, username: e.target.value } : x
                          )
                        )
                      }
                      placeholder={t("sessionModal.username")}
                      className="rounded-sm border border-border bg-panel px-2 py-1 font-mono text-text-primary"
                    />
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    <select
                      value={hop.authMethod}
                      onChange={(e) =>
                        setHops((prev) =>
                          prev.map((x) =>
                            x.id === hop.id
                              ? { ...x, authMethod: e.target.value as AuthMethod }
                              : x
                          )
                        )
                      }
                      className="rounded-sm border border-border bg-panel px-2 py-1 text-text-primary"
                    >
                      <option value="agent">{t("auth.agent")}</option>
                      <option value="password">{t("auth.password")}</option>
                      <option value="publicKey">{t("auth.publicKey")}</option>
                    </select>

                    {hop.authMethod === "password" && (
                      <input
                        type="password"
                        value={hop.passwordInput}
                        onChange={(e) =>
                          setHops((prev) =>
                            prev.map((x) =>
                              x.id === hop.id ? { ...x, passwordInput: e.target.value } : x
                            )
                          )
                        }
                        placeholder={
                          hop.hasPassword
                            ? t("sessionModal.passwordSavedHint")
                            : t("sessionModal.passwordPlaceholder")
                        }
                        className="col-span-2 rounded-sm border border-border bg-panel px-2 py-1 text-text-primary"
                      />
                    )}

                    {hop.authMethod === "publicKey" && (
                      <>
                        <input
                          type="text"
                          value={hop.privateKeyPath ?? ""}
                          onChange={(e) =>
                            setHops((prev) =>
                              prev.map((x) =>
                                x.id === hop.id ? { ...x, privateKeyPath: e.target.value } : x
                              )
                            )
                          }
                          placeholder="~/.ssh/id_ed25519"
                          className="rounded-sm border border-border bg-panel px-2 py-1 font-mono text-text-primary"
                        />
                        <input
                          type="password"
                          value={hop.passphraseInput}
                          onChange={(e) =>
                            setHops((prev) =>
                              prev.map((x) =>
                                x.id === hop.id ? { ...x, passphraseInput: e.target.value } : x
                              )
                            )
                          }
                          placeholder={
                            hop.hasPassphrase
                              ? t("sessionModal.passphraseSavedHint")
                              : t("sessionModal.passphrasePlaceholder")
                          }
                          className="rounded-sm border border-border bg-panel px-2 py-1 text-text-primary"
                        />
                      </>
                    )}
                  </div>
                </div>
              ))}

              {hops.length === 0 && (
                <div className="rounded-md border border-dashed border-border py-8 text-center text-text-muted">
                  {t("sessionModal.noHops")}
                </div>
              )}
            </div>
          )}

          {tab === "forwards" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-text-secondary">{t("sessionModal.forwardDesc")}</p>
                <button
                  type="button"
                  onClick={addForward}
                  className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1 font-medium text-white hover:bg-accent-hover"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t("sessionModal.addForward")}
                </button>
              </div>

              {forwards.map((fw) => (
                <div
                  key={fw.id}
                  className="space-y-2 rounded-md border border-border bg-app p-3"
                >
                  <div className="flex items-center gap-2">
                    <select
                      value={fw.kind}
                      onChange={(e) =>
                        setForwards((prev) =>
                          prev.map((x) =>
                            x.id === fw.id
                              ? { ...x, kind: e.target.value as PortForwardKind }
                              : x
                          )
                        )
                      }
                      className="rounded-sm border border-border bg-panel px-2 py-1 text-text-primary"
                    >
                      <option value="local">{t("pf.kindLocal")}</option>
                      <option value="remote">{t("pf.kindRemote")}</option>
                      <option value="dynamic">{t("pf.kindDynamic")}</option>
                    </select>
                    <input
                      type="text"
                      value={fw.name}
                      onChange={(e) =>
                        setForwards((prev) =>
                          prev.map((x) => (x.id === fw.id ? { ...x, name: e.target.value } : x))
                        )
                      }
                      placeholder={t("pf.namePlaceholder")}
                      className="flex-1 rounded-sm border border-border bg-panel px-2 py-1 text-text-primary"
                    />
                    <label className="inline-flex items-center gap-1 text-[11px] text-text-secondary">
                      <input
                        type="checkbox"
                        checked={fw.autoStart}
                        onChange={(e) =>
                          setForwards((prev) =>
                            prev.map((x) =>
                              x.id === fw.id ? { ...x, autoStart: e.target.checked } : x
                            )
                          )
                        }
                      />
                      {t("pf.autoStart")}
                    </label>
                    <button
                      type="button"
                      onClick={() => setForwards((prev) => prev.filter((x) => x.id !== fw.id))}
                      className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-error"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-4 gap-2">
                    <input
                      type="text"
                      value={fw.bindHost}
                      onChange={(e) =>
                        setForwards((prev) =>
                          prev.map((x) =>
                            x.id === fw.id ? { ...x, bindHost: e.target.value } : x
                          )
                        )
                      }
                      placeholder={t("pf.bindHost")}
                      className="rounded-sm border border-border bg-panel px-2 py-1 font-mono text-text-primary"
                    />
                    <input
                      type="number"
                      value={fw.bindPort}
                      onChange={(e) =>
                        setForwards((prev) =>
                          prev.map((x) =>
                            x.id === fw.id ? { ...x, bindPort: Number(e.target.value) || 0 } : x
                          )
                        )
                      }
                      placeholder={t("pf.bindPort")}
                      className="rounded-sm border border-border bg-panel px-2 py-1 font-mono text-text-primary"
                    />
                    {fw.kind !== "dynamic" && (
                      <>
                        <input
                          type="text"
                          value={fw.targetHost}
                          onChange={(e) =>
                            setForwards((prev) =>
                              prev.map((x) =>
                                x.id === fw.id ? { ...x, targetHost: e.target.value } : x
                              )
                            )
                          }
                          placeholder={t("pf.targetHost")}
                          className="rounded-sm border border-border bg-panel px-2 py-1 font-mono text-text-primary"
                        />
                        <input
                          type="number"
                          value={fw.targetPort}
                          onChange={(e) =>
                            setForwards((prev) =>
                              prev.map((x) =>
                                x.id === fw.id
                                  ? { ...x, targetPort: Number(e.target.value) || 0 }
                                  : x
                              )
                            )
                          }
                          placeholder={t("pf.targetPort")}
                          className="rounded-sm border border-border bg-panel px-2 py-1 font-mono text-text-primary"
                        />
                      </>
                    )}
                  </div>
                </div>
              ))}

              {forwards.length === 0 && (
                <div className="rounded-md border border-dashed border-border py-8 text-center text-text-muted">
                  {t("sessionModal.noForwards")}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Connection test status banner */}
        {testResult && (
          <div
            className={`flex items-center gap-2 border-t border-border px-4 py-2 text-xs ${
              testResult.ok ? "bg-success/10 text-success" : "bg-error/10 text-error"
            }`}
          >
            {testResult.ok ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <XCircle className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="min-w-0 flex-1 break-all">{testResult.message}</span>
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
          <button
            type="button"
            disabled={testing || saving}
            onClick={() => void handleTestConnection()}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-app px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-hover disabled:opacity-50"
          >
            {testing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
            ) : (
              <PlugZap className="h-3.5 w-3.5 text-accent" />
            )}
            <span>{testing ? t("sessionModal.testing") : t("sessionModal.testBtn")}</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-border bg-app px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-hover hover:text-text-primary"
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {saving ? t("editor.saving") : t("common.save")}
            </button>
          </div>
        </div>
      </form>
  );
};
