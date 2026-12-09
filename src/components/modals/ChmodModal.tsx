import React, { useRef, useState } from "react";
import { Shield, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { formatOctal } from "../../lib/shortcuts";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { ChmodModalState } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const ChmodModal: React.FC = () => {
  const state = useAppStore((s) => s.chmodModal);
  const setChmodModal = useAppStore((s) => s.setChmodModal);
  const pushToast = useAppStore((s) => s.pushToast);
  const lastRef = useRef<ChmodModalState | null>(null);
  if (state) lastRef.current = state;
  const active = state ?? lastRef.current;

  return (
    <AnimatedModal open={Boolean(state)} onBackdropClick={() => setChmodModal(null)}>
      {active && (
        <ChmodModalInner
          key={`${active.connectionId}:${active.remotePath}`}
          connectionId={active.connectionId}
          remotePath={active.remotePath}
          fileName={active.fileName}
          initialMode={active.currentMode & 0o777}
          onDone={(msg, ok) => {
            pushToast(ok ? "success" : "error", msg);
            if (ok) setChmodModal(null);
          }}
          onClose={() => setChmodModal(null)}
        />
      )}
    </AnimatedModal>
  );
};

const ChmodModalInner: React.FC<{
  connectionId: string;
  remotePath: string;
  fileName: string;
  initialMode: number;
  onDone: (msg: string, ok: boolean) => void;
  onClose: () => void;
}> = ({ connectionId, remotePath, fileName, initialMode, onDone, onClose }) => {
  const { t } = useI18n();
  const [mode, setMode] = useState(initialMode);
  const [octalText, setOctalText] = useState(formatOctal(initialMode));

  const toggleBit = (bit: number) => {
    const next = mode ^ bit;
    setMode(next);
    setOctalText(formatOctal(next));
  };

  const handleOctalChange = (val: string) => {
    setOctalText(val);
    if (/^[0-7]{3}$/.test(val)) {
      setMode(parseInt(val, 8));
    }
  };

  const handleApply = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.sftpChmodRemote(connectionId, remotePath, mode);
      onDone(`${fileName}: ${t("chmod.updated", { mode: formatOctal(mode) })}`, true);
    } catch (err) {
      onDone(t("chmod.failed", { err: String(err) }), false);
    }
  };

  const rows = [
    { label: t("chmod.owner"), r: 0o400, w: 0o200, x: 0o100 },
    { label: t("chmod.group"), r: 0o040, w: 0o020, x: 0o010 },
    { label: t("chmod.others"), r: 0o004, w: 0o002, x: 0o001 },
  ];

  return (
    <form
      onSubmit={(e) => void handleApply(e)}
      className="w-full max-w-sm rounded-lg border border-border bg-panel shadow-2xl"
    >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-text-primary">
            <Shield className="h-4 w-4 text-accent" />
            <span>{t("chmod.title")}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          <div className="truncate font-mono text-text-secondary">{remotePath}</div>

          <div className="space-y-2 rounded-md border border-border bg-app p-3">
            {rows.map((row) => (
              <div key={row.label} className="flex items-center justify-between">
                <span className="text-text-primary">{row.label}</span>
                <div className="flex items-center gap-3">
                  <label className="inline-flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={(mode & row.r) !== 0}
                      onChange={() => toggleBit(row.r)}
                    />
                    r
                  </label>
                  <label className="inline-flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={(mode & row.w) !== 0}
                      onChange={() => toggleBit(row.w)}
                    />
                    w
                  </label>
                  <label className="inline-flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={(mode & row.x) !== 0}
                      onChange={() => toggleBit(row.x)}
                    />
                    x
                  </label>
                </div>
              </div>
            ))}
          </div>

          <label className="flex items-center justify-between">
            <span className="text-text-secondary">{t("chmod.octal")}</span>
            <input
              type="text"
              maxLength={3}
              value={octalText}
              onChange={(e) => handleOctalChange(e.target.value)}
              className="w-20 rounded-sm border border-border bg-app px-2 py-1 text-center font-mono text-text-primary"
            />
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border bg-app px-3 py-1.5 text-xs text-text-secondary hover:bg-hover"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className="rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
          >
            {t("common.apply")}
          </button>
        </div>
      </form>
  );
};
