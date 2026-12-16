"use client";

/**
 * Top-right toasts (lib/toast.ts). The box opens as a "popover": it sits in the browser's top
 * layer, so it also shows above an open dialog. Each message slides in from the right and slides
 * out when its time runs out (paused on hover); × closes it.
 */
import { useEffect, useRef, useState } from "react";
import { toast, type Toast } from "@/lib/toast";

export function Toaster() {
  const root = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<Toast[]>([]);

  useEffect(() => toast.subscribe(setItems), []);

  // On a new message, move the box to the top layer (again) so it stays above a dialog
  // opened later
  useEffect(() => {
    const el = root.current;
    if (!el || typeof el.showPopover !== "function") return;
    try {
      if (el.matches(":popover-open")) el.hidePopover();
      if (items.length) el.showPopover();
    } catch {
      // Without popover support it stays in the normal layer
    }
  }, [items]);

  return (
    <div ref={root} className="toaster" popover="manual" role="region" aria-label="Notifications">
      <ol className="toaster__list">
        {items.map((t) => (
          <ToastItem key={t.id} t={t} />
        ))}
      </ol>
    </div>
  );
}

function ToastItem({ t }: { t: Toast }) {
  const [leaving, setLeaving] = useState(false);
  const [paused, setPaused] = useState(false);
  const remaining = useRef(t.duration);
  const started = useRef(Date.now());

  // Timer: paused on hover, resumes with the remaining time on leave
  useEffect(() => {
    if (paused || leaving) return;
    started.current = Date.now();
    const timer = window.setTimeout(() => setLeaving(true), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current -= Date.now() - started.current;
    };
  }, [paused, leaving]);

  return (
    <li
      className={`toast toast--${t.kind}${leaving ? " toast--leaving" : ""}`}
      role={t.kind === "error" ? "alert" : "status"}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onAnimationEnd={(e) => {
        if (leaving && e.animationName === "toast-out") toast.dismiss(t.id);
      }}
    >
      <span className="toast__icon" aria-hidden>
        {t.kind === "error" ? (
          <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
            <path
              fillRule="evenodd"
              d="M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm0-12a1 1 0 0 1 1 1v3.5a1 1 0 1 1-2 0V7a1 1 0 0 1 1-1Zm0 8.75a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2Z"
            />
          </svg>
        ) : t.kind === "success" ? (
          <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
            <path
              fillRule="evenodd"
              d="M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm3.7-9.8a1 1 0 0 0-1.4-1.4L9 10.1 7.7 8.8a1 1 0 0 0-1.4 1.4l2 2a1 1 0 0 0 1.4 0l4-4Z"
            />
          </svg>
        ) : (
          <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
            <path
              fillRule="evenodd"
              d="M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm0-10.5a1 1 0 0 1 1 1V13a1 1 0 1 1-2 0V8.5a1 1 0 0 1 1-1Zm0-1.25a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2Z"
            />
          </svg>
        )}
      </span>
      <p className="toast__msg">{t.message}</p>
      <button
        type="button"
        className="toast__close"
        aria-label="Dismiss"
        onClick={() => setLeaving(true)}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" stroke="currentColor" strokeWidth="1.6">
          <path d="M3 3l8 8M11 3l-8 8" strokeLinecap="round" />
        </svg>
      </button>
      <span
        className="toast__bar"
        style={{
          animationDuration: `${t.duration}ms`,
          animationPlayState: paused || leaving ? "paused" : "running",
        }}
        aria-hidden
      />
    </li>
  );
}
