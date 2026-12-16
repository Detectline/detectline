"use client";

/**
 * Daily Anthropic API cost of the team's tests (one bar per day, Istanbul time). A 7 / 30 / 90
 * day selector on top; hovering or tapping a bar shows that day's cost.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { costUsd, type SeriesPoint } from "@/lib/account-format";

const RANGES = [7, 30, 90] as const;
const H = 220;
const PAD = { top: 16, right: 12, bottom: 28, left: 48 };

const dayLabel = (d: string) =>
  new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** Readable axis top: rounded up to 1, 2, 2.5 or 5 × 10^n */
const niceMax = (v: number) => {
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 2.5, 5, 10].find((m) => m * p >= v) ?? 10) * p;
};

export function CostChart({ series }: { series: SeriesPoint[] }) {
  const [range, setRange] = useState<(typeof RANGES)[number]>(30);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(280, e!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const data = useMemo(() => series.slice(-range), [series, range]);
  const total = data.reduce((a, d) => a + d.costUsd, 0);
  const max = niceMax(Math.max(0.1, ...data.map((d) => d.costUsd)) * 1.05);
  const innerW = width - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const slot = data.length ? innerW / data.length : innerW;
  const barW = Math.max(2, Math.min(28, slot - 2));
  const x = (i: number) => PAD.left + i * slot + (slot - barW) / 2;
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;
  const ticks = [0, max / 2, max];
  const labelEvery = Math.ceil(data.length / (width < 500 ? 4 : 7));
  const h = hover !== null ? data[hover] : null;

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const i = Math.floor((e.clientX - rect.left - PAD.left) / slot);
    setHover(i >= 0 && i < data.length ? i : null);
  }

  return (
    <div className="chart">
      <div className="chart__bar">
        <div>
          <span className="chart__label">API cost</span>
          <span className="chart__value">{costUsd(h ? h.costUsd : total)}</span>
          <span className="chart__sub">{h ? dayLabel(h.date) : `Last ${range} days`}</span>
        </div>
        <div className="seg" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={range === r}
              onClick={() => {
                setRange(r);
                setHover(null);
              }}
            >
              {r}d
            </button>
          ))}
        </div>
      </div>
      <div ref={box} className="chart__plot">
        <svg
          width={width}
          height={H}
          role="img"
          aria-label={`API cost per day over the last ${range} days, ${costUsd(total)} in total`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line
                x1={PAD.left}
                x2={width - PAD.right}
                y1={y(t)}
                y2={y(t)}
                className="chart__grid"
              />
              <text
                x={PAD.left - 8}
                y={y(t)}
                className="chart__tick"
                textAnchor="end"
                dominantBaseline="middle"
              >
                {t === 0
                  ? "$0"
                  : `$${t < 1 ? t.toFixed(2) : Number.isInteger(t) ? t : t.toFixed(1)}`}
              </text>
            </g>
          ))}
          {data.map((d, i) =>
            // The last label always; a regular one right before it is skipped if they'd overlap
            (i % labelEvery === 0 && x(data.length - 1) - x(i) >= 64) || i === data.length - 1 ? (
              <text
                key={d.date}
                x={x(i) + barW / 2}
                y={H - 8}
                className="chart__tick"
                textAnchor={i === 0 ? "start" : i === data.length - 1 ? "end" : "middle"}
              >
                {dayLabel(d.date)}
              </text>
            ) : null,
          )}
          {data.map((d, i) =>
            d.costUsd > 0 ? (
              <rect
                key={d.date}
                x={x(i)}
                y={y(d.costUsd)}
                width={barW}
                height={Math.max(1, y(0) - y(d.costUsd))}
                rx={Math.min(4, barW / 2)}
                style={{ fill: "var(--blue)" }}
                opacity={hover === null || hover === i ? 1 : 0.45}
              />
            ) : null,
          )}
        </svg>
      </div>
    </div>
  );
}
