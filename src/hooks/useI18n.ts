import { useCallback } from "react";
import { tFor, type I18nKey } from "../lib/i18n";
import { useAppStore } from "../store/useAppStore";

export function useI18n() {
  const lang = useAppStore((s) => s.settings.language);
  const t = useCallback(
    (key: I18nKey, params?: Record<string, string | number>) => tFor(lang, key, params),
    [lang]
  );
  return { t, lang };
}
