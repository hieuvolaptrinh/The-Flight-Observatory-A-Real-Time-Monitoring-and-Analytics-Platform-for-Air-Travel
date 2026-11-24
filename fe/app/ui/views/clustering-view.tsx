"use client";

import { useState, useMemo } from "react";
import {
  CLUSTER_COLORS,
  ClusterAssignment,
  ClusterCentroid,
  ClusteringMeta,
  number,
} from "../flight-types";
import { Metric } from "../components/metric-card";
import { PcaScatterChart } from "../components/pca-scatter-chart";
import { ClusterChartFilters, filterClusterAssignments } from "../components/cluster-chart-filters";

interface ClusteringViewProps {
  clusteringMeta: ClusteringMeta | null;
  clusterEntityType: "airport" | "route";
  setClusterEntityType: (type: "airport" | "route") => void;
  clusterAssignments: ClusterAssignment[];
  selectedClusterId: number | null;
  setSelectedClusterId: (id: number | null) => void;
  centroids: ClusterCentroid[];
}

export function ClusteringView({
  clusteringMeta,
  clusterEntityType,
  setClusterEntityType,
  clusterAssignments,
  selectedClusterId,
  setSelectedClusterId,
  centroids,
}: ClusteringViewProps) {
  const [pageState, setPageState] = useState({ key: "", page: 1 });
  const [search, setSearch] = useState("");
  const query = search.trim().toLocaleLowerCase("vi-VN");
  const filterKey = `${clusterEntityType}/${selectedClusterId}/${query}`;
  const pageKey = `${filterKey}/${clusterAssignments.length}`;
  const currentPage = pageState.key === pageKey ? pageState.page : 1;
  function setCurrentPage(value: number | ((page: number) => number)) {
    setPageState(previous => ({ key: pageKey,
      page: typeof value === "function" ? value(previous.key === pageKey ? previous.page : 1) : value }));
  }
  const pageSize = 12;

  const entities = clusterAssignments.filter(item => item.entity_type === clusterEntityType);
  const filteredAssignments = filterClusterAssignments(entities, selectedClusterId, query);

  const totalFilteredCount = filteredAssignments.length;
  const totalPages = Math.max(1, Math.ceil(totalFilteredCount / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIndex = (safePage - 1) * pageSize;

  const paginatedAssignments = filteredAssignments.slice(startIndex, startIndex + pageSize);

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

  return (
    <>
      {!clusteringMeta && <p className="analytics-empty" role="status">Chưa có kết quả lưu trong DB. Chạy K-Means để xử lý các chuyến đủ dữ liệu.</p>}
      {clusteringMeta?.total_airports === 1 && (
        <p className="analytics-status">Dữ liệu đủ điều kiện hiện chỉ có một sân bay xuất phát. Chọn Tuyến bay để xem kết quả theo từng chặng.</p>
      )}
      <section className="metrics metrics-strip" aria-label="Chỉ số phân cụm K-Means">
        <Metric
          title="Chuyến dùng để phân cụm"
          value={clusteringMeta?.source_flights_count ?? "—"}
          unit="chuyến"
          icon="cluster"
          note={clusteringMeta ? `K-Means · ${clusteringMeta.n_clusters} cụm` : "Đang chờ kết quả"}
          color="teal"
        />
        <Metric
          title="Điểm Silhouette"
          value={clusteringMeta?.silhouette_score ?? "—"}
          decimals={4}
          unit=""
          icon="spark"
          note={clusteringMeta ? `Inertia: ${clusteringMeta.inertia?.toFixed(1) ?? "—"} · Model: ${clusteringMeta.run?.model_version || "v1.0"}` : "Đang chờ kết quả"}
          color="purple"
        />
        <Metric
          title="Sân bay đã phân cụm"
          value={clusteringMeta?.total_airports ?? "—"}
          unit="sân bay"
          icon="globe"
          note="Tổng hợp từ toàn bộ dữ liệu chuyến bay"
          color="blue"
        />
        <Metric
          title="Tuyến bay đã phân cụm"
          value={clusteringMeta?.total_routes ?? "—"}
          unit="tuyến"
          icon="plane"
          note={`Từ ${number(clusteringMeta?.source_flights_count ?? 0)} lượt bay đã ghi nhận`}
          color="coral"
        />
      </section>

      <div className="clustering-full-grid">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Phân bố cụm theo PCA</h2>
              <p>
                Trực quan hóa mức độ tương đồng và phân bố của từng {clusterEntityType === "airport" ? "sân bay" : "tuyến bay"}
              </p>
            </div>
            <div className="segmented" role="group" aria-label="Loại phân cụm">
              <button
                type="button"
                className={clusterEntityType === "airport" ? "selected" : ""}
                aria-pressed={clusterEntityType === "airport"}
                onClick={() => {
                  setClusterEntityType("airport");
                  setSelectedClusterId(null);
                  setSearch("");
                }}
              >
                Sân bay ({clusteringMeta?.total_airports ?? 0})
              </button>
              <button
                type="button"
                className={clusterEntityType === "route" ? "selected" : ""}
                aria-pressed={clusterEntityType === "route"}
                onClick={() => {
                  setClusterEntityType("route");
                  setSelectedClusterId(null);
                  setSearch("");
                }}
              >
                Tuyến bay ({clusteringMeta?.total_routes ?? 0})
              </button>
            </div>
          </div>
          <div className="chart-layout cluster-chart-layout">
            <ClusterChartFilters items={entities} centroids={centroids} selectedClusterId={selectedClusterId}
              setSelectedClusterId={setSelectedClusterId} search={search} setSearch={setSearch}
              entityType={clusterEntityType} visibleCount={filteredAssignments.length} />
            {entities.length > 0 && filteredAssignments.length === 0
              ? <p className="analytics-empty" role="status">Không có kết quả khớp bộ lọc.</p>
              : <PcaScatterChart key={filterKey} items={filteredAssignments} selectedClusterId={selectedClusterId}
                selectedEntityCode={null} height={190} interactive />}
          </div>
          {filteredAssignments.length > 1 && <p className="analytics-status">
            Kéo để chọn vùng phóng to, Shift + kéo để di chuyển, Ctrl/⌘ + cuộn để zoom, nhấp đúp để đặt lại.
          </p>}
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>Đặc trưng từng cụm</h2>
              <p>Chọn cụm để lọc biểu đồ và bảng.</p>
            </div>
            {selectedClusterId !== null && (
              <button
                type="button"
                className="mini-reset-btn"
                onClick={() => setSelectedClusterId(null)}
              >
                Hiện tất cả cụm
              </button>
            )}
          </div>
          <div className="centroid-detail-list">
            {entities.length === 0 && <p className="analytics-empty">Chưa có cụm cho loại đang chọn.</p>}
            {centroids.map(c => {
              const count = entities.filter(item => item.cluster_id === c.cluster_id).length;
              if (!count) return null;
              const active = selectedClusterId === c.cluster_id;
              const color = CLUSTER_COLORS[c.cluster_id] || c.color_code;
              return (
                <button
                  type="button"
                  key={c.cluster_id}
                  className={`centroid-detail-card ${active ? "active" : ""}`}
                  aria-pressed={active}
                  onClick={() => setSelectedClusterId(active ? null : c.cluster_id)}
                >
                  <span className="centroid-detail-header">
                    <span className="cluster-color-dot" style={{ background: color }} />
                    <strong>{c.cluster_name}</strong>
                    <span className="cluster-count-badge">
                      {count} {clusterEntityType === "airport" ? "sân bay" : "tuyến"} ({(count * 100 / entities.length).toFixed(1)}%)
                    </span>
                  </span>
                  <span className="centroid-description">{c.interpretation}</span>
                  <span className="centroid-stat-row">
                    <span>Chuyến TB: <b>{c.avg_flights.toFixed(1)}</b></span>
                    <span>Cự ly TB: <b>{Math.round(c.avg_distance)} dặm</b></span>
                    <span>Trễ TB: <b>{c.avg_delay_minutes.toFixed(1)}p</b></span>
                    <span>Tỷ lệ trễ: <b>{c.delay_rate_pct.toFixed(1)}%</b></span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      </div>

      <section className="panel predictions-panel cluster-assignments-table">
        <div className="panel-heading">
          <div>
            <h2>
              Bảng gán cụm · {clusterEntityType === "airport" ? "Sân bay" : "Tuyến bay"}{" "}
              <span className="count-pill">{filteredAssignments.length}</span>
            </h2>
          </div>
        </div>
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Bảng gán cụm">
          <table>
            <thead>
              <tr>
                <th>MÃ THỰC THỂ</th>
                <th>TÊN SÂN BAY / TUYẾN BAY</th>
                <th>PHÂN CỤM K-MEANS</th>
                <th>SỐ CHUYẾN</th>
                <th>SỐ TUYẾN KẾT NỐI</th>
                <th>CỰ LY TB</th>
                <th>TRỄ TB</th>
                <th>TỶ LỆ TRỄ</th>
                <th>TỌA ĐỘ PCA (X, Y)</th>
              </tr>
            </thead>
            <tbody>
              {paginatedAssignments.length === 0 && (
                <tr><td colSpan={9}>{entities.length ? "Không có kết quả khớp bộ lọc." : "Chưa có kết quả gán cụm."}</td></tr>
              )}
              {paginatedAssignments.map(a => (
                <tr key={`${a.entity_type}-${a.entity_code}`}>
                  <td>
                    <strong>{a.entity_code}</strong>
                  </td>
                  <td>{a.entity_name}</td>
                  <td>
                    <span
                      className="cluster-pill-tag"
                      style={{
                        borderColor: CLUSTER_COLORS[a.cluster_id] || "#38bdf8",
                        color: CLUSTER_COLORS[a.cluster_id] || "#38bdf8",
                      }}
                    >
                      <i
                        style={{
                          background: CLUSTER_COLORS[a.cluster_id] || "#38bdf8",
                        }}
                      />
                      Cụm {a.cluster_id} · {a.short_label}
                    </span>
                  </td>
                  <td className="tabular">{a.flight_count}</td>
                  <td className="tabular">{a.route_count}</td>
                  <td className="tabular">{Math.round(a.avg_distance)} dặm</td>
                  <td className="tabular">{a.avg_delay_minutes > 0 ? "+" : ""}{a.avg_delay_minutes.toFixed(1)} phút</td>
                  <td className="tabular">{a.delay_rate_pct.toFixed(1)}%</td>
                  <td className="tabular">
                    ({a.pca_x.toFixed(2)}, {a.pca_y.toFixed(2)})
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
              {Math.min(startIndex + paginatedAssignments.length, totalFilteredCount)}
            </strong>{" "}
            trên tổng số <strong>{totalFilteredCount}</strong>{" "}
            {clusterEntityType === "airport" ? "sân bay" : "tuyến bay"} (Trang {safePage}/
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
