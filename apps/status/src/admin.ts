/**
 * Manual incident management: a token-protected admin API (used by scripts/incident.ts).
 *
 *   GET  /api/admin/incidents                 open incidents
 *   POST /api/admin/incidents                 { title, impact, components, body, label? }
 *   POST /api/admin/incidents/:id/updates     { label, body }
 *   POST /api/admin/incidents/:id/resolve     { body }
 *
 * Auth: Authorization: Bearer <ADMIN_TOKEN> (a Worker secret). Without a token these routes don't
 * exist (404). Comparison runs in constant time. After every change the page JSON is recomputed
 * without probing, so announcements show right away.
 */
import { COMPONENT_IDS, type ComponentId, type Env } from "./config";
import type { Impact } from "./incidents";
import { addUpdate, createIncident, openIncidents, resolveIncident } from "./store";

export const MAX_TITLE = 120;
export const MAX_BODY = 2000;
export const MAX_LABEL = 40;
const IMPACTS: Impact[] = ["minor", "major", "critical", "maintenance"];

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const text = (v: unknown, max: number, field: string): Result<string> => {
  if (typeof v !== "string" || !v.trim()) return { ok: false, error: `${field} is required` };
  if (v.trim().length > max)
    return { ok: false, error: `${field} must be at most ${max} characters` };
  return { ok: true, value: v.trim() };
};

export interface NewIncident {
  title: string;
  impact: Impact;
  components: ComponentId[];
  body: string;
  label: string;
}

/** A new incident; the default label is "In progress" for maintenance, "Investigating" otherwise. */
export function parseNewIncident(json: unknown): Result<NewIncident> {
  const o = (json ?? {}) as Record<string, unknown>;
  const title = text(o.title, MAX_TITLE, "title");
  if (!title.ok) return title;
  const body = text(o.body, MAX_BODY, "body");
  if (!body.ok) return body;
  if (!IMPACTS.includes(o.impact as Impact)) {
    return { ok: false, error: `impact must be one of ${IMPACTS.join(", ")}` };
  }
  const impact = o.impact as Impact;
  const comps = o.components;
  if (
    !Array.isArray(comps) ||
    !comps.length ||
    !comps.every((c) => COMPONENT_IDS.includes(c as ComponentId))
  ) {
    return {
      ok: false,
      error: `components must be a non-empty list of ${COMPONENT_IDS.join(", ")}`,
    };
  }
  let label = impact === "maintenance" ? "In progress" : "Investigating";
  if (o.label !== undefined) {
    const l = text(o.label, MAX_LABEL, "label");
    if (!l.ok) return l;
    label = l.value;
  }
  return {
    ok: true,
    value: {
      title: title.value,
      impact,
      components: [...new Set(comps as ComponentId[])],
      body: body.value,
      label,
    },
  };
}

export function parseUpdate(json: unknown): Result<{ label: string; body: string }> {
  const o = (json ?? {}) as Record<string, unknown>;
  const label = text(o.label, MAX_LABEL, "label");
  if (!label.ok) return label;
  const body = text(o.body, MAX_BODY, "body");
  if (!body.ok) return body;
  return { ok: true, value: { label: label.value, body: body.value } };
}

/** Constant-time comparison (a length difference doesn't change the time either). */
export async function sameToken(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/** null if it isn't an admin request; otherwise the response. `rerender` recomputes the page JSON. */
export async function handleAdmin(
  req: Request,
  env: Env,
  rerender: () => Promise<void>,
): Promise<Response | null> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/api/admin/")) return null;
  if (!env.ADMIN_TOKEN) return json(404, { error: "not_found" });
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || !(await sameToken(token, env.ADMIN_TOKEN))) {
    return json(401, { error: "unauthorized" });
  }

  const now = new Date().toISOString();
  const path = url.pathname.replace(/\/+$/, "");
  const body = req.method === "POST" ? await req.json().catch(() => null) : null;

  if (path === "/api/admin/incidents" && req.method === "GET") {
    return json(200, { incidents: await openIncidents(env.DB) });
  }
  if (path === "/api/admin/incidents" && req.method === "POST") {
    const p = parseNewIncident(body);
    if (!p.ok) return json(400, { error: p.error });
    const id = await createIncident(env.DB, { ...p.value, source: "manual", at: now });
    await rerender();
    return json(201, { id });
  }
  const m = path.match(/^\/api\/admin\/incidents\/(\d+)\/(updates|resolve)$/);
  if (m && req.method === "POST") {
    const id = Number(m[1]);
    const open = await openIncidents(env.DB);
    if (!open.some((i) => i.id === id))
      return json(404, { error: "no open incident with this id" });
    if (m[2] === "updates") {
      const u = parseUpdate(body);
      if (!u.ok) return json(400, { error: u.error });
      await addUpdate(env.DB, id, now, u.value.label, u.value.body);
    } else {
      const b = text((body as Record<string, unknown> | null)?.body, MAX_BODY, "body");
      if (!b.ok) return json(400, { error: b.error });
      await resolveIncident(env.DB, id, now, b.value);
    }
    await rerender();
    return json(200, { id });
  }
  return json(405, { error: "method_not_allowed" });
}
