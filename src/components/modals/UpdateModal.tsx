import React, { useEffect } from "react";
import {
  AlertCircle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  Package,
  Play,
  RefreshCw,
  X,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import { NebulaLogo } from "../common/NebulaLogo";
import { AnimatedModal } from "./AnimatedModal";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

function formatDate(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

export const UpdateModal: React.FC = () => {
  const { t } = useI18n();
  const open = useAppStore((s) => s.updateModalOpen);
  const setOpen = useAppStore((s) => s.setUpdateModalOpen);
  const appVersion = useAppStore((s) => s.appVersion);
  const checking = useAppStore((s) => s.checkingUpdate);
  const updateInfo = useAppStore((s) => s.updateInfo);
  const updateError = useAppStore((s) => s.updateError);
  const progress = useAppStore((s) => s.updateProgress);
  const checkForUpdates = useAppStore((s) => s.checkForUpdates);
  const downloadUpdate = useAppStore((s) => s.downloadUpdate);
  const pushToast = useAppStore((s) => s.pushToast);

  useEffect(() => {
    if (open && !updateInfo && !checking) {
      void checkForUpdates(false);
    }
  }, [open, updateInfo, checking, checkForUpdates]);

  const isDownloading = progress?.status === "downloading";
  const isDownloaded = progress?.status === "completed" && !!progress.filePath;

  const handleOpenRelease = () => {
    const url =
      updateInfo?.releaseUrl || "https://github.com/zihaoc689-maker/nebula-ssh/releases";
    void api.openExternalUrl(url).catch((err) => {
      pushToast("error", String(err));
    });
  };

  const handleRunInstaller = () => {
    if (!progress?.filePath) return;
    void api
      .launchDownloadedInstaller(progress.filePath)
      .then(() => {
        pushToast("success", t("update.toastLaunched"));
      })
      .catch((err) => {
        pushToast("error", String(err));
      });
  };

  const handleOpenFolder = () => {
    if (!progress?.filePath) return;
    void api.revealInFolder(progress.filePath).catch((err) => {
      pushToast("error", String(err));
    });
  };

  return (
    <AnimatedModal open={open} onBackdropClick={() => setOpen(false)}>
      <div className="flex max-h-[84vh] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-border bg-panel shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2.5">
            <NebulaLogo className="h-7 w-7 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-text-primary">{t("update.title")}</h3>
              <p className="text-[11px] text-text-muted">{t("update.subtitle")}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div
          style={{ scrollbarGutter: "stable" }}
          className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs"
        >
          {/* Version summary bar */}
          <div className="grid grid-cols-2 gap-2.5 rounded-md border border-border bg-app p-3">
            <div>
              <div className="text-[11px] text-text-muted">{t("update.currentVersion")}</div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-text-primary">
                v{updateInfo?.currentVersion ?? appVersion}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-text-muted">{t("update.latestVersion")}</div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-accent">
                {checking
                  ? "..."
                  : updateInfo
                    ? `v${updateInfo.latestVersion}`
                    : "—"}
              </div>
            </div>
          </div>

          {/* Checking state */}
          {checking && (
            <div className="flex items-center justify-center gap-2 rounded-md border border-border bg-app py-8 text-text-secondary">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
              <span>{t("update.checking")}</span>
            </div>
          )}

          {/* Error state */}
          {!checking && updateError && (
            <div className="flex items-start gap-2.5 rounded-md border border-error/40 bg-error/10 p-3 text-error">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 space-y-1">
                <div className="font-medium">{t("update.checkFailed")}</div>
                <div className="break-all font-mono text-[11px] opacity-90">{updateError}</div>
              </div>
            </div>
          )}

          {/* Up to date */}
          {!checking && updateInfo && !updateInfo.hasUpdate && (
            <div className="flex items-start gap-2.5 rounded-md border border-success/40 bg-success/10 p-3">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
              <div className="space-y-0.5">
                <div className="font-medium text-text-primary">{t("update.upToDate")}</div>
                <div className="text-[11px] text-text-secondary">
                  {t("update.upToDateDesc", { version: updateInfo.currentVersion })}
                </div>
              </div>
            </div>
          )}

          {/* Update available */}
          {!checking && updateInfo && updateInfo.hasUpdate && (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-2 rounded-md border border-accent/40 bg-accent/10 p-3">
                <div className="flex items-start gap-2.5">
                  <ArrowUpCircle className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                  <div className="space-y-0.5">
                    <div className="font-semibold text-text-primary">
                      {t("update.available", { version: updateInfo.latestVersion })}
                    </div>
                    <div className="text-[11px] text-text-secondary">
                      {updateInfo.releaseName}
                      {updateInfo.publishedAt
                        ? ` · ${t("update.publishedAt", { date: formatDate(updateInfo.publishedAt) })}`
                        : ""}
                    </div>
                  </div>
                </div>
              </div>

              {/* Release Notes */}
              <div className="space-y-1.5">
                <div className="font-medium text-text-secondary">{t("update.releaseNotes")}</div>
                <div className="max-h-44 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-app p-3 font-sans text-[11px] leading-relaxed text-text-primary">
                  {updateInfo.releaseNotes.trim() || t("update.noReleaseNotes")}
                </div>
              </div>

              {/* Asset Info */}
              {updateInfo.assetName && updateInfo.downloadUrl ? (
                <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-app px-3 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <Package className="h-4 w-4 shrink-0 text-accent" />
                    <div className="min-w-0">
                      <div className="text-[10px] text-text-muted">{t("update.packageInfo")}</div>
                      <div className="truncate font-mono text-[11px] font-medium text-text-primary">
                        {updateInfo.assetName}
                      </div>
                    </div>
                  </div>
                  {updateInfo.assetSize ? (
                    <span className="shrink-0 rounded-sm bg-panel px-1.5 py-0.5 font-mono text-[11px] text-text-secondary">
                      {formatBytes(updateInfo.assetSize)}
                    </span>
                  ) : null}
                </div>
              ) : (
                <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[11px] text-warning">
                  {t("update.noAsset")}
                </div>
              )}
            </div>
          )}

          {/* Download Progress */}
          {progress && (
            <div className="space-y-2 rounded-md border border-border bg-app p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-text-primary">
                  {progress.status === "downloading"
                    ? t("update.downloading")
                    : progress.status === "completed"
                      ? t("update.downloadCompleted")
                      : t("update.downloadFailed", { err: progress.error ?? "" })}
                </span>
                <span className="font-mono text-[11px] text-accent">{progress.percent}%</span>
              </div>

              <div className="h-2 w-full overflow-hidden rounded-full bg-panel">
                <div
                  className={`h-full transition-all duration-150 ${
                    progress.status === "error"
                      ? "bg-error"
                      : progress.status === "completed"
                        ? "bg-success"
                        : "bg-accent"
                  }`}
                  style={{ width: `${Math.min(100, Math.max(0, progress.percent))}%` }}
                />
              </div>

              <div className="flex items-center justify-between font-mono text-[11px] text-text-muted">
                <span>
                  {formatBytes(progress.downloadedBytes)}
                  {progress.totalBytes > 0 ? ` / ${formatBytes(progress.totalBytes)}` : ""}
                </span>
                {progress.status === "downloading" && progress.speedBytesPerSec > 0 && (
                  <span>{formatBytes(progress.speedBytesPerSec)}/s</span>
                )}
              </div>

              {isDownloaded && progress.filePath && (
                <div className="space-y-2 border-t border-border pt-2">
                  <div className="break-all font-mono text-[11px] text-text-secondary">
                    {t("update.savedTo", { path: progress.filePath })}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleRunInstaller}
                      className="inline-flex items-center gap-1.5 rounded-md bg-success px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>{t("update.runInstaller")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleOpenFolder}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-hover"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      <span>{t("update.openFolder")}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={checking || isDownloading}
              onClick={() => void checkForUpdates(false)}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-app px-2.5 py-1.5 font-medium text-text-secondary hover:bg-hover hover:text-text-primary disabled:opacity-40"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${checking ? "animate-spin" : ""}`} />
              <span>{t("update.recheck")}</span>
            </button>
            <button
              type="button"
              onClick={handleOpenRelease}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-app px-2.5 py-1.5 font-medium text-text-secondary hover:bg-hover hover:text-text-primary"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span>{t("update.openReleasePage")}</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            {updateInfo?.hasUpdate && updateInfo.downloadUrl && updateInfo.assetName && (
              <>
                <button
                  type="button"
                  disabled={isDownloading}
                  onClick={() => void downloadUpdate(false)}
                  className="inline-flex items-center gap-1 rounded-md border border-accent bg-accent/15 px-3 py-1.5 font-medium text-accent hover:bg-accent hover:text-white disabled:opacity-40"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>{t("update.downloadOnly")}</span>
                </button>
                <button
                  type="button"
                  disabled={isDownloading}
                  onClick={() => void downloadUpdate(true)}
                  className="inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 font-medium text-white hover:bg-accent-hover disabled:opacity-40"
                >
                  {isDownloading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  <span>{t("update.downloadAndInstall")}</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-md border border-border bg-app px-3 py-1.5 font-medium text-text-secondary hover:bg-hover hover:text-text-primary"
            >
              {t("common.close")}
            </button>
          </div>
        </div>
      </div>
    </AnimatedModal>
  );
};
