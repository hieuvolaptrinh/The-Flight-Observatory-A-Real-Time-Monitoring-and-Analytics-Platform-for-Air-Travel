"use client";

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { apiRequest } from "../api-client";
import { number, type ServerFlightMeta } from "../flight-types";

type BatchAction = "updated" | "inserted" | "unchanged";
type EstimateField = "dep_estimated" | "arr_estimated";
type ScheduleEstimates = Partial<Record<EstimateField, string | null>> & {
  previous_estimates?: Partial<Record<EstimateField, string | null>>;
};

type Poll = {
  batch: { batch_id: string; fetched_at: string; created_at: string; inserted_count: number; updated_count: number } | null;
  raw: (ScheduleEstimates & {
    raw_id: number;
    airline_iata: string | null;
    flight_number: string | null;
    dep_iata: string | null;
    arr_iata: string | null;
    dep_time: string | null;
    arr_time: string | null;
    processing_status: string;
  })[];
  processed: (ScheduleEstimates & {
    flight_key: string;
    flight_code: string;
    origin: string;
    dest: string;
    fl_date: string;
    crs_dep_time: string | null;
    crs_arr_time: string | null;
    arr_time?: string | null;
    distance: number | null;
    delay_minutes: number | null;
    batch_action?: BatchAction | null;
  })[];
};

const pageSize = 5;
const route = (origin: string | null, dest: string | null) => origin && dest ? `${origin} → ${dest}` : "—";

function ScheduleTime({ scheduled, flight, field }: {
  scheduled: string | null;
  flight: ScheduleEstimates;
  field: EstimateField;
}) {
  const estimated = flight[field];
  const previous = flight.previous_estimates?.[field];
  const changed = previous !== undefined;
  const display = (value?: string | null) => {
    if (value && scheduled?.slice(0, 10) === value.slice(0, 10) && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(value)) {
      return value.slice(11, 16);
    }
    return value ?? "—";
  };

  return (
    <>
      <span className="overview-scheduled-time">{scheduled ?? "—"}</span>
      {(estimated || changed) && (
        <span className="overview-estimated-time" data-changed={changed}>
          Dự kiến {changed && <><del>{display(previous)}</del> → </>}{display(estimated)}
        </span>
      )}
    </>
  );
}

function PollTable({ title, columns, rows }: {
  title: string;
  columns: string[];
  rows: { id: string | number; values: ReactNode[]; action?: BatchAction | null }[];
}) {
  const [page, setPage] = useState(0);
  const start = page * pageSize;

  return (
    <section className="panel overview-poll-table" aria-label={title}>
      <div className="panel-heading"><h3>{title}</h3><span>{number(rows.length)} dòng</span></div>
      {rows.length ? <>
        <div className="table-scroll"><table>
          <thead><tr>{columns.map(column => <th key={column}>{column}</th>)}</tr></thead>
          <tbody>{rows.slice(start, start + pageSize).map(row => (
            <tr key={row.id} data-batch-action={row.action ?? undefined}>
              {row.values.map((value, index) => (
                <td key={columns[index]}>
                  {value ?? "—"}
                  {index === 0 && (row.action === "updated" || row.action === "inserted") && (
                    <span className="overview-flight-change">{row.action === "updated" ? "Đã đổi" : "Mới"}</span>
                  )}
                </td>
              ))}
            </tr>
          ))}</tbody>
        </table></div>
        <div className="table-footer">
          <span>{start + 1}–{Math.min(start + pageSize, rows.length)} / {number(rows.length)}</span>
          <div className="pagination-controls">
            <button type="button" className="button secondary" disabled={page === 0}
              onClick={() => setPage(value => value - 1)}>‹ Trước</button>
            <button type="button" className="button secondary" disabled={start + pageSize >= rows.length}
              onClick={() => setPage(value => value + 1)}>Sau ›</button>
          </div>
        </div>
      </> : <p>Chưa có bản ghi trong lượt này.</p>}
    </section>
  );
}

