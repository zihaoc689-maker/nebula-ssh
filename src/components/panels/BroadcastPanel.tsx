import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Radio, RotateCw, Send } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import {
  computeBroadcastPostSendState,
  type BroadcastUnsentTarget,
  type CommandSendResult,
} from "../../lib/reconnectSync";
import { useAppStore } from "../../store/useAppStore";
import { ConnectionDot } from "../terminal/TerminalPane";

export const BroadcastPanel: React.FC = () => {
  const { t } = useI18n();
  const activeTab = useAppStore((s) => s.getActiveTab());
  const toggleBroadcast = useAppStore((s) => s.toggleBroadcast);
  const togglePaneBroadcastMembership = useAppStore((s) => s.togglePaneBroadcastMembership);
  const sendCommandToActiveTarget = useAppStore((s) => s.sendCommandToActiveTarget);
  const pushToast = useAppStore((s) => s.pushToast);

  const [cmdInput, setCmdInput] = useState("");
  const [sending, setSending] = useState(false);
  const [lastUnsent, setLastUnsent] = useState<{
    command: string;
    targets: BroadcastUnsentTarget[];
  } | null>(null);

  // Track input revision, live input text, and active tab ID so typing a new command while an
  // earlier send is in flight — or before retrying an older failed command — is NEVER wiped (#11).
  const inputVersionRef = useRef(0);
  const cmdInputRef = useRef("");
  cmdInputRef.current = cmdInput;
  const activeTabIdRef = useRef<string | null>(activeTab?.id ?? null);
  activeTabIdRef.current = activeTab?.id ?? null;

  useEffect(() => {
    setLastUnsent(null);
  }, [activeTab?.id]);

  if (!activeTab) {
    return (
      <div className="p-6 text-center text-xs text-text-muted">
        {t("broadcast.noTab")}
      </div>
    );
  }

  const selectedCount = activeTab.broadcastPaneIds.length;
  const canSend = selectedCount > 0 && cmdInput.trim().length > 0 && !sending;

  const applySendOutcome = (
    text: string,
    res: CommandSendResult,
    sentInputVersion: number,
    sentTabId: string,
    isRetry = false
  ) => {
    if (activeTabIdRef.current !== sentTabId) return;
    const post = computeBroadcastPostSendState({
      result: res,
      sentInputVersion,
      currentInputVersion: inputVersionRef.current,
      sentTabId,
      currentTabId: activeTabIdRef.current,
      sentCommand: text,
      currentInput: cmdInputRef.current,
      isRetry,
    });
    if (post.unsentTargets.length > 0) {
      setLastUnsent({ command: text, targets: post.unsentTargets });
    } else if (!res.pendingConfirmation && !res.abortedNoTargets) {
      setLastUnsent(null);
    }
    if (post.shouldClearInput) {
      setCmdInput("");
    }
  };

  const executeBroadcast = async (
    text: string,
    targetPaneIds?: string[],
    isRetry = false
  ) => {
    const sentInputVersion = inputVersionRef.current;
    const sentTabId = activeTab.id;
    setSending(true);
    try {
      const res = await sendCommandToActiveTarget(text, true, {
        broadcastOnly: !targetPaneIds,
        targetPaneIds,
        onResolved: (finalRes) => {
          // Confirmed dangerous commands feed their final result back through the exact same handler (#10)
          applySendOutcome(text, finalRes, sentInputVersion, sentTabId, isRetry);
        },
      });
      if (res.pendingConfirmation || res.abortedNoTargets) return;
      applySendOutcome(text, res, sentInputVersion, sentTabId, isRetry);
    } finally {
      setSending(false);
    }
  };

  const handleBroadcastSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = cmdInput.trim();
    if (!text) return;
    if (activeTab.broadcastPaneIds.length === 0) {
      pushToast("warning", "请先勾选至少一个接收分屏再发送广播命令。");
      return;
    }
    await executeBroadcast(text);
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-text-primary">
          <input
            type="checkbox"
            checked={activeTab.broadcastEnabled}
            onChange={() => toggleBroadcast(activeTab.id)}
            className="h-3.5 w-3.5 accent-accent"
          />
          <Radio
            className={`h-4 w-4 ${
              activeTab.broadcastEnabled ? "text-warning" : "text-text-muted"
            }`}
          />
          <span>{t("broadcast.header")}</span>
        </label>

        <span className="text-[0.6875rem] text-text-muted">
          {t("broadcast.selectPanes", {
            selected: selectedCount,
            total: activeTab.panes.length,
          })}
        </span>
      </div>

      {/* Pane selector */}
      <div className="flex flex-wrap gap-2">
        {activeTab.panes.map((pane, idx) => {
          const checked = activeTab.broadcastPaneIds.includes(pane.id);
          return (
            <label
              key={pane.id}
              className={`inline-flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 ${
                checked && activeTab.broadcastEnabled
                  ? "border-accent bg-accent/10 text-text-primary"
                  : "border-border bg-app text-text-secondary hover:bg-hover"
              }`}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => togglePaneBroadcastMembership(activeTab.id, pane.id)}
                className="accent-accent"
              />
              <ConnectionDot state={pane.state} />
              <span className="font-medium">
                #{idx + 1} {pane.title}
              </span>
              <span className="font-mono text-[0.625rem] text-text-muted">{pane.host}</span>
            </label>
          );
        })}
      </div>

      {selectedCount === 0 && (
        <div className="flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>当前未勾选任何接收分屏，请先选择至少一个分屏后再发送命令。</span>
        </div>
      )}

      {lastUnsent && lastUnsent.targets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-error/40 bg-error/10 px-2.5 py-1.5 text-[11px] text-error">
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              未发送成功（
              {lastUnsent.targets.map((f) => `${f.title}: ${f.reason}`).join("；")}
              ），已保留命令文本
            </span>
          </div>
          <button
            type="button"
            disabled={sending}
            onClick={() =>
              void executeBroadcast(
                lastUnsent.command,
                lastUnsent.targets.map((f) => f.paneId),
                true
              )
            }
            className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-error/40 bg-panel px-2 py-0.5 text-[11px] font-medium text-error hover:bg-hover disabled:opacity-40"
          >
            <RotateCw className="h-3 w-3" />
            <span>仅重试未成功分屏 ({lastUnsent.targets.length})</span>
          </button>
        </div>
      )}

      {/* Direct broadcast command box */}
      <form onSubmit={(e) => void handleBroadcastSend(e)} className="flex items-center gap-2">
        <input
          type="text"
          value={cmdInput}
          onChange={(e) => {
            inputVersionRef.current += 1;
            setCmdInput(e.target.value);
          }}
          placeholder={
            selectedCount === 0
              ? "请先勾选接收分屏..."
              : t("broadcast.sendPlaceholder")
          }
          className="h-8 flex-1 rounded-md border border-border bg-app px-3 font-mono text-xs text-text-primary placeholder:text-text-muted focus:border-accent"
        />
        <button
          type="submit"
          disabled={!canSend}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Send className="h-3.5 w-3.5" />
          {t("broadcast.sendBtn")}
        </button>
      </form>
    </div>
  );
};
