import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Info, Loader2, Trash2, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { useAppStore } from "../../store/useAppStore";
import type { ConfirmDialogState } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const ConfirmModal: React.FC = () => {
  const dialog = useAppStore((s) => s.confirmDialog);
  const closeConfirmDialog = useAppStore((s) => s.closeConfirmDialog);

  const lastRef = useRef<ConfirmDialogState | null>(null);
  if (dialog) lastRef.current = dialog;
  const active = dialog ?? lastRef.current;

  return (
    <AnimatedModal
      open={Boolean(dialog)}
      zIndexClass="z-[65]"
      onBackdropClick={closeConfirmDialog}
    >
      {active && <ConfirmModalInner dialog={active} onClose={closeConfirmDialog} />}
    </AnimatedModal>
  );
};

const ConfirmModalInner: React.FC<{
  dialog: ConfirmDialogState;
  onClose: () => void;
}> = ({ dialog, onClose }) => {
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState(false);

  const tone = dialog.tone ?? "danger";

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, submitting]);

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await dialog.onConfirm();
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const accentVar =
    tone === "danger" ? "var(--error)" : tone === "warning" ? "var(--warning)" : "var(--accent)";

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      className="w-full max-w-md overflow-hidden rounded-lg border border-border bg-panel shadow-2xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <div
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md"
            style={{
              color: accentVar,
              backgroundColor: `color-mix(in srgb, ${accentVar} 16%, transparent)`,
            }}
          >
            {tone === "danger" ? (
              <Trash2 className="h-4 w-4" />
            ) : tone === "warning" ? (
              <AlertTriangle className="h-4 w-4" />
            ) : (
              <Info className="h-4 w-4" />
            )}
          </div>
          <h3 className="text-sm font-semibold text-text-primary">{dialog.title}</h3>
        </div>
        <button
          type="button"
          disabled={submitting}
          onClick={onClose}
          className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary disabled:opacity-40"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Body */}
      <div className="space-y-2.5 p-4 text-xs">
        <p className="leading-relaxed text-text-primary">{dialog.message}</p>
        {dialog.detail && (
          <div className="select-text break-all rounded-md border border-border bg-app px-3 py-2 font-mono text-[11px] text-text-secondary">
            {dialog.detail}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-end gap-2 border-t border-border bg-sidebar/60 px-4 py-2.5">
        <button
          type="button"
          autoFocus
          disabled={submitting}
          onClick={onClose}
          className="rounded-md border border-border bg-panel px-3.5 py-1.5 text-xs font-medium text-text-secondary hover:bg-hover hover:text-text-primary disabled:opacity-40"
        >
          {dialog.cancelLabel ?? t("common.cancel")}
        </button>
        <button
          type="button"
          disabled={submitting}
          onClick={() => void handleConfirm()}
          style={{
            backgroundColor: accentVar,
          }}
          className="inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium text-white shadow-sm hover:brightness-110 disabled:opacity-60"
        >
          {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>{dialog.confirmLabel ?? t("common.delete")}</span>
        </button>
      </div>
    </div>
  );
};
