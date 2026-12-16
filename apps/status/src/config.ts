/**
 * Status page: components, services and the Worker environment.
 *
 * Services are the rows on the page; each one's components are measured separately. A service's
 * state is the worst of its components. Texts are in English (shown to customers).
 */

export type State = "operational" | "degraded" | "outage" | "maintenance";
/** Day state: days before monitoring started are "none". */
export type DayState = State | "none";

export const COMPONENT_IDS = [
  "website",
  "dashboard",
  "events",
  "checks",
  "queue",
  "browsers",
  "ai",
] as const;
export type ComponentId = (typeof COMPONENT_IDS)[number];

export interface ComponentInfo {
  id: ComponentId;
  name: string;
  description: string;
}

export interface ServiceInfo {
  id: string;
  name: string;
  description: string;
  components: ComponentInfo[];
}

export const SERVICES: ServiceInfo[] = [
  {
    id: "web",
    name: "Web application",
    description: "The website, sign-in and the dashboard.",
    components: [
      { id: "website", name: "Website", description: "detectline.ai and the documentation." },
      { id: "dashboard", name: "Dashboard", description: "Signing in, test results and settings." },
    ],
  },
  {
    id: "github",
    name: "GitHub integration",
    description: "Pull request events, checks and comments on GitHub.",
    components: [
      {
        id: "events",
        name: "Pull request events",
        description: "Receiving pull requests and approvals from GitHub.",
      },
      {
        id: "checks",
        name: "Checks & comments",
        description: "Posting test results back to your pull requests.",
      },
    ],
  },
  {
    id: "runs",
    name: "Test runs",
    description: "Approved tests start within minutes and run in a real browser.",
    components: [
      { id: "queue", name: "Queue", description: "Approved tests waiting to start." },
      { id: "browsers", name: "Browser workers", description: "Real browsers that run the tests." },
      { id: "ai", name: "AI model", description: "Anthropic's API, which drives the browser." },
    ],
  },
];

export const COMPONENT_NAME: Record<ComponentId, string> = Object.fromEntries(
  SERVICES.flatMap((s) => s.components.map((c) => [c.id, c.name])),
) as Record<ComponentId, string>;

/** Weight of states when picking the worst (maintenance counts lighter than degraded). */
const RANK: Record<DayState, number> = {
  none: 0,
  operational: 1,
  maintenance: 2,
  degraded: 3,
  outage: 4,
};

export function worst<T extends DayState>(a: T, b: T): T {
  return RANK[b] > RANK[a] ? b : a;
}

/** Worker environment (bindings, variables and secrets in wrangler.toml). */
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** The site probed from outside (e.g. https://detectline.ai). */
  SITE_URL: string;
  /** The api's public component status (e.g. https://detectline.ai/api/status). */
  STATUS_API_URL: string;
  ANTHROPIC_STATUS_URL: string;
  GITHUB_STATUS_URL: string;
  /** Alert email: sent when all three are set (Resend). */
  ALERT_EMAIL?: string;
  ALERT_FROM?: string;
  RESEND_API_KEY?: string;
  /** Admin API (manual incidents); off when not set. */
  ADMIN_TOKEN?: string;
}
