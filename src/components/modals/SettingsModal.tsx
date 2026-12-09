import React, { useEffect, useMemo, useState } from "react";
import { Check, Palette, Shield, Sliders, Sparkles, Trash2, X } from "lucide-react";
import { api } from "../../lib/tauri";
import { TERMINAL_SCHEMES, UI_THEMES } from "../../lib/themes";
import { useAppStore } from "../../store/useAppStore";
import type { AppSettings, CursorStyle, KnownHostEntry } from "../../types";
import { AnimatedModal } from "./AnimatedModal";

export const SettingsModal: React.FC = () => {
  const open = useAppStore((s) => s.settingsModalOpen);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const setSettingsModalOpen = useAppStore((s) => s.setSettingsModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  return (
    <AnimatedModal open={open} onBackdropClick={() => setSettingsModalOpen(false)}>
      <SettingsModalInner
        initialSettings={settings}
        onApply={async (draft) => {
          await updateSettings(draft);
          pushToast("success", "设置已应用并保存");
        }}
        onClose={() => setSettingsModalOpen(false)}
      />
    </AnimatedModal>
  );
};

const SettingsModalInner: React.FC<{
  initialSettings: AppSettings;
  onApply: (draft: AppSettings) => Promise<void>;
  onClose: () => void;
}> = ({ initialSettings, onApply, onClose }) => {
  const [tab, setTab] = useState<"appearance" | "terminal" | "knownHosts">("appearance");
  const [uiThemeFilter, setUiThemeFilter] = useState<"all" | "dark" | "light">("all");
  const [schemeFilter, setSchemeFilter] = useState<"all" | "dark" | "light">("all");
  const [linkTerminalToUi, setLinkTerminalToUi] = useState(true);
  const [draft, setDraft] = useState<AppSettings>(() => ({ ...initialSettings }));
  const [appliedSnapshot, setAppliedSnapshot] = useState<AppSettings>(() => ({
    ...initialSettings,
  }));
  const [knownHosts, setKnownHosts] = useState<KnownHostEntry[]>([]);
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    if (tab === "knownHosts") {
      void api
        .listKnownHosts()
        .then(setKnownHosts)
        .catch(() => {});
    }
  }, [tab]);

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(appliedSnapshot),
    [draft, appliedSnapshot]
  );

  const patchDraft = (partial: Partial<AppSettings>) => {
    setDraft((prev) => ({ ...prev, ...partial }));
  };

  const handleApply = async () => {
    setApplying(true);
    try {
      await onApply(draft);
      setAppliedSnapshot({ ...draft });
    } finally {
      setApplying(false);
    }
  };

  const handleConfirm = async () => {
    if (isDirty) {
      await handleApply();
    }
    onClose();
  };

  return (
    <div className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-text-primary">外观与终端设置</h3>
            {isDirty && (
              <span className="rounded-sm bg-warning/20 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                有未应用的更改
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center gap-1 border-b border-border bg-sidebar px-4 py-1.5 text-xs">
          {(
            [
              ["appearance", "主题与配色", <Palette key="p" className="h-3.5 w-3.5" />],
              ["terminal", "终端与重连", <Sliders key="s" className="h-3.5 w-3.5" />],
              ["knownHosts", "信任主机指纹", <Shield key="k" className="h-3.5 w-3.5" />],
            ] as const
          ).map(([id, label, icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-sm px-2.5 py-1 font-medium ${
                tab === id
                  ? "bg-panel text-accent"
                  : "text-text-secondary hover:bg-hover hover:text-text-primary"
              }`}
            >
              {icon}
              <span>{label}</span>
            </button>
          ))}
        </div>

        <div
          style={{ scrollbarGutter: "stable" }}
          className="min-h-0 flex-1 overflow-y-auto p-4 text-xs"
        >
          {tab === "appearance" && (
            <div className="space-y-4">
              {/* UI Themes */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-text-primary">界面主题</span>
                  <div className="flex items-center gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-text-secondary">
                      <input
                        type="checkbox"
                        checked={linkTerminalToUi}
                        onChange={(e) => setLinkTerminalToUi(e.target.checked)}
                        className="accent-accent"
                      />
                      <span>联动终端主题</span>
                    </label>
                    <div className="flex items-center gap-0.5 rounded-sm border border-border bg-app p-0.5 text-[11px]">
                      {(
                        [
                          ["all", "全部"],
                          ["dark", "暗色"],
                          ["light", "亮色"],
                        ] as const
                      ).map(([f, label]) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => setUiThemeFilter(f)}
                          className={`rounded-sm px-2 py-0.5 ${
                            uiThemeFilter === f
                              ? "bg-hover font-medium text-text-primary"
                              : "text-text-muted hover:text-text-primary"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-4 gap-2 p-0.5">
                  {UI_THEMES.filter(
                    (t) => uiThemeFilter === "all" || t.mode === uiThemeFilter
                  ).map((t) => {
                    const selected = draft.theme === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() =>
                          patchDraft(
                            linkTerminalToUi
                              ? { theme: t.id, terminalScheme: t.id }
                              : { theme: t.id }
                          )
                        }
                        className={`overflow-hidden rounded-md border p-2 text-left active:!transform-none ${
                          selected
                            ? "border-accent ring-1 ring-accent"
                            : "border-border hover:border-text-muted"
                        }`}
                        style={{ backgroundColor: t.previewBg }}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span
                            className="truncate text-[11px] font-semibold"
                            style={{ color: t.previewText }}
                          >
                            {t.name}
                          </span>
                          <span
                            className="shrink-0 rounded-sm px-1 text-[9px] opacity-80"
                            style={{
                              color: t.previewText,
                              border: `1px solid ${t.previewText}33`,
                            }}
                          >
                            {t.mode === "light" ? "亮" : "暗"}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-1">
                          <span
                            className="h-2.5 flex-1 rounded-sm border border-black/10"
                            style={{ backgroundColor: t.previewSidebar }}
                          />
                          <span
                            className="h-2.5 w-6 rounded-sm"
                            style={{ backgroundColor: t.previewAccent }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Terminal Color Schemes */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-text-primary">终端配色方案</span>
                  <div className="flex items-center gap-1 rounded-sm border border-border bg-app p-0.5 text-[11px]">
                    {(
                      [
                        ["all", "全部"],
                        ["dark", "暗色"],
                        ["light", "亮色"],
                      ] as const
                    ).map(([f, label]) => (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setSchemeFilter(f)}
                        className={`rounded-sm px-2 py-0.5 ${
                          schemeFilter === f
                            ? "bg-hover font-medium text-text-primary"
                            : "text-text-muted hover:text-text-primary"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="grid grid-cols-4 gap-2 p-0.5">
                  {TERMINAL_SCHEMES.filter(
                    (s) => schemeFilter === "all" || s.mode === schemeFilter
                  ).map((scheme) => {
                    const selected = draft.terminalScheme === scheme.id;
                    return (
                      <button
                        key={scheme.id}
                        type="button"
                        onClick={() => patchDraft({ terminalScheme: scheme.id })}
                        className={`rounded-md border p-2 text-left active:!transform-none ${
                          selected
                            ? "border-accent ring-1 ring-accent"
                            : "border-border hover:border-text-muted"
                        }`}
                        style={{ backgroundColor: scheme.theme.background }}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span
                            className="truncate text-[11px] font-semibold"
                            style={{ color: scheme.theme.foreground }}
                          >
                            {scheme.name}
                          </span>
                          <span
                            className="shrink-0 rounded-sm px-1 text-[9px] opacity-75"
                            style={{
                              color: scheme.theme.foreground,
                              border: `1px solid ${scheme.theme.foreground}33`,
                            }}
                          >
                            {scheme.mode === "light" ? "亮" : "暗"}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-1">
                          {[
                            scheme.theme.red,
                            scheme.theme.green,
                            scheme.theme.yellow,
                            scheme.theme.blue,
                            scheme.theme.magenta,
                            scheme.theme.cyan,
                          ].map((c, idx) => (
                            <span
                              key={idx}
                              className="h-2 w-2 rounded-full"
                              style={{ backgroundColor: c }}
                            />
                          ))}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* UI Font & Size */}
              <div className="space-y-3 rounded-md border border-border bg-app p-3">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-text-primary">全局界面字体与字号</span>
                  <div className="flex items-center gap-1">
                    {(
                      [
                        [
                          "系统默认",
                          '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
                        ],
                        ["微软雅黑", '"Microsoft YaHei", "Segoe UI", sans-serif'],
                        ["Segoe UI", '"Segoe UI", "Microsoft YaHei", sans-serif'],
                        ["等宽界面", "'JetBrains Mono', 'Cascadia Code', Consolas, monospace"],
                      ] as const
                    ).map(([label, stack]) => (
                      <button
                        key={label}
                        type="button"
                        onClick={() => patchDraft({ uiFontFamily: stack })}
                        className={`rounded-sm border px-1.5 py-0.5 text-[11px] ${
                          draft.uiFontFamily === stack
                            ? "border-accent bg-accent/15 text-accent"
                            : "border-border bg-panel text-text-muted hover:text-text-primary"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <label className="col-span-2 space-y-1">
                    <span className="text-text-secondary">界面字体栈</span>
                    <input
                      type="text"
                      value={draft.uiFontFamily}
                      onChange={(e) => patchDraft({ uiFontFamily: e.target.value })}
                      className="w-full rounded-sm border border-border bg-panel px-2.5 py-1.5 text-text-primary"
                    />
                  </label>

                  <label className="space-y-1">
                    <span className="text-text-secondary">界面字号 ({draft.uiFontSize}px)</span>
                    <div className="flex items-center gap-2 pt-1">
                      <input
                        type="range"
                        min={11}
                        max={20}
                        value={draft.uiFontSize}
                        onChange={(e) => patchDraft({ uiFontSize: Number(e.target.value) })}
                        className="w-full accent-accent"
                      />
                    </div>
                  </label>
                </div>
              </div>

              {/* Animation Controls */}
              <div className="space-y-3 rounded-md border border-border bg-app p-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 font-medium text-text-primary">
                    <Sparkles className="h-3.5 w-3.5 text-accent" />
                    <span>界面动画效果</span>
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-text-primary">
                    <input
                      type="checkbox"
                      checked={draft.animationsEnabled}
                      onChange={(e) => patchDraft({ animationsEnabled: e.target.checked })}
                      className="h-4 w-4 accent-accent"
                    />
                    <span>{draft.animationsEnabled ? "已开启" : "已关闭"}</span>
                  </label>
                </div>

                {draft.animationsEnabled && (
                  <div className="space-y-2 border-t border-border pt-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-text-secondary">
                        动画速度 ({draft.animationSpeed.toFixed(1)}x ·{" "}
                        {Math.round(260 / Math.max(0.4, draft.animationSpeed))}ms)
                      </span>
                      <div className="flex items-center gap-1">
                        {(
                          [
                            ["慢速", 0.6],
                            ["标准", 1.0],
                            ["快速", 1.6],
                            ["极速", 2.2],
                          ] as const
                        ).map(([label, spd]) => (
                          <button
                            key={label}
                            type="button"
                            onClick={() => patchDraft({ animationSpeed: spd })}
                            className={`rounded-sm border px-1.5 py-0.5 text-[11px] ${
                              Math.abs(draft.animationSpeed - spd) < 0.05
                                ? "border-accent bg-accent/15 text-accent"
                                : "border-border bg-panel text-text-muted hover:text-text-primary"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <input
                      type="range"
                      min={0.4}
                      max={2.5}
                      step={0.1}
                      value={draft.animationSpeed}
                      onChange={(e) => patchDraft({ animationSpeed: Number(e.target.value) })}
                      className="w-full accent-accent"
                    />
                  </div>
                )}
              </div>

              {/* Terminal Font, Size, Line Height, Cursor */}
              <div className="grid grid-cols-2 gap-3">
                <label className="col-span-2 space-y-1">
                  <span className="text-text-secondary">终端字体栈</span>
                  <input
                    type="text"
                    value={draft.fontFamily}
                    onChange={(e) => patchDraft({ fontFamily: e.target.value })}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-text-secondary">终端字号 ({draft.fontSize}px)</span>
                  <input
                    type="range"
                    min={11}
                    max={24}
                    value={draft.fontSize}
                    onChange={(e) => patchDraft({ fontSize: Number(e.target.value) })}
                    className="w-full accent-accent"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-text-secondary">行高 ({draft.lineHeight.toFixed(2)})</span>
                  <input
                    type="range"
                    min={1.0}
                    max={2.0}
                    step={0.05}
                    value={draft.lineHeight}
                    onChange={(e) => patchDraft({ lineHeight: Number(e.target.value) })}
                    className="w-full accent-accent"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-text-secondary">
                    透明度 ({Math.round(draft.opacity * 100)}%)
                  </span>
                  <input
                    type="range"
                    min={0.6}
                    max={1.0}
                    step={0.02}
                    value={draft.opacity}
                    onChange={(e) => patchDraft({ opacity: Number(e.target.value) })}
                    className="w-full accent-accent"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-text-secondary">模糊强度 ({draft.blur}px)</span>
                  <input
                    type="range"
                    min={0}
                    max={20}
                    value={draft.blur}
                    onChange={(e) => patchDraft({ blur: Number(e.target.value) })}
                    className="w-full accent-accent"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-text-secondary">光标样式</span>
                  <select
                    value={draft.cursorStyle}
                    onChange={(e) => patchDraft({ cursorStyle: e.target.value as CursorStyle })}
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                  >
                    <option value="block">块状 (Block)</option>
                    <option value="bar">竖线 (Bar)</option>
                    <option value="underline">下划线 (Underline)</option>
                  </select>
                </label>

                <label className="flex items-center gap-2 pt-5">
                  <input
                    type="checkbox"
                    checked={draft.cursorBlink}
                    onChange={(e) => patchDraft({ cursorBlink: e.target.checked })}
                    className="accent-accent"
                  />
                  <span className="text-text-primary">光标闪烁</span>
                </label>
              </div>
            </div>
          )}

          {tab === "terminal" && (
            <div className="space-y-3">
              <label className="block space-y-1">
                <span className="text-text-secondary">回滚缓冲区行数 (Scrollback)</span>
                <input
                  type="number"
                  min={500}
                  max={100000}
                  step={500}
                  value={draft.scrollback}
                  onChange={(e) =>
                    patchDraft({ scrollback: Math.max(500, Number(e.target.value) || 10000) })
                  }
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                />
              </label>

              <div className="space-y-2 rounded-md border border-border bg-app p-3">
                <label className="flex items-center justify-between">
                  <div>
                    <div className="font-medium text-text-primary">选中即复制</div>
                    <div className="text-[11px] text-text-muted">
                      在终端内划选文本时自动写入系统剪贴板
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={draft.copyOnSelect}
                    onChange={(e) => patchDraft({ copyOnSelect: e.target.checked })}
                    className="h-4 w-4 accent-accent"
                  />
                </label>

                <label className="flex items-center justify-between border-t border-border pt-2">
                  <div>
                    <div className="font-medium text-text-primary">启用 WebGL 渲染加速</div>
                    <div className="text-[11px] text-text-muted">
                      使用 @xterm/addon-webgl 提升高吞吐输出帧率（可选启用）
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={draft.webglEnabled}
                    onChange={(e) => patchDraft({ webglEnabled: e.target.checked })}
                    className="h-4 w-4 accent-accent"
                  />
                </label>

                <label className="flex items-center justify-between border-t border-border pt-2">
                  <div className="pr-3">
                    <div className="font-medium text-text-primary">统一所有主机的终端风格</div>
                    <div className="text-[11px] text-text-muted">
                      自动统一各发行版（Ubuntu/Kali/CentOS 等）提示符与 ls/grep/zsh 语法高亮为当前暗/亮主题自适应 ANSI 配色，取消发行版提示符识别（改用标准 OSC 7 同步路径），新连接或重连后生效
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={draft.unifiedTerminalStyle}
                    onChange={(e) => patchDraft({ unifiedTerminalStyle: e.target.checked })}
                    className="h-4 w-4 shrink-0 accent-accent"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="text-text-secondary">默认自动重连次数</span>
                  <input
                    type="number"
                    min={0}
                    max={20}
                    value={draft.defaultReconnectAttempts}
                    onChange={(e) =>
                      patchDraft({
                        defaultReconnectAttempts: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-text-secondary">默认重连间隔 (ms)</span>
                  <input
                    type="number"
                    min={500}
                    step={500}
                    value={draft.defaultReconnectIntervalMs}
                    onChange={(e) =>
                      patchDraft({
                        defaultReconnectIntervalMs: Math.max(500, Number(e.target.value) || 2000),
                      })
                    }
                    className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                  />
                </label>
              </div>
            </div>
          )}

          {tab === "knownHosts" && (
            <div className="space-y-2">
              {knownHosts.map((host) => (
                <div
                  key={host.hostPort}
                  className="flex items-center justify-between gap-2 rounded-md border border-border bg-app p-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 font-mono font-medium text-text-primary">
                      <span>{host.hostPort}</span>
                      <span className="rounded-sm bg-panel px-1.5 py-0.5 text-[10px] text-accent">
                        {host.keyType}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[11px] text-text-muted">
                      {host.fingerprint}
                    </div>
                  </div>
                  <button
                    type="button"
                    title="移除信任记录"
                    onClick={async () => {
                      await api.deleteKnownHost(host.hostPort);
                      setKnownHosts((prev) => prev.filter((x) => x.hostPort !== host.hostPort));
                    }}
                    className="rounded-sm p-1.5 text-text-muted hover:bg-hover hover:text-error"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              {knownHosts.length === 0 && (
                <div className="py-8 text-center text-text-muted">暂无已信任的主机密钥记录</div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs">
          <span className="text-[11px] text-text-muted">
            修改完成后点击「应用」才会生效
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-border bg-app px-3 py-1.5 font-medium text-text-secondary hover:bg-hover hover:text-text-primary"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!isDirty || applying}
              onClick={() => void handleApply()}
              className="inline-flex items-center gap-1 rounded-md border border-accent bg-accent/15 px-3.5 py-1.5 font-medium text-accent hover:bg-accent hover:text-white disabled:opacity-40"
            >
              <Check className="h-3.5 w-3.5" />
              <span>{applying ? "应用中..." : "应用"}</span>
            </button>
            <button
              type="button"
              disabled={applying}
              onClick={() => void handleConfirm()}
              className="rounded-md bg-accent px-4 py-1.5 font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              确定
            </button>
          </div>
        </div>
      </div>
  );
};
