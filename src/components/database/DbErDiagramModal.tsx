import React, { useEffect, useMemo, useRef, useState } from "react";
import { Copy, Download, Loader2, Network, ZoomIn, ZoomOut, X } from "lucide-react";
import { useI18n } from "../../hooks/useI18n";
import { api } from "../../lib/tauri";
import { useAppStore } from "../../store/useAppStore";
import type { DbErDiagram } from "../../types";
import { AnimatedModal } from "../modals/AnimatedModal";

interface DbErDiagramModalProps {
  open: boolean;
  onClose: () => void;
  runtimeId: string;
  namespace: string;
}

const NODE_W = 220;
const HEADER_H = 30;
const ROW_H = 21;

export const DbErDiagramModal: React.FC<DbErDiagramModalProps> = ({
  open,
  onClose,
  runtimeId,
  namespace,
}) => {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);

  const [diagram, setDiagram] = useState<DbErDiagram | null>(null);
  const [loading, setLoading] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [hoverTable, setHoverTable] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    if (!open || !namespace) return;
    let cancelled = false;
    setLoading(true);
    void api
      .dbGetErDiagram(runtimeId, namespace)
      .then((res) => {
        if (cancelled) return;
        setDiagram(res);
        // Auto grid layout
        const colsPerRow = Math.max(2, Math.ceil(Math.sqrt(res.tables.length)));
        const nextPos: Record<string, { x: number; y: number }> = {};
        const colHeights = new Array<number>(colsPerRow).fill(36);
        res.tables.forEach((tbl, idx) => {
          const col = idx % colsPerRow;
          const cardH = HEADER_H + Math.min(12, tbl.columns.length) * ROW_H + 16;
          nextPos[tbl.name] = {
            x: 36 + col * (NODE_W + 76),
            y: colHeights[col]!,
          };
          colHeights[col]! += cardH + 44;
        });
        setPositions(nextPos);
        setZoom(1);
      })
      .catch((err) => {
        if (!cancelled) pushToast("error", String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, runtimeId, namespace, pushToast]);

  const startDragNode = (tableName: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = positions[tableName] ?? { x: 40, y: 40 };

    const onMove = (me: MouseEvent) => {
      setPositions((prev) => ({
        ...prev,
        [tableName]: {
          x: Math.max(12, orig.x + (me.clientX - startX) / zoom),
          y: Math.max(12, orig.y + (me.clientY - startY) / zoom),
        },
      }));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const canvasSize = useMemo(() => {
    let maxX = 960;
    let maxY = 600;
    if (diagram) {
      for (const tbl of diagram.tables) {
        const p = positions[tbl.name];
        if (!p) continue;
        const h = HEADER_H + Math.min(12, tbl.columns.length) * ROW_H + 24;
        maxX = Math.max(maxX, p.x + NODE_W + 80);
        maxY = Math.max(maxY, p.y + h + 80);
      }
    }
    return { w: maxX, h: maxY };
  }, [diagram, positions]);

  const copyMermaid = async () => {
    if (!diagram) return;
    const lines = ["erDiagram"];
    for (const tbl of diagram.tables) {
      lines.push(`  ${tbl.name} {`);
      for (const c of tbl.columns) {
        const safeType = c.dataType.replace(/\s+/g, "_").replace(/[(),]/g, "");
        const pk = c.keyKind?.toUpperCase().includes("PRI") ? " PK" : "";
        lines.push(`    ${safeType || "string"} ${c.name}${pk}`);
      }
      lines.push("  }");
    }
    for (const r of diagram.relations) {
      lines.push(`  ${r.refTable} ||--o{ ${r.table} : "${r.column}"`);
    }
    await navigator.clipboard.writeText(lines.join("\n")).catch(() => {});
    pushToast("success", t("db.erMermaidCopied"));
  };

  const exportSvg = () => {
    if (!svgRef.current) return;
    const xml = new XMLSerializer().serializeToString(svgRef.current);
    const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${namespace || "schema"}-er.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <AnimatedModal open={open} onBackdropClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[84vh] w-[90vw] max-w-6xl flex-col overflow-hidden rounded-lg border border-border bg-panel text-xs shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-2">
            <Network className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-text-primary">{t("db.erDiagram")}</h3>
            <span className="rounded-sm bg-app px-1.5 py-0.5 font-mono text-[11px] text-text-muted">
              {namespace} · {diagram?.tables.length ?? 0} {t("db.tables")} ·{" "}
              {diagram?.relations.length ?? 0} FK
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.4, Math.round((z - 0.1) * 10) / 10))}
              className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <span className="w-11 text-center font-mono text-[11px] text-text-secondary">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(1.8, Math.round((z + 0.1) * 10) / 10))}
              className="rounded-sm border border-border bg-app p-1 text-text-secondary hover:bg-hover"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void copyMermaid()}
              className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-1 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
            >
              <Copy className="h-3 w-3" />
              <span>Mermaid</span>
            </button>
            <button
              type="button"
              onClick={exportSvg}
              className="inline-flex items-center gap-1 rounded-sm border border-border bg-app px-2 py-1 text-[11px] text-text-secondary hover:bg-hover hover:text-text-primary"
            >
              <Download className="h-3 w-3" />
              <span>SVG</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-sm p-1 text-text-muted hover:bg-hover hover:text-text-primary"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-app">
          {loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-text-muted">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
              <span>{t("common.loading")}</span>
            </div>
          ) : !diagram || diagram.tables.length === 0 ? (
            <div className="flex h-full items-center justify-center text-text-muted">
              {t("common.none")}
            </div>
          ) : (
            <svg
              ref={svgRef}
              width={canvasSize.w * zoom}
              height={canvasSize.h * zoom}
              viewBox={`0 0 ${canvasSize.w} ${canvasSize.h}`}
              className="block select-none"
            >
              <defs>
                <marker
                  id="er-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 8 5 L 0 9 z" fill="var(--accent)" />
                </marker>
              </defs>

              {/* FK Relation Bezier Curves */}
              {diagram.relations.map((rel, idx) => {
                const pFrom = positions[rel.table];
                const pTo = positions[rel.refTable];
                if (!pFrom || !pTo) return null;
                const fromTbl = diagram.tables.find((x) => x.name === rel.table);
                const toTbl = diagram.tables.find((x) => x.name === rel.refTable);
                const fromRowIdx = Math.max(
                  0,
                  Math.min(11, fromTbl?.columns.findIndex((c) => c.name === rel.column) ?? 0)
                );
                const toRowIdx = Math.max(
                  0,
                  Math.min(11, toTbl?.columns.findIndex((c) => c.name === rel.refColumn) ?? 0)
                );
                const y1 = pFrom.y + HEADER_H + fromRowIdx * ROW_H + ROW_H / 2;
                const y2 = pTo.y + HEADER_H + toRowIdx * ROW_H + ROW_H / 2;
                const fromRight = pFrom.x <= pTo.x;
                const x1 = fromRight ? pFrom.x + NODE_W : pFrom.x;
                const x2 = fromRight ? pTo.x : pTo.x + NODE_W;
                const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
                const c1x = fromRight ? x1 + dx : x1 - dx;
                const c2x = fromRight ? x2 - dx : x2 + dx;
                const highlighted = hoverTable === rel.table || hoverTable === rel.refTable;
                return (
                  <g key={`${rel.name}-${idx}`}>
                    <path
                      d={`M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`}
                      fill="none"
                      stroke={highlighted ? "var(--accent)" : "var(--text-muted)"}
                      strokeWidth={highlighted ? 2.2 : 1.4}
                      opacity={hoverTable && !highlighted ? 0.25 : 0.85}
                      markerEnd="url(#er-arrow)"
                    />
                  </g>
                );
              })}

              {/* Table Cards */}
              {diagram.tables.map((tbl) => {
                const pos = positions[tbl.name] ?? { x: 36, y: 36 };
                const shownCols = tbl.columns.slice(0, 12);
                const moreCount = Math.max(0, tbl.columns.length - 12);
                const cardH = HEADER_H + shownCols.length * ROW_H + (moreCount > 0 ? 18 : 8);
                const isHover = hoverTable === tbl.name;

                return (
                  <g
                    key={tbl.name}
                    transform={`translate(${pos.x}, ${pos.y})`}
                    onMouseDown={(e) => startDragNode(tbl.name, e)}
                    onMouseEnter={() => setHoverTable(tbl.name)}
                    onMouseLeave={() => setHoverTable(null)}
                    style={{ cursor: "grab" }}
                  >
                    <rect
                      width={NODE_W}
                      height={cardH}
                      rx={6}
                      fill="var(--bg-panel)"
                      stroke={isHover ? "var(--accent)" : "var(--border)"}
                      strokeWidth={isHover ? 1.8 : 1.1}
                    />
                    <rect
                      width={NODE_W}
                      height={HEADER_H}
                      rx={6}
                      fill="var(--bg-sidebar)"
                    />
                    <text
                      x={10}
                      y={19}
                      fill="var(--text-primary)"
                      fontSize="12"
                      fontWeight="600"
                      fontFamily="monospace"
                    >
                      {tbl.name.slice(0, 24)}
                    </text>

                    {shownCols.map((col, cIdx) => {
                      const y = HEADER_H + cIdx * ROW_H + 15;
                      const isPk = col.keyKind?.toUpperCase().includes("PRI");
                      const isFk = diagram.relations.some(
                        (r) => r.table === tbl.name && r.column === col.name
                      );
                      return (
                        <g key={col.name}>
                          <text
                            x={10}
                            y={y}
                            fill={
                              isPk
                                ? "var(--warning)"
                                : isFk
                                  ? "var(--accent)"
                                  : "var(--text-primary)"
                            }
                            fontSize="10.5"
                            fontFamily="monospace"
                          >
                            {isPk ? "PK " : isFk ? "FK " : "   "}
                            {col.name.slice(0, 14)}
                          </text>
                          <text
                            x={NODE_W - 8}
                            y={y}
                            textAnchor="end"
                            fill="var(--text-muted)"
                            fontSize="9.5"
                            fontFamily="monospace"
                          >
                            {col.dataType.slice(0, 12)}
                          </text>
                        </g>
                      );
                    })}
                    {moreCount > 0 && (
                      <text
                        x={NODE_W / 2}
                        y={cardH - 5}
                        textAnchor="middle"
                        fill="var(--text-muted)"
                        fontSize="9.5"
                        fontFamily="monospace"
                      >
                        +{moreCount} more...
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
          )}
        </div>
      </div>
    </AnimatedModal>
  );
};
