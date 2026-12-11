import React, { useMemo, useRef, useState } from "react";
import { BarChart3, Download, LineChart, PieChart } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import type { DbQueryResult } from "../../types";

interface DbQuickChartPanelProps {
  result: DbQueryResult;
  title?: string;
}

const PALETTE = [
  "#7aa2f7",
  "#9ece6a",
  "#e0af68",
  "#f7768e",
  "#bb9af7",
  "#7dcfff",
  "#ff9e64",
  "#2ac3de",
  "#73daca",
  "#c0caf5",
];

function toNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && /^-?\d+(\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export const DbQuickChartPanel: React.FC<DbQuickChartPanelProps> = ({ result, title = "chart" }) => {
  const { t } = useI18n();
  const svgRef = useRef<SVGSVGElement>(null);

  const numericCols = useMemo(() => {
    const out: number[] = [];
    result.columns.forEach((_, cIdx) => {
      let ok = 0;
      const sample = result.rows.slice(0, 50);
      for (const r of sample) {
        if (toNum(r[cIdx]) !== null) ok++;
      }
      if (ok > 0) out.push(cIdx);
    });
    return out;
  }, [result]);

  const [chartType, setChartType] = useState<"bar" | "line" | "pie">("bar");
  const [xColIdx, setXColIdx] = useState<number>(() => {
    const firstNonNum = result.columns.findIndex((_, i) => !numericCols.includes(i));
    return firstNonNum >= 0 ? firstNonNum : 0;
  });
  const [yColIdx, setYColIdx] = useState<number>(() => numericCols[0] ?? Math.min(1, result.columns.length - 1));
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const points = useMemo(() => {
    return result.rows.slice(0, 60).map((r, i) => {
      const labelRaw = r[xColIdx];
      const label =
        labelRaw === null || labelRaw === undefined ? `#${i + 1}` : String(labelRaw).slice(0, 24);
      const value = toNum(r[yColIdx]) ?? 0;
      return { label, value };
    });
  }, [result.rows, xColIdx, yColIdx]);

  const exportSvg = () => {
    if (!svgRef.current) return;
    const xml = new XMLSerializer().serializeToString(svgRef.current);
    const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${title}-${chartType}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (result.columns.length === 0 || result.rows.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-text-muted">
        {t("db.noRows")}
      </div>
    );
  }

  const W = 720;
  const H = 360;
  const padL = 56;
  const padR = 24;
  const padT = 24;
  const padB = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(1e-6, ...points.map((p) => Math.max(0, p.value)));
  const totalPie = points.reduce((s, p) => s + Math.max(0, p.value), 0);

  return (
    <div className="flex h-full flex-col overflow-hidden p-3 text-xs">
      {/* Chart Controls */}
      <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-sidebar px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-sm border border-border bg-app p-0.5">
            {(
              [
                { id: "bar", icon: <BarChart3 className="h-3.5 w-3.5" />, label: t("db.chartBar") },
                { id: "line", icon: <LineChart className="h-3.5 w-3.5" />, label: t("db.chartLine") },
                { id: "pie", icon: <PieChart className="h-3.5 w-3.5" />, label: t("db.chartPie") },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setChartType(item.id)}
                className={`inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] ${
                  chartType === item.id
                    ? "bg-hover font-medium text-accent"
                    : "text-text-secondary hover:text-text-primary"
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </div>

          <label className="inline-flex items-center gap-1 text-[11px] text-text-muted">
            <span>X:</span>
            <select
              value={xColIdx}
              onChange={(e) => setXColIdx(Number(e.target.value))}
              className="rounded-sm border border-border bg-app px-1.5 py-0.5 font-mono text-text-primary"
            >
              {result.columns.map((c, idx) => (
                <option key={c} value={idx}>
                  {c}
                </option>
              ))}
            </select>
          </label>

          <label className="inline-flex items-center gap-1 text-[11px] text-text-muted">
            <span>Y:</span>
            <select
              value={yColIdx}
              onChange={(e) => setYColIdx(Number(e.target.value))}
              className="rounded-sm border border-border bg-app px-1.5 py-0.5 font-mono text-accent"
            >
              {result.columns.map((c, idx) => (
                <option key={c} value={idx}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        </div>

        <button
          type="button"
          onClick={exportSvg}
          className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-0.5 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
        >
          <Download className="h-3 w-3" />
          <span>SVG</span>
        </button>
      </div>

      {/* Chart Canvas */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-md border border-border bg-app p-3">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          className="h-full max-h-[420px] w-full max-w-[820px]"
        >
          {chartType === "pie" ? (
            <g>
              {(() => {
                const cx = 240;
                const cy = H / 2;
                const r = 128;
                let angle = -Math.PI / 2;
                return points.slice(0, 12).map((p, idx) => {
                  const val = Math.max(0, p.value);
                  const slice = totalPie > 0 ? (val / totalPie) * Math.PI * 2 : 0;
                  const x1 = cx + r * Math.cos(angle);
                  const y1 = cy + r * Math.sin(angle);
                  angle += slice;
                  const x2 = cx + r * Math.cos(angle);
                  const y2 = cy + r * Math.sin(angle);
                  const large = slice > Math.PI ? 1 : 0;
                  const d =
                    slice >= Math.PI * 1.999
                      ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.1} ${cy - r} Z`
                      : `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} Z`;
                  const color = PALETTE[idx % PALETTE.length]!;
                  const pct = totalPie > 0 ? ((val / totalPie) * 100).toFixed(1) : "0";
                  return (
                    <g
                      key={idx}
                      onMouseEnter={() => setHoverIdx(idx)}
                      onMouseLeave={() => setHoverIdx(null)}
                    >
                      <path
                        d={d}
                        fill={color}
                        opacity={hoverIdx === null || hoverIdx === idx ? 0.92 : 0.45}
                        stroke="var(--bg-app)"
                        strokeWidth="1.5"
                      />
                      <rect x={420} y={32 + idx * 24} width={11} height={11} rx={2} fill={color} />
                      <text
                        x={438}
                        y={42 + idx * 24}
                        fill="var(--text-primary)"
                        fontSize="11"
                        fontFamily="monospace"
                      >
                        {p.label.slice(0, 18)} ({pct}%)
                      </text>
                    </g>
                  );
                });
              })()}
            </g>
          ) : (
            <g>
              {/* Grid lines */}
              {[0, 0.25, 0.5, 0.75, 1].map((tVal, i) => {
                const y = padT + plotH * (1 - tVal);
                return (
                  <g key={i}>
                    <line
                      x1={padL}
                      y1={y}
                      x2={W - padR}
                      y2={y}
                      stroke="var(--border)"
                      strokeDasharray="3,3"
                    />
                    <text
                      x={padL - 8}
                      y={y + 4}
                      textAnchor="end"
                      fill="var(--text-muted)"
                      fontSize="10"
                      fontFamily="monospace"
                    >
                      {Math.round(maxVal * tVal * 10) / 10}
                    </text>
                  </g>
                );
              })}

              {chartType === "bar" &&
                points.map((p, idx) => {
                  const slot = plotW / Math.max(1, points.length);
                  const bw = Math.max(4, Math.min(38, slot * 0.68));
                  const x = padL + idx * slot + (slot - bw) / 2;
                  const bh = Math.max(1, (Math.max(0, p.value) / maxVal) * plotH);
                  const y = padT + plotH - bh;
                  const showLabel = points.length <= 16 || idx % Math.ceil(points.length / 12) === 0;
                  return (
                    <g
                      key={idx}
                      onMouseEnter={() => setHoverIdx(idx)}
                      onMouseLeave={() => setHoverIdx(null)}
                    >
                      <rect
                        x={x}
                        y={y}
                        width={bw}
                        height={bh}
                        rx={3}
                        fill={hoverIdx === idx ? "var(--accent-hover)" : "var(--accent)"}
                        opacity={hoverIdx === null || hoverIdx === idx ? 0.9 : 0.55}
                      />
                      {showLabel && (
                        <text
                          x={x + bw / 2}
                          y={H - padB + 16}
                          textAnchor="middle"
                          fill="var(--text-muted)"
                          fontSize="9.5"
                          fontFamily="monospace"
                        >
                          {p.label.slice(0, 10)}
                        </text>
                      )}
                    </g>
                  );
                })}

              {chartType === "line" && (
                <>
                  <polyline
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth="2.2"
                    strokeLinejoin="round"
                    points={points
                      .map((p, idx) => {
                        const x =
                          padL +
                          (points.length <= 1 ? plotW / 2 : (idx / (points.length - 1)) * plotW);
                        const y = padT + plotH - (Math.max(0, p.value) / maxVal) * plotH;
                        return `${x.toFixed(1)},${y.toFixed(1)}`;
                      })
                      .join(" ")}
                  />
                  {points.map((p, idx) => {
                    const x =
                      padL +
                      (points.length <= 1 ? plotW / 2 : (idx / (points.length - 1)) * plotW);
                    const y = padT + plotH - (Math.max(0, p.value) / maxVal) * plotH;
                    const showLabel =
                      points.length <= 14 || idx % Math.ceil(points.length / 10) === 0;
                    return (
                      <g
                        key={idx}
                        onMouseEnter={() => setHoverIdx(idx)}
                        onMouseLeave={() => setHoverIdx(null)}
                      >
                        <circle
                          cx={x}
                          cy={y}
                          r={hoverIdx === idx ? 5 : 3.2}
                          fill="var(--accent)"
                          stroke="var(--bg-app)"
                          strokeWidth="1.5"
                        />
                        {showLabel && (
                          <text
                            x={x}
                            y={H - padB + 16}
                            textAnchor="middle"
                            fill="var(--text-muted)"
                            fontSize="9.5"
                            fontFamily="monospace"
                          >
                            {p.label.slice(0, 10)}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </>
              )}
            </g>
          )}
        </svg>

        {hoverIdx !== null && points[hoverIdx] && (
          <div className="pointer-events-none absolute right-4 top-3 rounded-md border border-border bg-panel/95 px-2.5 py-1 font-mono text-[11px] shadow-lg">
            <span className="text-text-muted">{points[hoverIdx]!.label}: </span>
            <span className="font-semibold text-accent">{points[hoverIdx]!.value}</span>
          </div>
        )}
      </div>
    </div>
  );
};
