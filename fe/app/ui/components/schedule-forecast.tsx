"use client";

import { useEffect, useState } from "react";
import { number } from "../flight-types";
import { apiRequest } from "../api-client";

type ForecastScope = { airports: string[]; timezone: string };

type Forecast = { snapshot_only?: boolean } & (
  | { ready: false; forecast_date: string; scope: ForecastScope; observed_days: number; required_days: number }
  | {
    ready: true;
    forecast_date: string;
    payload: {
      predicted_flight_count: number;
      classification: "high" | "low";
      classification_threshold: number;
      explanation: string;
      scope: ForecastScope;
      observed_days: number;
      provisional: boolean;
      history?: { date: string; flight_count: number }[];
    };
  });

async function requestForecast(method: "GET" | "POST", signal: AbortSignal): Promise<Forecast> {
  return apiRequest<Forecast>("/analytics/forecast", { method, signal });
}

export function ScheduleForecast() {
  const [request, setRequest] = useState({ method: "GET" as "GET" | "POST" });
  const [result, setResult] = useState<{ request: typeof request; forecast?: Forecast; error?: string }>();
  const forecast = result?.request === request ? result.forecast : undefined;
  const error = result?.request === request ? result.error : undefined;
  const pending = result?.request !== request;
  const scope = forecast?.ready ? forecast.payload.scope : forecast?.scope;
  const needsHistory = forecast?.ready === false && forecast.observed_days < forecast.required_days;

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function update(method: "GET" | "POST") {
      try {
        const next = await requestForecast(method, controller.signal);
        if (!controller.signal.aborted) setResult({ request, forecast: next });
      } catch (error) {
        if (!controller.signal.aborted) {
          setResult({ request, error: error instanceof Error ? error.message : "Lỗi khi gọi Analytics API." });
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void update("GET"), 60_000);
      }
    }
    void update(request.method);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [request]);

  return (
    <section className="panel analytics-panel schedule-forecast" aria-label="Dự báo lưu lượng ngày kế tiếp">
      <div className="panel-heading">
        <div>
          <h2>{forecast?.snapshot_only ? "Dự báo lưu lượng đã lưu" : "Dự báo lưu lượng ngày mai"}</h2>
          {scope && <p>Sân bay khởi hành {scope.airports.join(", ")} · Múi giờ {scope.timezone}</p>}
        </div>
        <div className="analytics-controls">
          <button type="button" disabled={pending} onClick={() => setRequest({ method: "GET" })}>Tải lại</button>
          {!forecast?.snapshot_only && <button type="button" className="analytics-primary-action"
            disabled={pending || forecast?.ready === true || needsHistory} onClick={() => setRequest({ method: "POST" })}>
            Tạo dự báo
          </button>}
        </div>
      </div>
      {forecast?.ready && forecast.payload.provisional && (
        <p><strong>Dự báo sơ bộ</strong> · Dựa trên {forecast.payload.observed_days} ngày có dữ liệu.</p>
      )}
      {forecast?.ready && (
        <dl className="schedule-forecast-summary">
          <div><dt>Ngày dự báo</dt><dd>{forecast.forecast_date}</dd></div>
          <div><dt>Số chuyến dự báo</dt><dd>{number(forecast.payload.predicted_flight_count)}</dd></div>
          <div>
            <dt>Mức lưu lượng</dt>
            <dd>{forecast.payload.classification === "high" ? "Cao" : "Thấp"}</dd>
          </div>
        </dl>
      )}
      {forecast?.ready && (
        <>
          <p>Ngưỡng mức cao là trung vị của số chuyến theo ngày ({forecast.payload.classification_threshold} chuyến). {forecast.payload.explanation}</p>
          <details>
            <summary>Lịch sử dùng để dự báo · {forecast.payload.observed_days} ngày</summary>
            {forecast.payload.history ? <table>
              <thead><tr><th>Ngày</th><th>Chuyến khởi hành</th></tr></thead>
              <tbody>{forecast.payload.history.map(row => <tr key={row.date}><td>{row.date}</td><td>{number(row.flight_count)}</td></tr>)}</tbody>
            </table> : <p>Bản dự báo này chưa lưu số chuyến của từng ngày.</p>}
          </details>
        </>
      )}
      {pending && <p role="status">{request.method === "POST" ? "Đang tạo dự báo…" : "Đang tải dự báo…"}</p>}
      {error && <p role="alert">Không lấy được dự báo. {error}</p>}
      {forecast && !forecast.ready && (
        <p role="status">
          {forecast.snapshot_only ? "Chưa có dự báo lưu lượng trong bản sao demo."
            : `Chưa có dự báo cho ngày ${forecast.forecast_date}.`}
          {!forecast.snapshot_only && needsHistory && ` Đã có ${forecast.observed_days}/${forecast.required_days} ngày dữ liệu cần thiết.`}
        </p>
      )}
    </section>
  );
}
