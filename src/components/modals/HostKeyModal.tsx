import React, { useRef } from "react";
import { AlertTriangle, ShieldAlert, ShieldCheck } from "lucide-react";
import { useAppStore } from "../../store/useAppStore";
import type { HostKeyPromptEvent } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const HostKeyModal: React.FC = () => {
  const queue = useAppStore((s) => s.hostKeyQueue);
  const resolveHostKeyPrompt = useAppStore((s) => s.resolveHostKeyPrompt);
  const lastRef = useRef<HostKeyPromptEvent | null>(null);

  const live = queue[0] ?? null;
  if (live) lastRef.current = live;
  const current = live ?? lastRef.current;

  return (
    <AnimatedModal open={Boolean(live)} zIndexClass="z-[60]">
      {current && (
      <div className="w-full max-w-lg rounded-lg border border-border bg-panel p-5 shadow-2xl">
        <div className="flex items-start gap-3">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-md ${
              current.isMismatch ? "bg-error/20 text-error" : "bg-warning/20 text-warning"
            }`}
          >
            {current.isMismatch ? (
              <ShieldAlert className="h-5 w-5" />
            ) : (
              <AlertTriangle className="h-5 w-5" />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <h3 className="text-sm font-semibold text-text-primary">
              {current.isMismatch
                ? "警告：远端主机密钥发生变更！"
                : "首次连接：确认远端主机指纹"}
            </h3>
            <p className="text-xs text-text-secondary">
              {current.isMismatch
                ? "主机密钥与本地记录不一致，可能存在中间人攻击或服务器重装。连接已自动阻断，请核实指纹后再决定是否继续。"
                : "无法验证该主机的真实性，请确认以下指纹后再信任并保存。"}
            </p>
          </div>
        </div>

        <div className="mt-4 space-y-2 rounded-md border border-border bg-app p-3 text-xs">
          <div className="flex justify-between gap-2">
            <span className="text-text-muted">目标主机</span>
            <span className="font-mono font-medium text-text-primary">
              {current.host}:{current.port}
            </span>
          </div>
          {current.hopLabel && (
            <div className="flex justify-between gap-2">
              <span className="text-text-muted">跳板阶段</span>
              <span className="font-mono text-accent">{current.hopLabel}</span>
            </div>
          )}
          <div className="flex justify-between gap-2">
            <span className="text-text-muted">密钥算法</span>
            <span className="font-mono text-text-primary">{current.keyType}</span>
          </div>
          <div className="space-y-1 pt-1">
            <div className="text-text-muted">当前服务器指纹</div>
            <div className="break-all rounded-sm bg-panel p-2 font-mono text-[11px] text-accent">
              {current.fingerprint}
            </div>
          </div>
          {current.previousFingerprint && (
            <div className="space-y-1">
              <div className="text-error">历史记录指纹</div>
              <div className="break-all rounded-sm bg-error/10 p-2 font-mono text-[11px] text-error">
                {current.previousFingerprint}
              </div>
            </div>
          )}
        </div>

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => void resolveHostKeyPrompt(current.requestId, false)}
            className="rounded-md border border-border bg-app px-3.5 py-1.5 text-xs font-medium text-text-primary hover:bg-hover"
          >
            拒绝并断开
          </button>
          <button
            type="button"
            onClick={() => void resolveHostKeyPrompt(current.requestId, true)}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium text-white ${
              current.isMismatch
                ? "bg-error hover:opacity-90"
                : "bg-accent hover:bg-accent-hover"
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            {current.isMismatch ? "确认风险并更新指纹" : "信任并继续连接"}
          </button>
        </div>
      </div>
      )}
    </AnimatedModal>
  );
};
