"use client";

import { useState, useMemo } from "react";
import {
  PredictionItem,
  riskLabels,
  riskOf,
} from "../flight-types";
import { Icon } from "../components/icons";
import { Metric } from "../components/metric-card";
import { ScheduleForecast } from "../components/schedule-forecast";
import { TrainingSampleMetric } from "../components/dataset-cards";

const inputLabels: Record<string, string> = {
  dep_hour: "Giờ khởi hành", day_of_week: "Ngày trong tuần (1 = thứ Hai)",
  distance: "Khoảng cách (dặm)", crs_elapsed_time: "Thời gian bay dự kiến (phút)",
  is_busy_origin: "Sân bay đi thuộc nhóm đông đúc", is_busy_dest: "Sân bay đến thuộc nhóm đông đúc",
  temperature_c: "Nhiệt độ (°C)", wind_speed_kmh: "Tốc độ gió (km/h)", wind_gust_kmh: "Gió giật (km/h)",
  visibility_km: "Tầm nhìn (km)", precipitation_mm: "Lượng mưa (mm)", pressure_hpa: "Áp suất (hPa)",
  carrier: "Hãng bay", origin: "Sân bay đi", dest: "Sân bay đến", route: "Đường bay",
};

interface ForecastViewProps {
  scoped: PredictionItem[];
  predictionStatus: string;
  scheduleOnly: boolean;
  tomorrowOnly: boolean;
  setTomorrowOnly: (value: boolean) => void;
  evaluatedAt?: string;
  referenceAt?: string;
  filteredPredictions: PredictionItem[];
  forecastAvg: number;
  highCount: number;
  meanProbability: number;
  risk: string;
  setRisk: (val: string) => void;
}

