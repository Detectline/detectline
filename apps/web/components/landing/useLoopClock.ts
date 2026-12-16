"use client";

import { useEffect, useState, type RefObject } from "react";

/**
 * Shared clock for animations: counts from 0 to `cycle` milliseconds, then starts over.
 * The whole scene is derived from this one number, so the animation plays the same every loop.
 *
 * - With reduced motion on, the scene freezes at `still`.
 * - The clock stops while the component is off screen (no wasted work).
 */
export function useLoopClock(
  cycle: number,
  still: number,
  target?: RefObject<HTMLElement | null>,
): number {
  const [t, setT] = useState(0);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setT(still);
      return;
    }

    let raf = 0;
    let running = true;
    let elapsed = 0;
    let lastFrame = performance.now();
    let lastSet = -1000;

    const frame = (now: number) => {
      if (running) {
        elapsed = (elapsed + (now - lastFrame)) % cycle;
        if (Math.abs(elapsed - lastSet) >= 40) {
          lastSet = elapsed;
          setT(elapsed);
        }
      }
      lastFrame = now;
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);

    let observer: IntersectionObserver | undefined;
    if (target?.current) {
      observer = new IntersectionObserver(([entry]) => {
        running = entry.isIntersecting;
      });
      observer.observe(target.current);
    }

    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
    };
  }, [cycle, still, target]);

  return t;
}
