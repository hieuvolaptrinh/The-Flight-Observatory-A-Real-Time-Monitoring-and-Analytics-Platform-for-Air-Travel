"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { CustomSelect } from "../components/custom-select";
import { ChartZoomControls, ChartZoomSelection, useChartViewport } from "../components/chart-viewport";
import { flightDateRange, number } from "../flight-types";
import { apiRequest } from "../api-client";

type Grain = "day" | "week" | "month";
type SeriesRow = { period_start: string; flight_count: number };
type LineResponse = {
  items: SeriesRow[];
  has_more: boolean;
  summary: { ready: boolean; flight_count: number; updated_at?: string; date_from?: string; date_to?: string };
};
type HistogramRow = { bin_start_min: number; bin_end_min: number; flight_count: number };
type ScatterRow = {
  distance_miles: number | null;
  scheduled_elapsed_min: number;
};
type ComponentResponse = {
  grain: Grain;
  items: { period_start: string; trend?: number; seasonal?: number }[];
  hourly_profile?: { hour: number; flight_count: number }[];
  seasonal_period?: number | null;
};
type Correlation = {
  variables: string[];
  matrix: (number | null)[][];
  samples: number[][];
};
type AnalyticsData = {
  line: LineResponse;
  trend: ComponentResponse;
  seasonality: ComponentResponse;
  correlation: Correlation;
  period: string | undefined;
  histogram: HistogramRow[];
  scatter: ScatterRow[];
  moreScatter: boolean;
};

const grains: Record<Grain, string> = { day: "Ngày", week: "Tuần", month: "Tháng" };
const maxPeriodGap: Record<Grain, number> = { day: 1, week: 7, month: 31 };
const variableLabels: Record<string, string> = {
  distance_miles: "Khoảng cách",
  scheduled_elapsed_min: "Thời lượng",
  departure_hour: "Giờ khởi hành",
};

function timePoint(date: string, value: number) {
  return { x: Date.parse(date) / 86_400_000, y: value, label: date };
}

function correlationTone(value: number | null, sameVariable: boolean) {
  if (sameVariable || value === null) return undefined;
  if (value >= 0.5) return "positive";
  if (value <= -0.5) return "negative";
}

async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  return apiRequest<T>("/analytics/" + path, { signal });
}

type DateWindow = { from: string; to: string };
const dayMs = 86_400_000;

function shiftDate(value: string, days: number) {
  return new Date(Date.parse(value) + days * dayMs).toISOString().slice(0, 10);
}

async function load(grain: Grain, selected: string, window: DateWindow | null, signal: AbortSignal): Promise<AnalyticsData> {
  const filters = window ? "&date_from=" + window.from + "&date_to=" + shiftDate(window.to, 1) : "";
  const [line, trend, seasonality, correlation] = await Promise.all([
    read<LineResponse>("line?limit=500&grain=" + grain + filters, signal),
    read<ComponentResponse>("trend?limit=500" + filters, signal),
    read<ComponentResponse>("seasonality?limit=500" + filters, signal),
    read<Correlation>("correlation?limit=500" + filters, signal),
  ]);

  let more = line.has_more;
  while (more) {
    const page = await read<LineResponse>("line?limit=500&grain=" + grain + filters + "&offset=" + line.items.length, signal);
    line.items.push(...page.items);
    more = page.has_more && page.items.length > 0;
  }
  const periods = line.items.filter(row => row.flight_count > 0);
  const period = periods.find(row => row.period_start === selected)?.period_start
    ?? periods.at(-1)?.period_start;
  if (!period || !line.summary.ready) {
    return { line, trend, seasonality, correlation, period, histogram: [], scatter: [], moreScatter: false };
  }

  const query = new URLSearchParams({ grain, period_start: period });
  const [histogram, scatter] = await Promise.all([
    read<{ items: HistogramRow[] }>("histogram?limit=500&" + query + filters, signal),
    read<{ items: ScatterRow[]; has_more: boolean }>("scatter?limit=500&" + query + filters, signal),
  ]);
  return { line, trend, seasonality, correlation, period, histogram: histogram.items,
    scatter: scatter.items, moreScatter: scatter.has_more };
}

