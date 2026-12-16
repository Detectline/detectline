/**
 * Per-minute turn (Cron): measure, confirm states, write to D1, handle automatic incidents and
 * alerts, prepare the page JSON. One step's failure doesn't stop the rest; skipping a turn beats
 * breaking the page (the next turn is a minute later).
 */
import { planAlerts, type AlertKey, type AlertMail } from "./alerts";
import { COMPONENT_IDS, type ComponentId, type Env, type State } from "./config";
import { addMinute } from "./daily";
import { confirm, parseApiStatus, rawStates, statuspageState, type Measurements } from "./evaluate";
import { HISTORY_RETENTION_DAYS, HISTORY_SHOWN, planHistory } from "./history";
import { planAutoIncidents } from "./incidents";
import { fetchJson, probe } from "./probes";
import { HISTORY_DAYS, renderStatus, type PageStatus } from "./render";
import {
  createIncident,
  getDays,
  getMeta,
  historyStatements,
  openIncidents,
  openOutages,
  pruneOutagesStatement,
  recentOutages,
  pruneSamplesStatement,
  resolveIncident,
  sampleStatements,
  saveCurrentStatement,
  setMetaStatements,
  upsertDayStatement,
} from "./store";

const DAY_MS = 86_400_000;
const SAMPLE_RETENTION_MS = 2 * DAY_MS;

const indicator = (json: unknown) =>
  (json as { status?: { indicator?: unknown } } | null)?.status?.indicator;

export async function measure(env: Env): Promise<Measurements> {
  const [website, signIn, apiJson, anthropic, github] = await Promise.all([
    probe(env.SITE_URL),
    probe(new URL("/sign-in", env.SITE_URL).href),
    fetchJson(env.STATUS_API_URL),
    fetchJson(env.ANTHROPIC_STATUS_URL),
    fetchJson(env.GITHUB_STATUS_URL),
  ]);
  return {
    website,
    signIn,
    api: parseApiStatus(apiJson),
    anthropic: statuspageState(indicator(anthropic)),
    github: statuspageState(indicator(github)),
  };
}

/** Email via Resend; counts as sent if not configured (alerts off). */
async function sendMail(env: Env, mail: AlertMail): Promise<boolean> {
  if (!env.ALERT_EMAIL || !env.RESEND_API_KEY || !env.ALERT_FROM) return true;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: env.ALERT_FROM,
        to: env.ALERT_EMAIL.split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        subject: mail.subject,
        text: mail.text,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function tick(
  env: Env,
  now = new Date(),
  measurements?: Measurements,
): Promise<PageStatus> {
  const at = now.toISOString();
  const today = at.slice(0, 10);
  const m = measurements ?? (await measure(env));
  const raw = rawStates(m);
  const meta = await getMeta(env.DB);

  // Confirmed states and how long each outage has lasted
  const confirmed = {} as Record<ComponentId, State>;
  const outageMinutes: Partial<Record<ComponentId, number>> = {};
  const metaUpdates: [string, string | null][] = [];
  for (const c of COMPONENT_IDS) {
    const state = confirm(
      raw[c],
      meta.get(`raw:${c}`) as State | undefined,
      meta.get(`state:${c}`) as State | undefined,
    );
    confirmed[c] = state;
    metaUpdates.push([`raw:${c}`, raw[c]], [`state:${c}`, state]);
    if (state === "outage") {
      const since = meta.get(`outage_since:${c}`) ?? at;
      outageMinutes[c] = Math.floor((now.getTime() - Date.parse(since)) / 60_000);
      metaUpdates.push([`outage_since:${c}`, since]);
    } else {
      metaUpdates.push([`outage_since:${c}`, null]);
    }
  }
  const apiFailStreak = m.api ? 0 : Number(meta.get("api_fail_streak") ?? 0) + 1;
  metaUpdates.push(["api_fail_streak", String(apiFailStreak)]);

  // Outage history: the list at the bottom of the page (history.ts)
  const outageSince = Object.fromEntries(
    metaUpdates
      .filter(([k, v]) => k.startsWith("outage_since:") && v)
      .map(([k, v]) => [k.slice(13), v]),
  ) as Partial<Record<ComponentId, string>>;
  const historyPlan = planHistory(confirmed, await openOutages(env.DB), at, outageSince);

  // Measurements, daily summary, turn state: in one go
  const todayRows = await getDays(env.DB, today);
  await env.DB.batch([
    ...sampleStatements(
      env.DB,
      at,
      COMPONENT_IDS.map((c) => ({ component: c, raw: raw[c], state: confirmed[c] })),
    ),
    ...COMPONENT_IDS.map((c) =>
      upsertDayStatement(env.DB, c, addMinute(todayRows.get(c)?.[0], today, confirmed[c])),
    ),
    ...setMetaStatements(env.DB, metaUpdates),
    pruneSamplesStatement(env.DB, new Date(now.getTime() - SAMPLE_RETENTION_MS).toISOString()),
    ...historyStatements(env.DB, historyPlan, at),
    pruneOutagesStatement(
      env.DB,
      new Date(now.getTime() - HISTORY_RETENTION_DAYS * DAY_MS).toISOString(),
    ),
  ]);

  // Automatic incidents
  const plan = planAutoIncidents(confirmed, outageMinutes, await openIncidents(env.DB));
  if (plan.open) {
    await createIncident(env.DB, {
      ...plan.open,
      source: "auto",
      at,
      label: "Investigating",
      body: plan.open.body,
    });
  }
  for (const r of plan.resolve) await resolveIncident(env.DB, r.id, at, r.body);

  // Alerts to the team: an email that fails to send doesn't change state and is retried next turn
  const active = new Set(JSON.parse(meta.get("alerts") ?? "[]") as AlertKey[]);
  const { mails } = planAlerts({
    apiFailStreak,
    websiteDown: confirmed.website === "outage",
    active,
    siteUrl: env.SITE_URL,
    statusApiUrl: env.STATUS_API_URL,
    now: at,
  });
  for (const mail of mails) {
    if (!(await sendMail(env, mail))) continue;
    if (mail.kind === "down") active.add(mail.key);
    else active.delete(mail.key);
  }

  await env.DB.batch(setMetaStatements(env.DB, [["alerts", JSON.stringify([...active])]]));
  return rerender(env, now, confirmed);
}

/**
 * Recomputes and stores the page JSON without probing. Without given states, the last turn's
 * confirmed states are used (when an incident is opened / updated by hand: admin.ts).
 */
export async function rerender(
  env: Env,
  now = new Date(),
  current?: Record<ComponentId, State>,
): Promise<PageStatus> {
  const at = now.toISOString();
  const today = at.slice(0, 10);
  let states = current;
  if (!states) {
    const meta = await getMeta(env.DB);
    states = Object.fromEntries(
      COMPONENT_IDS.map((c) => [c, (meta.get(`state:${c}`) as State | undefined) ?? "operational"]),
    ) as Record<ComponentId, State>;
  }
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - (HISTORY_DAYS - 1) * DAY_MS)
    .toISOString()
    .slice(0, 10);
  const page = renderStatus({
    now,
    current: states,
    rows: Object.fromEntries(await getDays(env.DB, since)),
    incidents: await openIncidents(env.DB),
    history: await recentOutages(env.DB, HISTORY_SHOWN),
  });
  await saveCurrentStatement(env.DB, JSON.stringify(page), at).run();
  return page;
}
