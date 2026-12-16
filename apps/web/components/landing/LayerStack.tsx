"use client";

/**
 * The "only where the change touches" visual.
 * At the bottom the full release test (wide layer), on top the tests picked for the PR (small layer).
 * The PR layer rises, the dots turn green one by one and one of them finds a problem.
 */
import { useRef } from "react";
import { useLoopClock } from "./useLoopClock";

const COLS = 14;
const ROWS = 6;
const TOTAL = COLS * ROWS;
const BUG_INDEX = 47;

const CYCLE = 10000;
const LIFT_AT = 300;
const RUN_AT = 1500;
const STEP_MS = 55;
const STILL = 9000;

export function LayerStack() {
  const ref = useRef<HTMLDivElement>(null);
  const t = useLoopClock(CYCLE, STILL, ref);

  const lifted = t >= LIFT_AT && t < CYCLE - 600;
  const checked = Math.max(0, Math.min(TOTAL, Math.floor((t - RUN_AT) / STEP_MS)));
  const bugFound = checked > BUG_INDEX;

  return (
    <div className="layers" ref={ref}>
      <div className="layers__scene" aria-hidden>
        <div className="layers__world">
          <div className="plane plane--release" />
          <div
            className="plane plane--pr"
            style={{ transform: `translateZ(${lifted ? 70 : 0}px)` }}
          >
            {Array.from({ length: TOTAL }, (_, i) => {
              const done = i < checked;
              const cls = !done ? "dot" : i === BUG_INDEX ? "dot is-bug" : "dot is-pass";
              return <span key={i} className={cls} />;
            })}
          </div>
        </div>
      </div>

      <span className="chip chip--release" aria-hidden>
        Release suite
      </span>
      <span
        className="chip chip--pr"
        aria-hidden
        style={{ opacity: lifted ? 1 : 0, transition: "opacity .4s" }}
      >
        This pull request
      </span>

      {bugFound && (
        <div className="tip" aria-hidden>
          <strong>Bug confirmed</strong>
          Video and repro steps added to the PR
        </div>
      )}

      <div className="layers__stats">
        <span>
          Picked from the diff: <b>{TOTAL}</b> of 1,240 steps
        </span>
        <span>
          Checked: <b>{checked}</b> / {TOTAL}
          {bugFound && (
            <>
              {" "}
              with <b style={{ color: "var(--bug)" }}>1 bug</b>
            </>
          )}
        </span>
      </div>
    </div>
  );
}
