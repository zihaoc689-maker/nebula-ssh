import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowUpCircle,
  Check,
  Database,
  Download,
  Globe,
  KeyRound,
  Lock,
  Palette,
  RefreshCw,
  Shield,
  Sliders,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { LANGUAGE_OPTIONS, translate } from "../../lib/i18n";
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
          pushToast("success", translate("settings.applied", undefined, draft.language));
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
  const { t, lang } = useI18n();
  const appVersion = useAppStore((s) => s.appVersion);
  const updateInfo = useAppStore((s) => s.updateInfo);
  const checkingUpdate = useAppStore((s) => s.checkingUpdate);
  const checkForUpdates = useAppStore((s) => s.checkForUpdates);
  const setUpdateModalOpen = useAppStore((s) => s.setUpdateModalOpen);
  const setKeyManagerModalOpen = useAppStore((s) => s.setKeyManagerModalOpen);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);
  const bootstrap = useAppStore((s) => s.bootstrap);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<"appearance" | "terminal" | "knownHosts" | "updates">(
    "appearance"
  );
  const [backupPassword, setBackupPassword] = useState("");
  const [backupBusy, setBackupBusy] = useState(false);
  const [uiThemeFilter, setUiThemeFilter] = useState<"all" | "dark" | "light">("all");
  const [schemeFilter, setSchemeFilter] = useState<"all" | "dark" | "light">("all");
  const [linkTerminalToUi, setLinkTerminalToUi] = useState(true);
  const [draft, setDraft] = useState<AppSettings>(() => ({ ...initialSettings }));
  const [appliedSnapshot, setAppliedSnapshot] = useState<AppSettings>(() => ({
    ...initialSettings,
  }));
  const [knownHosts, setKnownHosts] = useState<KnownHostEntry[]>([]);
  const [applying, setApplying] = useState(false);

  // Master Lock Password UI state
  const appLockHasPassword = useAppStore((s) => s.appLockHasPassword);
  const refreshAppLockStatus = useAppStore((s) => s.refreshAppLockStatus);
  const setAppLocked = useAppStore((s) => s.setAppLocked);
  const [lockCurPwd, setLockCurPwd] = useState("");
  const [lockNewPwd, setLockNewPwd] = useState("");
  const [lockConfirmPwd, setLockConfirmPwd] = useState("");
  const [lockBusy, setLockBusy] = useState(false);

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

  const linkLabel =
    lang === "en" ? "Sync terminal scheme" : lang === "zh-TW" ? "連動終端機主題" : "联动终端主题";
  const shortDark = lang === "en" ? "D" : "暗";
  const shortLight = lang === "en" ? "L" : "亮";
  const applyingLabel =
    lang === "en" ? "Applying..." : lang === "zh-TW" ? "套用中..." : "应用中...";
  const applyHint =
    lang === "en"
      ? "Changes take effect after clicking Apply"
      : lang === "zh-TW"
        ? "修改完成後點擊「套用」才會生效"
        : "修改完成后点击「应用」才会生效";

  return (
    <div className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-text-primary">{t("settings.title")}</h3>
          {isDirty && (
            <span className="rounded-sm bg-warning/20 px-1.5 py-0.5 text-[10px] font-medium text-warning">
              {t("settings.unsaved")}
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
            ["appearance", t("settings.tabAppearance"), <Palette key="p" className="h-3.5 w-3.5" />],
            ["terminal", t("settings.tabTerminal"), <Sliders key="s" className="h-3.5 w-3.5" />],
            [
              "knownHosts",
              t("connInfo.knownHosts", { count: knownHosts.length }).replace(/\s*\(\d+\)$/, ""),
              <Shield key="k" className="h-3.5 w-3.5" />,
            ],
            ["updates", t("settings.tabUpdates"), <ArrowUpCircle key="u" className="h-3.5 w-3.5" />],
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
            {id === "updates" && updateInfo?.hasUpdate && (
              <span className="h-1.5 w-1.5 rounded-full bg-accent" />
            )}
          </button>
        ))}
      </div>

      <div
        style={{ scrollbarGutter: "stable" }}
        className="min-h-0 flex-1 overflow-y-auto p-4 text-xs"
      >
        {tab === "appearance" && (
          <div className="space-y-4">
            {/* Language Switcher */}
            <div className="space-y-2 rounded-md border border-border bg-app p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-text-primary">
                  <Globe className="h-3.5 w-3.5 text-accent" />
                  <span>{t("settings.language")}</span>
                </div>
                <div className="flex items-center gap-1">
                  {LANGUAGE_OPTIONS.map((opt) => {
                    const selected = draft.language === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => patchDraft({ language: opt.id })}
                        className={`rounded-sm border px-2.5 py-1 text-xs font-medium active:!transform-none ${
                          selected
                            ? "border-accent bg-accent/15 text-accent"
                            : "border-border bg-panel text-text-secondary hover:border-text-muted hover:text-text-primary"
                        }`}
                      >
                        {opt.nativeLabel}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="text-[11px] text-text-muted">{t("settings.languageHint")}</div>
            </div>

            {/* UI Themes */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-text-primary">{t("settings.uiTheme")}</span>
                <div className="flex items-center gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-text-secondary">
                    <input
                      type="checkbox"
                      checked={linkTerminalToUi}
                      onChange={(e) => setLinkTerminalToUi(e.target.checked)}
                      className="accent-accent"
                    />
                    <span>{linkLabel}</span>
                  </label>
                  <div className="flex items-center gap-0.5 rounded-sm border border-border bg-app p-0.5 text-[11px]">
                    {(
                      [
                        ["all", t("common.all")],
                        ["dark", t("common.dark")],
                        ["light", t("common.light")],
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
                  (th) => uiThemeFilter === "all" || th.mode === uiThemeFilter
                ).map((th) => {
                  const selected = draft.theme === th.id;
                  return (
                    <button
                      key={th.id}
                      type="button"
                      onClick={() =>
                        patchDraft(
                          linkTerminalToUi
                            ? { theme: th.id, terminalScheme: th.id }
                            : { theme: th.id }
                        )
                      }
                      className={`overflow-hidden rounded-md border p-2 text-left active:!transform-none ${
                        selected
                          ? "border-accent ring-1 ring-accent"
                          : "border-border hover:border-text-muted"
                      }`}
                      style={{ backgroundColor: th.previewBg }}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className="truncate text-[11px] font-semibold"
                          style={{ color: th.previewText }}
                        >
                          {th.name}
                        </span>
                        <span
                          className="shrink-0 rounded-sm px-1 text-[9px] opacity-80"
                          style={{
                            color: th.previewText,
                            border: `1px solid ${th.previewText}33`,
                          }}
                        >
                          {th.mode === "light" ? shortLight : shortDark}
                        </span>
                      </div>
                      <div className="mt-1.5 flex items-center gap-1">
                        <span
                          className="h-2.5 flex-1 rounded-sm border border-black/10"
                          style={{ backgroundColor: th.previewSidebar }}
                        />
                        <span
                          className="h-2.5 w-6 rounded-sm"
                          style={{ backgroundColor: th.previewAccent }}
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
                <span className="font-medium text-text-primary">
                  {t("settings.terminalScheme")}
                </span>
                <div className="flex items-center gap-1 rounded-sm border border-border bg-app p-0.5 text-[11px]">
                  {(
                    [
                      ["all", t("common.all")],
                      ["dark", t("common.dark")],
                      ["light", t("common.light")],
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
                          {scheme.mode === "light" ? shortLight : shortDark}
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
                <span className="font-medium text-text-primary">
                  {t("settings.uiFontFamily")}
                </span>
                <div className="flex items-center gap-1">
                  {(
                    [
                      [
                        lang === "en" ? "System" : lang === "zh-TW" ? "系統預設" : "系统默认",
                        '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
                      ],
                      ["YaHei", '"Microsoft YaHei", "Segoe UI", sans-serif'],
                      ["Segoe UI", '"Segoe UI", "Microsoft YaHei", sans-serif'],
                      [
                        lang === "en" ? "Mono" : "等宽",
                        "'JetBrains Mono', 'Cascadia Code', Consolas, monospace",
                      ],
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
                  <span className="text-text-secondary">{t("settings.uiFontFamily")}</span>
                  <input
                    type="text"
                    value={draft.uiFontFamily}
                    onChange={(e) => patchDraft({ uiFontFamily: e.target.value })}
                    className="w-full rounded-sm border border-border bg-panel px-2.5 py-1.5 text-text-primary"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-text-secondary">
                    {t("settings.uiFontSize")} ({draft.uiFontSize}px)
                  </span>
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

            {/* Database Workspace Font & Global Zoom */}
            <div className="space-y-3 rounded-md border border-border bg-app p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-text-primary">
                  <Database className="h-3.5 w-3.5 text-accent" />
                  <span>{t("settings.dbFontFamily")}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      [
                        lang === "en" ? "Default Mono" : lang === "zh-TW" ? "預設等寬" : "默认等宽",
                        `'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, "Microsoft YaHei", monospace`,
                      ],
                      ["YaHei", '"Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif'],
                      ["Consolas", 'Consolas, "Microsoft YaHei", monospace'],
                      [
                        lang === "en" ? "System UI" : lang === "zh-TW" ? "系統預設" : "系统默认",
                        '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
                      ],
                    ] as const
                  ).map(([label, stack]) => (
                    <button
                      key={label}
                      type="button"
                      onClick={() => patchDraft({ dbFontFamily: stack })}
                      className={`rounded-sm border px-1.5 py-0.5 text-[11px] ${
                        draft.dbFontFamily === stack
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
                type="text"
                value={draft.dbFontFamily}
                onChange={(e) => patchDraft({ dbFontFamily: e.target.value })}
                placeholder={`'JetBrains Mono', Consolas, "Microsoft YaHei", monospace`}
                className="w-full rounded-sm border border-border bg-panel px-2.5 py-1.5 font-mono text-xs text-text-primary"
              />

              <div className="border-t border-border/60 pt-2.5">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="font-medium text-text-primary">
                    {t("settings.dbZoomTitle")} ({Math.round((draft.dbZoom ?? 1) * 100)}%)
                  </span>
                  <div className="flex items-center gap-1">
                    {([0.85, 1.0, 1.15, 1.3] as const).map((z) => (
                      <button
                        key={z}
                        type="button"
                        onClick={() => patchDraft({ dbZoom: z })}
                        className={`rounded-sm border px-1.5 py-0.5 text-[11px] ${
                          Math.abs((draft.dbZoom ?? 1) - z) < 0.03
                            ? "border-accent bg-accent/15 text-accent"
                            : "border-border bg-panel text-text-muted hover:text-text-primary"
                        }`}
                      >
                        {Math.round(z * 100)}%
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  type="range"
                  min={0.7}
                  max={1.8}
                  step={0.05}
                  value={draft.dbZoom ?? 1.0}
                  onChange={(e) => patchDraft({ dbZoom: Number(e.target.value) })}
                  className="w-full accent-accent"
                />
                <div className="mt-1 text-[11px] text-text-muted">{t("settings.dbZoomHint")}</div>
              </div>
            </div>

            {/* Animation Controls */}
            <div className="space-y-3 rounded-md border border-border bg-app p-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 font-medium text-text-primary">
                  <Sparkles className="h-3.5 w-3.5 text-accent" />
                  <span>{t("settings.animationsTitle")}</span>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-text-primary">
                  <input
                    type="checkbox"
                    checked={draft.animationsEnabled}
                    onChange={(e) => patchDraft({ animationsEnabled: e.target.checked })}
                    className="h-4 w-4 accent-accent"
                  />
                  <span>
                    {draft.animationsEnabled ? t("common.enabled") : t("common.disabled")}
                  </span>
                </label>
              </div>

              {draft.animationsEnabled && (
                <div className="space-y-2 border-t border-border pt-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-text-secondary">
                      {t("settings.animationsSpeed", { speed: draft.animationSpeed.toFixed(1) })} ·{" "}
                      {Math.round(260 / Math.max(0.4, draft.animationSpeed))}ms
                    </span>
                    <div className="flex items-center gap-1">
                      {(
                        [
                          [t("settings.animSlow"), 0.5],
                          [t("settings.animStandard"), 1.0],
                          [t("settings.animFast"), 2.0],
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
                <span className="text-text-secondary">{t("settings.termFontFamily")}</span>
                <input
                  type="text"
                  value={draft.fontFamily}
                  onChange={(e) => patchDraft({ fontFamily: e.target.value })}
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 font-mono text-text-primary"
                />
              </label>

              <label className="space-y-1">
                <span className="text-text-secondary">
                  {t("settings.termFontSize")} ({draft.fontSize}px)
                </span>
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
                <span className="text-text-secondary">
                  {t("settings.lineHeight")} ({draft.lineHeight.toFixed(2)})
                </span>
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
                  {t("settings.opacity", { percent: Math.round(draft.opacity * 100) })}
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
                <span className="text-text-secondary">
                  {t("settings.blur", { px: draft.blur })}
                </span>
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
                <span className="text-text-secondary">{t("settings.cursorStyle")}</span>
                <select
                  value={draft.cursorStyle}
                  onChange={(e) => patchDraft({ cursorStyle: e.target.value as CursorStyle })}
                  className="w-full rounded-sm border border-border bg-app px-2.5 py-1.5 text-text-primary"
                >
                  <option value="block">{t("settings.cursorBlock")}</option>
                  <option value="bar">{t("settings.cursorBar")}</option>
                  <option value="underline">{t("settings.cursorUnderline")}</option>
                </select>
              </label>

              <label className="flex items-center gap-2 pt-5">
                <input
                  type="checkbox"
                  checked={draft.cursorBlink}
                  onChange={(e) => patchDraft({ cursorBlink: e.target.checked })}
                  className="accent-accent"
                />
                <span className="text-text-primary">{t("settings.cursorBlink")}</span>
              </label>
            </div>
          </div>
        )}

        {tab === "terminal" && (
          <div className="space-y-3">
            <label className="block space-y-1">
              <span className="text-text-secondary">{t("settings.scrollback")}</span>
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
                <div className="pr-3">
                  <div className="font-medium text-text-primary">{t("settings.copyOnSelect")}</div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.copyOnSelect}
                  onChange={(e) => patchDraft({ copyOnSelect: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-accent"
                />
              </label>

              <label className="flex items-center justify-between border-t border-border pt-2">
                <div className="pr-3">
                  <div className="font-medium text-text-primary">{t("settings.webgl")}</div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.webglEnabled}
                  onChange={(e) => patchDraft({ webglEnabled: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-accent"
                />
              </label>

              <label className="flex items-center justify-between border-t border-border pt-2">
                <div className="pr-3">
                  <div className="font-medium text-text-primary">{t("settings.unifiedStyle")}</div>
                  <div className="text-[11px] text-text-muted">
                    {t("settings.unifiedStyleDesc")}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.unifiedTerminalStyle}
                  onChange={(e) => patchDraft({ unifiedTerminalStyle: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-accent"
                />
              </label>

              <label className="flex items-center justify-between border-t border-border pt-2">
                <div className="pr-3">
                  <div className="font-medium text-text-primary">{t("settings.rightClickAction")}</div>
                  <div className="text-[11px] text-text-muted">
                    {t("settings.rightClickActionDesc")}
                  </div>
                </div>
                <select
                  value={draft.rightClickAction}
                  onChange={(e) =>
                    patchDraft({ rightClickAction: e.target.value as "paste" | "menu" })
                  }
                  className="rounded-sm border border-border bg-panel px-2 py-1 text-xs text-text-primary"
                >
                  <option value="paste">{t("settings.rightClickPaste")}</option>
                  <option value="menu">{t("settings.rightClickMenu")}</option>
                </select>
              </label>

              <label className="flex items-center justify-between border-t border-border pt-2">
                <div className="pr-3">
                  <div className="font-medium text-text-primary">{t("settings.logHighlight")}</div>
                  <div className="text-[11px] text-text-muted">
                    {t("settings.logHighlightDesc")}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.logHighlightEnabled}
                  onChange={(e) => patchDraft({ logHighlightEnabled: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-accent"
                />
              </label>

              <label className="flex items-center justify-between border-t border-border pt-2">
                <div className="pr-3">
                  <div className="font-medium text-text-primary">{t("settings.minimizeToTray")}</div>
                  <div className="text-[11px] text-text-muted">
                    {t("settings.minimizeToTrayDesc")}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.minimizeToTray}
                  onChange={(e) => patchDraft({ minimizeToTray: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-accent"
                />
              </label>

              <label className="flex items-center justify-between border-t border-border pt-2">
                <div className="pr-3">
                  <div className="font-medium text-text-primary">
                    {t("settings.restoreWorkspace")}
                  </div>
                  <div className="text-[11px] text-text-muted">
                    {t("settings.restoreWorkspaceDesc")}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.restoreWorkspaceOnStartup}
                  onChange={(e) => patchDraft({ restoreWorkspaceOnStartup: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-accent"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-text-secondary">
                  {t("settings.defaultReconnectAttempts")}
                </span>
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
                <span className="text-text-secondary">
                  {t("settings.defaultReconnectInterval")}
                </span>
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
                  title={t("connInfo.removeKnownHost")}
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
              <div className="py-8 text-center text-text-muted">{t("connInfo.noKnownHosts")}</div>
            )}
          </div>
        )}

        {tab === "updates" && (
          <div className="space-y-3">
            <div className="flex items-center justify-between rounded-md border border-border bg-app p-3">
              <div>
                <div className="text-[11px] text-text-muted">{t("settings.currentVersion")}</div>
                <div className="mt-0.5 flex items-center gap-2">
                  <span className="font-mono text-sm font-semibold text-text-primary">
                    Nebula SSH v{appVersion}
                  </span>
                  {updateInfo?.hasUpdate && (
                    <span className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent">
                      v{updateInfo.latestVersion}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={checkingUpdate}
                  onClick={() => void checkForUpdates(false)}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-panel px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-hover disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? "animate-spin" : ""}`} />
                  <span>{t("settings.checkUpdateNow")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    setUpdateModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
                >
                  <ArrowUpCircle className="h-3.5 w-3.5" />
                  <span>{t("settings.openUpdateCenter")}</span>
                </button>
              </div>
            </div>

            <div className="rounded-md border border-border bg-app p-3">
              <label className="flex cursor-pointer items-center justify-between gap-3">
                <div>
                  <div className="font-medium text-text-primary">
                    {t("settings.autoCheckUpdates")}
                  </div>
                  <div className="text-[11px] text-text-muted">
                    {t("settings.autoCheckUpdatesDesc")}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.autoCheckUpdates}
                  onChange={(e) => patchDraft({ autoCheckUpdates: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-accent"
                />
              </label>
            </div>

            <div className="rounded-md border border-border bg-app p-3 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-text-primary">
                  <Shield className="h-3.5 w-3.5 text-accent" />
                  <span>{t("lock.settingsTitle")}</span>
                  <span
                    className={`rounded-sm px-1.5 py-0.5 text-[10px] font-medium ${
                      appLockHasPassword
                        ? "bg-success/15 text-success"
                        : "bg-panel text-text-muted"
                    }`}
                  >
                    {appLockHasPassword ? t("lock.statusSet") : t("lock.statusUnset")}
                  </span>
                </div>
                {appLockHasPassword && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      setAppLocked(true);
                    }}
                    className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2 py-1 text-[11px] text-warning hover:bg-hover"
                  >
                    <Lock className="h-3 w-3" />
                    <span>{t("lock.lockNow")}</span>
                  </button>
                )}
              </div>
              <div className="text-[11px] text-text-muted">{t("lock.settingsDesc")}</div>

              {/* Password setup / update / clear */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {appLockHasPassword && (
                  <input
                    type="password"
                    value={lockCurPwd}
                    onChange={(e) => setLockCurPwd(e.target.value)}
                    placeholder={t("lock.currentPwdPlaceholder")}
                    className="rounded-sm border border-border bg-panel px-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted"
                  />
                )}
                <input
                  type="password"
                  value={lockNewPwd}
                  onChange={(e) => setLockNewPwd(e.target.value)}
                  placeholder={t("lock.newPwdPlaceholder")}
                  className="rounded-sm border border-border bg-panel px-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted"
                />
                <input
                  type="password"
                  value={lockConfirmPwd}
                  onChange={(e) => setLockConfirmPwd(e.target.value)}
                  placeholder={t("lock.confirmPwdPlaceholder")}
                  className="rounded-sm border border-border bg-panel px-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={lockBusy || lockNewPwd.length < 4 || lockNewPwd !== lockConfirmPwd}
                  onClick={async () => {
                    setLockBusy(true);
                    try {
                      await api.setAppLockPassword(
                        appLockHasPassword ? lockCurPwd : null,
                        lockNewPwd
                      );
                      await refreshAppLockStatus();
                      patchDraft({ appLockEnabled: true });
                      setLockCurPwd("");
                      setLockNewPwd("");
                      setLockConfirmPwd("");
                      pushToast("success", t("lock.passwordSaved"));
                    } catch (err) {
                      pushToast("error", String(err));
                    } finally {
                      setLockBusy(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                >
                  <Lock className="h-3 w-3" />
                  <span>
                    {appLockHasPassword ? t("lock.changePwdBtn") : t("lock.setPwdBtn")}
                  </span>
                </button>
                {appLockHasPassword && (
                  <button
                    type="button"
                    disabled={lockBusy || !lockCurPwd}
                    onClick={async () => {
                      setLockBusy(true);
                      try {
                        await api.clearAppLockPassword(lockCurPwd);
                        await refreshAppLockStatus();
                        patchDraft({ appLockEnabled: false, autoLockMinutes: 0 });
                        setLockCurPwd("");
                        pushToast("success", t("lock.passwordCleared"));
                      } catch (err) {
                        pushToast("error", String(err));
                      } finally {
                        setLockBusy(false);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-sm border border-error/40 bg-panel px-2.5 py-1 text-[11px] text-error hover:bg-error/10 disabled:opacity-40"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>{t("lock.clearPwdBtn")}</span>
                  </button>
                )}
              </div>

              {appLockHasPassword && (
                <div className="grid grid-cols-1 gap-2 border-t border-border/60 pt-2.5 sm:grid-cols-2">
                  <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-text-secondary">
                    <span>{t("lock.lockOnStartup")}</span>
                    <input
                      type="checkbox"
                      checked={draft.appLockEnabled}
                      onChange={(e) => patchDraft({ appLockEnabled: e.target.checked })}
                      className="h-4 w-4 accent-accent"
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 text-xs text-text-secondary">
                    <span>{t("lock.autoLockIdle")}</span>
                    <select
                      value={draft.autoLockMinutes ?? 0}
                      onChange={(e) => patchDraft({ autoLockMinutes: Number(e.target.value) || 0 })}
                      className="rounded-sm border border-border bg-panel px-2 py-1 text-xs text-text-primary"
                    >
                      <option value={0}>{t("lock.idleNever")}</option>
                      <option value={5}>5 {t("lock.minutes")}</option>
                      <option value={15}>15 {t("lock.minutes")}</option>
                      <option value={30}>30 {t("lock.minutes")}</option>
                      <option value={60}>60 {t("lock.minutes")}</option>
                    </select>
                  </label>
                </div>
              )}
            </div>

            <div className="rounded-md border border-border bg-app p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 font-medium text-text-primary">
                  <Lock className="h-3.5 w-3.5 text-accent" />
                  <span>{t("settings.encryptedBackupTitle")}</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    setKeyManagerModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-sm border border-border bg-panel px-2 py-1 text-[11px] text-accent hover:bg-hover"
                >
                  <KeyRound className="h-3 w-3" />
                  <span>{t("keys.title")}</span>
                </button>
              </div>
              <div className="text-[11px] text-text-muted">{t("settings.encryptedBackupDesc")}</div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  value={backupPassword}
                  onChange={(e) => setBackupPassword(e.target.value)}
                  placeholder={t("settings.backupPasswordPlaceholder")}
                  className="min-w-[180px] flex-1 rounded-sm border border-border bg-panel px-2.5 py-1.5 text-xs text-text-primary placeholder:text-text-muted"
                />
                <button
                  type="button"
                  disabled={backupBusy || backupPassword.length < 4}
                  onClick={async () => {
                    setBackupBusy(true);
                    try {
                      const defName = `nebula-ssh-backup-${new Date().toISOString().slice(0, 10)}.nebula.json`;
                      const savePath = await api.pickSavePath(
                        t("settings.exportEncryptedBackup"),
                        defName
                      );
                      if (!savePath) return;
                      const saved = await api.exportEncryptedBackupToFile(savePath, backupPassword);
                      pushToast("success", t("settings.backupExportSuccess"), {
                        detail: saved,
                        actionLabel: t("sidebar.openFileLocation"),
                        durationMs: 8000,
                        onClick: () => void api.revealInFolder(saved),
                      });
                    } catch (err) {
                      pushToast("error", String(err));
                    } finally {
                      setBackupBusy(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-sm bg-accent px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                >
                  <Download className="h-3 w-3" />
                  <span>{t("settings.exportEncryptedBackup")}</span>
                </button>
                <label className="inline-flex cursor-pointer items-center gap-1 rounded-sm border border-border bg-panel px-2.5 py-1.5 text-[11px] font-medium text-text-primary hover:bg-hover">
                  <Upload className="h-3 w-3" />
                  <span>{t("settings.importEncryptedBackup")}</span>
                  <input
                    type="file"
                    accept=".json"
                    disabled={backupBusy}
                    className="hidden"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (!f) return;
                      if (backupPassword.length < 4) {
                        pushToast("warning", t("settings.backupPasswordRequired"));
                        return;
                      }
                      setBackupBusy(true);
                      try {
                        const raw = await f.text();
                        const preview = await api.previewEncryptedBackup(raw, backupPassword);
                        setBackupBusy(false);
                        openConfirmDialog({
                          title: "确认从加密备份恢复配置？",
                          message: `此操作将覆盖当前全部 SSH 会话、分组、数据库连接、快捷命令与应用设置（备份内含：${preview.sessions} 个会话、${preview.groups} 个会话分组、${preview.dbConnections} 个数据库连接、${preview.dbGroups} 个数据库分组、${preview.snippets} 条快捷命令）。恢复前系统会自动创建一份可回退的快照。`,
                          confirmLabel: "确认覆盖恢复",
                          tone: "warning",
                          onConfirm: async () => {
                            setBackupBusy(true);
                            try {
                              const summary = await api.importEncryptedBackup(raw, backupPassword);
                              await bootstrap();
                              pushToast(
                                "success",
                                t("settings.backupImportSuccess", {
                                  sessions: summary.sessions,
                                  dbs: summary.dbConnections,
                                  snippets: summary.snippets,
                                }),
                                summary.snapshotPath
                                  ? {
                                      detail: `恢复前自动快照：${summary.snapshotPath}`,
                                      actionLabel: t("sidebar.openFileLocation"),
                                      durationMs: 9000,
                                      onClick: () => void api.revealInFolder(summary.snapshotPath!),
                                    }
                                  : undefined
                              );
                              onClose();
                            } catch (err) {
                              pushToast("error", String(err));
                            } finally {
                              setBackupBusy(false);
                            }
                          },
                        });
                      } catch (err) {
                        pushToast("error", String(err));
                        setBackupBusy(false);
                      }
                    }}
                  />
                </label>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs">
        <span className="text-[11px] text-text-muted">{applyHint}</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border bg-app px-3 py-1.5 font-medium text-text-secondary hover:bg-hover hover:text-text-primary"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={!isDirty || applying}
            onClick={() => void handleApply()}
            className="inline-flex items-center gap-1 rounded-md border border-accent bg-accent/15 px-3.5 py-1.5 font-medium text-accent hover:bg-accent hover:text-white disabled:opacity-40"
          >
            <Check className="h-3.5 w-3.5" />
            <span>{applying ? applyingLabel : t("common.apply")}</span>
          </button>
          <button
            type="button"
            disabled={applying}
            onClick={() => void handleConfirm()}
            className="rounded-md bg-accent px-4 py-1.5 font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            {t("common.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
};