export function ForecastView({
  scoped,
  predictionStatus,
  scheduleOnly,
  tomorrowOnly,
  setTomorrowOnly,
  evaluatedAt,
  referenceAt,
  filteredPredictions,
  forecastAvg,
  highCount,
  meanProbability,
  risk,
  setRisk,
}: ForecastViewProps) {
  const [pageState, setPageState] = useState({ key: "", page: 1 });
  const pageKey = `${risk}/${tomorrowOnly}/${filteredPredictions.length}`;
  const currentPage = pageState.key === pageKey ? pageState.page : 1;
  function setCurrentPage(value: number | ((page: number) => number)) {
    setPageState(previous => ({ key: pageKey,
      page: typeof value === "function" ? value(previous.key === pageKey ? previous.page : 1) : value }));
  }
  const pageSize = 12;

  const totalFilteredCount = filteredPredictions.length;
  const totalPages = Math.max(1, Math.ceil(totalFilteredCount / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIndex = (safePage - 1) * pageSize;

  const paginatedPredictions = useMemo(() => {
    return filteredPredictions.slice(startIndex, startIndex + pageSize);
  }, [filteredPredictions, startIndex, pageSize]);

  const pageNumbers = useMemo(() => {
    const pages: (number | "...")[] = [];
    if (totalPages <= 7) {
      for (let i = 1; i <= totalPages; i++) pages.push(i);
    } else {
      pages.push(1);
      if (safePage > 3) pages.push("...");
      const start = Math.max(2, safePage - 1);
      const end = Math.min(totalPages - 1, safePage + 1);
      for (let i = start; i <= end; i++) pages.push(i);
      if (safePage < totalPages - 2) pages.push("...");
      pages.push(totalPages);
    }
    return pages;
  }, [safePage, totalPages]);

  const forecastHeader = (
    <div className="forecast-summary">
      <ScheduleForecast />
      {scheduleOnly && (
        <section className="panel analytics-panel forecast-scope" aria-label="Phạm vi dự báo độ trễ">
          <div className="panel-heading"><h2>Phạm vi dự báo độ trễ</h2></div>
          <label className="forecast-scope-toggle">
            <input type="checkbox" checked={tomorrowOnly} onChange={event => setTomorrowOnly(event.target.checked)} />
            Chỉ xem chuyến ngày mai theo giờ sân bay khởi hành
          </label>
          {evaluatedAt && (
            <p>Lần dự báo đã lưu: <time dateTime={evaluatedAt}>{new Date(evaluatedAt).toLocaleString("vi-VN")}</time></p>
          )}
          {referenceAt && (
            <p>Mốc dữ liệu demo: <time dateTime={referenceAt}>{new Date(referenceAt).toLocaleString("vi-VN")}</time></p>
          )}
        </section>
      )}
    </div>
  );

  if (!scoped.length) {
    return (
      <>
        <section className="metrics metrics-strip forecast-metrics" aria-label="Dữ liệu huấn luyện">
          <TrainingSampleMetric />
        </section>
        {forecastHeader}
        <section className="panel analytics-panel" aria-label="Dự báo độ trễ từng chuyến">
          <div className="panel-heading"><h2>Dự báo độ trễ từng chuyến</h2></div>
          <p role="status">{predictionStatus}</p>
        </section>
      </>
    );
  }

  const airportDelays = [...new Set(scoped.map(prediction => prediction.origin))].slice(0, 8).map(code => {
    const flights = scoped.filter(prediction => prediction.origin === code);
    return { code, value: flights.reduce((sum, prediction) => sum + prediction.delay, 0) / flights.length };
  });
  const airportScale = Math.max(45, ...airportDelays.map(airport => airport.value));

  return (
    <>
      <section className="metrics metrics-strip forecast-metrics" aria-label="Chỉ số dự báo">
        <Metric
          title="Chuyến bay được đánh giá"
          value={scoped.length}
          unit="chuyến"
          icon="plane"
          note="Theo bộ lọc hiện tại"
        />
        <Metric
          title="Độ trễ dự kiến trung bình"
          value={forecastAvg}
          decimals={1}
          unit="phút"
          icon="clock"
          color="blue"
        />
        <Metric
          title="Chuyến bay nguy cơ cao"
          value={highCount}
          unit="chuyến"
          icon="alert"
          note="Xác suất trễ từ 60% trở lên"
          color="coral"
        />
        <Metric
          title="Xác suất trễ trung bình"
          value={meanProbability}
          decimals={1}
          unit="%"
          icon="chart"
          color="purple"
        />
        <TrainingSampleMetric />
      </section>
      {forecastHeader}

      <div className="forecast-charts">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Độ trễ dự kiến theo sân bay khởi hành</h2>
            </div>
            <span className="chart-unit">Phút</span>
          </div>
          <div className="airport-bars">
            {airportDelays.map(({ code, value }) => (
              <div className="airport-bar" key={code}>
                <strong>{code}</strong>
                <div className="airport-bar-track" aria-hidden="true">
                  <div
                    style={{ width: `${Math.max(0, value) / airportScale * 100}%` }}
                    className={value >= 25 ? "bar-coral" : "bar-teal"}
                  />
                </div>
                <span className="airport-bar-value">{value.toFixed(1)}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="panel risk-panel">
          <div className="panel-heading">
            <div>
              <h2>Phân bố mức độ nguy cơ</h2>
              <p>Xác suất chuyến bay trễ ≥ 15 phút</p>
            </div>
            <Icon name="spark" size={18} />
          </div>
          <div className="risk-distribution">
            {(["high", "medium", "low"] as const).map(r => {
              const count = scoped.filter(p => riskOf(p.probability) === r).length;
              return (
                <button
                  type="button"
                  className={`risk-row ${risk === r ? "selected" : ""}`}
                  key={r}
                  onClick={() => setRisk(risk === r ? "all" : r)}
                  aria-pressed={risk === r}
                >
                  <span className={`risk-symbol ${r}`}>
                    <Icon
                      name={r === "high" ? "alert" : r === "low" ? "check" : "clock"}
                      size={18}
                    />
                  </span>
                  <span className="risk-row-text">
                    <strong>{riskLabels[r]}</strong>
                    <small>
                      {r === "high"
                        ? "Xác suất ≥ 60%"
                        : r === "medium"
                          ? "Xác suất 30% – 59%"
                          : "Xác suất dưới 30%"}
                    </small>
                  </span>
                  <strong>{count} <small>chuyến</small></strong>
                  <span
                    className={`risk-mini-bar ${r}`}
                    style={{
                      width: `${scoped.length ? (count / scoped.length) * 100 : 0}%`,
                    }}
                  />
                </button>
              );
            })}
          </div>
        </section>
      </div>

      <section className="panel predictions-panel">
        <div className="panel-heading">
          <div>
            <h2>
              Danh sách dự báo chi tiết <span className="count-pill">{filteredPredictions.length}</span>
            </h2>
            <p>Sắp xếp theo mức độ rủi ro và độ trễ dự kiến</p>
          </div>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>CHUYẾN BAY</th>
                <th>HÀNH TRÌNH</th>
                <th>KHỞI HÀNH</th>
                <th>DELAY DỰ KIẾN</th>
                <th>XÁC SUẤT TRỄ</th>
                <th>PHÂN LOẠI NGUY CƠ</th>
                <th>DỮ LIỆU ĐẦU VÀO</th>
              </tr>
            </thead>
            <tbody>
              {filteredPredictions.length === 0 && (
                <tr><td colSpan={7}>Không có chuyến bay phù hợp với mức nguy cơ đã chọn.</td></tr>
              )}
              {paginatedPredictions.map((p, idx) => (
                <tr key={p.flight_key ?? `${p.flight}-${idx}`}>
                  <td>
                    <span className={`airline-mark airline-${p.carrier}`}>{p.carrier}</span>
                    <strong>{p.flight}</strong>
                  </td>
                  <td>
                    <span className="route">
                      <strong>{p.origin}</strong>
                      <Icon name="arrow" size={14} />
                      <strong>{p.destination}</strong>
                    </span>
                  </td>
                  <td className="tabular" title={p.departure_timezone ?? undefined}>
                    {p.flight_date ? `${p.flight_date} ${p.time}` : p.time}
                  </td>
                  <td className="tabular">
                    <strong className={p.delay >= 30 ? "coral-text" : ""}>+{p.delay}</strong>
                    <span className="muted"> phút</span>
                  </td>
                  <td>
                    <div className="probability">
                      <span className="tabular">{p.probability}%</span>
                      <div>
                        <span
                          className={riskOf(p.probability)}
                          style={{ width: `${p.probability}%` }}
                        />
                      </div>
                    </div>
                  </td>
                  <td>
                    <span className={`risk-badge ${riskOf(p.probability)}`}>
                      <span />
                      {riskLabels[riskOf(p.probability)]}
                    </span>
                  </td>
                  <td>
                    <details className="prediction-inputs">
                      <summary>Xem đầu vào · {p.flight}</summary>
                      {p.model_inputs ? <>
                        <p>Dữ liệu dùng để ước tính số phút trễ và xác suất trễ từ 15 phút.</p>
                        <dl>{Object.entries(p.model_inputs).map(([key, value]) => (
                          <div key={key}><dt>{inputLabels[key] ?? key}</dt><dd>
                            {key.startsWith("is_busy_") ? (value ? "Có" : "Không") : value}
                            {p.weather_defaults_used?.includes(key) && " (mặc định)"}
                          </dd></div>
                        ))}</dl>
                      </> : <p>Lần dự báo này chưa lưu đầy đủ đầu vào của mô hình.</p>}
                      {p.weather_source && <p>Nguồn thời tiết · {p.weather_source} {p.weather_observed_at}</p>}
                      <p>Nguy cơ thấp dưới 30%, trung bình từ 30% đến dưới 60%, cao từ 60%.</p>
                    </details>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="table-footer">
          <div>
            Hiển thị{" "}
            <strong>
              {totalFilteredCount ? startIndex + 1 : 0}–
              {Math.min(startIndex + paginatedPredictions.length, totalFilteredCount)}
            </strong>{" "}
            trên tổng số <strong>{totalFilteredCount}</strong> chuyến bay (Trang {safePage}/
            {totalPages})
          </div>

          <div className="pagination-controls">
            <button
              type="button"
              className="button secondary page-btn"
              disabled={safePage <= 1}
              onClick={() => setCurrentPage(1)}
            >
              « Đầu
            </button>
            <button
              type="button"
              className="button secondary page-btn"
              disabled={safePage <= 1}
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
            >
              ‹ Trước
            </button>

            {pageNumbers.map((p, idx) =>
              p === "..." ? (
                <span key={`ellipsis-${idx}`} className="page-ellipsis">
                  …
                </span>
              ) : (
                <button
                  type="button"
                  key={p}
                  onClick={() => setCurrentPage(p)}
                  aria-current={safePage === p ? "page" : undefined}
                  className={`page-num-btn ${safePage === p ? "active" : ""}`}
                >
                  {p}
                </button>
              )
            )}

            <button
              type="button"
              className="button secondary page-btn"
              disabled={safePage >= totalPages}
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
            >
              Sau ›
            </button>
            <button
              type="button"
              className="button secondary page-btn"
              disabled={safePage >= totalPages}
              onClick={() => setCurrentPage(totalPages)}
            >
              Cuối »
            </button>
          </div>
        </div>
      </section>
    </>
  );
}
