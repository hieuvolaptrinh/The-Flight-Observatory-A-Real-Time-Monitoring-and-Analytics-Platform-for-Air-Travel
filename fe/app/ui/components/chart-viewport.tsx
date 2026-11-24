"use client";

import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";

type Bounds = { left: number; top: number; width: number; height: number };
type Point = { x: number; y: number };
type Drag = { start: Point; end: Point; pan: boolean; initial: Bounds };

const full: Bounds = { left: 0, top: 0, width: 1, height: 1 };
const minimum = 1 / 16;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function constrain(view: Bounds): Bounds {
  const width = clamp(view.width, minimum, 1);
  const height = clamp(view.height, minimum, 1);
  return { width, height, left: clamp(view.left, 0, 1 - width), top: clamp(view.top, 0, 1 - height) };
}

export function useChartViewport<T extends HTMLElement | SVGSVGElement>(
  plotRef: RefObject<T | null>, area: Bounds | null, twoAxes: boolean, enabled: boolean,
) {
  const { left, top, width: plotWidth, height: plotHeight } = area ?? full;
  const [view, setView] = useState(full);
  const [selection, setSelection] = useState<Bounds | null>(null);
  const drag = useRef<Drag | null>(null);
  const zoom = Math.max(1 / view.width, 1 / view.height);

  const locate = useCallback((plot: T, clientX: number, clientY: number): Point | undefined => {
    if (plot instanceof SVGSVGElement) {
      const matrix = plot.getScreenCTM();
      if (!matrix) return;
      const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
      return { x: (point.x - left) / plotWidth, y: (point.y - top) / plotHeight };
    }
    const rect = plot.getBoundingClientRect();
    if (rect.width && rect.height) {
      return { x: (clientX - rect.left) / rect.width, y: (clientY - rect.top) / rect.height };
    }
  }, [left, top, plotWidth, plotHeight]);

  const magnify = useCallback((factor: number, anchor: Point = { x: 0.5, y: 0.5 }) => {
    setView(current => {
      const width = clamp(current.width / factor, minimum, 1);
      const height = twoAxes ? clamp(current.height / factor, minimum, 1) : 1;
      return constrain({
        width, height,
        left: current.left + (current.width - width) * anchor.x,
        top: current.top + (current.height - height) * anchor.y,
      });
    });
  }, [twoAxes]);

  useEffect(() => {
    const plot = plotRef.current;
    if (!enabled || !plot) return;
    const wheel = (event: Event) => {
      if (!(event instanceof WheelEvent) || (!event.ctrlKey && !event.metaKey)) return;
      const anchor = locate(plot, event.clientX, event.clientY);
      if (!anchor || anchor.x < 0 || anchor.x > 1 || anchor.y < 0 || anchor.y > 1) return;
      event.preventDefault();
      magnify(event.deltaY < 0 ? 1.25 : 0.8, anchor);
    };
    plot.addEventListener("wheel", wheel, { passive: false });
    return () => plot.removeEventListener("wheel", wheel);
  }, [enabled, locate, magnify, plotRef]);

  function dragBounds({ start, end }: Drag): Bounds {
    return {
      left: Math.min(start.x, end.x),
      top: twoAxes ? Math.min(start.y, end.y) : 0,
      width: Math.abs(end.x - start.x),
      height: twoAxes ? Math.abs(end.y - start.y) : 1,
    };
  }

  function move(event: PointerEvent<T>) {
    const active = drag.current;
    if (!active) return;
    const point = locate(event.currentTarget, event.clientX, event.clientY);
    if (!point) return;
    const end = { x: clamp(point.x, 0, 1), y: clamp(point.y, 0, 1) };
    active.end = end;
    if (active.pan) {
      const { initial, start } = active;
      setView(constrain({ ...initial, left: initial.left + (start.x - end.x) * initial.width,
        top: initial.top + (start.y - end.y) * initial.height }));
    } else {
      setSelection(dragBounds(active));
    }
  }

  function cancel() {
    drag.current = null;
    setSelection(null);
  }

  return {
    view, zoom, magnify, reset: () => setView(full),
    selection: selection && {
      left: left + selection.left * plotWidth,
      top: top + selection.top * plotHeight,
      width: selection.width * plotWidth,
      height: selection.height * plotHeight,
    },
    events: enabled ? {
      onPointerDown(event: PointerEvent<T>) {
        if (event.button !== 0 || event.pointerType === "touch") return;
        const point = locate(event.currentTarget, event.clientX, event.clientY);
        if (!point || point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return;
        drag.current = { start: point, end: point, pan: event.shiftKey, initial: view };
      },
      onPointerMove(event: PointerEvent<T>) {
        const active = drag.current;
        if (!active) return;
        if (event.buttons !== 1) { cancel(); return; }
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) {
          const point = locate(event.currentTarget, event.clientX, event.clientY);
          if (!point || Math.hypot(point.x - active.start.x, point.y - active.start.y) < 0.015) return;
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        move(event);
      },
      onPointerUp(event: PointerEvent<T>) {
        if (!drag.current) return;
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) { cancel(); return; }
        move(event);
        const active = drag.current;
        const box = dragBounds(active);
        if (!active.pan && box.width > 0.025 && box.height > 0.045) {
          const { initial } = active;
          setView(constrain({
            left: initial.left + initial.width * box.left,
            top: initial.top + initial.height * box.top,
            width: initial.width * box.width,
            height: initial.height * box.height,
          }));
        }
        cancel();
      },
      onPointerCancel: cancel,
      onPointerLeave(event: PointerEvent<T>) {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) cancel();
      },
      onLostPointerCapture: cancel,
      onDoubleClick: () => setView(full),
    } : {},
  };
}

export function ChartZoomControls({ viewport, label }: {
  viewport: Pick<ReturnType<typeof useChartViewport>, "zoom" | "magnify" | "reset">;
  label: string;
}) {
  return (
    <div className="analytics-controls chart-zoom-controls" role="group" aria-label={`Zoom · ${label}`}>
      <span aria-live="polite">Zoom {viewport.zoom.toLocaleString("vi-VN", { maximumFractionDigits: 1 })}×</span>
      <button type="button" aria-label="Phóng to" title="Phóng to" disabled={viewport.zoom >= 16}
        onClick={() => viewport.magnify(1.5)}>
        <span className="chart-zoom-label">Phóng to</span><span className="chart-zoom-icon" aria-hidden="true">+</span>
      </button>
      <button type="button" aria-label="Thu nhỏ" title="Thu nhỏ" disabled={viewport.zoom <= 1}
        onClick={() => viewport.magnify(2 / 3)}>
        <span className="chart-zoom-label">Thu nhỏ</span><span className="chart-zoom-icon" aria-hidden="true">−</span>
      </button>
      <button type="button" aria-label="Đặt lại zoom" title="Đặt lại zoom" disabled={viewport.zoom <= 1} onClick={viewport.reset}>
        <span className="chart-zoom-label">Đặt lại zoom</span><span className="chart-zoom-icon" aria-hidden="true">↺</span>
      </button>
    </div>
  );
}

export function ChartZoomSelection({ selection }: { selection: Bounds | null }) {
  return selection && <rect className="chart-zoom-selection" x={selection.left} y={selection.top}
    width={selection.width} height={selection.height} />;
}
