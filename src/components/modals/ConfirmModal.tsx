import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Info, Loader2, Trash2, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { shouldCloseConfirmDialog } from "../../lib/confirmDialogGuard";
import { useAppStore } from "../../store/useAppStore";
import type { ConfirmDialogState } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const ConfirmModal: React.FC = () => {
  const dialog = useAppStore((s) => s.confirmDialog);
  const closeConfirmDialog = useAppStore((s) => s.closeConfirmDialog);
  const [busy, setBusy] = useState(false);

  const lastRef = useRef<ConfirmDialogState | null>(null);
  if (dialog) lastRef.current = dialog;
  const active = dialog ?? lastRef.current;

  return (
    <AnimatedModal
      open={Boolean(dialog)}
      zIndexClass="z-[65]"
      onBackdropClick={() => {
        if (!busy) closeConfirmDialog();
      }}
    >
      {active && (
        <ConfirmModalInner
          dialog={active}
          onClose={closeConfirmDialog}
          onBusyChange={setBusy}
        />
      )}
    </AnimatedModal>
  );
};

const ConfirmModalInner: React.FC<{
  dialog: ConfirmDialogState;
  onClose: () => void;
  onBusyChange: (busy: boolean) => void;
}> = ({ dialog, onClose, onBusyChange }) => {
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState<null | "confirm" | "secondary">(null);
  const [promptValue, setPromptValue] = useState(dialog.prompt?.defaultValue ?? "");

  const tone = dialog.tone ?? "danger";

  useEffect(() => {
    setPromptValue(dialog.prompt?.defaultValue ?? "");
  }, [dialog]);

  useEffect(() => {
    onBusyChange(submitting !== null);
    return () => onBusyChange(false);
  }, [submitting, onBusyChange]);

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

  const promptBlocked = Boolean(dialog.prompt?.required && promptValue.length === 0);

  const handleConfirm = async () => {
    if (submitting || promptBlocked) return;
    const submittedDialog = dialog;
    setSubmitting("confirm");
    try {
      const res = await submittedDialog.onConfirm(
        submittedDialog.prompt ? promptValue : undefined
      );
      if (
        res !== false &&
        shouldCloseConfirmDialog(useAppStore.getState().confirmDialog, submittedDialog)
      ) {
        onClose();
      }
    } finally {
      setSubmitting(null);
    }
  };

  const handleSecondary = async () => {
    if (submitting || !dialog.onSecondary) return;
    const submittedDialog = dialog;
    setSubmitting("secondary");
    try {
      const res = await submittedDialog.onSecondary!();
      if (
        res !== false &&
        shouldCloseConfirmDialog(useAppStore.getState().confirmDialog, submittedDialog)
      ) {
        onClose();
      }
    } finally {
      setSubmitting(null);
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
          disabled={Boolean(submitting)}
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
        {dialog.prompt && (
          <div className="space-y-1 pt-0.5">
            <label className="block text-[11px] font-medium text-text-secondary">
              {dialog.prompt.label}
            </label>
            <input
              type={dialog.prompt.type ?? "text"}
              autoFocus
              value={promptValue}
              disabled={Boolean(submitting)}
              placeholder={dialog.prompt.placeholder}
              onChange={(e) => setPromptValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !promptBlocked && !submitting) {
                  e.preventDefault();
                  void handleConfirm();
                }
              }}
              className="w-full rounded-md border border-border bg-app px-2.5 py-1.5 text-xs text-text-primary outline-none focus:border-accent disabled:opacity-50"
            />
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-sidebar/60 px-4 py-2.5">
        <button
          type="button"
          autoFocus={!dialog.prompt}
          disabled={Boolean(submitting)}
          onClick={onClose}
          className="rounded-md border border-border bg-panel px-3.5 py-1.5 text-xs font-medium text-text-secondary hover:bg-hover hover:text-text-primary disabled:opacity-40"
        >
          {dialog.cancelLabel ?? t("common.cancel")}
        </button>
        {dialog.secondaryLabel && dialog.onSecondary && (
          <button
            type="button"
            disabled={Boolean(submitting)}
            onClick={() => void handleSecondary()}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3.5 py-1.5 text-xs font-medium disabled:opacity-50 ${
              dialog.secondaryTone === "danger"
                ? "border-error/50 bg-error/10 text-error hover:bg-error/20"
                : dialog.secondaryTone === "warning"
                  ? "border-warning/50 bg-warning/10 text-warning hover:bg-warning/20"
                  : "border-border bg-app text-text-primary hover:bg-hover"
            }`}
          >
            {submitting === "secondary" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{dialog.secondaryLabel}</span>
          </button>
        )}
        <button
          type="button"
          disabled={Boolean(submitting) || promptBlocked}
          onClick={() => void handleConfirm()}
          style={{
            backgroundColor: accentVar,
          }}
          className="inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium text-white shadow-sm hover:brightness-110 disabled:opacity-60"
        >
          {submitting === "confirm" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>{dialog.confirmLabel ?? t("common.delete")}</span>
        </button>
      </div>
    </div>
  );
};
