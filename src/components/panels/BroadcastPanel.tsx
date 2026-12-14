import React, { useState } from "react";
import { Radio, Send } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { useAppStore } from "../../store/useAppStore";
import { ConnectionDot } from "../terminal/TerminalPane";

export const BroadcastPanel: React.FC = () => {
  const { t } = useI18n();
  const activeTab = useAppStore((s) => s.getActiveTab());
  const toggleBroadcast = useAppStore((s) => s.toggleBroadcast);
  const togglePaneBroadcastMembership = useAppStore((s) => s.togglePaneBroadcastMembership);
  const sendCommandToActiveTarget = useAppStore((s) => s.sendCommandToActiveTarget);

  const [cmdInput, setCmdInput] = useState("");

  if (!activeTab) {
    return (
      <div className="p-6 text-center text-xs text-text-muted">
        {t("broadcast.noTab")}
      </div>
    );
  }

  const handleBroadcastSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = cmdInput.trim();
    if (!text) return;
    if (!activeTab.broadcastEnabled) {
      toggleBroadcast(activeTab.id);
    }
    await sendCommandToActiveTarget(text, true);
    setCmdInput("");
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
            selected: activeTab.broadcastPaneIds.length,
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

      {/* Direct broadcast command box */}
      <form onSubmit={(e) => void handleBroadcastSend(e)} className="flex items-center gap-2">
        <input
          type="text"
          value={cmdInput}
          onChange={(e) => setCmdInput(e.target.value)}
          placeholder={t("broadcast.sendPlaceholder")}
          className="h-8 flex-1 rounded-md border border-border bg-app px-3 font-mono text-xs text-text-primary placeholder:text-text-muted focus:border-accent"
        />
        <button
          type="submit"
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover"
        >
          <Send className="h-3.5 w-3.5" />
          {t("broadcast.sendBtn")}
        </button>
      </form>
    </div>
  );
};
