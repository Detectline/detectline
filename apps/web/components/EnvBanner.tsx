"use client";

import { useEffect, useState } from "react";

const KEY = "dl-app-env";

/**
 * A fixed "Staging" label at the bottom of the screen on staging. Draws nothing in production.
 *
 * The environment is read from the api at runtime (/api/env → api /env, APP_ENV): staging and
 * production use the same image, so a value can't be baked into static pages at build time. Asked
 * once per browser session; if the request fails the label stays hidden and the page is unaffected.
 */
export function EnvBanner() {
  const [env, setEnv] = useState<string | null>(null);

  useEffect(() => {
    let cached: string | null = null;
    try {
      cached = sessionStorage.getItem(KEY);
    } catch {
      // private window / storage disabled: asked on every page
    }
    if (cached) {
      setEnv(cached);
      return;
    }
    const ctrl = new AbortController();
    fetch("/api/env", { signal: ctrl.signal })
      .then((r) => (r.ok ? (r.json() as Promise<{ env?: string }>) : null))
      .then((data) => {
        if (!data?.env) return;
        try {
          sessionStorage.setItem(KEY, data.env);
        } catch {
          // not important
        }
        setEnv(data.env);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, []);

  if (env !== "staging") return null;
  return (
    <div className="env-banner" role="status">
      <strong>Staging</strong> · test environment, not production
    </div>
  );
}
