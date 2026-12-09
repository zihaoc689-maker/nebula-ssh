import React, { useEffect, useRef, useState } from "react";
import { CaseSensitive, ChevronDown, ChevronUp, Regex, Search, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";

interface TerminalSearchBarProps {
  onFindNext: (term: string, opts: { regex: boolean; caseSensitive: boolean }) => boolean;
  onFindPrevious: (term: string, opts: { regex: boolean; caseSensitive: boolean }) => boolean;
  onClear: () => void;
  onClose: () => void;
}

export const TerminalSearchBar: React.FC<TerminalSearchBarProps> = ({
  onFindNext,
  onFindPrevious,
  onClear,
  onClose,
}) => {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const [term, setTerm] = useState("");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [matched, setMatched] = useState<boolean | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    if (!term) {
      onClear();
      setMatched(null);
      return;
    }
    const ok = onFindNext(term, { regex, caseSensitive });
    setMatched(ok);
  }, [term, regex, caseSensitive, onClear, onFindNext]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClear();
      onClose();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!term) return;
      const ok = e.shiftKey
        ? onFindPrevious(term, { regex, caseSensitive })
        : onFindNext(term, { regex, caseSensitive });
      setMatched(ok);
    }
  };

  return (
    <div
      className="flex items-center gap-1 rounded-md border border-border bg-panel px-2 py-1 shadow-lg"
      onClick={(e) => e.stopPropagation()}
    >
      <Search className="h-3.5 w-3.5 text-text-muted" />
      <input
        ref={inputRef}
        type="text"
        value={term}
        onChange={(e) => setTerm(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t("terminal.searchPlaceholder")}
        className={`w-48 rounded-sm border bg-app px-2 py-0.5 text-xs text-text-primary placeholder:text-text-muted ${
          matched === false ? "border-error" : "border-border"
        }`}
      />
      <button
        type="button"
        title={t("terminal.caseSensitive")}
        onClick={() => setCaseSensitive((v) => !v)}
        className={`rounded-sm p-1 ${
          caseSensitive
            ? "bg-accent text-white"
            : "text-text-secondary hover:bg-hover hover:text-text-primary"
        }`}
      >
        <CaseSensitive className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title={t("terminal.regex")}
        onClick={() => setRegex((v) => !v)}
        className={`rounded-sm p-1 ${
          regex
            ? "bg-accent text-white"
            : "text-text-secondary hover:bg-hover hover:text-text-primary"
        }`}
      >
        <Regex className="h-3.5 w-3.5" />
      </button>
      <div className="mx-0.5 h-3.5 w-px bg-border" />
      <button
        type="button"
        title={t("terminal.prevMatch")}
        onClick={() => term && setMatched(onFindPrevious(term, { regex, caseSensitive }))}
        className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
      >
        <ChevronUp className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title={t("terminal.nextMatch")}
        onClick={() => term && setMatched(onFindNext(term, { regex, caseSensitive }))}
        className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title={t("terminal.closeSearch")}
        onClick={() => {
          onClear();
          onClose();
        }}
        className="rounded-sm p-1 text-text-secondary hover:bg-hover hover:text-text-primary"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};
