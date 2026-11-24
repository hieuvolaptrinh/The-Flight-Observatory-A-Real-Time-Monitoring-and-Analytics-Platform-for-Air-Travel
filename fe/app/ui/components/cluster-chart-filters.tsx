"use client";

import { type ClusterAssignment, type ClusterCentroid, number } from "../flight-types";
import { CustomSelect } from "./custom-select";

export function filterClusterAssignments(items: ClusterAssignment[], clusterId: number | null, query: string) {
  return items.filter(item => (clusterId === null || item.cluster_id === clusterId) &&
    (!query || `${item.entity_code} ${item.entity_name}`.toLocaleLowerCase("vi-VN").includes(query)));
}

export function ClusterChartFilters({
  items, centroids, selectedClusterId, setSelectedClusterId, search, setSearch, visibleCount, entityType,
}: {
  items: ClusterAssignment[];
  centroids: ClusterCentroid[];
  selectedClusterId: number | null;
  setSelectedClusterId: (id: number | null) => void;
  search: string;
  setSearch: (value: string) => void;
  visibleCount: number;
  entityType: "airport" | "route";
}) {
  if (!items.length) return null;
  const ids = new Set(items.map(item => item.cluster_id));
  const names = new Map(centroids.map(centroid => [centroid.cluster_id, centroid.cluster_name]));
  const options = [...ids].sort((a, b) => a - b).map(id => ({
    value: String(id),
    label: names.has(id) ? `Cụm ${id} · ${names.get(id)}` : `Cụm ${id}`,
  }));

  return (
    <div className="analytics-controls chart-filters cluster-chart-filters" role="group" aria-label="Lọc biểu đồ phân cụm">
      <div className="analytics-field">
        <span>Cụm</span>
        <CustomSelect size="compact" ariaLabel="Lọc theo cụm"
          value={selectedClusterId?.toString() ?? ""}
          options={[{ value: "", label: "Tất cả cụm" }, ...options]}
          onChange={value => setSelectedClusterId(value === "" ? null : Number(value))} />
      </div>
      <label className="analytics-field">
        <span>{entityType === "airport" ? "Tìm sân bay" : "Tìm tuyến bay"}</span>
        <input type="search" value={search} placeholder="Mã hoặc tên" onChange={event => setSearch(event.target.value)} />
      </label>
      {(selectedClusterId !== null || search) && <button type="button" onClick={() => {
        setSelectedClusterId(null);
        setSearch("");
      }}>Xóa lọc</button>}
      <span className="chart-filter-count" role="status">{number(visibleCount)} / {number(items.length)}</span>
    </div>
  );
}
