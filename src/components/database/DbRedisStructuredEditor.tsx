import React, { useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  HardDrive,
  Infinity as InfinityIcon,
  Plus,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import {
  isRedisEditorTargetAligned,
  parseStrictRedisTtlInput,
  parseStrictRedisZSetScore,
  validateRedisHashFieldAdd,
} from "../../lib/redisGuards";
import { formatBytes } from "../../lib/shortcuts";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { RedisKeyDetail } from "../../types";

interface DbRedisStructuredEditorProps {
  runtimeId: string;
  namespace: string;
  expectedRuntimeId?: string | null;
  expectedNamespace?: string | null;
  expectedKey?: string | null;
  detail: RedisKeyDetail;
  onRefresh: () => Promise<void> | void;
  onPageChange?: (nextOffset: number) => Promise<void> | void;
  onDeleted: () => Promise<void> | void;
}

export const DbRedisStructuredEditor: React.FC<DbRedisStructuredEditorProps> = ({
  runtimeId,
  namespace,
  expectedRuntimeId,
  expectedNamespace,
  expectedKey,
  detail,
  onRefresh,
  onPageChange,
  onDeleted,
}) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);

  const [memBytes, setMemBytes] = useState<number | null>(null);
  const [liveTtl, setLiveTtl] = useState<number>(detail.ttlSecs);
  const [ttlDraft, setTtlDraft] = useState<string>(detail.ttlSecs > 0 ? String(detail.ttlSecs) : "");
  const [stringDraft, setStringDraft] = useState<string>(
    typeof detail.value === "string" ? detail.value : JSON.stringify(detail.value, null, 2)
  );
  const [newField, setNewField] = useState("");
  const [newValue, setNewValue] = useState("");
  const [newScore, setNewScore] = useState("0");

  useEffect(() => {
    setLiveTtl(detail.ttlSecs);
    setTtlDraft(detail.ttlSecs > 0 ? String(detail.ttlSecs) : "");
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
  const isTargetAligned = isRedisEditorTargetAligned({
    runtimeId,
    namespace,
    key: detail.key,
    expectedRuntimeId,
    expectedNamespace,
    expectedKey,
  });

  const ensureAligned = (): boolean => {
    if (!isTargetAligned) {
      pushToast("error", "当前选中的 Redis 连接/库或键与编辑器内容不一致，已阻止写入，请重新选择键。");
      return false;
    }
    return true;
  };

  // Explicit positive-integer TTL application (rejects empty / 0 / decimal to prevent silent EXPIRE 0 deletion) (#2)
  const handleSaveTtl = async () => {
    if (!ensureAligned()) return;
    const parsed = parseStrictRedisTtlInput(ttlDraft);
    if (!parsed.ok) {
      pushToast("error", parsed.error);
      return;
    }
    try {
      await api.dbRedisEditCollection(
        runtimeId,
        namespace,
        detail.key,
        "ttl",
        "set",
        null,
        null,
        parsed.ttlSecs
      );
      setLiveTtl(parsed.ttlSecs);
      if (parsed.ttlSecs === -1) {
        setTtlDraft("");
      }
      pushToast("success", parsed.ttlSecs === -1 ? "已设为永不过期（PERSIST）" : t("db.saved"));
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  // Explicit PERSIST button so setting a key permanent never shares ambiguous input semantics (#2)
  const handlePersistKey = async () => {
    if (!ensureAligned()) return;
    try {
      await api.dbRedisEditCollection(runtimeId, namespace, detail.key, "ttl", "set", null, null, -1);
      setLiveTtl(-1);
      setTtlDraft("");
      pushToast("success", "已设为永不过期（PERSIST）");
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handleSaveString = async () => {
    if (!ensureAligned()) return;
    try {
      // Save only the string content while atomically verifying type == string and preserving PTTL (#5 / #7)
      await api.dbRedisSetKey(runtimeId, namespace, detail.key, "string", stringDraft, null, {
        preserveTtl: true,
        overwrite: false,
      });
      pushToast("success", t("db.saved"));
      await onRefresh();
    } catch (err) {
      pushToast("error", String(err));
    }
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

  const pageOffset = detail.offset ?? 0;
  const pageLimit = detail.limit ?? 500;
  const totalItems =
    detail.totalItems !== undefined && detail.totalItems !== null
      ? detail.totalItems
      : kType !== "string" && detail.sizeHint !== undefined && detail.sizeHint !== null
        ? detail.sizeHint
        : null;
  const currentCount =
    kType === "hash"
      ? hashEntries.length
      : kType === "list" || kType === "set"
        ? listItems.length
        : kType === "zset"
          ? zsetItems.length
          : 0;
  const rangeStart = currentCount > 0 ? pageOffset + 1 : 0;
  const rangeEnd = pageOffset + currentCount;
  const hasPrevPage = pageOffset > 0;
  const hasNextPage =
    Boolean(detail.truncated) || (totalItems !== null && pageOffset + currentCount < totalItems);

  const commitHashFieldOverwrite = async (rawField: string, rawVal: string) => {
    try {
      await api.dbRedisEditCollection(
        runtimeId,
        namespace,
        detail.key,
        "hash",
        "set",
        rawField,
        rawVal
      );
      setNewField("");
      setNewValue("");
      await onRefresh();
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  const handleAddCollectionItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ensureAligned()) return;
    try {
      if (kType === "hash") {
        // Preserve raw Hash field name verbatim (NEVER trim) and prevent silent overwrite (#6)
        const check = validateRedisHashFieldAdd(
          newField,
          hashEntries.map(([f]) => f)
        );
        if (!check.ok) {
          pushToast("warning", check.error ?? "请输入 Hash 字段名。");
          return;
        }
        const rawField = newField;
        const rawVal = newValue;
        if (check.existsInLoaded) {
          openConfirmDialog({
            title: "确认覆盖已有 Hash 字段？",
            message: `字段 ${JSON.stringify(rawField)} 已存在，继续操作将覆盖其原有值。`,
            confirmLabel: "覆盖字段",
            tone: "warning",
            onConfirm: async () => {
              await commitHashFieldOverwrite(rawField, rawVal);
            },
          });
          return;
        }
        try {
          await api.dbRedisEditCollection(
            runtimeId,
            namespace,
            detail.key,
            "hash",
            "add",
            rawField,
            rawVal
          );
        } catch (addErr) {
          const msg = String(addErr);
          if (msg.includes("已存在")) {
            openConfirmDialog({
              title: "确认覆盖已有 Hash 字段？",
              message: `服务端检测到字段 ${JSON.stringify(rawField)} 已存在（可能位于其他分页中），继续操作将覆盖其原有值。`,
              confirmLabel: "覆盖字段",
              tone: "warning",
              onConfirm: async () => {
                await commitHashFieldOverwrite(rawField, rawVal);
              },
            });
            return;
          }
          throw addErr;
        }
      } else if (kType === "list") {
        await api.dbRedisEditCollection(runtimeId, namespace, detail.key, "list", "push", null, newValue);
      } else if (kType === "set") {
        await api.dbRedisEditCollection(runtimeId, namespace, detail.key, "set", "add", null, newValue);
      } else if (kType === "zset") {
        const scoreRes = parseStrictRedisZSetScore(newScore);
        if (!scoreRes.ok) {
          pushToast("error", scoreRes.error);
          return;
        }
        const rawMember = newValue;
        const parsedScore = scoreRes.score;
        const commitZSetScoreUpdate = async () => {
          try {
            await api.dbRedisEditCollection(
              runtimeId,
              namespace,
              detail.key,
              "zset",
              "set",
              null,
              rawMember,
              parsedScore
            );
            setNewValue("");
            await onRefresh();
          } catch (updateErr) {
            pushToast("error", String(updateErr));
          }
        };
        if (zsetItems.some((item) => item.member === rawMember)) {
          openConfirmDialog({
            title: "确认修改已有 ZSet 成员分数？",
            message: `成员 ${JSON.stringify(rawMember)} 已存在，是否将其分数更新为 ${parsedScore}？`,
            confirmLabel: "更新分数",
            tone: "warning",
            onConfirm: async () => {
              await commitZSetScoreUpdate();
            },
          });
          return;
        }
        try {
          await api.dbRedisEditCollection(
            runtimeId,
            namespace,
            detail.key,
            "zset",
            "add",
            null,
            rawMember,
            parsedScore
          );
        } catch (addErr) {
          const msg = String(addErr);
          if (msg.includes("已存在")) {
            openConfirmDialog({
              title: "确认修改已有 ZSet 成员分数？",
              message: `服务端检测到成员 ${JSON.stringify(rawMember)} 已存在（可能位于其他分页中），是否将其分数更新为 ${parsedScore}？`,
              confirmLabel: "更新分数",
              tone: "warning",
              onConfirm: async () => {
                await commitZSetScoreUpdate();
              },
            });
            return;
          }
          throw addErr;
        }
      } else if (kType === "stream") {
        await api.dbRedisEditCollection(
          runtimeId,
          namespace,
          detail.key,
          "stream",
          "add",
          newField || "data",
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
    if (!ensureAligned()) return;
    openConfirmDialog({
      title: t("common.delete"),
      message: `${t("common.delete")} Redis Key ${JSON.stringify(detail.key)}?`,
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

  const hashFieldHasOuterWhitespace = kType === "hash" && newField.length > 0 && newField !== newField.trim();

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden text-xs">
      {/* Key Header + TTL + Memory */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-sidebar px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[10.5px] font-bold uppercase text-accent">
            {detail.keyType}
          </span>
          <span
            title={detail.key}
            className="select-text truncate font-mono font-semibold text-text-primary"
          >
            {detail.key !== detail.key.trim() ? JSON.stringify(detail.key) : detail.key}
          </span>
          {memBytes !== null && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-app px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
              <HardDrive className="h-2.5 w-2.5" />
              {formatBytes(memBytes)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1 rounded-sm border border-border bg-app px-1.5 py-0.5 font-mono text-[11px]">
            <Clock className="h-3 w-3 text-warning" />
            <span className="text-text-muted">TTL:</span>
            <input
              type="text"
              inputMode="numeric"
              value={ttlDraft}
              onChange={(e) => setTtlDraft(e.target.value)}
              placeholder="正整数秒"
              className="w-20 bg-transparent text-text-primary placeholder:text-text-muted/60 focus:outline-none"
            />
            {liveTtl > 0 ? (
              <span className="text-[10px] text-warning">({liveTtl}s)</span>
            ) : (
              <span className="text-[10px] text-success">(永久)</span>
            )}
            <button
              type="button"
              title="设置正整数过期秒数（>= 1）"
              onClick={() => void handleSaveTtl()}
              className="rounded-sm px-1 text-[10px] text-accent hover:bg-hover"
            >
              设置有效期
            </button>
            <button
              type="button"
              title="移除过期时间（PERSIST），永久保留该键"
              onClick={() => void handlePersistKey()}
              className="inline-flex items-center gap-0.5 rounded-sm border-l border-border pl-1.5 pr-1 text-[10px] text-success hover:bg-hover"
            >
              <InfinityIcon className="h-3 w-3" />
              <span>永久</span>
            </button>
          </div>
          <button
            type="button"
            title={t("common.refresh")}
            onClick={() => void onRefresh()}
            className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title={t("common.delete")}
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
            className="flex shrink-0 flex-col gap-1.5 rounded-md border border-border bg-sidebar p-2"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {(kType === "hash" || kType === "stream") && (
                <input
                  type="text"
                  value={newField}
                  onChange={(e) => setNewField(e.target.value)}
                  placeholder={kType === "hash" ? "Field (保留首尾空格)" : "Field (default: data)"}
                  className="w-40 rounded-sm border border-border bg-app px-2 py-1 font-mono text-xs text-text-primary"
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
            </div>
            {hashFieldHasOuterWhitespace && (
              <div className="font-mono text-[10.5px] text-warning">
                注意：字段名包含首尾空格，将按原样保存为 {JSON.stringify(newField)}（不会自动裁剪）
              </div>
            )}
          </form>

          {/* True Total Count & Pagination Controls for Large Collections (#8) */}
          {totalItems !== null && (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-sm border border-border bg-sidebar/70 px-2.5 py-1 text-[11px] text-text-secondary">
              <div className="flex items-center gap-2 font-mono">
                <span>
                  共 <strong className="text-text-primary">{totalItems}</strong> 项
                </span>
                <span>
                  · 当前显示 {rangeStart}–{rangeEnd}
                </span>
                {(detail.truncated || pageOffset > 0) && (
                  <span className="rounded-sm bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                    分页视图（每页 {pageLimit} 项）
                  </span>
                )}
              </div>
              {onPageChange && (hasPrevPage || hasNextPage) && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={!hasPrevPage}
                    onClick={() => void onPageChange(Math.max(0, pageOffset - pageLimit))}
                    className="inline-flex items-center gap-0.5 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] text-text-secondary hover:bg-hover disabled:opacity-40"
                  >
                    <ChevronLeft className="h-3 w-3" />
                    <span>上一页</span>
                  </button>
                  <button
                    type="button"
                    disabled={!hasNextPage}
                    onClick={() => void onPageChange(pageOffset + pageLimit)}
                    className="inline-flex items-center gap-0.5 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] text-text-secondary hover:bg-hover disabled:opacity-40"
                  >
                    <span>下一页</span>
                    <ChevronRight className="h-3 w-3" />
                  </button>
                </div>
              )}
            </div>
          )}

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
                      <td
                        title={f}
                        className="select-text border-r border-border/40 px-2.5 py-1.5 font-semibold text-accent"
                      >
                        {f !== f.trim() ? JSON.stringify(f) : f}
                      </td>
                      <td className="select-text break-all border-r border-border/40 px-2.5 py-1.5 text-text-primary">
                        {v}
                      </td>
                      <td className="px-2 py-1 text-center">
                        <button
                          type="button"
                          onClick={async () => {
                            if (!ensureAligned()) return;
                            try {
                              await api.dbRedisEditCollection(
                                runtimeId,
                                namespace,
                                detail.key,
                                "hash",
                                "del",
                                f
                              );
                              await onRefresh();
                            } catch (err) {
                              pushToast("error", String(err));
                            }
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
                    <th className="w-14 border-b border-r border-border px-2 py-1.5 text-center">#</th>
                    <th className="border-b border-r border-border px-2.5 py-1.5">Value</th>
                    <th className="w-10 border-b border-border px-2 py-1.5" />
                  </tr>
                </thead>
                <tbody>
                  {listItems.map((val, idx) => {
                    const globalIdx = pageOffset + idx;
                    return (
                      <tr key={`${val}-${globalIdx}`} className="border-b border-border/50 hover:bg-hover/40">
                        <td className="border-r border-border/40 px-2 py-1.5 text-center text-text-muted">
                          {globalIdx}
                        </td>
                        <td className="select-text break-all border-r border-border/40 px-2.5 py-1.5 text-text-primary">
                          {val}
                        </td>
                        <td className="px-2 py-1 text-center">
                          <button
                            type="button"
                            onClick={async () => {
                              if (!ensureAligned()) return;
                              try {
                                await api.dbRedisEditCollection(
                                  runtimeId,
                                  namespace,
                                  detail.key,
                                  kType,
                                  "del",
                                  kType === "list" ? String(globalIdx) : null,
                                  val
                                );
                                await onRefresh();
                              } catch (err) {
                                pushToast("error", String(err));
                              }
                            }}
                            className="rounded-sm p-1 text-text-muted hover:text-error"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : kType === "zset" ? (
              <table className="w-full border-collapse text-left font-mono text-xs">
                <thead className="sticky top-0 bg-sidebar text-text-secondary">
                  <tr>
                    <th className="w-14 border-b border-r border-border px-2 py-1.5 text-center">#</th>
                    <th className="w-24 border-b border-r border-border px-2.5 py-1.5">Score</th>
                    <th className="border-b border-r border-border px-2.5 py-1.5">Member</th>
                    <th className="w-10 border-b border-border px-2 py-1.5" />
                  </tr>
                </thead>
                <tbody>
                  {zsetItems.map((item, idx) => {
                    const globalIdx = pageOffset + idx;
                    return (
                      <tr key={`${item.member}-${globalIdx}`} className="border-b border-border/50 hover:bg-hover/40">
                        <td className="border-r border-border/40 px-2 py-1.5 text-center text-text-muted">
                          {globalIdx + 1}
                        </td>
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
                              if (!ensureAligned()) return;
                              try {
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
                              } catch (err) {
                                pushToast("error", String(err));
                              }
                            }}
                            className="rounded-sm p-1 text-text-muted hover:text-error"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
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
