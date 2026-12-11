import React, { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { KnownHostEntry, SshKeyEntry } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

interface KeyManagerModalProps {
  open: boolean;
  onClose: () => void;
}

export const KeyManagerModal: React.FC<KeyManagerModalProps> = ({ open, onClose }) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);
  const activePane = useAppStore((s) => s.getActivePane());

  const [tab, setTab] = useState<"keys" | "hosts">("keys");
  const [keys, setKeys] = useState<SshKeyEntry[]>([]);
  const [hosts, setHosts] = useState<KnownHostEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [hostFilter, setHostFilter] = useState("");

  // Generate key form
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("id_ed25519_nebula");
  const [newAlg, setNewAlg] = useState<"ed25519" | "rsa">("ed25519");
  const [newComment, setNewComment] = useState("");
  const [newPassphrase, setNewPassphrase] = useState("");
  const [generating, setGenerating] = useState(false);
  const [deployingPath, setDeployingPath] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  const activeSshConnId =
    activePane && !activePane.isLocal && activePane.state === "connected"
      ? activePane.connectionId
      : null;

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      const [kList, hList] = await Promise.all([
        api.listSshKeys().catch(() => [] as SshKeyEntry[]),
        api.listKnownHosts().catch(() => [] as KnownHostEntry[]),
      ]);
      setKeys(kList);
      setHosts(hList);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void refreshAll();
    }
  }, [open, refreshAll]);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setGenerating(true);
    try {
      const created = await api.generateSshKey(
        newName.trim(),
        newAlg,
        newPassphrase.trim() || null,
        newComment.trim()
      );
      setKeys((prev) => [...prev, created]);
      setCreating(false);
      setNewPassphrase("");
      pushToast("success", t("keys.generated", { name: created.name }));
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setGenerating(false);
    }
  };

  const handleCopyPub = async (k: SshKeyEntry) => {
    if (!k.publicKey) {
      pushToast("warning", t("keys.noPublicKey"));
      return;
    }
    try {
      await navigator.clipboard.writeText(k.publicKey);
      setCopiedPath(k.path);
      setTimeout(() => setCopiedPath(null), 1500);
      pushToast("success", t("keys.pubCopied"));
    } catch {
      pushToast("error", "Clipboard write failed");
    }
  };

  const handleDeployPub = async (k: SshKeyEntry) => {
    if (!activeSshConnId || !k.publicKey) return;
    setDeployingPath(k.path);
    try {
      const res = await api.deployPublicKey(activeSshConnId, k.publicKey);
      pushToast(
        "success",
        res === "EXISTS"
          ? t("keys.deployExists", { host: activePane?.host ?? "" })
          : t("keys.deploySuccess", { host: activePane?.host ?? "" })
      );
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setDeployingPath(null);
    }
  };

  const handleDeleteKey = (k: SshKeyEntry) => {
    openConfirmDialog({
      title: t("keys.deleteKeyTitle"),
      message: t("keys.deleteKeyConfirm", { name: k.name }),
      detail: k.path,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await api.deleteSshKey(k.path);
          setKeys((prev) => prev.filter((item) => item.path !== k.path));
          pushToast("success", t("keys.deleted"));
        } catch (err) {
          pushToast("error", String(err));
        }
      },
    });
  };

  const handleDeleteKnownHost = (h: KnownHostEntry) => {
    openConfirmDialog({
      title: t("keys.deleteHostTitle"),
      message: t("keys.deleteHostConfirm", { host: h.hostPort }),
      detail: `${h.keyType} · ${h.fingerprint}`,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await api.deleteKnownHost(h.hostPort);
          setHosts((prev) => prev.filter((item) => item.hostPort !== h.hostPort));
          pushToast("success", t("keys.hostDeleted"));
        } catch (err) {
          pushToast("error", String(err));
        }
      },
    });
  };

  const filteredHosts = hosts.filter((h) =>
    hostFilter.trim()
      ? h.hostPort.toLowerCase().includes(hostFilter.trim().toLowerCase()) ||
        h.fingerprint.toLowerCase().includes(hostFilter.trim().toLowerCase())
      : true
  );

  return (
    <AnimatedModal open={open} onBackdropClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-panel text-xs shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-text-primary">{t("keys.title")}</h3>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              title={t("common.refresh")}
              onClick={() => void refreshAll()}
              className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Sub-tabs */}
        <div className="flex shrink-0 items-center justify-between border-b border-border bg-sidebar px-4">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setTab("keys")}
              className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium ${
                tab === "keys"
                  ? "border-accent text-accent"
                  : "border-transparent text-text-secondary hover:text-text-primary"
              }`}
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span>
                {t("keys.tabKeys")} ({keys.length})
              </span>
            </button>
            <button
              type="button"
              onClick={() => setTab("hosts")}
              className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium ${
                tab === "hosts"
                  ? "border-accent text-accent"
                  : "border-transparent text-text-secondary hover:text-text-primary"
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>
                {t("keys.tabKnownHosts")} ({hosts.length})
              </span>
            </button>
          </div>

          {tab === "keys" && (
            <button
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover"
            >
              <Plus className="h-3 w-3" />
              <span>{t("keys.generateBtn")}</span>
            </button>
          )}
        </div>

        {/* Content */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {tab === "keys" ? (
            <>
              {creating && (
                <form
                  onSubmit={(e) => void handleGenerate(e)}
                  className="space-y-2.5 rounded-md border border-accent/40 bg-app p-3"
                >
                  <div className="font-medium text-text-primary">{t("keys.generateTitle")}</div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-text-muted">
                        {t("keys.keyName")}
                      </label>
                      <input
                        type="text"
                        required
                        value={newName}
                        onChange={(e) => setNewName(e.target.value)}
                        className="w-full rounded-sm border border-border bg-panel px-2 py-1 font-mono text-xs text-text-primary"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-text-muted">
                        {t("keys.algorithm")}
                      </label>
                      <select
                        value={newAlg}
                        onChange={(e) => setNewAlg(e.target.value as "ed25519" | "rsa")}
                        className="w-full rounded-sm border border-border bg-panel px-2 py-1 text-xs text-text-primary"
                      >
                        <option value="ed25519">ED25519 ({t("common.recommended")})</option>
                        <option value="rsa">RSA</option>
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-text-muted">
                        {t("keys.passphraseOptional")}
                      </label>
                      <input
                        type="password"
                        value={newPassphrase}
                        onChange={(e) => setNewPassphrase(e.target.value)}
                        className="w-full rounded-sm border border-border bg-panel px-2 py-1 text-xs text-text-primary"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-text-muted">
                        {t("keys.commentOptional")}
                      </label>
                      <input
                        type="text"
                        value={newComment}
                        onChange={(e) => setNewComment(e.target.value)}
                        placeholder="user@nebula-ssh"
                        className="w-full rounded-sm border border-border bg-panel px-2 py-1 text-xs text-text-primary"
                      />
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setCreating(false)}
                      className="rounded-sm border border-border bg-panel px-2.5 py-1 text-text-secondary hover:bg-hover"
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="submit"
                      disabled={generating}
                      className="inline-flex items-center gap-1 rounded-sm bg-accent px-3 py-1 font-medium text-white hover:bg-accent-hover disabled:opacity-50"
                    >
                      {generating && <Loader2 className="h-3 w-3 animate-spin" />}
                      <span>{t("common.create")}</span>
                    </button>
                  </div>
                </form>
              )}

              {keys.length === 0 ? (
                <div className="py-10 text-center text-text-muted">{t("keys.emptyKeys")}</div>
              ) : (
                <div className="space-y-2">
                  {keys.map((k) => (
                    <div
                      key={k.path}
                      className="rounded-md border border-border bg-app p-3 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
                            {k.algorithm}
                          </span>
                          <span className="truncate font-mono font-semibold text-text-primary">
                            {k.name}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {k.publicKey && (
                            <button
                              type="button"
                              onClick={() => void handleCopyPub(k)}
                              className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2 py-1 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
                            >
                              {copiedPath === k.path ? (
                                <Check className="h-3 w-3 text-success" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              <span>{t("keys.copyPub")}</span>
                            </button>
                          )}
                          {k.publicKey && activeSshConnId && (
                            <button
                              type="button"
                              disabled={deployingPath === k.path}
                              title={t("keys.deployTip", { host: activePane?.host ?? "" })}
                              onClick={() => void handleDeployPub(k)}
                              className="inline-flex items-center gap-1 rounded-sm bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent hover:bg-accent hover:text-white disabled:opacity-50"
                            >
                              {deployingPath === k.path ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Send className="h-3 w-3" />
                              )}
                              <span>{t("keys.deployBtn")}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            title={t("common.delete")}
                            onClick={() => handleDeleteKey(k)}
                            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-error"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <div className="select-text truncate font-mono text-[10.5px] text-text-muted">
                        {k.path}
                      </div>
                      {k.publicKey && (
                        <div className="select-text truncate rounded-sm bg-panel px-2 py-1 font-mono text-[10px] text-text-secondary">
                          {k.publicKey}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <input
                type="text"
                value={hostFilter}
                onChange={(e) => setHostFilter(e.target.value)}
                placeholder={t("keys.searchHosts")}
                className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
              />
              {filteredHosts.length === 0 ? (
                <div className="py-10 text-center text-text-muted">{t("keys.emptyHosts")}</div>
              ) : (
                <div className="space-y-1.5">
                  {filteredHosts.map((h) => (
                    <div
                      key={h.hostPort}
                      className="flex items-center justify-between gap-2 rounded-md border border-border bg-app px-3 py-2"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold text-text-primary">
                            {h.hostPort}
                          </span>
                          <span className="rounded-sm bg-panel px-1.5 py-0.5 font-mono text-[10px] text-accent">
                            {h.keyType}
                          </span>
                        </div>
                        <div className="select-text truncate font-mono text-[10.5px] text-text-muted">
                          {h.fingerprint}
                        </div>
                      </div>
                      <button
                        type="button"
                        title={t("common.delete")}
                        onClick={() => handleDeleteKnownHost(h)}
                        className="shrink-0 rounded-sm p-1.5 text-text-muted hover:bg-hover hover:text-error"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </AnimatedModal>
  );
};