function Panel({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <section className="panel analytics-panel">
      <div className="panel-heading">
        <div><h3>{title}</h3><p>{description}</p></div>
      </div>
      {children}
    </section>
  );
}

type PlotProps = {
  points: { x: number; y: number; label: string }[];
  mode?: "line" | "bar" | "scatter";
  label: string;
  xUnit: string;
  yUnit: string;
  filterUnits?: { x: string; y?: string };
  maxGap?: number;
};

const plotArea = { left: 70, top: 33, width: 332, height: 112 };

function Plot(props: PlotProps) {
  const [range, setRange] = useState({ minX: "", maxX: "", minY: "", maxY: "" });
  const ranges = [
    { label: props.filterUnits?.x ?? props.xUnit, min: "minX", max: "maxX" },
    ...(props.mode === "scatter" ? [
      { label: props.filterUnits?.y ?? props.yUnit, min: "minY", max: "maxY" },
    ] as const : []),
  ] as const;
  if (!props.points.length) return <p className="analytics-empty">Chưa đủ dữ liệu cho biểu đồ này.</p>;
  if (!props.mode || props.mode === "line") return <PlotCanvas {...props} />;

  const filtered = props.points.filter(({ x, y }) =>
    (!range.minX || x >= Number(range.minX)) && (!range.maxX || x <= Number(range.maxX)) &&
    (!range.minY || y >= Number(range.minY)) && (!range.maxY || y <= Number(range.maxY)));

  return (
    <div className="chart-layout">
      <div className="analytics-controls chart-filters chart-range-filters" role="group" aria-label={`Lọc · ${props.label}`}>
        {ranges.map(({ label, min, max }) => (
          <div className="analytics-field chart-range-pair" role="group" aria-label={label} key={min}>
            <span>{label}</span>
            <div>
              <input type="number" step="any" placeholder="Từ" aria-label={`${label} từ`} value={range[min]}
                onChange={event => setRange({ ...range, [min]: event.target.value })} />
              <input type="number" step="any" placeholder="Đến" aria-label={`${label} đến`} value={range[max]}
                onChange={event => setRange({ ...range, [max]: event.target.value })} />
            </div>
          </div>
        ))}
        {Object.values(range).some(Boolean) &&
          <button type="button" onClick={() => setRange({ minX: "", maxX: "", minY: "", maxY: "" })}>Xóa lọc</button>}
      </div>
      {filtered.length ? <PlotCanvas key={Object.values(range).join("/")} {...props} points={filtered} />
        : <p className="analytics-empty" role="status">Không có dữ liệu khớp bộ lọc.</p>}
    </div>
  );
}

