/**
 * Email alerts to the team (a pure decision; tick.ts sends them).
 *
 * The api's own monitor (ALERT_EMAIL) goes quiet when the api goes down. This Worker runs
 * elsewhere, so it writes when:
 * - api: /api/status has been unreachable for API_DOWN_TURNS turns in a row
 * - website: the site hasn't loaded for two turns in a row (a confirmed outage)
 * Each problem sends "down" once and "resolved" once when it recovers.
 */

export type AlertKey = "api" | "website";
export const API_DOWN_TURNS = 2;

export interface AlertInput {
  /** How many turns in a row /api/status has been unreachable. */
  apiFailStreak: number;
  websiteDown: boolean;
  /** Problems that have had a "down" email (and no "resolved" yet). */
  active: Set<AlertKey>;
  siteUrl: string;
  statusApiUrl: string;
  now: string;
}

export interface AlertMail {
  key: AlertKey;
  kind: "down" | "resolved";
  subject: string;
  text: string;
}

export function planAlerts(i: AlertInput): { mails: AlertMail[]; active: Set<AlertKey> } {
  const down: Record<AlertKey, boolean> = {
    api: i.apiFailStreak >= API_DOWN_TURNS,
    website: i.websiteDown,
  };
  const mails: AlertMail[] = [];
  const active = new Set(i.active);
  for (const key of ["api", "website"] as const) {
    if (down[key] && !active.has(key)) {
      active.add(key);
      mails.push(
        key === "api"
          ? {
              key,
              kind: "down",
              subject: "[Detectline status] The api is unreachable",
              text:
                `status.detectline.ai can't reach ${i.statusApiUrl} (checked ${i.now}).\n\n` +
                "The api's own alerts can't be sent while it's down, so this one comes from the status page. " +
                "Tests, GitHub checks and the dashboard are likely affected.",
            }
          : {
              key,
              kind: "down",
              subject: "[Detectline status] The website is down",
              text: `${i.siteUrl} hasn't responded for two checks in a row (last check ${i.now}).`,
            },
      );
    } else if (!down[key] && active.has(key)) {
      active.delete(key);
      mails.push({
        key,
        kind: "resolved",
        subject: `[Detectline status] Resolved: the ${key === "api" ? "api" : "website"} is back`,
        text: `Back to normal at ${i.now}.`,
      });
    }
  }
  return { mails, active };
}
