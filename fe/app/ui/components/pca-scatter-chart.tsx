"use client";

import { useRef, useState } from "react";
import { ClusterAssignment, CLUSTER_COLORS } from "../flight-types";
import { ChartZoomControls, ChartZoomSelection, useChartViewport } from "./chart-viewport";

export function PcaScatterChart({
  items,
  selectedClusterId,
  selectedEntityCode,
  onSelectEntity,
  height = 175,
  interactive = false,
}: {
  items: ClusterAssignment[];
  selectedClusterId: number | null;
  selectedEntityCode: string | null;
  onSelectEntity?: (code: string) => void;
  height?: number;
  interactive?: boolean;
}) {
  const padX = 28;
  const padY = 20;
  const W = 420;
  const H = height;
  const area = { left: padX, top: padY, width: W - padX * 2, height: H - padY * 2 };
  const svgRef = useRef<SVGSVGElement>(null);
  const viewport = useChartViewport(svgRef, area, true, interactive && items.length > 1);
  const { view } = viewport;
  const [hoveredCode, setHoveredCode] = useState<string | null>(null);

  if (!items.length) {
    return (
      <div className="pca-empty">
        Chưa có dữ liệu tọa độ PCA 2D. Nhấn &ldquo;Chạy K-Means&rdquo; để phân cụm.
      </div>
    );
  }

  const xs = items.map(i => i.pca_x);
  const ys = items.map(i => i.pca_y);
  const minX = Math.min(...xs, -2.5);
  const maxX = Math.max(...xs, 2.5);
  const minY = Math.min(...ys, -2.0);
  const maxY = Math.max(...ys, 2.0);
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;

  const toSvgX = (x: number) => padX + ((x - minX) / spanX - view.left) * area.width / view.width;
  const toSvgY = (y: number) => padY + ((maxY - y) / spanY - view.top) * area.height / view.height;
  const visible = items.filter(item => {
    const x = toSvgX(item.pca_x);
    const y = toSvgY(item.pca_y);
    return x >= padX - 0.001 && x <= W - padX + 0.001 && y >= padY - 0.001 && y <= H - padY + 0.001;
  });
  const hovered = viewport.selection ? undefined : visible.find(item => item.entity_code === hoveredCode);

  const zeroX = toSvgX(0);
  const zeroY = toSvgY(0);
  const tooltipX = hovered ? 100 * toSvgX(hovered.pca_x) / W : 0;
  const tooltipY = hovered ? 100 * toSvgY(hovered.pca_y) / H : 0;

  return (
    <>
    {interactive && items.length > 1 && <ChartZoomControls viewport={viewport} label="Phân bố cụm theo PCA" />}
    <div className="pca-scatter-wrap">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        role="group"
        aria-label="Không gian phân cụm PCA 2 chiều"
        {...viewport.events}
      >
        <rect x="0" y="0" width={W} height={H} rx="8" fill="#ffffff" />
        {zeroY >= padY && zeroY <= H - padY &&
          <line x1={padX} x2={W - padX} y1={zeroY} y2={zeroY} stroke="#cbd5e1" strokeDasharray="3 3" />}
        {zeroX >= padX && zeroX <= W - padX &&
          <line x1={zeroX} x2={zeroX} y1={padY} y2={H - padY} stroke="#cbd5e1" strokeDasharray="3 3" />}
        {visible.map(item => {
          const isDimmed =
            selectedClusterId !== null && item.cluster_id !== selectedClusterId;
          const isSelected = selectedEntityCode === item.entity_code;
          const cx = toSvgX(item.pca_x);
          const cy = toSvgY(item.pca_y);
          const color = CLUSTER_COLORS[item.cluster_id] || "#38bdf8";

          return (
            <g
              key={`${item.entity_type}-${item.entity_code}`}
              style={{ cursor: "pointer", opacity: isDimmed ? 0.2 : 0.95 }}
              tabIndex={0}
              aria-label={item.entity_code}
              onFocus={() => setHoveredCode(item.entity_code)}
              onBlur={() => setHoveredCode(null)}
              onKeyDown={event => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  setHoveredCode(item.entity_code);
                  onSelectEntity?.(item.entity_code);
                }
              }}
              onPointerEnter={() => setHoveredCode(item.entity_code)}
              onPointerLeave={() => setHoveredCode(null)}
              onClick={() => { setHoveredCode(item.entity_code); onSelectEntity?.(item.entity_code); }}
            >
              <circle cx={cx} cy={cy} r={8} fill="transparent" aria-hidden="true" />
              <circle
                cx={cx}
                cy={cy}
                r={isSelected ? 6.5 : 4.2}
                fill={color}
                stroke={isSelected ? "#111827" : "#ffffff"}
                strokeWidth={isSelected ? 2 : 1}
              />
            </g>
          );
        })}
        <ChartZoomSelection selection={viewport.selection} />
      </svg>

      {hovered && (
        <div className="pca-hover-pill" role="status"
          data-align-right={tooltipX > 50} data-above={tooltipY > 50}
          style={{ left: `${tooltipX}%`, top: `${tooltipY}%` }}>
          <strong>
            <span className="pca-hover-dot" style={{ background: CLUSTER_COLORS[hovered.cluster_id] || "#38bdf8" }} />
            {hovered.entity_code}{hovered.entity_name !== hovered.entity_code ? ` · ${hovered.entity_name}` : ""}
          </strong>
          <span>Cụm {hovered.cluster_id} · {hovered.short_label}</span>
          <span>{hovered.flight_count} chuyến · Trễ TB {hovered.avg_delay_minutes.toFixed(1)} phút</span>
          <span>Tỷ lệ trễ {hovered.delay_rate_pct.toFixed(1)}% · PCA ({hovered.pca_x.toFixed(2)}, {hovered.pca_y.toFixed(2)})</span>
        </div>
      )}
    </div>
    </>
  );
}