function PlotCanvas({ points, mode = "line", label, xUnit, yUnit, maxGap = 1 }: PlotProps) {
  const clipId = useId();
  const svgRef = useRef<SVGSVGElement>(null);
  const viewport = useChartViewport(svgRef, plotArea, mode === "scatter", points.length > 1);
  const { view } = viewport;
  const [active, setActive] = useState<{ index: number; left: number; top: number; view: typeof view } | null>(null);

  const xMin = Math.min(...points.map(point => point.x));
  const xRange = Math.max(1, Math.max(...points.map(point => point.x)) - xMin);
  const yMin = Math.min(0, ...points.map(point => point.y));
  const yMax = Math.max(1, ...points.map(point => point.y));
  const barWidth = Math.min(24, 250 / (points.length * view.width));
  const left = xMin + view.left * xRange;
  const right = left + view.width * xRange;
  const top = yMax - view.top * (yMax - yMin);
  const bottom = top - view.height * (yMax - yMin);
  const x = (value: number) => plotArea.left + (value - left) * plotArea.width / (right - left);
  const y = (value: number) => plotArea.top + (top - value) * plotArea.height / (top - bottom);
  const visible = points.flatMap((point, index) => point.x >= left - 1e-8 && point.x <= right + 1e-8 &&
    point.y >= bottom - 1e-8 && point.y <= top + 1e-8 ? [index] : []);
  const crossesYears = points[0].label.slice(0, 4) !== points.at(-1)?.label.slice(0, 4);
  const axisLabel = (point: (typeof points)[number]) => mode === "line"
    ? flightDateRange(point.label, point.label).slice(0, crossesYears ? 10 : 5) : number(point.x);
  const yTicks = [bottom, bottom < 0 && top > 0 ? 0 : (bottom + top) / 2, top];
  const ticks = mode === "scatter" || !visible.length
    ? [left, (left + right) / 2, right].map(value => ({
      x: value, y: 0, label: mode === "line" ? new Date(value * dayMs).toISOString().slice(0, 10) : "",
    }))
    : [...new Set([visible[0], visible[Math.floor(visible.length / 2)], visible[visible.length - 1]])]
      .map(index => points[index]);
  const selected = !viewport.selection && active?.view === view && visible.includes(active.index) ? points[active.index] : null;

  function showPoint(index: number, svg: SVGSVGElement, matrix: DOMMatrix) {
    const point = points[index];
    const bounds = svg.getBoundingClientRect();
    const anchor = new DOMPoint(x(point.x), y(point.y)).matrixTransform(matrix);
    const left = (anchor.x - bounds.left) / bounds.width * 100;
    const top = (anchor.y - bounds.top) / bounds.height * 100;
    setActive(previous => previous?.view === view && previous.index === index && previous.left === left && previous.top === top
      ? previous : { index, left, top, view });
  }

  function selectFromPointer(event: PointerEvent<SVGRectElement>) {
    const svg = svgRef.current;
    const matrix = svg?.getScreenCTM();
    if (!svg || !matrix) return;
    const location = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    let nearest = -1;
    let distance = mode === "scatter" ? 22 : mode === "bar" ? barWidth / 2 + 6 : Infinity;
    visible.forEach(index => {
      const point = points[index];
      const dx = x(point.x) - location.x;
      const candidate = mode === "scatter" ? Math.hypot(dx, y(point.y) - location.y) : Math.abs(dx);
      if (candidate < distance) {
        nearest = index;
        distance = candidate;
      }
    });
    if (nearest === -1) setActive(null);
    else showPoint(nearest, svg, matrix);
  }

  function selectWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      setActive(null);
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const svg = svgRef.current;
    const matrix = svg?.getScreenCTM();
    if (!svg || !matrix || !visible.length) return;
    event.preventDefault();
    const offset = event.key === "ArrowRight" ? 1 : -1;
    const previous = active ? visible.indexOf(active.index) : -1;
    const index = previous >= 0 ? Math.max(0, Math.min(visible.length - 1, previous + offset)) : 0;
    showPoint(visible[index], svg, matrix);
  }

  return (
    <>
    {points.length > 1 && <ChartZoomControls viewport={viewport} label={label} />}
    <div className="analytics-plot-frame" role="group" aria-label={`${label}. Dùng mũi tên trái và phải để xem điểm.`}
      tabIndex={0} onKeyDown={selectWithKeyboard} onBlur={() => setActive(null)}>
      <svg ref={svgRef} className="analytics-plot" viewBox="0 0 450 190" role="img" aria-label={label}
        {...viewport.events}>
        <defs>
          <clipPath id={clipId}><rect className="analytics-line-reveal" x="57" y="26" width="363" height="125" /></clipPath>
        </defs>
        <text x="10" y="16">{yUnit}</text>
        {yTicks.map(value => (
          <g key={value}>
            <line className={value === 0 ? "analytics-baseline" : "analytics-gridline"} x1="57" x2="420" y1={y(value)} y2={y(value)} />
            <text x="52" y={y(value) + 4} textAnchor="end">{number(Math.round(value * 10) / 10)}</text>
          </g>
        ))}
        <g clipPath={`url(#${clipId})`} data-mode={mode} className="analytics-marks">
          {mode === "line" && points.slice(1).map((point, index) => {
            const previous = points[index];
            return point.x - previous.x <= maxGap && (
              <line key={point.x} className="analytics-series-line" x1={x(previous.x)} y1={y(previous.y)}
                x2={x(point.x)} y2={y(point.y)} />
            );
          })}
          {visible.map(index => {
            const point = points[index];
            return mode === "bar" ? (
            <rect key={index} className="analytics-series-mark" x={x(point.x) - barWidth / 2}
              y={y(point.y)} width={barWidth} height={y(0) - y(point.y)} rx="2" data-active={active?.index === index} />
          ) : (
            <circle key={index} className="analytics-series-mark" cx={x(point.x)} cy={y(point.y)} r={mode === "scatter" ? 3 : 2.4} />
            );
          })}
        </g>
        {ticks.map(point => <text key={point.x} x={x(point.x)} y="163" textAnchor="middle">{axisLabel(point)}</text>)}
        <text x="232" y="184" textAnchor="middle">{xUnit}</text>
        {selected && (
          <g className="analytics-plot-highlight">
            <line x1={x(selected.x)} x2={x(selected.x)} y1="32" y2="145" />
            <circle cx={x(selected.x)} cy={y(selected.y)} r="4.5" />
          </g>
        )}
        <rect className="analytics-plot-hit-area" x="57" y="25" width="363" height="128"
          onPointerMove={selectFromPointer} onPointerDown={selectFromPointer} onPointerLeave={() => setActive(null)} />
        <ChartZoomSelection selection={viewport.selection} />
      </svg>
      {active && selected && (
        <div className="analytics-plot-tooltip" role="status" data-below={active.top < 33}
          style={{ left: `clamp(94px, ${active.left}%, calc(100% - 94px))`, top: `${active.top}%` }}>
          {mode === "line"
            ? <><span>{flightDateRange(selected.label, selected.label)}</span><strong>{number(selected.y)} chuyến</strong></>
            : <strong>{selected.label}</strong>}
        </div>
      )}
    </div>
    </>
  );
}

