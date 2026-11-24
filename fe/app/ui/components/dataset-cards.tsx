import { useEffect, useState } from "react";
import { apiRequest } from "../api-client";
import { Metric } from "./metric-card";

export function TrainingSampleMetric() {
  const [samples, setSamples] = useState<number>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const request = new AbortController();
    apiRequest<{ sources: { training_samples: number }[] }>("/analytics/dataset", { signal: request.signal })
      .then(result => setSamples(result.sources.reduce((total, source) => total + source.training_samples, 0)))
      .catch(() => { if (!request.signal.aborted) setFailed(true); });
    return () => request.abort();
  }, []);

  return (
    <Metric title="Mẫu đủ điều kiện huấn luyện" value={failed ? "—" : samples ?? "…"}
      unit="mẫu" icon="chart" note={failed ? "Chưa tải được số mẫu" : "Có độ trễ thực tế và đủ dữ liệu lịch bay"} />
  );
}
