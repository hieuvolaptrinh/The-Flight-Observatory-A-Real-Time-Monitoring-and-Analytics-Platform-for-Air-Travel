"use client";

import { useEffect, useRef, useState } from "react";
import { API_BASE } from "../flight-types";
import { requestApiUrl } from "../api-client";

type IngestionSchedule = {
  scheduler_enabled: boolean;
  next_run_in_seconds: number | null;
  job_running: boolean;
};

type IngestionHealth = IngestionSchedule & {
  provider_status?: { warnings?: string[] };
};

function airLabsQuotaMessage(warnings: string[] = []): string {
  if (warnings.some((warning) => /(?:^|: )airlabs: month_limit_exceeded\b/.test(warning))) {
    return "AirLabs hết quota tháng · Đổi API key";
  }
  if (warnings.some((warning) => /(?:^|: )airlabs: configured request budget exhausted\b/.test(warning))) {
    return "AirLabs chạm giới hạn của ứng dụng";
  }
  if (warnings.some((warning) => /(?:^|: )airlabs: (?:minute_limit_exceeded|hour_limit_exceeded|429)\b/.test(warning))) {
    return "AirLabs đang giới hạn tạm thời";
  }
  return "";
}

export function IngestionCountdown({ direct, onActivityChange }: {
  direct: boolean;
  onActivityChange?: (running: boolean) => void;
}) {
  const base = direct ? "http://127.0.0.1:2004" : API_BASE.replace(/\/$/, "") + "/ingestion";
  const [label, setLabel] = useState("Đang đọc lịch");
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState("");
  const [quotaMessage, setQuotaMessage] = useState("");
  const changeSchedule = useRef<((enabled: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    let health: IngestionSchedule | undefined;
    let deadline = 0;
    let timer: ReturnType<typeof setTimeout>;
    let revision = 0;
    const controller = new AbortController();

    function updateLabel() {
      if (!health) return;
      const remaining = deadline - performance.now();
      if (health.job_running) {
        setLabel(health.scheduler_enabled ? "Đang nạp" : "Đang dừng sau lượt này");
      } else if (!health.scheduler_enabled) {
        setLabel("Tự động tắt");
      } else if (health.next_run_in_seconds === null || remaining <= 0) {
        setLabel("Đang chờ");
      } else {
        const seconds = Math.ceil(remaining / 1000);
        const minutes = String(Math.floor(seconds / 60)).padStart(2, "0");
        setLabel(minutes + ":" + String(seconds % 60).padStart(2, "0"));
      }
    }

    function showStatus(next: IngestionSchedule) {
      health = next;
      deadline = performance.now() + (next.next_run_in_seconds ?? 0) * 1000;
      setEnabled(next.scheduler_enabled);
      onActivityChange?.(next.job_running);
      updateLabel();
    }

    async function request<T>(path: string, options?: RequestInit): Promise<T> {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      return requestApiUrl<T>(base + path, { ...options, signal });
    }

    async function sync() {
      const current = revision;
      try {
        const next = await request<IngestionHealth>("/health");
        if (controller.signal.aborted || current !== revision) return;
        setQuotaMessage(airLabsQuotaMessage(next.provider_status?.warnings));
        if (typeof next.scheduler_enabled !== "boolean" || next.next_run_in_seconds === undefined) {
          health = undefined;
          setEnabled(null);
          setLabel("Chưa có lịch");
          onActivityChange?.(false);
          return;
        }
        showStatus(next);
      } catch {
        if (!controller.signal.aborted && current === revision) {
          health = undefined;
          setEnabled(null);
          setLabel("Mất kết nối");
          onActivityChange?.(false);
        }
      } finally {
        if (!controller.signal.aborted && current === revision) {
          let nextSyncIn = 10000;
          if (onActivityChange && health) {
            if (health.job_running) nextSyncIn = 800;
            else if (health.next_run_in_seconds !== null) {
              nextSyncIn = Math.min(nextSyncIn, Math.max(800, deadline - performance.now() + 150));
            }
          }
          timer = setTimeout(sync, nextSyncIn);
        }
      }
    }

    changeSchedule.current = async (enabled) => {
      revision += 1;
      clearTimeout(timer);
      setUpdating(true);
      setError("");
      try {
        const next = await request<IngestionSchedule>("/scheduler", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled }),
        });
        if (!controller.signal.aborted) showStatus(next);
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "Unable to update the schedule.");
      } finally {
        if (!controller.signal.aborted) {
          setUpdating(false);
          void sync();
        }
      }
    };

    void sync();
    const ticker = setInterval(updateLabel, 1000);
    return () => {
      controller.abort();
      changeSchedule.current = null;
      clearTimeout(timer);
      clearInterval(ticker);
    };
  }, [base, onActivityChange]);

  return (
    <>
      <span className="status-badge-pill ingestion-countdown" role="timer">
        Nạp tự động · <strong>{label}</strong>
      </span>
      {quotaMessage && <span className="status-badge-pill peach" role="status">{quotaMessage}</span>}
      <button
        type="button"
        className="button secondary"
        disabled={enabled === null || updating}
        onClick={() => void changeSchedule.current?.(!enabled)}
      >
        {updating ? "Đang lưu…" : enabled === null ? "Nạp tự động" : enabled ? "Tắt nạp tự động" : "Bật nạp tự động"}
      </button>
      {error && <span className="status-badge-pill peach" role="status">{error}</span>}
    </>
  );
}
