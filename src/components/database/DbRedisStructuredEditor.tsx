import React, { useEffect, useState } from "react";
import { Clock, HardDrive, Plus, RefreshCw, Save, Trash2 } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { formatBytes } from "../../lib/shortcuts";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { RedisKeyDetail } from "../../types";

interface DbRedisStructuredEditorProps {
  runtimeId: string;
  namespace: string;
  detail: RedisKeyDetail;
  onRefresh: () => Promise<void> | void;
  onDeleted: () => Promise<void> | void;
}

export const DbRedisStructuredEditor: React.FC<DbRedisStructuredEditorProps> = ({
  runtimeId,
  namespace,
  detail,
  onRefresh,
  onDeleted,
}) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);

  const [memBytes, setMemBytes] = useState<number | null>(null);
  const [liveTtl, setLiveTtl] = useState<number>(detail.ttlSecs);
  const [ttlDraft, setTtlDraft] = useState<string>(String(detail.ttlSecs));
  const [stringDraft, setStringDraft] = useState<string>(
    typeof detail.value === "string" ? detail.value : JSON.stringify(detail.value, null, 2)
  );
  const [newField, setNewField] = useState("");
  const [newValue, setNewValue] = useState("");
  const [newScore, setNewScore] = useState("0");

  useEffect(() => {
    setLiveTtl(detail.ttlSecs);
    setTtlDraft(String(detail.ttlSecs));
    setStringDraft(
      typeof detail.value === "string" ? detail.value : JSON.stringify(detail.value, null, 2)
    );
    void api
      .dbRedisKeyMemory(runtimeId, namespace, detail.key)
      .then(setMemBytes)
      .catch(() => setMemBytes(null));
  }, [runtimeId, namespace, detail]);

  // Live TTL countdown every second when TTL > 0
  useEffect(() => {
    if (liveTtl <= 0) return;
    const timer = setInterval(() => {
      setLiveTtl((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [liveTtl > 0]);

  const kType = detail.keyType.toLowerCase();

  const handleSaveTtl = async () => {
    const ttl = Number(ttlDraft);
    if (!Number.isFinite(ttl)) return;
    try {
      await api.dbRedisEditCollection(runtimeId, namespace, detail.key, "ttl", "set", null, null, ttl);
      setLiveTtl(ttl);
      pushToast("success", t("db.saved"));
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handleSaveString = async () => {
    try {
      await api.dbRedisSetKey(
        runtimeId,
        namespace,
        detail.key,
        "string",
        stringDraft,
        Number(ttlDraft) > 0 ? Number(ttlDraft) : null
      );
      pushToast("success", t("db.saved"));
      await onRefresh();
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handleAddCollectionItem = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (kType === "hash") {
        if (!newField.trim()) return;
        await api.dbRedisEditCollection(
          runtimeId,
          namespace,
          detail.key,
          "hash",
          "set",
          newField.trim(),
          newValue
        );
      } else if (kType === "list") {
        await api.dbRedisEditCollection(runtimeId, namespace, detail.key, "list", "push", null, newValue);
      } else if (kType === "set") {
        await api.dbRedisEditCollection(runtimeId, namespace, detail.key, "set", "add", null, newValue);
      } else if (kType === "zset") {
        await api.dbRedisEditCollection(
          runtimeId,
          namespace,
          detail.key,
          "zset",
          "add",
          null,
          newValue,
          Number(newScore) || 0
        );
      } else if (kType === "stream") {
        await api.dbRedisEditCollection(
          runtimeId,
          namespace,
          detail.key,
          "stream",
          "add",
          newField.trim() || "data",
          newValue
        );
      }
      setNewField("");
      setNewValue("");
      await onRefresh();
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handleDeleteKey = () => {
    openConfirmDialog({
      title: t("common.delete"),
      message: `${t("common.delete")} Redis Key "${detail.key}"?`,
      confirmLabel: t("common.delete"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await api.dbRedisDeleteKey(runtimeId, namespace, detail.key);
          pushToast("success", t("db.deleted"));
          await onDeleted();
        } catch (err) {
          pushToast("error", String(err));
        }
      },
    });
  };

  // Parse hash/list/set/zset items cleanly
  const hashEntries: [string, string][] =
    kType === "hash" && detail.value && typeof detail.value === "object" && !Array.isArray(detail.value)
      ? Object.entries(detail.value as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")])
      : [];

  const listItems: string[] =
    (kType === "list" || kType === "set") && Array.isArray(detail.value)
      ? (detail.value as unknown[]).map((x) => String(x ?? ""))
      : [];

  const zsetItems: { member: string; score: string }[] = (() => {
    if (kType !== "zset" || !Array.isArray(detail.value)) return [];
    const arr = detail.value as unknown[];
    // Can be either [{member, score}] or flat [member, score, ...]
    if (arr.length > 0 && typeof arr[0] === "object" && arr[0] !== null) {
      return arr.map((item) => {
        const o = item as Record<string, unknown>;
        return { member: String(o.member ?? ""), score: String(o.score ?? "0") };
      });
    }
    const out: { member: string; score: string }[] = [];
    for (let i = 0; i < arr.length; i += 2) {
      out.push({ member: String(arr[i] ?? ""), score: String(arr[i + 1] ?? "0") });
    }
    return out;
  })();

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden text-xs">
      {/* Key Header + TTL + Memory */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-sidebar px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[10.5px] font-bold uppercase text-accent">
            {detail.keyType}
          </span>
          <span className="select-text truncate font-mono font-semibold text-text-primary">
            {detail.key}
          </span>
          {memBytes !== null && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-app px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
              <HardDrive className="h-2.5 w-2.5" />
              {formatBytes(memBytes)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-1 rounded-sm border border-border bg-app px-1.5 py-0.5 font-mono text-[11px]">
            <Clock className="h-3 w-3 text-warning" />
            <span className="text-text-muted">TTL:</span>
            <input
              type="number"
              value={ttlDraft}
              onChange={(e) => setTtlDraft(e.target.value)}
              className="w-16 bg-transparent text-text-primary focus:outline-none"
            />
            {liveTtl > 0 && <span className="text-[10px] text-warning">({liveTtl}s)</span>}
            <button
              type="button"
              onClick={() => void handleSaveTtl()}
              className="rounded-sm px-1 text-[10px] text-accent hover:bg-hover"
            >
              {t("common.apply")}
            </button>
          </div>
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleDeleteKey}
            className="rounded-sm border border-error/40 bg-error/10 p-1 text-error hover:bg-error hover:text-white"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* String Editor */}
      {kType === "string" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <textarea
            value={stringDraft}
            onChange={(e) => setStringDraft(e.target.value)}
            spellCheck={false}
            className="min-h-0 flex-1 select-text rounded-md border border-border bg-panel p-3 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
          />
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => void handleSaveString()}
              className="inline-flex items-center gap-1.5 rounded-sm bg-accent px-3.5 py-1.5 font-medium text-white hover:bg-accent-hover"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{t("common.save")}</span>
            </button>
          </div>
        </div>
      ) : (
        /* Structured Table Editor for Hash / List / Set / ZSet / Stream */
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
          <form
            onSubmit={(e) => void handleAddCollectionItem(e)}
            className="flex shrink-0 flex-wrap items-center gap-1.5 rounded-md border border-border bg-sidebar p-2"
          >
            {(kType === "hash" || kType === "stream") && (
              <input
                type="text"
                value={newField}
                onChange={(e) => setNewField(e.target.value)}
                placeholder={kType === "hash" ? "Field" : "Field (default: data)"}
                className="w-36 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
              />
            )}
            {kType === "zset" && (
              <input
                type="number"
                step="any"
                value={newScore}
                onChange={(e) => setNewScore(e.target.value)}
                placeholder="Score"
                className="w-24 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-accent"
              />
            )}
            <input
              type="text"
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              placeholder={kType === "zset" ? "Member" : "Value"}
              className="min-w-[160px] flex-1 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1 font-medium text-white hover:bg-accent-hover"
            >
              <Plus className="h-3 w-3" />
              <span>{t("common.add")}</span>
            </button>
          </form>

          <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border bg-app">
            {kType === "hash" ? (
              <table className="w-full border-collapse text-left font-mono text-xs">
                <thead className="sticky top-0 bg-sidebar text-text-secondary">
                  <tr>
                    <th className="border-b border-r border-border px-2.5 py-1.5">Field</th>
                    <th className="border-b border-r border-border px-2.5 py-1.5">Value</th>
                    <th className="w-10 border-b border-border px-2 py-1.5" />
                  </tr>
                </thead>
                <tbody>
                  {hashEntries.map(([f, v]) => (
                    <tr key={f} className="border-b border-border/50 hover:bg-hover/40">
                      <td className="select-text border-r border-border/40 px-2.5 py-1.5 font-semibold text-accent">
                        {f}
                      </td>
                      <td className="select-text break-all border-r border-border/40 px-2.5 py-1.5 text-text-primary">
                        {v}
                      </td>
                      <td className="px-2 py-1 text-center">
                        <button
                          type="button"
                          onClick={async () => {
                            await api.dbRedisEditCollection(
                              runtimeId,
                              namespace,
                              detail.key,
                              "hash",
                              "del",
                              f
                            );
                            await onRefresh();
                          }}
                          className="rounded-sm p-1 text-text-muted hover:text-error"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : kType === "list" || kType === "set" ? (
              <table className="w-full border-collapse text-left font-mono text-xs">
                <thead className="sticky top-0 bg-sidebar text-text-secondary">
                  <tr>
                    <th className="w-12 border-b border-r border-border px-2 py-1.5 text-center">#</th>
                    <th className="border-b border-r border-border px-2.5 py-1.5">Value</th>
                    <th className="w-10 border-b border-border px-2 py-1.5" />
                  </tr>
                </thead>
                <tbody>
                  {listItems.map((val, idx) => (
                    <tr key={`${val}-${idx}`} className="border-b border-border/50 hover:bg-hover/40">
                      <td className="border-r border-border/40 px-2 py-1.5 text-center text-text-muted">
                        {idx}
                      </td>
                      <td className="select-text break-all border-r border-border/40 px-2.5 py-1.5 text-text-primary">
                        {val}
                      </td>
                      <td className="px-2 py-1 text-center">
                        <button
                          type="button"
                          onClick={async () => {
                            await api.dbRedisEditCollection(
                              runtimeId,
                              namespace,
                              detail.key,
                              kType,
                              "del",
                              null,
                              val
                            );
                            await onRefresh();
                          }}
                          className="rounded-sm p-1 text-text-muted hover:text-error"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : kType === "zset" ? (
              <table className="w-full border-collapse text-left font-mono text-xs">
                <thead className="sticky top-0 bg-sidebar text-text-secondary">
                  <tr>
                    <th className="w-24 border-b border-r border-border px-2.5 py-1.5">Score</th>
                    <th className="border-b border-r border-border px-2.5 py-1.5">Member</th>
                    <th className="w-10 border-b border-border px-2 py-1.5" />
                  </tr>
                </thead>
                <tbody>
                  {zsetItems.map((item, idx) => (
                    <tr key={`${item.member}-${idx}`} className="border-b border-border/50 hover:bg-hover/40">
                      <td className="select-text border-r border-border/40 px-2.5 py-1.5 text-accent">
                        {item.score}
                      </td>
                      <td className="select-text break-all border-r border-border/40 px-2.5 py-1.5 text-text-primary">
                        {item.member}
                      </td>
                      <td className="px-2 py-1 text-center">
                        <button
                          type="button"
                          onClick={async () => {
                            await api.dbRedisEditCollection(
                              runtimeId,
                              namespace,
                              detail.key,
                              "zset",
                              "del",
                              null,
                              item.member
                            );
                            await onRefresh();
                          }}
                          className="rounded-sm p-1 text-text-muted hover:text-error"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <pre className="select-text whitespace-pre-wrap break-all p-3 font-mono text-xs text-text-primary">
                {JSON.stringify(detail.value, null, 2)}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
