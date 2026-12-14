import React, { useState } from "react";
import { Eye, EyeOff, Loader2, Lock, Unlock } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import { NebulaLogo } from "../common/NebulaLogo";

export const AppLockOverlay: React.FC = () => {
  const { t } = useI18n();
  const appLocked = useAppStore((s) => s.appLocked);
  const setAppLocked = useAppStore((s) => s.setAppLocked);
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!appLocked) return null;

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || verifying) return;
    setVerifying(true);
    setError(null);
    try {
      const ok = await api.verifyAppLockPassword(password);
      if (ok) {
        setPassword("");
        setError(null);
        setAppLocked(false);
      } else {
        setError(t("lock.wrongPassword"));
        setPassword("");
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-app/92 p-4 backdrop-blur-md"
      onContextMenu={(e) => e.preventDefault()}
    >
      <form
        onSubmit={(e) => void handleUnlock(e)}
        className="w-full max-w-sm space-y-4 rounded-xl border border-border bg-panel p-6 text-center shadow-2xl"
      >
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-border bg-app shadow-sm">
          <NebulaLogo className="h-8 w-8" />
        </div>
        <div className="space-y-1">
          <div className="inline-flex items-center gap-1.5 text-sm font-semibold text-text-primary">
            <Lock className="h-4 w-4 text-accent" />
            <span>{t("lock.screenTitle")}</span>
          </div>
          <p className="text-[11.5px] text-text-muted">{t("lock.screenDesc")}</p>
        </div>

        <div className="relative">
          <input
            autoFocus
            type={showPwd ? "text" : "password"}
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (error) setError(null);
            }}
            placeholder={t("lock.passwordPlaceholder")}
            className="w-full rounded-md border border-border bg-app py-2 pl-3 pr-9 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setShowPwd((v) => !v)}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-1 text-text-muted hover:text-text-primary"
          >
            {showPwd ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
        </div>

        {error && (
          <div className="rounded-sm border border-error/40 bg-error/10 px-2.5 py-1.5 text-[11px] text-error">
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={!password || verifying}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-accent py-2 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-45"
        >
          {verifying ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Unlock className="h-3.5 w-3.5" />
          )}
          <span>{t("lock.unlockBtn")}</span>
        </button>
      </form>
    </div>
  );
};
