import React, { useRef, useState } from "react";
import { X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { extractTemplateParams } from "../../lib/shortcuts";
import { useAppStore } from "../../store/useAppStore";
import type { Snippet, SnippetScope } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const SnippetModal: React.FC = () => {
  const { t } = useI18n();
  const open = useAppStore((s) => s.snippetModalOpen);
  const editing = useAppStore((s) => s.editingSnippet);
  const sessions = useAppStore((s) => s.sessions);
  const dbConnections = useAppStore((s) => s.dbConnections);
  const activeTab = useAppStore((s) => s.getActiveTab());
  const saveSnippet = useAppStore((s) => s.saveSnippet);
  const closeSnippetModal = useAppStore((s) => s.closeSnippetModal);
  const pushToast = useAppStore((s) => s.pushToast);

  const lastEditingRef = useRef<Snippet | null>(editing);
  if (open) {
    lastEditingRef.current = editing;
  }
  const activeEditing = open ? editing : lastEditingRef.current;
  const activeDbId = activeTab?.kind === "database" ? activeTab.dbTab?.dbId ?? null : null;
  const isDbContext = activeEditing
    ? Boolean(activeEditing.sessionId?.startsWith("db:"))
    : Boolean(activeDbId);

  return (
    <AnimatedModal open={open} onBackdropClick={closeSnippetModal}>
      <SnippetModalInner
        key={`${activeEditing?.id ?? "new-snippet"}-${isDbContext ? "db" : "ssh"}`}
        editing={activeEditing}
        isDbContext={isDbContext}
        activeDbId={activeDbId}
        sessions={sessions}
        dbConnections={dbConnections}
        onSave={async (snippet) => {
          await saveSnippet(snippet);
          pushToast("success", t("snippetModal.saved"));
          closeSnippetModal();
        }}
        onClose={closeSnippetModal}
      />
    </AnimatedModal>
  );
};

const SnippetModalInner: React.FC<{
  editing: Snippet | null;
  isDbContext: boolean;
  activeDbId: string | null;
  sessions: { id: string; name: string }[];
  dbConnections: { id: string; name: string }[];
  onSave: (snippet: Snippet) => Promise<void>;
  onClose: () => void;
}> = ({ editing, isDbContext, activeDbId, sessions, dbConnections, onSave, onClose }) => {
  const { t } = useI18n();
  const [name, setName] = useState(editing?.name ?? "");
  const [command, setCommand] = useState(editing?.command ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [scope, setScope] = useState<SnippetScope>(editing?.scope ?? "global");
  const [sessionId, setSessionId] = useState(editing?.sessionId ?? sessions[0]?.id ?? "");

  // DB snippet scope: "all" -> sessionId="db:*", "single" -> sessionId="db:<dbId>"
  const [dbScope, setDbScope] = useState<"all" | "single">(() => {
    if (editing?.sessionId && editing.sessionId !== "db:*") return "single";
    return activeDbId ? "single" : "all";
  });
  const [targetDbId, setTargetDbId] = useState<string>(() => {
    if (editing?.sessionId?.startsWith("db:") && editing.sessionId !== "db:*") {
      return editing.sessionId.slice(3);
    }
    return activeDbId ?? dbConnections[0]?.id ?? "";
  });

  const params = extractTemplateParams(command);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !command.trim()) return;
    if (isDbContext) {
      const dbSessionKey = dbScope === "single" && targetDbId ? `db:${targetDbId}` : "db:*";
      await onSave({
        id: editing?.id ?? "",
        name: name.trim(),
        command,
        description: description.trim() || null,
        scope: "session",
        sessionId: dbSessionKey,
        createdAt: editing?.createdAt ?? "",
        updatedAt: "",
      });
      return;
    }
    await onSave({
      id: editing?.id ?? "",
      name: name.trim(),
      command,
      description: description.trim() || null,
      scope,
      sessionId: scope === "session" ? sessionId || null : null,
      createdAt: editing?.createdAt ?? "",
      updatedAt: "",
    });
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="w-full max-w-lg rounded-lg border border-border bg-panel shadow-2xl"
    >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold text-text-primary">
            {editing ? t("snippetModal.editTitle") : t("snippetModal.createTitle")}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          <label className="block space-y-1">
            <span className="text-text-secondary">{t("snippetModal.name")} *</span>
            <input
              required
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("snippetModal.namePlaceholder")}
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-text-secondary">{t("snippetModal.command")} *</span>
            <textarea
              required
              rows={3}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder={
                isDbContext
                  ? t("snippetModal.dbCommandPlaceholder")
                  : t("snippetModal.commandPlaceholder")
              }
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
            />
          </label>

          {params.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {params.map((p) => (
                <span
                  key={p}
                  className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-accent"
                >
                  {`{{${p}}}`}
                </span>
              ))}
            </div>
          )}

          {isDbContext ? (
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-text-secondary">{t("snippetModal.scope")}</span>
                <select
                  value={dbScope}
                  onChange={(e) => setDbScope(e.target.value as "all" | "single")}
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                >
                  <option value="all">{t("snippetModal.scopeDbGlobal")}</option>
                  <option value="single">{t("snippetModal.scopeDbCurrent")}</option>
                </select>
              </label>
              {dbScope === "single" && (
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("snippetModal.targetDb")}</span>
                  <select
                    value={targetDbId}
                    onChange={(e) => setTargetDbId(e.target.value)}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                  >
                    {dbConnections.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-text-secondary">{t("snippetModal.scope")}</span>
                <select
                  value={scope}
                  onChange={(e) => setScope(e.target.value as SnippetScope)}
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                >
                  <option value="global">{t("snippetModal.scopeGlobal")}</option>
                  <option value="session">{t("snippetModal.scopeSession")}</option>
                </select>
              </label>
              {scope === "session" && (
                <label className="space-y-1">
                  <span className="text-text-secondary">{t("snippetModal.targetSession")}</span>
                  <select
                    value={sessionId}
                    onChange={(e) => setSessionId(e.target.value)}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                  >
                    {sessions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}

          <label className="block space-y-1">
            <span className="text-text-secondary">{t("snippetModal.description")}</span>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t("snippetModal.description")}
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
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
            {t("common.save")}
          </button>
        </div>
      </form>
  );
};
