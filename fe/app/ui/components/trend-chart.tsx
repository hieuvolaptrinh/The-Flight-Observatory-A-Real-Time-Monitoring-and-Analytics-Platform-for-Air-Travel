"use client";

import { useState } from "react";
import { type HourlyFlightStat, number } from "../flight-types";

const hours = Array.from({ length: 24 }, (_, hour) => hour);
const ticks = [0, 1, 2, 3, 4];
const hourLabel = (hour: number) => String(hour).padStart(2, "0") + ":00";
const rateLabel = (rate?: number) =>
  rate === undefined ? "Chưa có số liệu" : `${rate.toLocaleString("vi-VN", { maximumFractionDigits: 1 })}%`;

export function TrendChart({ hourly }: { hourly: HourlyFlightStat[] }) {
  const [selectedHour, setSelectedHour] = useState<number>();
  const [hoveredHour, setHoveredHour] = useState<number>();
  if (!hourly.length) return <p className="analytics-empty">Chưa có chuyến bay trong khoảng ngày này.</p>;

  const rows = new Map(hourly.map(row => [row.hour, row]));
  const rates = hours.map(hour => {
    const row = rows.get(hour);
    return row?.known ? 100 * row.delayed / row.known : undefined;
  });
  const points = rates.flatMap((rate, hour) => rate === undefined ? [] : [{
    hour,
    x: 100 * (hour + 0.5) / hours.length,
    y: 100 - rate,
  }]);
  const ratePath = points.map(({ hour, x, y }) =>
    `${rates[hour - 1] === undefined ? "M" : "L"} ${x} ${y}`
  ).join(" ");
  const peak = hourly.reduce((busiest, row) => row.flights > busiest.flights ? row : busiest);
  const step = Math.max(1, Math.ceil(peak.flights / 4));
  const max = step * 4;
  const active = hoveredHour ?? selectedHour ?? peak.hour;
  const detail = rows.get(active);

  return (
    <div className="hourly-profile">
      <div className="hourly-profile-detail">
        <div><span>Giờ khởi hành</span><strong>{hourLabel(active)}</strong></div>
        <div><span>Số chuyến</span><strong>{number(detail?.flights ?? 0)}</strong></div>
        <div><span>Tỷ lệ trễ</span><strong>{rateLabel(rates[active])}</strong></div>
        <div><span>Số chuyến biết độ trễ</span><strong>{number(detail?.known ?? 0)}</strong></div>
      </div>
      <div className="hourly-profile-axis-labels" aria-hidden="true">
        <span>Số chuyến</span>
        <span>Tỷ lệ trễ (%)</span>
      </div>
      <div className="hourly-profile-plot">
        <div className="hourly-profile-ticks" aria-hidden="true">
          {ticks.map(tick => <span key={tick} style={{ top: `${tick * 25}%` }}>{number((4 - tick) * step)}</span>)}
        </div>
        <div className="hourly-profile-hours" role="group" aria-label="Chọn giờ khởi hành">
          <div className="hourly-profile-grid" aria-hidden="true">
            {ticks.map(tick => <span key={tick} style={{ top: `${tick * 25}%` }} />)}
          </div>
          {hours.map(hour => {
            const flights = rows.get(hour)?.flights ?? 0;
            return (
              <button key={hour} type="button" className={hour === active ? "hourly-slot is-active" : "hourly-slot"}
                aria-label={`${hourLabel(hour)} · ${number(flights)} chuyến · ${rateLabel(rates[hour])}`}
                aria-pressed={hour === (selectedHour ?? peak.hour)}
                onMouseEnter={() => setHoveredHour(hour)}
                onMouseLeave={() => setHoveredHour(undefined)}
                onFocus={() => setHoveredHour(hour)}
                onBlur={() => setHoveredHour(undefined)}
                onClick={() => setSelectedHour(hour)}>
                <span className="hourly-slot-bar" style={{ height: `${100 * flights / max}%` }} aria-hidden="true" />
                {(hour % 4 === 0 || hour === 23) && (
                  <span className="hourly-slot-time" data-compact={hour % 8 === 0 || hour === 23} aria-hidden="true">
                    {hourLabel(hour)}
                  </span>
                )}
              </button>
            );
          })}
          <div className="hourly-profile-rate" aria-hidden="true">
            <svg viewBox="0 0 100 100" preserveAspectRatio="none">
              <path d={ratePath} vectorEffect="non-scaling-stroke" />
            </svg>
            {points.map(({ hour, x, y }) =>
              <span key={hour} className={hour === active ? "is-active" : undefined} style={{ left: `${x}%`, top: `${y}%` }} />
            )}
          </div>
        </div>
        <div className="hourly-profile-ticks hourly-profile-ticks-rate" aria-hidden="true">
          {ticks.map(tick => <span key={tick} style={{ top: `${tick * 25}%` }}>{(4 - tick) * 25}%</span>)}
        </div>
      </div>
      <ul className="hourly-profile-legend" aria-label="Chú giải biểu đồ">
        <li><i className="hourly-volume-key" aria-hidden="true" /> Số chuyến</li>
        <li><i className="hourly-rate-key" aria-hidden="true" /> Tỷ lệ trễ (%)</li>
      </ul>
    </div>
  );
}
