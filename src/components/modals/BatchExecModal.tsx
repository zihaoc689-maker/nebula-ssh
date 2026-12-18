import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Loader2,
  Play,
  Search,
  Server,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import {
  formatBatchExecReportMarkdown,
  formatTruncationNotice,
  resolveBatchResultStatus,
  type BatchExecRunSnapshot,
} from "../../lib/batchExecReport";
import { detectDangerousSshCommand, getEnvMeta } from "../../lib/safety";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import { AnimatedModal } from "./AnimatedModal";

interface BatchExecModalProps {
  open: boolean;
  onClose: () => void;
}

export const BatchExecModal: React.FC<BatchExecModalProps> = ({ open, onClose }) => {
  const { t } = useI18n();
  const sessions = useAppStore((s) => s.sessions);
  const groups = useAppStore((s) => s.groups);
  const snippets = useAppStore((s) => s.snippets);
  const pushToast = useAppStore((s) => s.pushToast);
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [hostFilter, setHostFilter] = useState("");
  const [command, setCommand] = useState("uptime && df -h /");
  const [timeoutSecs, setTimeoutSecs] = useState(30);
  const [running, setRunning] = useState(false);
  const [runSnapshot, setRunSnapshot] = useState<BatchExecRunSnapshot | null>(null);
  const [resultFilter, setResultFilter] = useState<"all" | "ok" | "fail">("all");
  const results = runSnapshot?.results ?? [];

  const sshSnippets = useMemo(
    () => snippets.filter((sn) => !sn.sessionId?.startsWith("db:")),
    [snippets]
  );

  const groupNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const filteredSessions = useMemo(() => {
    const q = hostFilter.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) => {
      const gName = s.groupId ? (groupNameById.get(s.groupId) ?? "") : "";
      return (
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.username.toLowerCase().includes(q) ||
        gName.toLowerCase().includes(q)
      );
    });
  }, [sessions, hostFilter, groupNameById]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const toggleId = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const executeNow = async () => {
    const executedCommand = command.trim();
    const targetSessionIds = [...selectedIds];
    const targetLabels = targetSessionIds.map((id) => {
      const s = sessions.find((x) => x.id === id);
      return s ? `${s.name} (${s.username}@${s.host}:${s.port})` : id;
    });
    const runTimeoutSecs = timeoutSecs;
    const startedAt = new Date().toISOString();

    setRunning(true);
    setRunSnapshot(null);
    try {
      const res = await api.sshBatchExec(targetSessionIds, executedCommand, runTimeoutSecs);
      const finishedAt = new Date().toISOString();
      setRunSnapshot({
        command: executedCommand,
        targetSessionIds,
        targetLabels,
        timeoutSecs: runTimeoutSecs,
        startedAt,
        finishedAt,
        results: res,
      });
      const okCount = res.filter((r) => resolveBatchResultStatus(r) === "ok").length;
      const failCount = res.length - okCount;
      pushToast(
        failCount > 0 ? "warning" : "success",
        t("batch.summaryToast", { total: res.length, ok: okCount, fail: failCount })
      );
    } catch (err) {
      pushToast("error", String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleRun = () => {
    if (selectedIds.length === 0 || !command.trim() || running) return;
    const danger = detectDangerousSshCommand(command.trim());
    if (danger.dangerous) {
      openConfirmDialog({
        title: t("danger.title"),
        message: t(danger.reasonKey ?? "danger.sshDestructive"),
        detail: `${selectedIds.length} hosts · ${command.trim()}`,
        confirmLabel: t("danger.confirmRun"),
        tone: "danger",
        onConfirm: executeNow,
      });
      return;
    }
    void executeNow();
  };

  const filteredResults = useMemo(() => {
    if (resultFilter === "ok") {
      return results.filter((r) => resolveBatchResultStatus(r) === "ok");
    }
    if (resultFilter === "fail") {
      return results.filter((r) => resolveBatchResultStatus(r) !== "ok");
    }
    return results;
  }, [results, resultFilter]);

  const okCount = results.filter((r) => resolveBatchResultStatus(r) === "ok").length;
  const failCount = results.length - okCount;
  const commandEditedSinceRun =
    runSnapshot !== null && command.trim() !== runSnapshot.command;

  const handleExportReport = async () => {
    if (!runSnapshot || runSnapshot.results.length === 0) return;
    const content = formatBatchExecReportMarkdown(runSnapshot);
    try {
      const savePath = await api.pickSavePath(
        t("batch.exportReport"),
        `batch-report-${runSnapshot.startedAt.slice(0, 10)}.md`
      );
      if (savePath) {
        await api.saveTextFile(savePath, content);
        pushToast("success", t("batch.reportExported"), {
          detail: savePath,
          actionLabel: t("sidebar.openFileLocation"),
          durationMs: 7000,
          onClick: () => void api.revealInFolder(savePath),
        });
      }
    } catch (err) {
      pushToast("error", String(err));
    }
  };

  return (
    <AnimatedModal open={open} onBackdropClick={running ? undefined : onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[82vh] w-full max-w-5xl flex-col overflow-hidden rounded-lg border border-border bg-panel text-xs shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-text-primary">{t("batch.title")}</h3>
            <span className="rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-accent">
              {t("batch.selectedHosts", { count: selectedIds.length })}
            </span>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Host Selector */}
          <div className="flex w-64 shrink-0 flex-col border-r border-border bg-sidebar">
            <div className="space-y-2 border-b border-border p-2.5">
              <div className="flex items-center rounded-sm border border-border bg-app px-2">
                <Search className="mr-1.5 h-3.5 w-3.5 text-text-muted" />
                <input
                  type="text"
                  value={hostFilter}
                  onChange={(e) => setHostFilter(e.target.value)}
                  placeholder={t("common.search")}
                  className="h-7 w-full bg-transparent text-xs text-text-primary placeholder:text-text-muted focus:outline-none"
                />
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setSelectedIds(filteredSessions.map((s) => s.id))}
                  className="flex-1 rounded-sm border border-border bg-app py-1 text-[10.5px] text-text-secondary hover:bg-hover hover:text-text-primary"
                >
                  {t("db.selectAll")}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedIds(
                      filteredSessions
                        .filter((s) => !selectedSet.has(s.id))
                        .map((s) => s.id)
                    )
                  }
                  className="flex-1 rounded-sm border border-border bg-app py-1 text-[10.5px] text-text-secondary hover:bg-hover hover:text-text-primary"
                >
                  {t("batch.invertSelect")}
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds([])}
                  className="flex-1 rounded-sm border border-border bg-app py-1 text-[10.5px] text-text-secondary hover:bg-hover hover:text-text-primary"
                >
                  {t("common.clear")}
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
              {filteredSessions.map((s) => {
                const checked = selectedSet.has(s.id);
                const env = getEnvMeta(s.environment);
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => toggleId(s.id)}
                    className={`flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors ${
                      checked
                        ? "bg-accent/15 text-text-primary"
                        : "text-text-secondary hover:bg-hover hover:text-text-primary"
                    }`}
                  >
                    <span
                      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border ${
                        checked
                          ? "border-accent bg-accent text-white"
                          : "border-border bg-app"
                      }`}
                    >
                      {checked && <Check className="h-2.5 w-2.5" />}
                    </span>
                    <Server className="h-3.5 w-3.5 shrink-0 text-accent/80" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <span className="truncate font-medium">{s.name}</span>
                        {env && (
                          <span
                            className="shrink-0 rounded-sm px-1 text-[9px] font-bold text-white"
                            style={{ backgroundColor: env.color }}
                          >
                            {env.shortLabel}
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px] text-text-muted">
                        {s.username}@{s.host}:{s.port}
                      </div>
                    </div>
                  </button>
                );
              })}
              {filteredSessions.length === 0 && (
                <div className="py-6 text-center text-text-muted">{t("common.none")}</div>
              )}
            </div>
          </div>

          {/* Right Command & Output Area */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {/* Command Editor Bar */}
            <div className="shrink-0 space-y-2 border-b border-border bg-app/50 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-text-secondary">{t("batch.commandLabel")}</span>
                <div className="flex items-center gap-2">
                  {sshSnippets.length > 0 && (
                    <select
                      value=""
                      onChange={(e) => {
                        const sn = sshSnippets.find((x) => x.id === e.target.value);
                        if (sn) setCommand(sn.command);
                      }}
                      className="h-6 max-w-[180px] rounded-sm border border-border bg-panel px-2 text-[11px] text-text-secondary"
                    >
                      <option value="">{t("batch.insertSnippet")}</option>
                      {sshSnippets.map((sn) => (
                        <option key={sn.id} value={sn.id}>
                          {sn.name}
                        </option>
                      ))}
                    </select>
                  )}
                  <label className="inline-flex items-center gap-1 text-[11px] text-text-muted">
                    <span>{t("batch.timeout")}:</span>
                    <select
                      value={timeoutSecs}
                      onChange={(e) => setTimeoutSecs(Number(e.target.value) || 30)}
                      className="h-6 rounded-sm border border-border bg-panel px-1.5 font-mono text-[11px] text-text-primary"
                    >
                      <option value={15}>15s</option>
                      <option value={30}>30s</option>
                      <option value={60}>60s</option>
                      <option value={120}>120s</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    disabled={running || selectedIds.length === 0 || !command.trim()}
                    onClick={handleRun}
                    className="inline-flex items-center gap-1.5 rounded-sm bg-accent px-3 py-1 font-medium text-white hover:bg-accent-hover disabled:opacity-45"
                  >
                    {running ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {running
                        ? t("batch.running")
                        : t("batch.runBtn", { count: selectedIds.length })}
                    </span>
                  </button>
                </div>
              </div>
              <textarea
                rows={3}
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    handleRun();
                  }
                }}
                spellCheck={false}
                placeholder="uptime && free -m && df -h /"
                className="w-full resize-none select-text rounded-sm border border-border bg-panel p-2 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
              />
            </div>

            {/* Results Filter & Export Bar */}
            {results.length > 0 && runSnapshot && (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-sidebar px-3 py-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      ["all", `${t("common.all")} (${results.length})`],
                      ["ok", `${t("batch.onlyOk")} (${okCount})`],
                      ["fail", `${t("batch.onlyFail")} (${failCount})`],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setResultFilter(id)}
                      className={`rounded-sm px-2 py-0.5 text-[11px] font-medium ${
                        resultFilter === id
                          ? "bg-hover text-accent"
                          : "text-text-muted hover:text-text-primary"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                  {commandEditedSinceRun && (
                    <span
                      title={`上次执行命令：${runSnapshot.command}`}
                      className="rounded-sm bg-warning/15 px-1.5 py-0.5 text-[10.5px] text-warning"
                    >
                      命令已修改（结果与报告对应上次执行）
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleExportReport()}
                  className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2.5 py-1 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
                >
                  <Download className="h-3 w-3 text-accent" />
                  <span>{t("batch.exportReport")}</span>
                </button>
              </div>
            )}

            {/* Results Output List */}
            <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
              {running ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-text-muted">
                  <Loader2 className="h-6 w-6 animate-spin text-accent" />
                  <span>{t("batch.runningOnHosts", { count: selectedIds.length })}</span>
                </div>
              ) : filteredResults.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center text-text-muted">
                  <Terminal className="h-7 w-7 opacity-40" />
                  <span>{t("batch.emptyHint")}</span>
                </div>
              ) : (
                filteredResults.map((r) => {
                  const status = resolveBatchResultStatus(r);
                  const truncNote = formatTruncationNotice(r);
                  return (
                  <div
                    key={r.sessionId}
                    className={`overflow-hidden rounded-md border ${
                      status === "ok"
                        ? "border-border bg-app/70"
                        : status === "unknown"
                          ? "border-warning/50 bg-warning/5"
                          : "border-error/40 bg-error/5"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-sidebar/80 px-3 py-1.5">
                      <div className="flex min-w-0 items-center gap-2">
                        {status === "ok" ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />
                        ) : status === "unknown" ? (
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" />
                        ) : (
                          <XCircle className="h-3.5 w-3.5 shrink-0 text-error" />
                        )}
                        <span className="truncate font-semibold text-text-primary">
                          {r.sessionName}
                        </span>
                        <span className="truncate font-mono text-[10.5px] text-text-muted">
                          {r.host}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 font-mono text-[10.5px]">
                        {status === "unknown" && (
                          <span className="rounded-sm bg-warning/20 px-1.5 py-0.5 text-warning">
                            结果未知
                          </span>
                        )}
                        {r.exitSignal && (
                          <span className="rounded-sm bg-error/15 px-1.5 py-0.5 text-error">
                            signal {r.exitSignal}
                          </span>
                        )}
                        {r.exitCode !== undefined && r.exitCode !== null && (
                          <span
                            className={`rounded-sm px-1.5 py-0.5 ${
                              r.exitCode === 0
                                ? "bg-success/15 text-success"
                                : "bg-error/15 text-error"
                            }`}
                          >
                            exit {r.exitCode}
                          </span>
                        )}
                        {truncNote && (
                          <span
                            title={truncNote}
                            className="rounded-sm bg-warning/20 px-1.5 py-0.5 text-warning"
                          >
                            已截断
                          </span>
                        )}
                        <span className="text-text-muted">{r.durationMs} ms</span>
                        <button
                          type="button"
                          title={t("common.copy")}
                          onClick={() => {
                            const txt = [r.stdout, r.stderr, r.error].filter(Boolean).join("\n");
                            void navigator.clipboard
                              .writeText(txt)
                              .then(() => pushToast("info", t("db.copiedResult")));
                          }}
                          className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    <div className="select-text space-y-1.5 p-2.5 font-mono text-[11.5px]">
                      {r.error && (
                        <div
                          className={`flex items-center gap-1.5 ${
                            status === "unknown" ? "text-warning" : "text-error"
                          }`}
                        >
                          <AlertTriangle className="h-3 w-3 shrink-0" />
                          <span>{r.error}</span>
                        </div>
                      )}
                      {truncNote && (
                        <div className="flex items-center gap-1.5 rounded-sm bg-warning/10 px-2 py-1 text-[11px] text-warning">
                          <AlertTriangle className="h-3 w-3 shrink-0" />
                          <span>{truncNote}</span>
                        </div>
                      )}
                      {r.stdout && (
                        <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all text-text-primary">
                          {r.stdout}
                        </pre>
                      )}
                      {r.stderr && (
                        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-sm bg-error/10 p-2 text-error">
                          {r.stderr}
                        </pre>
                      )}
                      {!r.stdout && !r.stderr && !r.error && (
                        <div className="italic text-text-muted">(no output)</div>
                      )}
                    </div>
                  </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </AnimatedModal>
  );
};
