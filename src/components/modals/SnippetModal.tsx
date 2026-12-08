import React, { useRef, useState } from "react";
import { X } from "lucide-react";
import { extractTemplateParams } from "../../lib/shortcuts";
import { useAppStore } from "../../store/useAppStore";
import type { Snippet, SnippetScope } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const SnippetModal: React.FC = () => {
  const open = useAppStore((s) => s.snippetModalOpen);
  const editing = useAppStore((s) => s.editingSnippet);
  const sessions = useAppStore((s) => s.sessions);
  const saveSnippet = useAppStore((s) => s.saveSnippet);
  const closeSnippetModal = useAppStore((s) => s.closeSnippetModal);
  const pushToast = useAppStore((s) => s.pushToast);

  const lastEditingRef = useRef<Snippet | null>(editing);
  if (open) {
    lastEditingRef.current = editing;
  }
  const activeEditing = open ? editing : lastEditingRef.current;

  return (
    <AnimatedModal open={open} onBackdropClick={closeSnippetModal}>
      <SnippetModalInner
        key={activeEditing?.id ?? "new-snippet"}
        editing={activeEditing}
        sessions={sessions}
        onSave={async (snippet) => {
          await saveSnippet(snippet);
          pushToast("success", activeEditing ? "快捷命令已更新" : "快捷命令已创建");
          closeSnippetModal();
        }}
        onClose={closeSnippetModal}
      />
    </AnimatedModal>
  );
};

const SnippetModalInner: React.FC<{
  editing: Snippet | null;
  sessions: { id: string; name: string }[];
  onSave: (snippet: Snippet) => Promise<void>;
  onClose: () => void;
}> = ({ editing, sessions, onSave, onClose }) => {
  const [name, setName] = useState(editing?.name ?? "");
  const [command, setCommand] = useState(editing?.command ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [scope, setScope] = useState<SnippetScope>(editing?.scope ?? "global");
  const [sessionId, setSessionId] = useState(editing?.sessionId ?? sessions[0]?.id ?? "");

  const params = extractTemplateParams(command);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !command.trim()) return;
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
            {editing ? "编辑快捷命令" : "新建快捷命令"}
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
            <span className="text-text-secondary">命令名称 *</span>
            <input
              required
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：查看容器日志"
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-text-secondary">
              命令内容 *（支持 <code className="font-mono text-accent">{"{{param}}"}</code> 参数占位符）
            </span>
            <textarea
              required
              rows={3}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="docker logs -f --tail {{lines}} {{container}}"
              className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
            />
          </label>

          {params.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="text-text-muted">检测到参数:</span>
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

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-text-secondary">作用域</span>
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as SnippetScope)}
                className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
              >
                <option value="global">全局可用</option>
                <option value="session">仅指定会话</option>
              </select>
            </label>
            {scope === "session" && (
              <label className="space-y-1">
                <span className="text-text-secondary">关联会话</span>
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

          <label className="block space-y-1">
            <span className="text-text-secondary">说明</span>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="可选描述"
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
            取消
          </button>
          <button
            type="submit"
            className="rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
          >
            保存
          </button>
        </div>
      </form>
  );
};
