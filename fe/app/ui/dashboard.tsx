"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { ViewMode } from "./flight-types";
import { useFlightObservatory } from "./hooks/use-flight-observatory";
import { Icon } from "./components/icons";
import { TopHeader } from "./components/top-header";
import { IngestionOverview } from "./components/ingestion-overview";
import { FilterBar } from "./components/filter-bar";
import { BottomNavDock } from "./components/bottom-nav-dock";
import { FlightsView } from "./views/flights-view";
import { ClusteringView } from "./views/clustering-view";
import { ForecastView } from "./views/forecast-view";
import { OverviewView } from "./views/overview-view";
import { AnalyticsView } from "./views/analytics-view";

export default function Dashboard({ view }: { view: ViewMode }) {
  const obs = useFlightObservatory(view);
  const [ingestionRunning, setIngestionRunning] = useState(false);
  const visibleErrors = Object.entries(obs.apiErrors).filter(([service, error]) => error && (
    service === "ingestion" && !obs.isAnalytics || service === "clustering" && (obs.isFlights || obs.isClustering)
    || service === "prediction" && obs.isForecast || service === "raw" && obs.isFlights && obs.dataLayer === "raw"
  ));
  const predictionReason = obs.predictionMeta?.reason;
  const predictionStatus = obs.apiErrors.prediction
    ? "Chưa đọc được kết quả từ dịch vụ Prediction."
    : obs.mlPredictions === null
      ? "Đang tải dự báo độ trễ…"
      : predictionReason === "model_missing"
        ? "Dịch vụ Prediction chưa có model đã huấn luyện (prediction_bundle.joblib)."
        : predictionReason === "waiting_for_live_flights_and_weather"
          ? "Đang chờ chuyến bay có dữ liệu thời tiết phù hợp."
          : predictionReason === "waiting_for_scheduled_departures"
            ? "Chưa có chuyến AirLabs sắp khởi hành để dự báo. Cập nhật lịch AirLabs rồi chạy lại dự báo."
            : obs.mlPredictions.length && obs.tomorrowOnly
              ? "Chưa có chuyến phù hợp cho ngày mai theo giờ sân bay trong lần dự báo đã lưu."
              : obs.mlPredictions.length
              ? "Không có chuyến bay phù hợp với bộ lọc hiện tại."
              : "Dịch vụ Prediction chưa có kết quả dự báo độ trễ.";

  const filters = !obs.isAnalytics && !obs.isClustering && (
    <FilterBar
      airport={obs.airport}
      setAirport={obs.setAirport}
      destAirport={obs.destAirport}
      setDestAirport={obs.setDestAirport}
      carrier={obs.carrier}
      setCarrier={obs.setCarrier}
      flightStatus={obs.flightStatus}
      setFlightStatus={obs.setFlightStatus}
      selectedClusterId={obs.selectedClusterId}
      setSelectedClusterId={obs.setSelectedClusterId}
      search={obs.search}
      setSearch={obs.setSearch}
      uniqueOrigins={obs.uniqueOrigins}
      uniqueDests={obs.uniqueDests}
      uniqueCarriers={obs.uniqueCarriers}
      centroids={obs.isFlights ? obs.radarCentroids : []}
      busy={obs.busy}
      onRefresh={obs.refresh}
      onResetFilters={obs.resetFilters}
    />
  );

  return (
    <div className="app-shell" data-view={view}>
      <TopHeader
        pageTitle={obs.pageTitle}
        pageSubtitle={obs.pageSubtitle}
        apiMode={obs.isAnalytics ? "gateway" : obs.apiMode}
        busy={obs.busy}
        onTriggerClustering={obs.isForecast ? obs.triggerPredictionRun : obs.triggerClusteringRun}
        runLabel={obs.isForecast ? "Chạy dự báo độ trễ" : "Chạy K-Means"}
        showRun={obs.isForecast || obs.isFlights || obs.isClustering}
        showUsFlag={obs.isOverview}
        onExportCsv={obs.exportCsv}
        onIngestionActivityChange={obs.isOverview ? setIngestionRunning : undefined}
      />

      <main className="main-workspace">
        {obs.isOverview && (
          <Link className="overview-banner" href="/flights">
            <Image src="/banner.png" alt="Theo dõi lưu lượng và độ trễ chuyến bay. Mở bản đồ radar."
              width={2172} height={397} sizes="100vw" preload />
          </Link>
        )}
        {visibleErrors.map(([service, error]) => <p className="api-error" role="alert" key={service}>{error}</p>)}
        {!obs.isFlights && filters}

        {obs.isFlights && (
          <FlightsView
            filters={filters}
            apiMode={obs.apiMode}
            apiReady={obs.apiReady}
            totalFilteredCount={obs.totalFilteredCount}
            batchMeta={obs.batchMeta}
            flightsOnTimeCount={obs.flightsOnTimeCount}
            flightsDelayedCount={obs.flightsDelayedCount}
            flightsDelayRate={obs.flightsDelayRate}
            flightsAvgDelay={obs.flightsAvgDelay}
            flightsAvgDistance={obs.flightsAvgDistance}
            statusCounts={obs.statusCounts}
            clusteringMeta={obs.clusteringMeta}
            mapFlights={obs.mapFlights}
            selectedFlightKey={obs.selectedFlightKey}
            setSelectedFlightKey={obs.setSelectedFlightKey}
            setAirport={obs.setAirport}
            autoPollEnabled={obs.autoPollEnabled}
            setAutoPollEnabled={obs.setAutoPollEnabled}
            routeClusterMap={obs.routeClusterMap}
            selectedClusterId={obs.selectedClusterId}
            setSelectedClusterId={obs.setSelectedClusterId}
            centroids={obs.radarCentroids}
            clusterAssignments={obs.radarRoutes}
            flightStatus={obs.flightStatus}
            setFlightStatus={obs.setFlightStatus}
            carrier={obs.carrier}
            setCarrier={obs.setCarrier}
            carrierDelayBars={obs.carrierDelayBars}
            sort={obs.sort}
            setSort={obs.setSort}
            paginatedFlights={obs.paginatedFlights}
            startIndex={obs.startIndex}
            safePage={obs.safePage}
            totalPages={obs.totalPages}
            pageNumbers={obs.pageNumbers}
            setCurrentPage={obs.setCurrentPage}
            dataLayer={obs.dataLayer}
            setDataLayer={obs.setDataLayer}
            rawFlights={obs.rawFlights}
            rawLoading={obs.rawLoading}
            rawCursor={obs.rawCursor}
            setRawCursor={obs.setRawCursor}
            rawTotal={obs.rawTotal}
            rawPageSize={obs.rawPageSize}
            notify={obs.notify}
          />
        )}

        {obs.isClustering && (
          <>
          {!obs.clusteringReady && !obs.apiErrors.clustering && <p className="analytics-status">
            Chưa có kết quả phân cụm sẵn sàng. Chạy K-Means sau khi có đủ dữ liệu sân bay hoặc tuyến bay.
          </p>}
          <ClusteringView
            clusteringMeta={obs.clusteringMeta}
            clusterEntityType={obs.clusterEntityType}
            setClusterEntityType={obs.setClusterEntityType}
            clusterAssignments={obs.clusterAssignments}
            selectedClusterId={obs.selectedClusterId}
            setSelectedClusterId={obs.setSelectedClusterId}
            centroids={obs.centroids}
          />
          </>
        )}

        {obs.isForecast && (
          <ForecastView
            scoped={obs.scoped}
            predictionStatus={predictionStatus}
            scheduleOnly={
              obs.predictionMeta?.input_profile === "schedule_only" ||
              (obs.mlPredictions ?? []).some(p => typeof p.is_tomorrow === "boolean")
            }
            tomorrowOnly={obs.tomorrowOnly}
            setTomorrowOnly={obs.setTomorrowOnly}
            evaluatedAt={typeof obs.predictionMeta?.evaluated_at === "string" ? obs.predictionMeta.evaluated_at : undefined}
            referenceAt={typeof obs.predictionMeta?.schedule_reference_at === "string" ? obs.predictionMeta.schedule_reference_at : undefined}
            filteredPredictions={obs.filteredPredictions}
            forecastAvg={obs.forecastAvg}
            highCount={obs.highCount}
            meanProbability={obs.meanProbability}
            risk={obs.risk}
            setRisk={obs.setRisk}
          />
        )}

        {obs.isAnalytics && <AnalyticsView />}

        {obs.isOverview && !obs.serverMeta && <p className="analytics-empty" role="status">
          {obs.apiErrors.ingestion ? "Chưa đọc được số liệu tổng quan." : "Đang tải số liệu tổng quan…"}
        </p>}
        {obs.isOverview && obs.serverMeta && (
          <OverviewView
            total={obs.total}
            rate={obs.rate}
            delayed={obs.delayed}
            avg={obs.avg}
            day={obs.serverMeta?.last_flight_date ?? null}
            hourlyDateFrom={obs.serverMeta?.hourly_date_from ?? null}
            hourly={obs.serverMeta?.hourly ?? []}
            onTime={obs.statusCounts.on_time}
            unknown={obs.statusCounts.unknown}
          />
        )}
        {obs.isOverview && (
          <IngestionOverview
            jobRunning={ingestionRunning}
            lastFlightBatch={obs.serverMeta ? obs.serverMeta.last_batch ?? null : undefined}
            retryFlightStats={Boolean(obs.apiErrors.ingestion)}
            refreshFlightStats={() => obs.fetchIngestionFlights(true)}
          />
        )}
      </main>

      <BottomNavDock view={view} />

      {obs.toast && (
        <div className="toast" role="status">
          <Icon name="check" size={17} />
          {obs.toast}
        </div>
      )}
    </div>
  );
}
