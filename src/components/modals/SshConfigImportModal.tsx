import React, { useEffect, useState } from "react";
import { FileCode2, RefreshCw, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { ParsedSshConfigHost } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const SshConfigImportModal: React.FC = () => {
  const { t } = useI18n();
  const open = useAppStore((s) => s.sshConfigImportOpen);
  const setOpen = useAppStore((s) => s.setSshConfigImportOpen);
  const groups = useAppStore((s) => s.groups);
  const setSessionsAndGroups = useAppStore((s) => s.setSessionsAndGroups);
  const pushToast = useAppStore((s) => s.pushToast);

  const [configPath, setConfigPath] = useState("~/.ssh/config");
  const [hosts, setHosts] = useState<ParsedSshConfigHost[]>([]);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [groupId, setGroupId] = useState<string>("");
  const [loading, setLoading] = useState(false);

  const loadConfig = async (path?: string) => {
    setLoading(true);
    try {
      const parsed = await api.previewSshConfig(path);
      setHosts(parsed);
      const map: Record<string, boolean> = {};
      parsed.forEach((h) => {
        map[h.alias] = true;
      });
      setSelected(map);
    } catch (err) {
      pushToast("error", t("sshImport.parseFailed", { err: String(err) }));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void loadConfig();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const selectedList = hosts.filter((h) => selected[h.alias]);

  const handleImport = async () => {
    if (selectedList.length === 0) return;
    try {
      const res = await api.importSshConfigHosts(selectedList, hosts, groupId || null);
      setSessionsAndGroups(res.groups, res.sessions);
      pushToast("success", t("sshImport.imported", { count: selectedList.length }));
      setOpen(false);
    } catch (err) {
      pushToast("error", t("sidebar.importFailed", { err: String(err) }));
    }
  };

  return (
    <AnimatedModal open={open} onBackdropClick={() => setOpen(false)}>
      <div className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-text-primary">
            <FileCode2 className="h-4 w-4 text-accent" />
            <span>{t("sshImport.title")}</span>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-sm p-1 text-text-muted hover:bg-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center gap-2 border-b border-border bg-sidebar px-4 py-2 text-xs">
          <input
            type="text"
            value={configPath}
            onChange={(e) => setConfigPath(e.target.value)}
            className="flex-1 rounded-sm border border-border bg-app px-2.5 py-1 font-mono text-text-primary"
          />
          <button
            type="button"
            onClick={() => void loadConfig(configPath)}
            className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2.5 py-1 text-text-primary hover:bg-hover"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            {t("sshImport.parse")}
          </button>
          <select
            value={groupId}
            onChange={(e) => setGroupId(e.target.value)}
            className="rounded-sm border border-border bg-app px-2 py-1 text-text-primary"
          >
            <option value="">{t("sessionModal.groupRoot")}</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs space-y-2">
          {hosts.map((h) => (
            <label
              key={h.alias}
              className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-app p-2.5 hover:bg-hover"
            >
              <input
                type="checkbox"
                checked={Boolean(selected[h.alias])}
                onChange={(e) =>
                  setSelected((prev) => ({ ...prev, [h.alias]: e.target.checked }))
                }
                className="mt-0.5 accent-accent"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-text-primary">{h.alias}</span>
                  <span className="font-mono text-[11px] text-accent">
                    {h.user}@{h.hostName}:{h.port}
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap gap-3 text-[11px] text-text-muted">
                  {h.identityFile && <span className="font-mono">Key: {h.identityFile}</span>}
                  {h.proxyJump && (
                    <span className="font-mono text-warning">ProxyJump: {h.proxyJump}</span>
                  )}
                </div>
              </div>
            </label>
          ))}

          {hosts.length === 0 && !loading && (
            <div className="py-10 text-center text-text-muted">
              {t("sshImport.empty")}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs">
          <span className="text-text-muted">
            {t("sshImport.selectAll", { selected: selectedList.length, total: hosts.length })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-md border border-border bg-app px-3 py-1.5 text-text-secondary hover:bg-hover"
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              disabled={selectedList.length === 0}
              onClick={() => void handleImport()}
              className="rounded-md bg-accent px-4 py-1.5 font-medium text-white hover:bg-accent-hover disabled:opacity-40"
            >
              {t("sshImport.importBtn", { count: selectedList.length })}
            </button>
          </div>
        </div>
      </div>
    </AnimatedModal>
  );
};
