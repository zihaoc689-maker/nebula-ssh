import React, { useMemo, useRef, useState } from "react";
import { Save, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { RemoteEditorState } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const RemoteEditorModal: React.FC = () => {
  const { t } = useI18n();
  const editor = useAppStore((s) => s.remoteEditor);
  const setRemoteEditor = useAppStore((s) => s.setRemoteEditor);
  const pushToast = useAppStore((s) => s.pushToast);
  const lastRef = useRef<RemoteEditorState | null>(null);
  if (editor) lastRef.current = editor;
  const active = editor ?? lastRef.current;

  return (
    <AnimatedModal open={Boolean(editor)} onBackdropClick={() => setRemoteEditor(null)}>
      {active && (
        <RemoteEditorInner
          key={`${active.connectionId}:${active.remotePath}`}
          connectionId={active.connectionId}
          remotePath={active.remotePath}
          fileName={active.fileName}
          initialContent={active.content}
          onSaved={() => {
            pushToast("success", t("editor.saved"));
          }}
          onError={(msg) => pushToast("error", msg)}
          onClose={() => setRemoteEditor(null)}
        />
      )}
    </AnimatedModal>
  );
};

const RemoteEditorInner: React.FC<{
  connectionId: string;
  remotePath: string;
  fileName: string;
  initialContent: string;
  onSaved: () => void;
  onError: (msg: string) => void;
  onClose: () => void;
}> = ({ connectionId, remotePath, fileName, initialContent, onSaved, onError, onClose }) => {
  const { t } = useI18n();
  const [content, setContent] = useState(initialContent);
  const [saving, setSaving] = useState(false);
  const gutterRef = useRef<HTMLDivElement>(null);

  const lineCount = useMemo(() => content.split("\n").length, [content]);
  const dirty = content !== initialContent;

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.sftpWriteText(connectionId, remotePath, content);
      onSaved();
    } catch (err) {
      onError(t("editor.saveFailed", { err: String(err) }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex h-[82vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-text-primary">
              <span>{fileName}</span>
              {dirty && <span className="h-2 w-2 rounded-full bg-warning" title="未保存修改" />}
            </div>
            <div className="truncate font-mono text-[11px] text-text-muted">{remotePath}</div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? t("editor.saving") : `${t("common.save")} (Ctrl/Cmd+S)`}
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

        <div className="flex min-h-0 flex-1 overflow-hidden bg-app font-mono text-xs leading-5">
          {/* Synchronized line numbers */}
          <div
            ref={gutterRef}
            className="w-12 shrink-0 select-none overflow-hidden border-r border-border bg-sidebar py-3 pr-2.5 text-right text-text-muted"
          >
            {Array.from({ length: lineCount }, (_, i) => (
              <div key={i + 1} className="h-5">
                {i + 1}
              </div>
            ))}
          </div>

          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onScroll={(e) => {
              if (gutterRef.current) {
                gutterRef.current.scrollTop = e.currentTarget.scrollTop;
              }
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void handleSave();
              }
            }}
            spellCheck={false}
            className="h-full min-w-0 flex-1 resize-none whitespace-pre bg-transparent p-3 leading-5 text-text-primary focus:outline-none"
          />
        </div>
      </div>
  );
};
