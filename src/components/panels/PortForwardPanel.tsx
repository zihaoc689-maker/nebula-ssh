import React, { useEffect, useState } from "react";
import { Play, Plus, Square, Trash2 } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { PortForwardKind, PortForwardRule } from "../../types";

export const PortForwardPanel: React.FC = () => {
  const { t } = useI18n();
  const activePane = useAppStore((s) => s.getActivePane());
  const portForwardsByConn = useAppStore((s) => s.portForwardsByConn);
  const setPortForwards = useAppStore((s) => s.setPortForwards);
  const pushToast = useAppStore((s) => s.pushToast);

  const [name, setName] = useState("");
  const [kind, setKind] = useState<PortForwardKind>("local");
  const [bindHost, setBindHost] = useState("127.0.0.1");
  const [bindPort, setBindPort] = useState("8080");
  const [targetHost, setTargetHost] = useState("127.0.0.1");
  const [targetPort, setTargetPort] = useState("80");

  const isSshPane = Boolean(activePane && !activePane.isLocal);
  const connId = isSshPane ? activePane!.connectionId : null;
  const isConnected = isSshPane && activePane!.state === "connected";
  const forwards = connId ? portForwardsByConn[connId] ?? [] : [];

  useEffect(() => {
    if (!connId) return;
    void api
      .listPortForwards(connId)
      .then((list) => setPortForwards(connId, list))
      .catch(() => {});
  }, [connId, setPortForwards]);

  const handleAddAndStart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!connId || !isConnected) {
      pushToast("warning", t("pf.noConnection"));
      return;
    }
    const rule: PortForwardRule = {
      id: "",
      name: name.trim() || `${kind.toUpperCase()} :${bindPort}`,
      kind,
      bindHost: bindHost.trim() || "127.0.0.1",
      bindPort: Number(bindPort) || 8080,
      targetHost: kind === "dynamic" ? "" : targetHost.trim() || "127.0.0.1",
      targetPort: kind === "dynamic" ? 0 : Number(targetPort) || 80,
      autoStart: false,
    };
    try {
      await api.startPortForward(connId, rule);
      const list = await api.listPortForwards(connId);
      setPortForwards(connId, list);
      setName("");
    } catch (err) {
      pushToast("error", t("pf.opFailed", { err: String(err) }));
    }
  };

  const handleToggle = async (rule: PortForwardRule, listening: boolean) => {
    if (!connId) return;
    try {
      if (listening) {
        await api.stopPortForward(connId, rule.id);
      } else {
        await api.startPortForward(connId, rule);
      }
      const list = await api.listPortForwards(connId);
      setPortForwards(connId, list);
    } catch (err) {
      pushToast("error", t("pf.opFailed", { err: String(err) }));
    }
  };

  const handleRemove = async (ruleId: string) => {
    if (!connId) return;
    await api.removePortForward(connId, ruleId).catch(() => {});
    const list = await api.listPortForwards(connId).catch(() => []);
    setPortForwards(connId, list);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden text-xs">
      {/* Add rule form */}
      <form
        onSubmit={(e) => void handleAddAndStart(e)}
        className="shrink-0 space-y-2 border-b border-border bg-sidebar p-2.5"
      >
        <div className="flex items-center gap-1.5">
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as PortForwardKind)}
            className="rounded-sm border border-border bg-app px-2 py-1 text-xs text-text-primary"
          >
            <option value="local">{t("pf.kindLocal")}</option>
            <option value="remote">{t("pf.kindRemote")}</option>
            <option value="dynamic">{t("pf.kindDynamic")}</option>
          </select>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("pf.namePlaceholder")}
            className="min-w-0 flex-1 rounded-sm border border-border bg-app px-2 py-1 text-xs text-text-primary placeholder:text-text-muted"
          />
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          <input
            type="text"
            value={bindHost}
            onChange={(e) => setBindHost(e.target.value)}
            placeholder={t("pf.bindHost")}
            className="col-span-2 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
          />
          <input
            type="number"
            value={bindPort}
            onChange={(e) => setBindPort(e.target.value)}
            placeholder={t("pf.bindPort")}
            className="rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
          />
        </div>

        {kind !== "dynamic" && (
          <div className="grid grid-cols-3 gap-1.5">
            <input
              type="text"
              value={targetHost}
              onChange={(e) => setTargetHost(e.target.value)}
              placeholder={t("pf.targetHost")}
              className="col-span-2 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
            />
            <input
              type="number"
              value={targetPort}
              onChange={(e) => setTargetPort(e.target.value)}
              placeholder={t("pf.targetPort")}
              className="rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
            />
          </div>
        )}

        <button
          type="submit"
          disabled={!isConnected}
          className="inline-flex w-full items-center justify-center gap-1 rounded-sm bg-accent py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-40"
        >
          <Plus className="h-3.5 w-3.5" />
          {t("pf.addAndStart")}
        </button>
      </form>

      {/* Active & configured list */}
      <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-2">
        {forwards.map((fw) => {
          const listening = fw.status === "listening";
          return (
            <div
              key={fw.rule.id}
              className="rounded-md border border-border bg-app p-2.5 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      fw.status === "listening"
                        ? "bg-success"
                        : fw.status === "error"
                          ? "bg-error"
                          : "bg-text-muted"
                    }`}
                  />
                  <span className="truncate font-medium text-text-primary">{fw.rule.name}</span>
                  <span className="rounded-sm bg-hover px-1 py-0.5 text-[0.625rem] uppercase text-accent">
                    {fw.rule.kind === "dynamic" ? "SOCKS5" : fw.rule.kind}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    title={listening ? t("pf.stop") : t("pf.start")}
                    onClick={() => void handleToggle(fw.rule, listening)}
                    className={`rounded-sm p-1 hover:bg-hover ${
                      listening ? "text-warning" : "text-success"
                    }`}
                  >
                    {listening ? <Square className="h-3 w-3" /> : <Play className="h-3 w-3" />}
                  </button>
                  <button
                    type="button"
                    title={t("common.delete")}
                    onClick={() => void handleRemove(fw.rule.id)}
                    className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-error"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </div>

              <div className="font-mono text-[0.6875rem] text-text-secondary">
                {fw.rule.bindHost}:{fw.rule.bindPort}
                {fw.rule.kind !== "dynamic" && ` -> ${fw.rule.targetHost}:${fw.rule.targetPort}`}
              </div>

              <div className="flex items-center justify-between text-[0.625rem]">
                <span
                  className={
                    fw.status === "listening"
                      ? "text-success"
                      : fw.status === "error"
                        ? "text-error"
                        : "text-text-muted"
                  }
                >
                  {fw.status === "listening"
                    ? t("pf.status.listening")
                    : fw.status === "error"
                      ? `${t("pf.status.error")}: ${fw.error ?? ""}`
                      : t("pf.status.stopped")}
                </span>
                {fw.rule.autoStart && <span className="text-text-muted">{t("pf.autoStart")}</span>}
              </div>
            </div>
          );
        })}

        {forwards.length === 0 && (
          <div className="py-6 text-center text-text-muted">
            {isConnected ? t("pf.empty") : t("pf.noConnection")}
          </div>
        )}
      </div>
    </div>
  );
};
