import Image from "next/image";
import Link from "next/link";
import { Icon } from "./icons";
import { IngestionCountdown } from "./ingestion-countdown";

interface TopHeaderProps {
  pageTitle: string;
  pageSubtitle: string;
  apiMode: "gateway" | "ingestion" | "demo";
  busy: boolean;
  onTriggerClustering: () => void;
  onExportCsv: () => void;
  onIngestionActivityChange?: (running: boolean) => void;
  runLabel?: string;
  showRun?: boolean;
  showUsFlag?: boolean;
}

export function TopHeader({
  pageTitle,
  pageSubtitle,
  apiMode,
  busy,
  onTriggerClustering,
  onExportCsv,
  onIngestionActivityChange,
  runLabel = "Chạy K-Means",
  showRun = true,
  showUsFlag = false,
}: TopHeaderProps) {
  return (
    <header className="top-command-bar">
      <div className="top-brand-group">
        <Link href="/flights" className="brand-logo">
          <span className="brand-mark">
            <Image src="/logo.png" alt="" width={36} height={36} className="brand-logo-img" />
          </span>
          <strong>
            flightlens<span className="brand-period">+</span>
          </strong>
        </Link>

        <span className="top-divider" />

        <div className="top-heading-info">
          <h1 className={showUsFlag ? "top-heading-with-flag" : undefined}>
            {pageTitle}
            {showUsFlag && <Image className="top-heading-flag" src="/us-flag.png" alt="Cờ Hoa Kỳ" width={24} height={13} unoptimized />}
          </h1>
          <p>{pageSubtitle}</p>
        </div>
      </div>

      <div className="top-telemetry-actions">
        <span className={`status-badge-pill ${apiMode !== "demo" ? "lavender" : "peach"}`}>
          <span className="badge-dot" />
          {apiMode !== "demo" ? "API qua gateway" : "Đang kết nối"}
        </span>

        <div className="top-action-buttons">
          {showRun && <button
            type="button"
            className="button secondary"
            onClick={onTriggerClustering}
            disabled={busy}
          >
            <Icon name="cluster" size={15} />
            {runLabel}
          </button>}
          <button type="button" className="button secondary" onClick={onExportCsv}>
            <Icon name="download" size={15} />
            Xuất CSV
          </button>
          <IngestionCountdown
            key={apiMode === "ingestion" ? "direct" : "gateway"}
            direct={apiMode === "ingestion"}
            onActivityChange={onIngestionActivityChange}
          />
        </div>
      </div>
    </header>
  );
}
