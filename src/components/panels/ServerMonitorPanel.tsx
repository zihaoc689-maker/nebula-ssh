import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronDown,
  ChevronRight,
  Cpu,
  HardDrive,
  MemoryStick,
  Pause,
  Play,
  RefreshCw,
  Server,
  Skull,
} from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { ServerMetrics } from "../../types";

function formatUptime(secs: number): string {
  if (!secs || secs <= 0) return "-";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatRate(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 B/s";
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MB/s`;
}

function formatBytesTotal(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(u >= 2 ? 2 : 0)} ${units[u]}`;
}

function gaugeColor(pct: number): string {
  if (pct >= 85) return "var(--error)";
  if (pct >= 65) return "var(--warning)";
  return "var(--accent)";
}

function formatMbCompact(mb: number): string {
  if (!Number.isFinite(mb) || mb <= 0) return "0M";
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)}G`;
  return `${Math.round(mb)}M`;
}

function formatGbCompact(gb: number): string {
  if (!Number.isFinite(gb) || gb <= 0) return "0G";
  if (gb >= 100) return `${gb.toFixed(0)}G`;
  return `${gb.toFixed(1)}G`;
}

interface RingGaugeProps {
  percent: number;
  displayValue: string;
  label: string;
  subText: string;
  tooltip?: string;
  icon: React.ReactNode;
}

const RingGauge: React.FC<RingGaugeProps> = ({
  percent,
  displayValue,
  label,
  subText,
  tooltip,
  icon,
}) => {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
  const r = 27;
  const c = 2 * Math.PI * r;
  const dashOffset = c * (1 - clamped / 100);
  const strokeColor = gaugeColor(clamped);

  return (
    <div
      title={tooltip}
      className="flex min-w-0 flex-col items-center rounded-md border border-border/70 bg-panel/45 px-1.5 py-2"
    >
      <div className="relative flex h-[4rem] w-[4rem] items-center justify-center">
        <svg viewBox="0 0 68 68" className="h-full w-full -rotate-90">
          <circle
            cx="34"
            cy="34"
            r={r}
            fill="none"
            stroke="var(--border)"
            strokeWidth="5.5"
          />
          <circle
            cx="34"
            cy="34"
            r={r}
            fill="none"
            stroke={strokeColor}
            strokeWidth="5.5"
            strokeLinecap="round"
            strokeDasharray={c}
            strokeDashoffset={dashOffset}
            style={{ transition: "stroke-dashoffset 300ms ease, stroke 300ms ease" }}
          />
        </svg>
        <span className="absolute font-mono text-[0.7188rem] font-semibold text-text-primary">
          {displayValue}
        </span>
      </div>

      <div className="mt-1.5 flex items-center gap-1 text-[0.6875rem] font-medium text-text-primary">
        <span className="text-accent">{icon}</span>
        <span className="truncate">{label}</span>
      </div>
      <div className="mt-0.5 w-full truncate text-center font-mono text-[0.5938rem] text-text-muted">
        {subText}
      </div>
    </div>
  );
};

export const ServerMonitorPanel: React.FC = () => {
  const { t } = useI18n();
  const activePane = useAppStore((s) => s.getActivePane());
  const openConfirmDialog = useAppStore((s) => s.openConfirmDialog);
  const pushToast = useAppStore((s) => s.pushToast);
  const [metrics, setMetrics] = useState<ServerMetrics | null>(null);
  const [cpuHistory, setCpuHistory] = useState<number[]>([]);
  const [netRate, setNetRate] = useState<{ rx: number; tx: number }>({ rx: 0, tx: 0 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [showDisks, setShowDisks] = useState(false);
  const [showProcs, setShowProcs] = useState(false);

  const prevNetRef = useRef<{ rx: number; tx: number; ts: number } | null>(null);
  const inFlightRef = useRef(false);

  const connId =
    activePane && !activePane.isLocal && activePane.state === "connected"
      ? activePane.connectionId
      : null;

  const sample = useCallback(async () => {
    if (!connId || inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const m = await api.getServerMetrics(connId);
      setMetrics(m);
      setError(null);
      setCpuHistory((prev) => [...prev.slice(-29), m.cpuPercent]);
      const prev = prevNetRef.current;
      if (prev && m.sampledAtMs > prev.ts) {
        const dtSec = (m.sampledAtMs - prev.ts) / 1000;
        const rx = Math.max(0, (m.netRxBytes - prev.rx) / dtSec);
        const tx = Math.max(0, (m.netTxBytes - prev.tx) / dtSec);
        setNetRate({ rx, tx });
      }
      prevNetRef.current = { rx: m.netRxBytes, tx: m.netTxBytes, ts: m.sampledAtMs };
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
      inFlightRef.current = false;
    }
  }, [connId]);

  useEffect(() => {
    setMetrics(null);
    setCpuHistory([]);
    setNetRate({ rx: 0, tx: 0 });
    setError(null);
    prevNetRef.current = null;
    if (!connId) return;
    void sample();
  }, [connId, sample]);

  useEffect(() => {
    if (!connId || !autoRefresh) return;
    const timer = setInterval(() => {
      void sample();
    }, 3000);
    return () => clearInterval(timer);
  }, [connId, autoRefresh, sample]);

  if (!activePane || activePane.isLocal || activePane.state !== "connected") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-text-muted">
        <Activity className="h-6 w-6 opacity-40" />
        <span>
          {activePane?.isLocal ? t("monitor.localNotSupported") : t("monitor.needSsh")}
        </span>
      </div>
    );
  }

  const memPct =
    metrics && metrics.memTotalMb > 0
      ? Math.min(100, Math.round((metrics.memUsedMb / metrics.memTotalMb) * 1000) / 10)
      : 0;
  const swapPct =
    metrics && metrics.swapTotalMb > 0
      ? Math.min(100, Math.round((metrics.swapUsedMb / metrics.swapTotalMb) * 1000) / 10)
      : 0;

  // Build CPU sparkline SVG path
  const sparkPoints = cpuHistory
    .map((val, idx) => {
      const x = cpuHistory.length <= 1 ? 100 : (idx / (cpuHistory.length - 1)) * 100;
      const y = 32 - (Math.min(100, Math.max(0, val)) / 100) * 28;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <div className="flex h-full flex-col overflow-hidden text-xs">
      {/* Toolbar */}
      <div className="flex shrink-0 items-center justify-between border-b border-border px-2.5 py-1.5">
        <div className="flex items-center gap-1.5 font-medium text-text-primary">
          <Activity className="h-3.5 w-3.5 text-accent" />
          <span>{t("monitor.title")}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title={autoRefresh ? t("monitor.pause") : t("monitor.resume")}
            onClick={() => setAutoRefresh((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-[0.6562rem] ${
              autoRefresh
                ? "border-accent/50 bg-accent/15 text-accent"
                : "border-border bg-app text-text-muted hover:text-text-primary"
            }`}
          >
            {autoRefresh ? <Pause className="h-2.5 w-2.5" /> : <Play className="h-2.5 w-2.5" />}
            <span>3s</span>
          </button>
          <button
            type="button"
            title={t("common.refresh")}
            disabled={loading}
            onClick={() => void sample()}
            className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover hover:text-text-primary disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
        {error && (
          <div className="rounded-md border border-error/40 bg-error/10 px-2 py-1.5 text-[0.6875rem] text-error">
            {error}
          </div>
        )}

        {/* Compact Host & OS Summary */}
        <div className="select-text rounded-md border border-border bg-app px-2.5 py-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 font-semibold text-text-primary">
              <Server className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="truncate">{metrics?.hostname || activePane.host}</span>
            </div>
            <span className="shrink-0 font-mono text-[0.625rem] text-text-muted">
              {t("monitor.uptime")}: {formatUptime(metrics?.uptimeSecs ?? 0)}
            </span>
          </div>
          <div className="mt-0.5 truncate font-mono text-[0.625rem] text-text-muted">
            {metrics?.osInfo || t("common.loading")}
          </div>
        </div>

        {/* 3-Column Circular Ring Gauges: CPU / Memory / Disk */}
        <div className="rounded-md border border-border bg-app p-2 space-y-2">
          <div className="grid grid-cols-3 gap-1.5">
            <RingGauge
              percent={metrics?.cpuPercent ?? 0}
              displayValue={metrics ? `${metrics.cpuPercent.toFixed(1)}%` : "—"}
              label="CPU"
              subText={metrics ? `Load ${metrics.load1.toFixed(2)}` : "—"}
              tooltip={
                metrics
                  ? `CPU: ${metrics.cpuPercent.toFixed(1)}% | Load (1/5/15m): ${metrics.load1.toFixed(2)} / ${metrics.load5.toFixed(2)} / ${metrics.load15.toFixed(2)}`
                  : "CPU"
              }
              icon={<Cpu className="h-3 w-3" />}
            />
            <RingGauge
              percent={memPct}
              displayValue={metrics ? `${memPct.toFixed(1)}%` : "—"}
              label={t("monitor.memory")}
              subText={
                metrics
                  ? `${formatMbCompact(metrics.memUsedMb)}/${formatMbCompact(metrics.memTotalMb)}`
                  : "—"
              }
              tooltip={
                metrics
                  ? `${t("monitor.memory")}: ${Math.round(metrics.memUsedMb)} MB / ${Math.round(metrics.memTotalMb)} MB${
                      metrics.swapTotalMb > 0
                        ? ` | Swap: ${swapPct.toFixed(0)}% (${Math.round(metrics.swapUsedMb)}/${Math.round(metrics.swapTotalMb)} MB)`
                        : ""
                    }`
                  : t("monitor.memory")
              }
              icon={<MemoryStick className="h-3 w-3" />}
            />
            <RingGauge
              percent={metrics?.diskPercent ?? 0}
              displayValue={metrics ? `${metrics.diskPercent.toFixed(0)}%` : "—"}
              label={t("monitor.disk")}
              subText={
                metrics
                  ? `${formatGbCompact(metrics.diskUsedGb)}/${formatGbCompact(metrics.diskTotalGb)}`
                  : "—"
              }
              tooltip={
                metrics
                  ? `${t("monitor.disk")} (/): ${metrics.diskUsedGb.toFixed(2)} GB / ${metrics.diskTotalGb.toFixed(2)} GB`
                  : `${t("monitor.disk")} (/)`
              }
              icon={<HardDrive className="h-3 w-3" />}
            />
          </div>

          {/* Compact CPU Sparkline + Load Avg + Optional Swap */}
          <div className="space-y-1 border-t border-border/60 pt-1.5">
            {cpuHistory.length > 1 && (
              <svg viewBox="0 0 100 34" preserveAspectRatio="none" className="h-5 w-full">
                <polyline
                  fill="none"
                  stroke="var(--accent)"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                  points={sparkPoints}
                />
              </svg>
            )}
            <div className="flex items-center justify-between gap-2 font-mono text-[0.625rem] text-text-muted">
              <span className="truncate">{t("monitor.loadAvg")}</span>
              <span className="shrink-0">
                {metrics
                  ? `${metrics.load1.toFixed(2)} / ${metrics.load5.toFixed(2)} / ${metrics.load15.toFixed(2)}`
                  : "—"}
              </span>
            </div>
            {metrics && metrics.swapTotalMb > 0 && (
              <div className="flex items-center justify-between gap-2 font-mono text-[0.625rem] text-text-muted">
                <span>Swap</span>
                <span>
                  {swapPct.toFixed(0)}% ({formatMbCompact(metrics.swapUsedMb)} /{" "}
                  {formatMbCompact(metrics.swapTotalMb)})
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Compact Network Throughput */}
        <div className="rounded-md border border-border bg-app p-2">
          <div className="mb-1.5 text-[0.6875rem] font-medium text-text-primary">
            {t("monitor.network")}
          </div>
          <div className="grid grid-cols-2 gap-1.5 font-mono text-[0.6875rem]">
            <div className="rounded-sm bg-panel px-2 py-1">
              <div className="flex items-center justify-between text-[0.625rem]">
                <span className="inline-flex items-center gap-0.5 text-success">
                  <ArrowDownToLine className="h-2.5 w-2.5" />
                  RX
                </span>
                <span className="text-[0.5938rem] text-text-muted">
                  {formatBytesTotal(metrics?.netRxBytes ?? 0)}
                </span>
              </div>
              <div className="mt-0.5 font-semibold text-text-primary">{formatRate(netRate.rx)}</div>
            </div>
            <div className="rounded-sm bg-panel px-2 py-1">
              <div className="flex items-center justify-between text-[0.625rem]">
                <span className="inline-flex items-center gap-0.5 text-accent">
                  <ArrowUpFromLine className="h-2.5 w-2.5" />
                  TX
                </span>
                <span className="text-[0.5938rem] text-text-muted">
                  {formatBytesTotal(metrics?.netTxBytes ?? 0)}
                </span>
              </div>
              <div className="mt-0.5 font-semibold text-text-primary">{formatRate(netRate.tx)}</div>
            </div>
          </div>
        </div>

        {/* Collapsible Disk Partitions */}
        {metrics && metrics.disks && metrics.disks.length > 0 && (
          <div className="rounded-md border border-border bg-app">
            <button
              type="button"
              onClick={() => setShowDisks((v) => !v)}
              className="flex w-full items-center justify-between px-2.5 py-1.5 text-[0.6875rem] font-medium text-text-primary hover:bg-hover/50"
            >
              <span className="inline-flex items-center gap-1.5">
                <HardDrive className="h-3 w-3 text-accent" />
                <span>
                  {t("monitor.partitions")} ({metrics.disks.length})
                </span>
              </span>
              {showDisks ? (
                <ChevronDown className="h-3.5 w-3.5 text-text-muted" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-text-muted" />
              )}
            </button>
            {showDisks && (
              <div className="space-y-1.5 border-t border-border/60 px-2.5 py-2">
                {metrics.disks.map((d) => (
                  <div key={d.mount} className="space-y-0.5">
                    <div className="flex items-center justify-between gap-2 font-mono text-[0.625rem]">
                      <span className="truncate text-text-primary" title={d.mount}>
                        {d.mount}
                      </span>
                      <span className="shrink-0 text-text-muted">
                        {formatGbCompact(d.usedGb)}/{formatGbCompact(d.totalGb)} ({d.percent.toFixed(0)}%)
                      </span>
                    </div>
                    <div className="h-1 w-full overflow-hidden rounded-full bg-panel">
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${Math.min(100, d.percent)}%`,
                          backgroundColor: gaugeColor(d.percent),
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Collapsible Top Processes with Kill */}
        {metrics && metrics.topProcesses && metrics.topProcesses.length > 0 && (
          <div className="rounded-md border border-border bg-app">
            <button
              type="button"
              onClick={() => setShowProcs((v) => !v)}
              className="flex w-full items-center justify-between px-2.5 py-1.5 text-[0.6875rem] font-medium text-text-primary hover:bg-hover/50"
            >
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3 w-3 text-accent" />
                <span>
                  {t("monitor.topProcesses")} ({metrics.topProcesses.length})
                </span>
              </span>
              {showProcs ? (
                <ChevronDown className="h-3.5 w-3.5 text-text-muted" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-text-muted" />
              )}
            </button>
            {showProcs && (
              <div className="divide-y divide-border/50 border-t border-border/60">
                {metrics.topProcesses.map((p) => (
                  <div
                    key={p.pid}
                    className="group flex items-center justify-between gap-1.5 px-2.5 py-1 font-mono text-[0.625rem]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-text-primary" title={p.command}>
                        {p.command}
                      </div>
                      <div className="text-[0.5938rem] text-text-muted">
                        PID {p.pid} · {p.user}
                      </div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="text-accent">{p.cpuPercent.toFixed(1)}% CPU</div>
                      <div className="text-[0.5938rem] text-text-muted">{p.memPercent.toFixed(1)}% MEM</div>
                    </div>
                    {connId && p.pid > 1 && (
                      <button
                        type="button"
                        title={t("monitor.killProcess")}
                        onClick={() =>
                          openConfirmDialog({
                            title: t("monitor.killProcess"),
                            message: t("monitor.killConfirm", { cmd: p.command, pid: p.pid }),
                            detail: `kill -TERM ${p.pid} (${p.user})`,
                            confirmLabel: "SIGTERM",
                            tone: "danger",
                            onConfirm: async () => {
                              try {
                                await api.killRemoteProcess(connId, p.pid, "TERM");
                                pushToast("success", t("monitor.killed", { pid: p.pid }));
                                void sample();
                              } catch (err) {
                                pushToast("error", String(err));
                              }
                            },
                          })
                        }
                        className="rounded-sm p-1 text-text-muted opacity-70 hover:bg-hover hover:text-error hover:opacity-100"
                      >
                        <Skull className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
