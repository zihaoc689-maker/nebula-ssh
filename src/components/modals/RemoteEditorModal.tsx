import React, { useMemo, useRef, useState } from "react";
import { Save, Search, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { detectCodeLang, getCodePalette, tokenizeCode } from "../../lib/codeHighlight";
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
  const uiTheme = useAppStore((s) => s.settings.theme);
  const [content, setContent] = useState(initialContent);
  const [savedSnapshot, setSavedSnapshot] = useState(initialContent);
  const [saving, setSaving] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const gutterRef = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const lang = useMemo(() => detectCodeLang(fileName), [fileName]);
  const palette = useMemo(() => getCodePalette(uiTheme), [uiTheme]);
  // Keep large files snappy by skipping highlighting above 120KB
  const enableHighlight = lang !== "plain" && content.length <= 120_000;
  const tokens = useMemo(
    () => (enableHighlight ? tokenizeCode(content, lang) : []),
    [content, lang, enableHighlight]
  );

  const lineCount = useMemo(() => content.split("\n").length, [content]);
  const dirty = content !== savedSnapshot;

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.sftpWriteText(connectionId, remotePath, content);
      setSavedSnapshot(content);
      onSaved();
    } catch (err) {
      onError(t("editor.saveFailed", { err: String(err) }));
    } finally {
      setSaving(false);
    }
  };

  const handleFindNext = () => {
    const q = findText;
    const ta = textareaRef.current;
    if (!q || !ta) return;
    const lower = content.toLowerCase();
    const target = q.toLowerCase();
    const startFrom = ta.selectionEnd ?? 0;
    let idx = lower.indexOf(target, startFrom);
    if (idx < 0) idx = lower.indexOf(target, 0);
    if (idx >= 0) {
      ta.focus();
      ta.setSelectionRange(idx, idx + q.length);
      const lineBefore = content.slice(0, idx).split("\n").length - 1;
      ta.scrollTop = Math.max(0, lineBefore * 20 - 120);
      if (preRef.current) preRef.current.scrollTop = ta.scrollTop;
      if (gutterRef.current) gutterRef.current.scrollTop = ta.scrollTop;
    }
  };

  return (
    <div className="flex h-[84vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl">
      <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-semibold text-text-primary">
            <span>{fileName}</span>
            <span className="rounded-sm bg-app px-1.5 py-0.5 font-mono text-[10px] uppercase text-accent">
              {lang}
            </span>
            {dirty && <span className="h-2 w-2 rounded-full bg-warning" title={t("settings.unsaved")} />}
          </div>
          <div className="truncate font-mono text-[11px] text-text-muted">{remotePath}</div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            title={`${t("common.search")} (Ctrl+F)`}
            onClick={() => setFindOpen((v) => !v)}
            className={`rounded-md border border-border p-1.5 ${
              findOpen ? "bg-hover text-accent" : "bg-app text-text-secondary hover:bg-hover"
            }`}
          >
            <Search className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? t("editor.saving") : `${t("common.save")} (Ctrl+S)`}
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

      {findOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleFindNext();
          }}
          className="flex items-center gap-2 border-b border-border bg-sidebar px-4 py-1.5 text-xs"
        >
          <Search className="h-3.5 w-3.5 text-text-muted" />
          <input
            autoFocus
            type="text"
            value={findText}
            onChange={(e) => setFindText(e.target.value)}
            placeholder={t("terminal.searchPlaceholder")}
            className="h-6 flex-1 select-text rounded-sm border border-border bg-app px-2 font-mono text-text-primary focus:border-accent focus:outline-none"
          />
          <button
            type="submit"
            className="rounded-sm bg-accent px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-accent-hover"
          >
            {t("common.search")}
          </button>
          <button
            type="button"
            onClick={() => setFindOpen(false)}
            className="rounded-sm p-1 text-text-muted hover:bg-hover"
          >
            <X className="h-3 w-3" />
          </button>
        </form>
      )}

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

        {/* Synchronized Highlight Layer + Editable Textarea */}
        <div className="relative min-w-0 flex-1 overflow-hidden">
          {enableHighlight && (
            <pre
              ref={preRef}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 m-0 overflow-hidden whitespace-pre p-3 font-mono text-xs leading-5"
              style={{ tabSize: 2 }}
            >
              {tokens.map((tok, i) => (
                <span
                  key={i}
                  style={{
                    color: palette[tok.type],
                    fontWeight: tok.type === "keyword" ? 600 : undefined,
                    fontStyle: tok.type === "comment" ? "italic" : undefined,
                  }}
                >
                  {tok.text}
                </span>
              ))}
              {"\n"}
            </pre>
          )}
          <textarea
            ref={textareaRef}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onScroll={(e) => {
              const ta = e.currentTarget;
              if (gutterRef.current) gutterRef.current.scrollTop = ta.scrollTop;
              if (preRef.current) {
                preRef.current.scrollTop = ta.scrollTop;
                preRef.current.scrollLeft = ta.scrollLeft;
              }
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void handleSave();
              } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
                e.preventDefault();
                setFindOpen(true);
              }
            }}
            spellCheck={false}
            style={{
              caretColor: "var(--accent)",
              tabSize: 2,
            }}
            className={`select-text absolute inset-0 h-full w-full resize-none overflow-auto whitespace-pre bg-transparent p-3 font-mono text-xs leading-5 focus:outline-none ${
              enableHighlight ? "text-transparent" : "text-text-primary"
            }`}
          />
        </div>
      </div>
    </div>
  );
};
