"use client";

import { useState } from "react";
import { HourlyFlightStat, flightDateRange, number } from "../flight-types";
import { Metric } from "../components/metric-card";
import { TrendChart } from "../components/trend-chart";

interface OverviewViewProps {
  total: number;
  rate: number;
  delayed: number;
  avg: number;
  day: string | null;
  hourlyDateFrom: string | null;
  hourly: HourlyFlightStat[];
  onTime: number;
  unknown: number;

}

export function OverviewView({
  total,
  rate,
  delayed,
  avg,
  day,
  hourlyDateFrom,
  hourly,
  onTime,
  unknown,
}: OverviewViewProps) {
  const known = total - unknown;
  return (
    <>
      <section className="metrics metrics-strip" aria-label="Chỉ số tổng quan">
        <Metric
          title="Chuyến bay khớp bộ lọc"
          value={total}
          unit="chuyến"
          icon="plane"
          note="Từ lịch bay đã lưu"
        />
        <Metric
          title="Tỷ lệ chuyến bay trễ"
          value={known > 0 ? rate : "—"}
          decimals={1}
          unit="%"
          icon="chart"
          note="Trong các chuyến biết độ trễ"
          color="coral"
        />
        <Metric
          title="Số chuyến bay trễ"
          value={delayed}
          unit="chuyến"
          icon="clock"
          note="Trễ từ 15 phút trở lên"
          color="blue"
        />
        <Metric
          title="Độ trễ trung bình"
          value={known > 0 ? avg : "—"}
          decimals={1}
          unit="phút"
          icon="clock"
          note="Tính trên chuyến có số liệu"
          color="purple"
        />
      </section>

      <div className="overview-charts">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Lưu lượng và tỷ lệ trễ theo giờ</h2>
              <p>{day ? `Giờ khởi hành địa phương · ${flightDateRange(hourlyDateFrom ?? day, day)}` : "Chọn bộ lọc có dữ liệu chuyến bay"}</p>
            </div>
          </div>
          <TrendChart hourly={hourly} />
        </section>

        <section className="panel donut-panel">
          <div className="panel-heading">
            <div>
              <h2>Tỷ trọng trạng thái chuyến bay</h2>
              <p>Tỷ lệ trong các chuyến biết độ trễ</p>
            </div>
          </div>
          <FlightStatusChart total={total} known={known} onTime={onTime} delayed={delayed} unknown={unknown} />
          <div className="donut-legend">
            <div>
              <i className="teal-bg" />
              <span>Đúng giờ (&lt; 15 phút)</span>
              <strong>{number(onTime)}</strong>
            </div>
            <div>
              <i className="donut-delay-key" />
              <span>Trễ chuyến (≥ 15 phút)</span>
              <strong>{number(delayed)}</strong>
            </div>
            <div>
              <i className="donut-unknown-key" />
              <span>Chưa biết độ trễ</span>
              <strong>{number(unknown)}</strong>
            </div>
          </div>
        </section>
      </div>
    </>
  );
}

const percent = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 });

function FlightStatusChart({ total, known, onTime, delayed, unknown }: {
  total: number; known: number; onTime: number; delayed: number; unknown: number;
}) {
  const [status, setStatus] = useState("all");
  const statuses = {
    all: { label: "Đúng giờ", count: onTime, base: known, className: "donut-on-time" },
    onTime: { label: "Đúng giờ", count: onTime, base: known, className: "donut-on-time" },
    delayed: { label: "Trễ chuyến", count: delayed, base: known, className: "donut-track" },
    unknown: { label: "Chưa biết", count: unknown, base: total, className: "donut-unknown" },
  };
  const selection = statuses[status as keyof typeof statuses];
  const share = selection.base > 0 ? selection.count * 100 / selection.base : 0;
  const ratio = selection.base > 0 ? `${percent.format(share)}%` : "—";

  return (
    <>
      <div className="chart-layout">
        <div className="analytics-controls chart-filters" role="group" aria-label="Lọc tỷ trọng trạng thái">
          <label className="analytics-field">
            <span>Trạng thái</span>
            <select value={status} onChange={event => setStatus(event.target.value)}>
              <option value="all">Đúng giờ và trễ</option>
              <option value="onTime">Đúng giờ</option>
              <option value="delayed">Trễ chuyến</option>
              <option value="unknown">Chưa biết độ trễ</option>
            </select>
          </label>
        </div>
        {status === "unknown" && <span className="chart-filter-count">Tỷ lệ trên tổng số chuyến</span>}
      </div>
      <div className="donut" role="img" aria-label={status === "all" && known > 0
        ? `${ratio} đúng giờ, ${percent.format(delayed * 100 / known)}% trễ`
        : `${selection.label} · ${ratio}`}>
        <svg viewBox="0 0 160 160" aria-hidden="true" className="donut-ring">
          <g transform="rotate(-90 80 80)">
            <circle cx="80" cy="80" r="72.5" className={status === "all" && known > 0 ? "donut-track" : "donut-track is-empty"} />
            {share > 0 && <circle cx="80" cy="80" r="72.5" pathLength="100" strokeDasharray={`${share} 100`}
              className={selection.className} />}
          </g>
        </svg>
        <div><span>{selection.label}</span><strong>{ratio}</strong></div>
      </div>
    </>
  );
}