export function AnalyticsView() {
  const [grain, setGrain] = useState<Grain>("day");
  const [selected, setSelected] = useState("");
  const [zoom, setZoom] = useState(0);
  const [correlationVariable, setCorrelationVariable] = useState("");
  const [window, setWindow] = useState<DateWindow | null>(null);
  const [dates, setDates] = useState<DateWindow>({ from: "", to: "" });
  const [dateError, setDateError] = useState("");
  const [loadingCoverage, setLoadingCoverage] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState("");
  const [result, setResult] = useState<{ key: string; data?: AnalyticsData; error?: string }>();
  const key = [grain, selected, window?.from, window?.to, refresh].join("/");
  const data = result?.key === key ? result.data : undefined;
  const failed = result?.key === key && result.error;

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const next = await load(grain, selected, window, controller.signal);
        if (!controller.signal.aborted) setResult({ key, data: next });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ key, error: error instanceof Error ? error.message : "Lỗi Analytics API" });
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(update, 15000);
      }
    }
    void update();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [grain, key, selected, window]);

  const periods = data?.line.items.filter(row => row.flight_count > 0) ?? [];
  const line = zoom === 0 ? periods : periods.slice(-zoom);
  const selectedPeriod = data && selected !== data.period ? "" : selected;
  const summary = data?.line.summary;
  const dateRange = summary?.date_from && summary.date_to
    ? flightDateRange(summary.date_from, new Date(Date.parse(summary.date_to) - 86_400_000).toISOString().slice(0, 10))
    : null;

  function applyDates(next: DateWindow) {
    const span = (Date.parse(next.to) - Date.parse(next.from)) / dayMs + 1;
    if (!(span >= 1 && span <= 1096)) {
      setDateError("Chọn khoảng ngày hợp lệ, tối đa 1.096 ngày.");
      return;
    }
    setDateError("");
    setSelected("");
    setDates(next);
    setWindow(next);
  }

  async function showHistory() {
    setLoadingCoverage(true);
    try {
      const coverage = await read<{ first_date: string | null; last_date: string | null }>(
        "coverage", AbortSignal.timeout(10000),
      );
      if (!coverage.first_date || !coverage.last_date) {
        setDateError("Chưa có lịch sử chuyến bay để hiển thị.");
        return;
      }
      applyDates({
        from: [coverage.first_date, shiftDate(coverage.last_date, -1095)].sort().at(-1)!,
        to: coverage.last_date,
      });
    } catch {
      setDateError("Không đọc được khoảng dữ liệu từ Analytics API.");
    } finally {
      setLoadingCoverage(false);
    }
  }

  async function runAnalysis() {
    setRunning(true);
    setRunError("");
    try {
      await apiRequest("/analytics/run", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(window ? { date_from: window.from, date_to: shiftDate(window.to, 1) } : {}) });
      setRefresh(value => value + 1);
    } catch (error) {
      setRunError(error instanceof Error ? error.message : "Chưa chạy được phân tích.");
    } finally {
      setRunning(false);
    }
  }

  return (
    <section className="analytics-page" aria-label="Phân tích dữ liệu chuyến bay">
      <div className="analytics-toolbar">
        <form className="analytics-controls analytics-date-controls" onSubmit={event => { event.preventDefault(); applyDates(dates); }}>
          <label className="analytics-field">
            <span>Từ ngày</span>
            <input type="date" required max={dates.to || undefined} value={dates.from} onChange={event => setDates({ ...dates, from: event.target.value })} />
          </label>
          <label className="analytics-field">
            <span>Đến ngày</span>
            <input type="date" required min={dates.from || undefined} value={dates.to} onChange={event => setDates({ ...dates, to: event.target.value })} />
          </label>
          <button type="submit">Áp dụng</button>
          <button type="button" disabled={loadingCoverage} onClick={() => void showHistory()}>Xem lịch sử đã lưu</button>
          {window && (
            <button type="button" onClick={() => {
              setWindow(null);
              setDates({ from: "", to: "" });
              setSelected("");
              setDateError("");
            }}>Về khoảng mặc định</button>
          )}
        </form>
        <div className="analytics-controls">
          <div className="analytics-field">
            <span>Gom theo</span>
            <CustomSelect
              size="compact"
              ariaLabel="Gom theo"
              value={grain}
              onChange={value => {
                setGrain(value as Grain);
                setSelected("");
              }}
              options={Object.entries(grains).map(([value, label]) => ({ value, label }))}
            />
          </div>
          <div className="analytics-field">
            <span>Kỳ hiển thị</span>
            <CustomSelect
              size="compact"
              ariaLabel="Khoảng xem đường thời gian"
              value={String(zoom)}
              onChange={value => setZoom(Number(value))}
              options={[
                { value: "0", label: "Toàn bộ" },
                { value: "30", label: "30 kỳ gần nhất" },
                { value: "7", label: "7 kỳ gần nhất" },
              ]}
            />
          </div>
          <div className="analytics-field">
            <span>Kỳ xem chi tiết</span>
            <CustomSelect
              size="compact"
              ariaLabel="Kỳ của histogram và scatter"
              value={selectedPeriod}
              onChange={setSelected}
              options={[
                { value: "", label: "Kỳ mới nhất" },
                ...(!data && selected ? [{ value: selected, label: selected }] : []),
                ...periods.map(({ period_start }) => ({ value: period_start, label: period_start })),
              ]}
            />
          </div>
          <button type="button" onClick={() => setRefresh(value => value + 1)}>Tải lại</button>
          <button type="button" className="analytics-primary-action" disabled={running} onClick={() => void runAnalysis()}>
            {running ? "Đang phân tích…" : "Chạy phân tích"}
          </button>
        </div>
      </div>

      {dateError && <p className="analytics-empty" role="alert">{dateError}</p>}
      {failed && <p className="analytics-empty" role="alert">Không tải được kết quả phân tích. {failed}</p>}
      {runError && <p className="analytics-empty" role="alert">{runError}</p>}
      {!data && !failed && <p className="analytics-empty" role="status">Đang tải kết quả phân tích…</p>}
      {data && !data.line.summary.ready && (
        <p className="analytics-empty" role="status">Chưa có kết quả đã lưu cho khoảng ngày này. Nhấn “Chạy phân tích” để tạo kết quả.</p>
      )}

      {data?.line.summary.ready && (
        <>
          <p className="analytics-status">
            {dateRange && <><strong>Ngày chuyến bay</strong> · {dateRange} · </>}
            {number(data.line.summary.flight_count)} chuyến đã nạp
            {data.line.summary.updated_at && (
              <> · Tổng hợp lúc {new Date(data.line.summary.updated_at).toLocaleString("vi-VN")}</>
            )}
          </p>
          <p className="analytics-status">Kéo để chọn vùng phóng to, Shift + kéo để di chuyển, Ctrl/⌘ + cuộn để zoom, nhấp đúp để đặt lại.</p>
          <section className="analytics-group" aria-labelledby="analytics-time-heading">
            <h2 id="analytics-time-heading">Lưu lượng thay đổi theo thời gian</h2>
            <div className="analytics-charts">
              <Panel title="Số chuyến đã lưu" description={`Mỗi điểm là số chuyến trong một ${grains[grain].toLowerCase()}. Đoạn ngắt là kỳ chưa có bản ghi.`}>
                <Plot key={zoom} label="Đường thời gian số chuyến bay" xUnit="Ngày bắt đầu kỳ" yUnit="Chuyến" maxGap={maxPeriodGap[grain]}
                  points={line.map(row => timePoint(row.period_start, row.flight_count))} />
              </Panel>
              <Panel title="Xu hướng lưu lượng" description={`Đường ước tính cho biết số chuyến đã lưu có xu hướng tăng hay giảm theo ${grains[data.trend.grain].toLowerCase()}.`}>
                <Plot label="Đường xu hướng số chuyến bay" xUnit="Ngày bắt đầu kỳ" yUnit="Chuyến" maxGap={maxPeriodGap[data.trend.grain]}
                  points={data.trend.items.flatMap(row => row.trend == null ? [] : [timePoint(row.period_start, row.trend)])} />
              </Panel>
              {data.seasonality.hourly_profile?.length ? (
                <Panel title="Giờ khởi hành đông chuyến" description="Cột cao hơn là giờ có nhiều chuyến đã lưu hơn, tính theo giờ địa phương tại sân bay đi.">
                  <Plot mode="bar" label="Số chuyến quan sát theo giờ khởi hành" xUnit="Giờ địa phương" yUnit="Chuyến"
                    points={data.seasonality.hourly_profile.map(row => ({
                      x: row.hour, y: row.flight_count, label: row.hour + ":00 · " + number(row.flight_count) + " chuyến",
                    }))} />
                </Panel>
              ) : (
                <Panel title="Nhịp lặp của lưu lượng" description={data.seasonality.seasonal_period
                  ? `Mẫu lặp mỗi ${data.seasonality.seasonal_period} ${grains[data.seasonality.grain].toLowerCase()}. Trên 0 là nhiều chuyến hơn xu hướng, dưới 0 là ít hơn.`
                  : "Cần thêm dữ liệu để nhận diện mẫu tăng giảm lặp lại theo chu kỳ."}>
                  <Plot label="Phần chênh do mùa vụ" xUnit="Ngày bắt đầu kỳ" yUnit="Chênh lệch (chuyến)" maxGap={maxPeriodGap[data.seasonality.grain]}
                    points={data.seasonality.items.flatMap(row =>
                      row.seasonal == null ? [] : [timePoint(row.period_start, row.seasonal)])} />
                </Panel>
              )}
            </div>
          </section>
          <section className="analytics-group" aria-labelledby="analytics-flight-heading">
            <div className="analytics-group-heading">
              <h2>Thời lượng, khoảng cách và tương quan</h2>
              {data.period && <p>Hai biểu đồ đầu xem theo {grains[grain].toLowerCase()}, bắt đầu từ {flightDateRange(data.period, data.period)}.</p>}
            </div>
            <div className="analytics-charts">
              <Panel title="Chuyến bay thường kéo dài bao lâu?" description="Mỗi cột gom các chuyến vào một khoảng 30 phút. Cột cao nhất là khoảng thời lượng phổ biến nhất trong kỳ.">
                <Plot mode="bar" label="Phân bố thời lượng bay" xUnit="Mốc bắt đầu khoảng (phút)" yUnit="Chuyến"
                  filterUnits={{ x: "Thời lượng (phút)" }}
                  points={data.histogram.map(row => ({ x: row.bin_start_min, y: row.flight_count,
                    label: row.bin_start_min + "–" + row.bin_end_min + " phút · " + number(row.flight_count) + " chuyến" }))} />
              </Panel>
              <Panel title="Bay xa hơn thì mất bao lâu?" description={"Mỗi chấm là một chuyến. Sang phải là bay xa hơn, lên cao là bay lâu hơn."
                + (data.moreScatter ? " Hiển thị 500 chuyến đầu kỳ." : "")}>
                <Plot mode="scatter" label="Khoảng cách và thời lượng của từng chuyến" xUnit="Khoảng cách (dặm)" yUnit="Phút"
                  filterUnits={{ x: "Cự ly (dặm)", y: "Thời lượng (phút)" }}
                  points={data.scatter.flatMap(row => row.distance_miles == null ? [] :
                    [{ x: row.distance_miles, y: row.scheduled_elapsed_min,
                      label: number(row.distance_miles) + " dặm · " + number(row.scheduled_elapsed_min) + " phút" }])} />
              </Panel>
              <Panel title="Các chỉ số liên hệ thế nào?" description="Ma trận Pearson dùng toàn bộ khoảng ngày đang lọc. Đọc ở ô giao nhau giữa hai chỉ số.">
                {data.correlation.variables.length > 0 ? (
                  <>
                    <div className="analytics-controls chart-filters">
                      <div className="analytics-field">
                        <span>Chỉ số đối chiếu</span>
                        <CustomSelect size="compact" ariaLabel="Lọc chỉ số tương quan"
                          value={data.correlation.variables.includes(correlationVariable) ? correlationVariable : ""}
                          onChange={setCorrelationVariable}
                          options={[{ value: "", label: "Tất cả chỉ số" }, ...data.correlation.variables.map(value => ({
                            value, label: variableLabels[value] ?? value,
                          }))]} />
                      </div>
                    </div>
                    <div className="table-scroll"><table className="analytics-matrix">
                      <thead><tr><th scope="col">Chỉ số</th>{data.correlation.variables.map(variable =>
                        <th scope="col" key={variable}>{variableLabels[variable] ?? variable}</th>)}</tr></thead>
                      <tbody>{data.correlation.variables.map((variable, row) => (
                        (!data.correlation.variables.includes(correlationVariable) || correlationVariable === variable) &&
                        <tr key={variable}>
                          <th scope="row">{variableLabels[variable] ?? variable}</th>
                          {data.correlation.matrix[row].map((value, col) => (
                            <td key={col} tabIndex={0} title={number(data.correlation.samples[row][col]) + " mẫu"}
                              data-correlation={correlationTone(value, row === col)}>
                              {value == null ? "—" : value.toFixed(2).replace(".", ",")}
                            </td>
                          ))}
                        </tr>
                      ))}</tbody>
                    </table></div>
                    <ul className="analytics-correlation-key" aria-label="Cách đọc hệ số tương quan">
                      <li data-correlation="positive"><strong>Gần +1</strong> Cùng chiều</li>
                      <li><strong>Gần 0</strong> Ít liên hệ tuyến tính</li>
                      <li data-correlation="negative"><strong>Gần −1</strong> Ngược chiều</li>
                    </ul>
                  </>
                ) : <p className="analytics-empty">Chưa có dữ liệu tương quan.</p>}
              </Panel>
            </div>
          </section>
        </>
      )}
    </section>
  );
}
