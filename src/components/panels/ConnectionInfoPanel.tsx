import React from "react";
import { KeyRound, RefreshCw, Route, Server, ShieldCheck, Unplug } from "lucide-react";
import { useAppStore } from "../../store/useAppStore";
import { ConnectionDot } from "../terminal/TerminalPane";

export const ConnectionInfoPanel: React.FC = () => {
  const activePane = useAppStore((s) => s.getActivePane());
  const reconnectPane = useAppStore((s) => s.reconnectPane);
  const disconnectPane = useAppStore((s) => s.disconnectPane);

  if (!activePane) {
    return (
      <div className="p-4 text-center text-xs text-text-muted">当前无活动终端会话</div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3 text-xs">
      <div className="rounded-md border border-border bg-app p-3 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 font-semibold text-text-primary">
            <Server className="h-4 w-4 text-accent" />
            <span>{activePane.title}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <ConnectionDot
              state={activePane.state}
              hasError={
                activePane.state === "disconnected" && Boolean(activePane.statusMessage)
              }
            />
            <span className="text-[11px] capitalize text-text-secondary">
              {activePane.state}
            </span>
          </div>
        </div>

        <dl className="grid grid-cols-3 gap-y-1.5 pt-1 text-[11px]">
          <dt className="text-text-muted">主机地址</dt>
          <dd className="col-span-2 font-mono text-text-primary">
            {activePane.host}:{activePane.port}
          </dd>
          <dt className="text-text-muted">用户名</dt>
          <dd className="col-span-2 font-mono text-text-primary">{activePane.username}</dd>
          <dt className="text-text-muted">认证方式</dt>
          <dd className="col-span-2 flex items-center gap-1 text-text-primary">
            <KeyRound className="h-3 w-3 text-accent" />
            {activePane.authMethod === "password"
              ? "密码 (Keychain)"
              : activePane.authMethod === "publicKey"
                ? "私钥认证"
                : "SSH Agent"}
          </dd>
          {activePane.connectedAt && (
            <>
              <dt className="text-text-muted">连接时间</dt>
              <dd className="col-span-2 text-text-secondary">
                {new Date(activePane.connectedAt).toLocaleString()}
              </dd>
            </>
          )}
        </dl>

        {activePane.statusMessage && (
          <div className="rounded-sm bg-error/10 px-2 py-1.5 text-[11px] text-error">
            {activePane.statusMessage}
          </div>
        )}
      </div>

      {/* ProxyJump Chain */}
      <div className="rounded-md border border-border bg-app p-3 space-y-2">
        <div className="flex items-center gap-1.5 font-semibold text-text-primary">
          <Route className="h-3.5 w-3.5 text-accent" />
          <span>跳板链 (ProxyJump)</span>
        </div>
        {activePane.proxyJumps.length === 0 ? (
          <div className="text-[11px] text-text-muted">直连模式（无跳板机）</div>
        ) : (
          <ol className="space-y-1.5 text-[11px]">
            {activePane.proxyJumps.map((hop, idx) => (
              <li
                key={`${hop}-${idx}`}
                className="flex items-center gap-2 rounded-sm bg-panel px-2 py-1 font-mono text-text-primary"
              >
                <span className="rounded-sm bg-accent/20 px-1 text-[10px] text-accent">
                  #{idx + 1}
                </span>
                <span className="truncate">{hop}</span>
                <ShieldCheck className="ml-auto h-3 w-3 shrink-0 text-success" />
              </li>
            ))}
            <li className="flex items-center gap-2 rounded-sm border border-accent/40 bg-panel px-2 py-1 font-mono text-text-primary">
              <span className="rounded-sm bg-success/20 px-1 text-[10px] text-success">
                目标
              </span>
              <span className="truncate">
                {activePane.username}@{activePane.host}:{activePane.port}
              </span>
            </li>
          </ol>
        )}
      </div>

      {/* Actions */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void reconnectPane(activePane.id)}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-sm bg-accent py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          重新连接
        </button>
        <button
          type="button"
          disabled={activePane.state === "disconnected"}
          onClick={() => void disconnectPane(activePane.id)}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-sm border border-border bg-app py-1.5 text-xs font-medium text-error hover:bg-hover disabled:opacity-40"
        >
          <Unplug className="h-3.5 w-3.5" />
          断开连接
        </button>
      </div>
    </div>
  );
};
