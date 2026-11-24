"use client";

import { useRef, useState } from "react";
import { type HourlyFlightStat, number } from "../flight-types";
import { ChartZoomControls, useChartViewport } from "./chart-viewport";

const hours = Array.from({ length: 24 }, (_, hour) => hour);
const ticks = [0, 1, 2, 3, 4];
const hourLabel = (hour: number) => String(hour).padStart(2, "0") + ":00";
const rateLabel = (rate?: number) =>
  rate === undefined ? "Chưa có số liệu" : `${rate.toLocaleString("vi-VN", { maximumFractionDigits: 1 })}%`;

export function TrendChart({ hourly }: { hourly: HourlyFlightStat[] }) {
  const [startHour, setStartHour] = useState(0);
  const [endHour, setEndHour] = useState(23);
  const [series, setSeries] = useState("all");
  if (!hourly.length) return <p className="analytics-empty">Chưa có chuyến bay trong khoảng ngày này.</p>;

  const filteredHours = hours.slice(startHour, endHour + 1);
  const filtered = hourly.filter(row => row.hour >= startHour && row.hour <= endHour);

  return (
    <div className="chart-layout">
      <div className="analytics-controls chart-filters" role="group" aria-label="Lọc lưu lượng và tỷ lệ trễ theo giờ">
        <label className="analytics-field">
          <span>Từ giờ</span>
          <select value={startHour} onChange={event => setStartHour(Number(event.target.value))}>
            {hours.slice(0, endHour + 1).map(hour => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
          </select>
        </label>
        <label className="analytics-field">
          <span>Đến giờ</span>
          <select value={endHour} onChange={event => setEndHour(Number(event.target.value))}>
            {hours.slice(startHour).map(hour => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
          </select>
        </label>
        <label className="analytics-field">
          <span>Chỉ số</span>
          <select value={series} onChange={event => setSeries(event.target.value)}>
            <option value="all">Số chuyến và tỷ lệ trễ</option>
            <option value="volume">Số chuyến</option>
            <option value="rate">Tỷ lệ trễ</option>
          </select>
        </label>
        {(startHour !== 0 || endHour !== 23 || series !== "all") &&
          <button type="button" onClick={() => { setStartHour(0); setEndHour(23); setSeries("all"); }}>Xóa lọc</button>}
      </div>
      {filtered.length && (series !== "rate" || filtered.some(row => row.known > 0))
        ? <HourlyPlot key={`${startHour}/${endHour}`} hourly={filtered} filteredHours={filteredHours}
          showVolume={series !== "rate"} showRate={series !== "volume"} />
        : <p className="analytics-empty" role="status">Không có dữ liệu khớp bộ lọc.</p>}
    </div>
  );
}

function HourlyPlot({ hourly, filteredHours, showVolume, showRate }: {
  hourly: HourlyFlightStat[];
  filteredHours: number[];
  showVolume: boolean;
  showRate: boolean;
}) {
  const [selectedHour, setSelectedHour] = useState<number>();
  const [hoveredHour, setHoveredHour] = useState<number>();
  const plotRef = useRef<HTMLDivElement>(null);
  const viewport = useChartViewport(plotRef, null, false, filteredHours.length > 1);
  const count = filteredHours.length;
  const first = Math.min(count - 1, Math.floor(viewport.view.left * count));
  const end = Math.min(count, Math.max(first + 1, Math.ceil((viewport.view.left + viewport.view.width) * count - 1e-8)));
  const visibleHours = filteredHours.slice(first, end);

  const rows = new Map(hourly.map(row => [row.hour, row]));
  const rates = hours.map(hour => {
    const row = rows.get(hour);
    return row?.known ? 100 * row.delayed / row.known : undefined;
  });
  const points = visibleHours.flatMap((hour, index) => rates[hour] === undefined ? [] : [{
    hour,
    x: 100 * (index + 0.5) / visibleHours.length,
    y: 100 - rates[hour],
  }]);
  const ratePath = points.map(({ hour, x, y }) =>
    `${rates[hour - 1] === undefined ? "M" : "L"} ${x} ${y}`
  ).join(" ");
  const peak = hourly.reduce((busiest, row) => row.flights > busiest.flights ? row : busiest);
  const step = Math.max(1, Math.ceil(peak.flights / 4));
  const max = step * 4;
  const visiblePeak = visibleHours.reduce((busiest, hour) =>
    (rows.get(hour)?.flights ?? 0) > (rows.get(busiest)?.flights ?? 0) ? hour : busiest);
  const selected = selectedHour !== undefined && visibleHours.includes(selectedHour) ? selectedHour : visiblePeak;
  const active = hoveredHour !== undefined && visibleHours.includes(hoveredHour) ? hoveredHour : selected;
  const detail = rows.get(active);

  return (
    <>
      {filteredHours.length > 1 && <ChartZoomControls viewport={viewport} label="Lưu lượng theo giờ" />}
      <div className="hourly-profile">
      <div className="hourly-profile-detail">
        <div><span>Giờ khởi hành</span><strong>{hourLabel(active)}</strong></div>
        <div><span>Số chuyến</span><strong>{number(detail?.flights ?? 0)}</strong></div>
        <div><span>Tỷ lệ trễ</span><strong>{rateLabel(rates[active])}</strong></div>
        <div><span>Số chuyến biết độ trễ</span><strong>{number(detail?.known ?? 0)}</strong></div>
      </div>
      <div className="hourly-profile-axis-labels" aria-hidden="true">
        <span>{showVolume && "Số chuyến"}</span>
        <span>{showRate && "Tỷ lệ trễ (%)"}</span>
      </div>
      <div className="hourly-profile-plot">
        <div className="hourly-profile-ticks" aria-hidden="true">
          {showVolume && ticks.map(tick => <span key={tick} style={{ top: `${tick * 25}%` }}>{number((4 - tick) * step)}</span>)}
        </div>
        <div ref={plotRef} className="hourly-profile-hours" role="group" aria-label="Chọn giờ khởi hành"
          style={{ gridTemplateColumns: `repeat(${visibleHours.length}, minmax(0, 1fr))` }} {...viewport.events}>
          <div className="hourly-profile-grid" aria-hidden="true">
            {ticks.map(tick => <span key={tick} style={{ top: `${tick * 25}%` }} />)}
          </div>
          {visibleHours.map((hour, index) => {
            const flights = rows.get(hour)?.flights ?? 0;
            const edge = index === 0 || index === visibleHours.length - 1;
            return (
              <button key={hour} type="button" className={hour === active ? "hourly-slot is-active" : "hourly-slot"}
                aria-label={`${hourLabel(hour)} · ${number(flights)} chuyến · ${rateLabel(rates[hour])}`}
                aria-pressed={hour === selected}
                onMouseEnter={() => setHoveredHour(hour)}
                onMouseLeave={() => setHoveredHour(undefined)}
                onFocus={() => setHoveredHour(hour)}
                onBlur={() => setHoveredHour(undefined)}
                onClick={() => setSelectedHour(hour)}>
                {showVolume && <span className="hourly-slot-bar" style={{ height: `${100 * flights / max}%` }} aria-hidden="true" />}
                {(edge || index % Math.ceil(visibleHours.length / 6) === 0) && (
                  <span className="hourly-slot-time" data-compact={edge || index % Math.ceil(visibleHours.length / 3) === 0} aria-hidden="true">
                    {hourLabel(hour)}
                  </span>
                )}
              </button>
            );
          })}
          {showRate && <div className="hourly-profile-rate" aria-hidden="true">
            <svg viewBox="0 0 100 100" preserveAspectRatio="none">
              <path d={ratePath} vectorEffect="non-scaling-stroke" />
            </svg>
            {points.map(({ hour, x, y }) =>
              <span key={hour} className={hour === active ? "is-active" : undefined} style={{ left: `${x}%`, top: `${y}%` }} />
            )}
          </div>}
          {viewport.selection && <span className="hourly-zoom-selection" aria-hidden="true"
            style={{ left: `${viewport.selection.left * 100}%`, width: `${viewport.selection.width * 100}%` }} />}
        </div>
        <div className="hourly-profile-ticks hourly-profile-ticks-rate" aria-hidden="true">
          {showRate && ticks.map(tick => <span key={tick} style={{ top: `${tick * 25}%` }}>{(4 - tick) * 25}%</span>)}
        </div>
      </div>
      <ul className="hourly-profile-legend" aria-label="Chú giải biểu đồ">
        {showVolume && <li><i className="hourly-volume-key" aria-hidden="true" /> Số chuyến</li>}
        {showRate && <li><i className="hourly-rate-key" aria-hidden="true" /> Tỷ lệ trễ (%)</li>}
      </ul>
      </div>
    </>
  );
}
