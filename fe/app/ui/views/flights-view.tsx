"use client";

import { type ReactNode, useRef, useState } from "react";

import FlightRadarMap from "../flight-radar-map";
import {
  CLUSTER_COLORS,
  ClusterAssignment,
  ClusterCentroid,
  ClusteringMeta,
  FlightItem,
  RawFlightItem,
  flightRouteKey,
  number,
  statusBadgeClass,
  statusLabels,
} from "../flight-types";
import { CustomSelect } from "../components/custom-select";
import { Icon } from "../components/icons";
import { Metric } from "../components/metric-card";
import { PcaScatterChart } from "../components/pca-scatter-chart";
import { ClusterChartFilters, filterClusterAssignments } from "../components/cluster-chart-filters";
import { FlightDataComparison } from "../components/data-comparison";

interface FlightsViewProps {
  filters: ReactNode;
  apiMode: "gateway" | "ingestion" | "demo";
  apiReady: boolean | null;
  totalFilteredCount: number;
  batchMeta: {
    total_stored?: number;
    window_start?: number;
    window_end?: number;
    inserted_count?: number;
    duplicate_count?: number;
  } | null;
  flightsOnTimeCount: number;
  flightsDelayedCount: number;
  flightsDelayRate: number;
  flightsAvgDelay: number;
  flightsAvgDistance: number;
  statusCounts: Record<FlightItem["delay_status"], number>;
  clusteringMeta: ClusteringMeta | null;
  mapFlights: FlightItem[];
  selectedFlightKey: string | null;
  setSelectedFlightKey: (updater: string | null | ((prev: string | null) => string | null)) => void;
  setAirport: (updater: string | ((prev: string) => string)) => void;
  autoPollEnabled: boolean;
  setAutoPollEnabled: (updater: boolean | ((prev: boolean) => boolean)) => void;
  routeClusterMap: Record<string, ClusterAssignment>;
  selectedClusterId: number | null;
  setSelectedClusterId: (id: number | null) => void;
  centroids: ClusterCentroid[];
  clusterAssignments: ClusterAssignment[];
  flightStatus: string;
  setFlightStatus: (val: string) => void;
  carrier: string;
  setCarrier: (val: string) => void;
  carrierDelayBars: { code: string; avg_delay: number; flight_count: number }[];
  sort: string;
  setSort: (val: string) => void;
  paginatedFlights: FlightItem[];
  startIndex: number;
  safePage: number;
  totalPages: number;
  pageNumbers: (number | "...")[];
  setCurrentPage: (updater: number | ((prev: number) => number)) => void;
  dataLayer: "cleaned" | "raw";
  setDataLayer: (layer: "cleaned" | "raw") => void;
  rawFlights: RawFlightItem[];
  rawLoading: boolean;
  rawCursor: number;
  setRawCursor: (updater: number | ((prev: number) => number)) => void;
  rawTotal: number;
  rawPageSize: number;
  notify: (msg: string) => void;
}

const SORT_OPTIONS = [
  { value: "time", label: "Sắp xếp: Giờ khởi hành" },
  { value: "delay", label: "Sắp xếp: Độ trễ giảm dần" },
  { value: "distance", label: "Sắp xếp: Cự ly giảm dần" },
];

