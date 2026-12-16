"use client";

import { ErrorToast } from "@/components/ErrorToast";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

export type DemoState = {
  used: number;
  limit: number;
  last: { id: string; status: string } | null;
};

/**
 * On Overview, before the first real test: a test on the ready-made demo store. No GitHub
 * needed; the store has a deliberate bug the test should find (api: runs/demo.ts).
 */
export function DemoStore({ state }: { state: DemoState }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const left = Math.max(0, state.limit - state.used);
  const running = state.last && (state.last.status === "queued" || state.last.status === "running");

  async function start() {
    setBusy(true);
    setError(null);
    const res = await fetch("/api/me/demo", { method: "POST", credentials: "include" }).catch(
      () => null,
    );
    if (!res?.ok) {
      const body = (await res?.json().catch(() => null)) as { message?: string } | null;
      setBusy(false);
      return setError(body?.message ?? "Couldn't start the demo test. Try again in a minute.");
    }
    const { runId } = (await res.json()) as { runId: string };
    router.push(`/dashboard/runs/${runId}`);
  }

  return (
    <section className="card demo-store" aria-labelledby="demo-store-title">
      <div className="card__head">
        <h2 id="demo-store-title">Try it on a demo store</h2>
        <a href="/demo-store/index.html" target="_blank" rel="noopener" className="link">
          Open the store
        </a>
      </div>
      <p className="card__note card__note--top">
        Watch Detectline test a real checkout before you connect anything. It adds two products,
        applies a coupon, checks every amount against the store&apos;s own rules and places the
        order. The store has one bug planted in it. The test takes about two minutes and costs a few
        cents on your key.
      </p>
      <div className="demo-store__actions">
        {running ? (
          <Link href={`/dashboard/runs/${state.last!.id}`} className="btn btn--dark btn--small">
            Watch the running test
          </Link>
        ) : left > 0 ? (
          <button
            type="button"
            className="btn btn--dark btn--small"
            onClick={() => void start()}
            disabled={busy}
          >
            {busy ? "Starting…" : "Test the demo store"}
          </button>
        ) : null}
        {state.last && !running && (
          <Link href={`/dashboard/runs/${state.last.id}`} className="link">
            See the last demo test
          </Link>
        )}
        <span className="muted">
          {left === 0
            ? `You've used all ${state.limit} demo tests.`
            : `${left} of ${state.limit} demo tests left.`}
        </span>
      </div>
      <ErrorToast message={error} />
    </section>
  );
}
