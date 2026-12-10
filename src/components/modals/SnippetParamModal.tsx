import React, { useMemo, useRef, useState } from "react";
import { Play, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { extractTemplateParams, renderTemplateCommand } from "../../lib/shortcuts";
import { useAppStore } from "../../store/useAppStore";
import type { Snippet } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const SnippetParamModal: React.FC = () => {
  const snippet = useAppStore((s) => s.snippetParamModal);
  const setSnippetParamModal = useAppStore((s) => s.setSnippetParamModal);
  const sendCommandToActiveTarget = useAppStore((s) => s.sendCommandToActiveTarget);
  const dispatchDbQueryToTab = useAppStore((s) => s.dispatchDbQueryToTab);
  const lastRef = useRef<Snippet | null>(null);
  if (snippet) lastRef.current = snippet;
  const active = snippet ?? lastRef.current;

  return (
    <AnimatedModal open={Boolean(snippet)} onBackdropClick={() => setSnippetParamModal(null)}>
      {active && (
        <SnippetParamModalInner
          key={active.id}
          name={active.name}
          command={active.command}
          onExecute={async (rendered) => {
            const tab = useAppStore.getState().getActiveTab();
            if (tab?.kind === "database") {
              dispatchDbQueryToTab(tab.id, rendered, true);
            } else {
              await sendCommandToActiveTarget(rendered, true);
            }
            setSnippetParamModal(null);
          }}
          onClose={() => setSnippetParamModal(null)}
        />
      )}
    </AnimatedModal>
  );
};

const SnippetParamModalInner: React.FC<{
  name: string;
  command: string;
  onExecute: (cmd: string) => Promise<void>;
  onClose: () => void;
}> = ({ name, command, onExecute, onClose }) => {
  const { t } = useI18n();
  const params = useMemo(() => extractTemplateParams(command), [command]);
  const [values, setValues] = useState<Record<string, string>>({});

  const preview = renderTemplateCommand(command, values);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onExecute(preview);
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="w-full max-w-md rounded-lg border border-border bg-panel shadow-2xl"
    >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold text-text-primary">
            {t("snippetParam.title")} — {name}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          {params.map((p, idx) => (
            <label key={p} className="block space-y-1">
              <span className="font-mono text-accent">{`{{${p}}}`}</span>
              <input
                autoFocus={idx === 0}
                type="text"
                value={values[p] ?? ""}
                onChange={(e) => setValues((prev) => ({ ...prev, [p]: e.target.value }))}
                placeholder={p}
                className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
              />
            </label>
          ))}

          <div className="space-y-1 pt-1">
            <span className="text-[11px] text-text-muted">{t("snippetParam.preview")}</span>
            <div className="break-all rounded-sm border border-border bg-app p-2 font-mono text-text-primary">
              {preview}
            </div>
          </div>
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
            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
          >
            <Play className="h-3.5 w-3.5" />
            {t("snippetParam.execute")}
          </button>
        </div>
      </form>
  );
};