export function FlightsView({
  filters,
  apiMode,
  apiReady,
  totalFilteredCount,
  batchMeta,
  flightsOnTimeCount,
  flightsDelayedCount,
  flightsDelayRate,
  flightsAvgDelay,
  flightsAvgDistance,
  statusCounts,
  clusteringMeta,
  mapFlights,
  selectedFlightKey,
  setSelectedFlightKey,
  setAirport,
  autoPollEnabled,
  setAutoPollEnabled,
  routeClusterMap,
  selectedClusterId,
  setSelectedClusterId,
  centroids,
  clusterAssignments,
  flightStatus,
  setFlightStatus,
  carrier,
  setCarrier,
  carrierDelayBars,
  sort,
  setSort,
  paginatedFlights,
  startIndex,
  safePage,
  totalPages,
  pageNumbers,
  setCurrentPage,
  dataLayer,
  setDataLayer,
  rawFlights,
  rawLoading,
  rawCursor,
  setRawCursor,
  rawTotal,
  rawPageSize,
  notify,
}: FlightsViewProps) {
  const [comparisonId, setComparisonId] = useState<number | null>(null);
  const [clusterSearch, setClusterSearch] = useState("");
  const clusterQuery = clusterSearch.trim().toLocaleLowerCase("vi-VN");
  const filteredRoutes = filterClusterAssignments(clusterAssignments, selectedClusterId, clusterQuery);
  const radarStage = useRef<HTMLDivElement>(null);
  return (
    <>
      <div className="radar-stage" ref={radarStage}>
        <FlightRadarMap
          flights={mapFlights}
          selectedFlightKey={selectedFlightKey}
          onSelectFlight={f => setSelectedFlightKey(f ? f.flight_key : null)}
          onQuickFilterAirport={code => {
            setAirport(prev => (prev === code ? "all" : code));
            notify(`Đã lọc nhanh theo sân bay đi: ${code}`);
          }}
          autoPollEnabled={autoPollEnabled}
          onToggleAutoPoll={() => setAutoPollEnabled(v => !v)}
          apiMode={apiMode}
          totalMatchedCount={totalFilteredCount}
          routeClusterMap={routeClusterMap}
          selectedClusterId={selectedClusterId}
        />
      </div>
      {filters}
      {apiMode !== "demo" && apiReady === false && (
        <section className="forecast-banner">
          <span className="banner-icon">
            <Icon name="alert" size={24} />
          </span>
          <div>
            <h2>Database hiện đang trống (chưa có dữ liệu chuyến bay).</h2>
            <p>
              Dữ liệu sẽ xuất hiện sau khi backend hoàn thành lượt nạp tự động.
            </p>
          </div>
        </section>
      )}

      {/* 4 COMPACT KPI METRICS */}
      <section className="metrics metrics-strip" aria-label="Chỉ số chuyến bay">
        <Metric
          title="Tổng chuyến bay khớp lọc"
          value={totalFilteredCount}
          unit="chuyến"
          icon="plane"
          note={
            batchMeta?.window_start !== undefined
              ? `Đang theo dõi ${number(batchMeta.total_stored ?? 0)} chuyến bay`
              : "Dữ liệu vận hành cập nhật thời gian thực"
          }
        />
        <Metric
          title="Đúng giờ (< 15 phút)"
          value={flightsOnTimeCount}
          unit={`(${(totalFilteredCount ? 100 - flightsDelayRate : 0).toFixed(1)}%)`}
          icon="check"
          note="Khởi hành đúng giờ hoặc trễ dưới 15 phút"
          color="teal"
        />
        <Metric
          title="Chuyến bay trễ (≥ 15 phút)"
          value={flightsDelayedCount}
          unit={`(${flightsDelayRate.toFixed(1)}%)`}
          icon="alert"
          note={`Trễ nhẹ: ${statusCounts.moderate_delay} · Trễ nặng: ${statusCounts.severe_delay}`}
          color="coral"
        />
        <Metric
          title="Độ trễ TB & Phân cụm K-Means"
          value={flightsAvgDelay}
          decimals={1}
          unit="phút"
          icon="cluster"
          note={`Cự ly TB: ${number(Math.round(flightsAvgDistance))} dặm · ${clusteringMeta?.total_airports ?? 0} sân bay đã phân cụm`}
          color="purple"
        />
      </section>

      {/* SERVER-SIDE SQL FLIGHTS TABLE WITH K-MEANS CLUSTERS & RAW DATA LAYER */}
      <section className="panel predictions-panel radar-flights-table">
        <div className="panel-heading">
          <div>
            <h2>
              {dataLayer === "raw" ? "Dữ liệu thô từ API " : "Dữ liệu chuyến bay đã xử lý "}
              <span className="count-pill">
                {dataLayer === "raw" ? `${rawTotal.toLocaleString()} dòng` : totalFilteredCount}
              </span>
            </h2>
            <p>
              {dataLayer === "raw"
                ? "Lịch sử các lần lấy AirLabs; bộ lọc chuyến bay phía trên chỉ áp dụng cho chế độ đã xử lý"
                : "Danh sách chuyến đã lưu · Độ trễ tính theo giờ khởi hành thực tế"}
            </p>
          </div>
          <div className="table-tools">
            <div className="data-layer-toggle" role="group" aria-label="Chọn tầng dữ liệu">
              <button
                type="button"
                className={`data-layer-btn ${dataLayer === "cleaned" ? "active" : ""}`}
                onClick={() => setDataLayer("cleaned")}
                title="Dữ liệu đã chuẩn hóa trong bảng analytics.ingested_flights"
              >
                <Icon name="check" size={13} />
                Đã chuẩn hóa (Cleaned DB)
              </button>
              <button
                type="button"
                className={`data-layer-btn ${dataLayer === "raw" ? "raw-active" : ""}`}
                onClick={() => setDataLayer("raw")}
                title="Snapshot API đã lưu, không gọi lại nhà cung cấp"
              >
                <Icon name="cluster" size={13} />
                Snapshot AirLabs
              </button>
            </div>

            {dataLayer === "cleaned" && (
              <CustomSelect
                ariaLabel="Sắp xếp"
                size="compact"
                value={sort}
                onChange={setSort}
                options={SORT_OPTIONS}
              />
            )}
          </div>
        </div>

        {dataLayer === "raw" && (
          <div className="raw-db-banner">
            <span className="raw-db-badge">BRONZE LAYER · RAW DB</span>
            <div>
              <strong>Dữ liệu thô từ API, trước khi làm sạch</strong>
              <span>
                {" "}— Giữ từng lần lấy dữ liệu, gồm cả bản ghi trùng và bản ghi bị loại khi xử lý.
              </span>
            </div>
          </div>
        )}

        {comparisonId !== null && <FlightDataComparison rawId={comparisonId} onClose={() => setComparisonId(null)} />}
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Bảng chuyến bay">
          {dataLayer === "raw" ? (
            <table>
              <thead>
                <tr>
                  <th>MÃ THÔ (RAW ID)</th>
                  <th>NGÀY BAY</th>
                  <th>HÃNG BAY & SỐ HIỆU</th>
                  <th>TÀU BAY (TAIL)</th>
                  <th>HÀNH TRÌNH THÔ (ORIGIN → DEST)</th>
                  <th>GIỜ ĐI (CRS)</th>
                  <th>GIỜ ĐẾN (CRS)</th>
                  <th>CỰ LY / THỜI LƯỢNG</th>
                  <th>TRẠNG THÁI</th>
                </tr>
              </thead>
              <tbody>
                {rawLoading ? (
                  <tr>
                    <td colSpan={9} style={{ textAlign: "center", padding: "40px", color: "var(--muted)" }}>
                      Đang tải dữ liệu thô từ API...
                    </td>
                  </tr>
                ) : (
                  rawFlights.map((r, i) => (
                    <tr key={r.RAW_ID || `raw-${i}`}>
                      <td>
                        <button type="button" className="button secondary" onClick={() => setComparisonId(r.RAW_ID)}>
                          #{r.RAW_ID} · So sánh
                        </button><small className="muted"> (Dòng {r.ROW_NUMBER})</small>
                      </td>
                      <td className="tabular">{r.FL_DATE}</td>
                      <td>
                        <span className={`airline-mark airline-${r.OP_UNIQUE_CARRIER || "AA"}`}>{r.OP_UNIQUE_CARRIER}</span>
                        <strong>{r.OP_CARRIER_FL_NUM}</strong>
                      </td>
                      <td><code>{r.TAIL_NUM || "—"}</code></td>
                      <td>
                        <span className="route">
                          <strong>{r.ORIGIN || "—"}</strong>
                          <Icon name="arrow" size={14} />
                          <strong>{r.DEST || "—"}</strong>
                        </span>
                      </td>
                      <td className="tabular">
                        <code>{r.CRS_DEP_TIME}</code> <small className="muted">(text thô)</small>
                      </td>
                      <td className="tabular">
                        <code>{r.CRS_ARR_TIME}</code>
                      </td>
                      <td className="tabular">
                        {r.DISTANCE ? `${r.DISTANCE} dặm` : "—"} / {r.CRS_ELAPSED_TIME ? `${r.CRS_ELAPSED_TIME}p` : "—"}
                      </td>
                      <td>
                        <span className="raw-tag">{r.processing_status === "processed" ? "Đã xử lý"
                          : r.processing_status === "rejected" ? "Bị loại"
                          : r.processing_status === "duplicate" ? "Trùng lặp" : "Chờ xử lý"}</span>
                        {r.processing_error && <small className="muted">{r.processing_error}</small>}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>CHUYẾN BAY</th>
                  <th>TÀU BAY (TAIL)</th>
                  <th>NGÀY BAY</th>
                  <th>HÀNH TRÌNH</th>
                  <th>CỤM K-MEANS (TUYẾN BAY)</th>
                  <th>GIỜ ĐI / ĐẾN (CRS)</th>
                  <th>CỰ LY / THỜI GIAN</th>
                  <th>MỨC ĐỘ DELAY</th>
                  <th>TRẠNG THÁI</th>
                </tr>
              </thead>
              <tbody>
                {paginatedFlights.map(f => {
                  const badge = statusBadgeClass[f.delay_status];
                  const isRowSelected = selectedFlightKey === f.flight_key;
                  const routeCluster = routeClusterMap[flightRouteKey(f)];
                  return (
                    <tr
                      key={f.flight_key}
                      onClick={() =>
                        setSelectedFlightKey(prev =>
                          prev === f.flight_key ? null : f.flight_key
                        )
                      }
                      className={isRowSelected ? "selected-row" : ""}
                      style={{ cursor: "pointer" }}
                      title="Nhấn để định vị máy bay này trên Bản đồ Radar"
                    >
                      <td>
                        <span className={`airline-mark airline-${f.op_unique_carrier}`}>
                          {f.op_unique_carrier}
                        </span>
                        <button type="button" className="radar-flight-link"
                          aria-label={`Xem chuyến ${f.flight_code} trên radar`}
                          onClick={event => {
                            event.stopPropagation();
                            setSelectedFlightKey(f.flight_key);
                            radarStage.current?.scrollIntoView({
                              behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
                            });
                          }}>
                          {f.flight_code}
                        </button>
                        <details onClick={event => event.stopPropagation()}>
                          <summary>Xem dữ liệu đã xử lý</summary>
                          <pre className="processed-flight-json">{JSON.stringify(f, null, 2)}</pre>
                        </details>
                      </td>
                      <td className="tabular">{f.tail_num || "—"}</td>
                      <td className="tabular">{f.fl_date}</td>
                      <td>
                        <span className="route">
                          <strong>{f.origin}</strong>
                          <Icon name="arrow" size={14} />
                          <strong>{f.dest}</strong>
                        </span>
                      </td>
                      <td>
                        {routeCluster ? (
                          <span
                            className="cluster-pill-tag"
                            style={{
                              borderColor: CLUSTER_COLORS[routeCluster.cluster_id] || "#38bdf8",
                              color: CLUSTER_COLORS[routeCluster.cluster_id] || "#38bdf8",
                            }}
                          >
                            <i
                              style={{
                                background: CLUSTER_COLORS[routeCluster.cluster_id] || "#38bdf8",
                              }}
                            />
                            Cụm {routeCluster.cluster_id} · {routeCluster.short_label}
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="tabular">
                        {f.crs_dep_time} <span className="muted">→</span> {f.crs_arr_time}
                      </td>
                      <td className="tabular">
                        {f.distance == null ? "—" : number(Math.round(f.distance))}{" "}
                        <span className="muted">dặm ({f.crs_elapsed_time == null ? "—" : Math.round(f.crs_elapsed_time)}p)</span>
                      </td>
                      <td className="tabular">
                        <strong className={(f.delay_minutes ?? 0) >= 15 ? "coral-text" : ""}>
                          {f.delay_minutes == null ? "—" : `${f.delay_minutes > 0 ? "+" : ""}${f.delay_minutes}`}
                        </strong>
                        <span className="muted"> phút</span>
                      </td>
                      <td>
                        <span className={`risk-badge ${badge}`}>
                          <span />
                          {statusLabels[f.delay_status]}{f.delay_kind === "estimated" ? " · Ước tính" : ""}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          {dataLayer === "cleaned" && !paginatedFlights.length && (
            <div className="empty-state">
              <Icon name="search" size={28} />
              <h3>Không có chuyến bay phù hợp</h3>
              <p>
                {apiMode !== "demo" && apiReady === false
                  ? "Chưa có dữ liệu chuyến bay. Hãy đợi lượt nạp tự động."
                  : "Thử từ khóa tìm kiếm khác hoặc đặt lại bộ lọc."}
              </p>
            </div>
          )}
        </div>

        {dataLayer === "raw" ? (
          <div className="table-footer">
            <div>
              Hiển thị dòng thô{" "}
              <strong>
                {rawCursor + 1}–{Math.min(rawCursor + rawFlights.length, rawTotal)}
              </strong>{" "}
              trên tổng số <strong>{rawTotal.toLocaleString()}</strong> dòng thô trong database (<code>live_flight_details</code> · Keyset Seek)
            </div>

            <div className="pagination-controls">
              <button
                type="button"
                className="button secondary page-btn"
                disabled={rawCursor <= 0 || rawLoading}
                onClick={() => setRawCursor(0)}
              >
                « Về đầu (Dòng 1)
              </button>
              <button
                type="button"
                className="button secondary page-btn"
                disabled={rawCursor <= 0 || rawLoading}
                onClick={() => setRawCursor(Math.max(0, rawCursor - rawPageSize))}
              >
                ‹ Trước {rawPageSize} dòng
              </button>
              <button
                type="button"
                className="button secondary page-btn"
                disabled={rawCursor + rawPageSize >= rawTotal || rawLoading}
                onClick={() => setRawCursor(rawCursor + rawPageSize)}
              >
                Kế tiếp {rawPageSize} dòng ›
              </button>
            </div>
          </div>
        ) : (
          <div className="table-footer">
            <div>
              Hiển thị{" "}
              <strong>
                {totalFilteredCount ? startIndex + 1 : 0}–
                {Math.min(startIndex + paginatedFlights.length, totalFilteredCount)}
              </strong>{" "}
              trên tổng số <strong>{totalFilteredCount}</strong> chuyến bay (Trang {safePage}/
              {totalPages} · PostgreSQL Server-side Query)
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
        )}
      </section>
        <details className="radar-analysis">
          <summary>Thống kê theo cụm và hãng bay</summary>
          <div className="workbench-side-col">
          <section className="panel side-cluster-panel">
            <div className="panel-heading compact-heading">
              <div>
                <h2>Phân cụm tuyến bay</h2>
              </div>
              {selectedClusterId !== null && (
                <button
                  type="button"
                  className="mini-reset-btn"
                  onClick={() => setSelectedClusterId(null)}
                >
                  Bỏ lọc cụm
                </button>
              )}
            </div>

            {centroids.length === 0 && <p>Chưa có kết quả phân cụm tuyến bay.</p>}
            <div className="cluster-mini-grid">
              {centroids.map(c => {
                const active = selectedClusterId === c.cluster_id;
                const color = CLUSTER_COLORS[c.cluster_id] || c.color_code;
                return (
                  <button
                    key={c.cluster_id}
                    type="button"
                    className={`cluster-mini-card ${active ? "active" : ""}`}
                    aria-pressed={active}
                    onClick={() => setSelectedClusterId(active ? null : c.cluster_id)}
                  >
                    <div className="cluster-mini-top">
                      <span
                        className="cluster-color-dot"
                        style={{ background: color }}
                      />
                      <strong>Cụm {c.cluster_id}</strong>
                      <span className="cluster-count-badge">
                        {c.entity_count} tuyến ({c.share_pct.toFixed(0)}%)
                      </span>
                    </div>
                    <div className="cluster-mini-label">{c.short_label}</div>
                  </button>
                );
              })}
            </div>

            <details className="side-pca-box">
              <summary>Xem biểu đồ PCA</summary>
              <div className="chart-layout cluster-chart-layout">
                <ClusterChartFilters items={clusterAssignments} centroids={centroids} selectedClusterId={selectedClusterId}
                  setSelectedClusterId={setSelectedClusterId} search={clusterSearch} setSearch={setClusterSearch}
                  entityType="route" visibleCount={filteredRoutes.length} />
                {clusterAssignments.length > 0 && filteredRoutes.length === 0
                  ? <p className="analytics-empty" role="status">Không có tuyến bay khớp bộ lọc.</p>
                  : <PcaScatterChart key={`${selectedClusterId}/${clusterQuery}`} items={filteredRoutes}
                    selectedClusterId={selectedClusterId} selectedEntityCode={null} height={162} interactive
                    onSelectEntity={code => {
                      const route = filteredRoutes.find(item => item.entity_code === code);
                      if (route) setSelectedClusterId(route.cluster_id);
                    }} />}
              </div>
              {filteredRoutes.length > 1 && <p className="analytics-status">
                Kéo để phóng to, Shift + kéo để di chuyển, nhấp đúp để đặt lại.
              </p>}
            </details>
          </section>

          <section className="panel side-delay-panel">
            <div className="panel-heading compact-heading">
              <div>
                <h2>Độ trễ theo hãng bay</h2>
              </div>
            </div>

            <div className="side-status-pills">
              {(["on_time", "moderate_delay", "severe_delay"] as const).map(st => {
                const count = statusCounts[st] || 0;
                const pct = totalFilteredCount
                  ? ((count / totalFilteredCount) * 100).toFixed(0)
                  : "0";
                const badge = statusBadgeClass[st];
                return (
                  <button
                    key={st}
                    type="button"
                    className={`status-pill-btn ${badge} ${flightStatus === st ? "selected" : ""}`}
                    aria-pressed={flightStatus === st}
                    onClick={() => setFlightStatus(flightStatus === st ? "all" : st)}
                  >
                    <span>{statusLabels[st]}</span>
                    <strong>
                      {count} <small>({pct}%)</small>
                    </strong>
                  </button>
                );
              })}
            </div>

            <div className="compact-carrier-bars">
              {carrierDelayBars.slice(0, 6).map(bar => {
                const val = bar.avg_delay || 0;
                const active = carrier === bar.code;
                return (
                  <button
                    type="button"
                    key={bar.code}
                    className={`carrier-horiz-row ${active ? "active" : ""}`}
                    aria-pressed={active}
                    onClick={() => setCarrier(active ? "all" : bar.code)}
                    title={`Nhấn để lọc hãng ${bar.code}`}
                  >
                    <span className={`airline-mark airline-${bar.code}`}>{bar.code}</span>
                    <div className="carrier-horiz-track">
                      <div
                        style={{ width: `${Math.min(100, Math.max(4, (val / 45) * 100))}%` }}
                        className={val >= 20 ? "bar-coral" : "bar-teal"}
                      />
                    </div>
                    <strong className="tabular">+{val.toFixed(1)}p</strong>
                    <small className="tabular">({bar.flight_count})</small>
                  </button>
                );
              })}
            </div>
          </section>
        </div>
        </details>
    </>
  );
}
