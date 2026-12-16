"use client";

/**
 * Daily usage bars (admin panel): the Claude API cost of every team's tests per day. Hovering
 * shows the day's cost and test count; each bar's hit area is the whole day, wider than the bar.
 */
import { useState } from "react";
import { usd } from "@/lib/account-format";

export type DayPoint = {
  date: string;
  modelCostUsd: number;
  runs: number;
};

const W = 1000;
const H = 220;
const PAD_TOP = 12;
const PAD_BOTTOM = 12;

export function DailyBars({ series, label }: { series: DayPoint[]; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  if (!series.length) return <p className="card__note">No days to show yet.</p>;
  const max = Math.max(0, ...series.map((d) => d.modelCostUsd));
  const min = Math.min(0, ...series.map((d) => d.modelCostUsd));
  const span = max - min || 1;
  const plotH = H - PAD_TOP - PAD_BOTTOM;
  const y = (v: number) => PAD_TOP + ((max - v) / span) * plotH;
  const zero = y(0);
  const slot = W / series.length;
  // Thin columns: gap at least 2px, column at most 28px
  const bar = Math.max(2, Math.min(28, slot - Math.max(2, slot * 0.35)));
  const r = Math.min(4, bar / 2);
  const h = hover === null ? null : series[hover]!;

  return (
    <div className="dbars">
      <svg
        className="dbars__svg"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={label}
        onMouseLeave={() => setHover(null)}
      >
        {[max, max / 2, min / 2, min]
          .filter((v, i, a) => v !== 0 && a.indexOf(v) === i)
          .map((v) => (
            <line key={v} className="dbars__grid" x1={0} x2={W} y1={y(v)} y2={y(v)} />
          ))}
        {series.map((d, i) => {
          const x = i * slot + (slot - bar) / 2;
          const top = y(Math.max(0, d.modelCostUsd));
          const bottom = y(Math.min(0, d.modelCostUsd));
          const height = Math.max(d.modelCostUsd === 0 ? 0 : 1.5, bottom - top);
          const up = d.modelCostUsd >= 0;
          // Data end rounded, the end facing the baseline square
          const path = up
            ? `M${x},${top + height} V${top + r} q0,-${r} ${r},-${r} H${x + bar - r} q${r},0 ${r},${r} V${top + height} Z`
            : `M${x},${top} V${top + height - r} q0,${r} ${r},${r} H${x + bar - r} q${r},0 ${r},-${r} V${top} Z`;
          return (
            <g key={d.date}>
              <rect
                className="dbars__hit"
                x={i * slot}
                y={0}
                width={slot}
                height={H}
                onMouseEnter={() => setHover(i)}
              />
              {height > 0 && (
                <path
                  className={`dbars__bar ${up ? "is-up" : "is-down"}${hover === i ? " is-hover" : ""}`}
                  d={path}
                />
              )}
            </g>
          );
        })}
        <line className="dbars__zero" x1={0} x2={W} y1={zero} y2={zero} />
      </svg>
      <div className="dbars__axis">
        <span>{series[0]!.date}</span>
        <span>{series[series.length - 1]!.date}</span>
      </div>
      {h && hover !== null && (
        <div
          className="dbars__tip"
          style={{
            left: `${((hover + 0.5) / series.length) * 100}%`,
            transform: `translateX(${hover / series.length > 0.7 ? "-100%" : hover / series.length < 0.3 ? "0" : "-50%"})`,
          }}
          role="status"
        >
          <strong>{h.date}</strong>
          <span>
            Claude API <b>{usd(h.modelCostUsd)}</b>
          </span>
          <span>{h.runs} tests</span>
        </div>
      )}
    </div>
  );
}