export function IngestionOverview({ jobRunning, lastFlightBatch, retryFlightStats, refreshFlightStats }: {
  jobRunning: boolean;
  lastFlightBatch: ServerFlightMeta["last_batch"];
  retryFlightStats: boolean;
  refreshFlightStats: () => Promise<void>;
}) {
  const [poll, setPoll] = useState<Poll>();
  const [failed, setFailed] = useState(false);
  const [freshBatchId, setFreshBatchId] = useState<string>();
  const observedBatchId = useRef<string | null>(undefined);

  const refreshForBatch = useEffectEvent(async (batch: Poll["batch"]) => {
    const statsBatchTime = lastFlightBatch?.created_at;
    const hasNewBatch = batch && batch.batch_id !== lastFlightBatch?.batch_id &&
      (!statsBatchTime || Date.parse(batch.created_at) >= Date.parse(statsBatchTime));

    if (retryFlightStats || (lastFlightBatch !== undefined && hasNewBatch)) {
      await refreshFlightStats();
    }
  });

  useEffect(() => {
    if (jobRunning) return;
    const request = new AbortController();
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const data = await apiRequest<Poll>("/ingestion/poll/latest", { signal: request.signal });
        if (request.signal.aborted) return;
        const batchId = data.batch?.batch_id ?? null;
        if (batchId && observedBatchId.current !== undefined && batchId !== observedBatchId.current) {
          setFreshBatchId(batchId);
        }
        observedBatchId.current = batchId;
        setPoll(data);
        setFailed(false);
        await refreshForBatch(data.batch);
      } catch {
        if (!request.signal.aborted) setFailed(true);
      } finally {
        loading = false;
      }
    }
    void load();
    const timer = setInterval(() => void load(), 20000);
    return () => { request.abort(); clearInterval(timer); };
  }, [jobRunning]);

  const freshBatch = Boolean(freshBatchId && freshBatchId === poll?.batch?.batch_id);
  const changedCount = poll?.processed.filter(row => row.batch_action === "updated").length ?? 0;
  const unchangedCount = poll?.processed.filter(row => row.batch_action === "unchanged").length ?? 0;
  const classified = poll?.processed.some(row => row.batch_action);

  return (
    <section className="overview-ingestion" aria-label="Lượt thu thập AirLabs">
      <div className="panel-heading">
        <div>
          <h2>Lượt thu thập AirLabs gần nhất</h2>
          {poll?.batch && <p>Ghi xong lúc <time dateTime={poll.batch.created_at}>
            {new Date(poll.batch.created_at).toLocaleString("vi-VN")}
          </time></p>}
        </div>
        <div role="status" aria-atomic="true">
          {(jobRunning || poll?.batch) && (
            <span key={jobRunning ? "running" : poll?.batch?.batch_id}
              className="overview-ingestion-state" data-state={jobRunning ? "running" : "complete"} data-fresh={freshBatch}>
              <span aria-hidden="true" />
              {jobRunning ? "Đang thu thập lịch bay" : freshBatch ? "Đã nhận lượt mới" : "Đã thu thập"}
            </span>
          )}
        </div>
      </div>
      {failed && <p role="alert">Chưa cập nhật được lượt thu thập.</p>}
      {!poll && !failed && <p role="status">Đang tải dữ liệu thu thập…</p>}
      {poll?.batch === null && <p role="status">Đang chờ lượt AirLabs đầu tiên ghi xong.</p>}
      {poll?.batch && <>
      <p className="analytics-status">
        {number(poll.raw.filter(row => row.processing_status === "duplicate").length)} dòng trùng ·{" "}
        {number(poll.raw.filter(row => row.processing_status === "rejected").length)} dòng không hợp lệ ·{" "}
        {number(poll.batch.inserted_count)} chuyến thêm mới · {classified
          ? <>{number(changedCount)} chuyến thay đổi · {number(unchangedCount)} chuyến giữ nguyên</>
          : <>{number(poll.batch.updated_count)} chuyến ghi lại</>}
      </p>
      <div className="overview-poll-grid" data-fresh={freshBatch} key={poll.batch.batch_id}>
        <PollTable title="Dữ liệu nhận từ AirLabs" columns={["Chuyến", "Tuyến", "Khởi hành", "Đến"]}
          rows={poll.raw.map(row => ({ id: row.raw_id, values: [
            [row.airline_iata, row.flight_number].filter(Boolean).join(" ") || null,
            route(row.dep_iata, row.arr_iata),
            <ScheduleTime key="departure" scheduled={row.dep_time} flight={row} field="dep_estimated" />,
            <ScheduleTime key="arrival" scheduled={row.arr_time} flight={row} field="arr_estimated" />,
          ] }))} />
        <PollTable title="Chuyến đã xử lý và đưa vào sử dụng" columns={["Chuyến", "Tuyến", "Khởi hành", "Đến", "Cự ly", "Độ trễ"]}
          rows={poll.processed.map(row => ({ id: row.flight_key, action: row.batch_action, values: [
            row.flight_code, route(row.origin, row.dest),
            <ScheduleTime key="departure" scheduled={row.crs_dep_time ? `${row.fl_date} ${row.crs_dep_time}` : null} flight={row} field="dep_estimated" />,
            <ScheduleTime key="arrival" scheduled={row.arr_time ?? row.crs_arr_time} flight={row} field="arr_estimated" />,
            row.distance == null ? null : `${number(Math.round(row.distance))} dặm`,
            row.delay_minutes == null ? "Chưa có" : `${number(row.delay_minutes)} phút`,
          ] }))} />
      </div>
      </>}
    </section>
  );
}
