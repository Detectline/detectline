"use client";

/**
 * Tests running now and waiting in the queue. Refreshes every 5 seconds; when a test finishes
 * the rest of the page (stats, problems) refreshes too.
 *
 * No progress percentage: the agent doesn't know in advance how many steps a test will take.
 * Instead it shows what is actually known: the current step, what it's doing and the elapsed time.
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { prLabel, type ActiveRun } from "@/lib/account-format";

function elapsed(from: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(from).getTime()) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function ActiveRuns({ initial }: { initial: ActiveRun[] }) {
  const router = useRouter();
  const [runs, setRuns] = useState(initial);
  const [now, setNow] = useState(() => Date.now());
  const prevIds = useRef(new Set(initial.map((r) => r.id)));

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(async () => {
      // Not polled while the tab is in the background (forgotten tabs shouldn't request every 5 seconds)
      if (document.hidden) return;
      const res = await fetch("/api/me/active", { cache: "no-store" }).catch(() => null);
      if (!res?.ok) return;
      const { active } = (await res.json()) as { active: ActiveRun[] };
      const ids = new Set(active.map((r) => r.id));
      // If a test finished, the stats and problem list have changed too
      if ([...prevIds.current].some((id) => !ids.has(id))) router.refresh();
      prevIds.current = ids;
      setRuns(active);
    }, 5000);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [router]);

  const running = runs.filter((r) => r.status === "running").length;
  const queued = runs.length - running;

  return (
    <section className="card">
      <div className="card__head">
        <h2>Active test runs</h2>
        <span className="pill-count">
          {runs.length === 0 ? (
            "Nothing running"
          ) : (
            <>
              <span className="live-dot" aria-hidden />
              {running} running{queued ? `, ${queued} queued` : ""}
            </>
          )}
        </span>
      </div>
      {runs.length === 0 ? (
        <p className="card__note">
          Tests start when someone approves the Detectline comment on a pull request.
        </p>
      ) : (
        <ul className="active">
          {runs.map((r) => (
            <li key={r.id}>
              <Link href={`/dashboard/runs/${r.id}`} className="active__pr">
                {prLabel(r.repoFullName, r.prNumber) ?? r.flowName}
              </Link>
              <span className={`badge badge--${r.status === "running" ? "live" : "muted"}`}>
                {r.status === "running" ? "Running" : "Queued"}
              </span>
              <span className="active__step">
                {r.status === "queued"
                  ? "Waiting for a test browser"
                  : r.step
                    ? `Step ${r.step.index} · ${r.step.label}`
                    : "Opening the preview"}
              </span>
              <span className="active__time">{elapsed(r.startedAt ?? r.createdAt, now)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
