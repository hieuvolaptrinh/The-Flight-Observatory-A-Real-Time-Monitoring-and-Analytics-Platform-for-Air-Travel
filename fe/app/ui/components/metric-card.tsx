"use client";

import { useEffect, useRef } from "react";
import { IconName, number } from "../flight-types";
import { Icon } from "./icons";

export function Metric({
  title,
  value,
  decimals,
  unit,
  icon,
  note,
  color = "teal",
}: {
  title: string;
  value: number | string;
  decimals?: number;
  unit?: string;
  icon: IconName;
  note?: string;
  color?: "teal" | "coral" | "blue" | "purple";
}) {
  const counter = useRef<HTMLSpanElement>(null);
  const target = typeof value === "number" && Number.isFinite(value) ? value : null;
  const formatted = target === null ? String(value) : decimals === undefined ? number(target) : target.toFixed(decimals);

  useEffect(() => {
    const element = counter.current;
    if (!element || target === null || target === 0) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (motion.matches) {
      element.textContent = formatted;
      return;
    }

    const start = performance.now();
    const tick = (now: number) => {
      const progress = Math.min((now - start) / 750, 1);
      if (motion.matches || progress >= 1) {
        element.textContent = formatted;
        return;
      }
      const current = target * (1 - (1 - progress) ** 3);
      element.textContent = decimals === undefined ? number(Math.round(current)) : current.toFixed(decimals);
      frame = requestAnimationFrame(tick);
    };
    let frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [decimals, formatted, target]);

  return (
    <article className={`metric metric-${color}`}>
      <div className="metric-body">
        <span className="metric-label">{title}</span>
        <div className="metric-value">
          <span className="metric-accessible-value">{formatted}</span>
          <span key={formatted} ref={counter} className="metric-counter" aria-hidden="true">{formatted}</span>
          {unit && <span className="metric-unit">{unit}</span>}
        </div>
        {note && <div className="metric-note">{note}</div>}
      </div>
      <span className={`metric-icon ${color}`}>
        <Icon name={icon} size={20} />
      </span>
    </article>
  );
}
