"use client";

import { useState } from "react";
import type { RunRow } from "@/lib/account-format";
import { RunsTable } from "./RunsTable";

const FILTERS = [
  { key: "all", label: "All", match: () => true },
  { key: "failed", label: "Bugs found", match: (r: RunRow) => r.status === "failed" },
  { key: "passed", label: "Passed", match: (r: RunRow) => r.status === "passed" },
  {
    key: "other",
    label: "Other",
    match: (r: RunRow) => r.status !== "failed" && r.status !== "passed",
  },
] as const;

type Key = (typeof FILTERS)[number]["key"];

export function RunsFilter({ runs, initial }: { runs: RunRow[]; initial?: string }) {
  const [f, setF] = useState<Key>(
    FILTERS.some((x) => x.key === initial) ? (initial as Key) : "all",
  );
  const active = FILTERS.find((x) => x.key === f)!;
  const shown = runs.filter(active.match);
  return (
    <>
      <div className="seg seg--left" role="group" aria-label="Filter runs">
        {FILTERS.map((x) => (
          <button key={x.key} type="button" aria-pressed={f === x.key} onClick={() => setF(x.key)}>
            {x.label} <span className="seg__count">{runs.filter(x.match).length}</span>
          </button>
        ))}
      </div>
      {shown.length ? <RunsTable runs={shown} /> : <p className="card__note">No runs here yet.</p>}
    </>
  );
}
