/**
 * Manual incident management on the status page (the Worker's admin API: src/admin.ts).
 *
 *   pnpm --filter @detectline/status incident list
 *   pnpm --filter @detectline/status incident open --title "…" --impact minor|major|critical|maintenance \
 *     --components queue,browsers --body "…" [--label "Identified"]
 *   pnpm --filter @detectline/status incident update <id> --label "Monitoring" --body "…"
 *   pnpm --filter @detectline/status incident resolve <id> --body "…"
 *
 * Environment: STATUS_ADMIN_TOKEN (the Worker's ADMIN_TOKEN), STATUS_URL (default
 * https://status.detectline.ai; locally http://127.0.0.1:8787). Write texts in English: customers
 * see them on the page.
 */
import { parseArgs } from "node:util";

const USAGE = `Usage:
  incident list
  incident open --title "…" --impact minor|major|critical|maintenance --components a,b --body "…" [--label "…"]
  incident update <id> --label "…" --body "…"
  incident resolve <id> --body "…"
Components: website, dashboard, events, checks, queue, browsers, ai`;

const { values, positionals } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  allowPositionals: true,
  options: {
    title: { type: "string" },
    impact: { type: "string" },
    components: { type: "string" },
    body: { type: "string" },
    label: { type: "string" },
  },
  strict: true,
});
const [command, id] = positionals;
const base = (process.env.STATUS_URL ?? "https://status.detectline.ai").replace(/\/+$/, "");
const token = process.env.STATUS_ADMIN_TOKEN;

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

if (!command) fail(USAGE);
if (!token) fail("STATUS_ADMIN_TOKEN is not set (the Worker's ADMIN_TOKEN).");

async function call(method: "GET" | "POST", path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) fail(`[incident] ${res.status}: ${String(json.error ?? res.statusText)}`);
  return json;
}

const needId = () => (id && /^\d+$/.test(id) ? id : fail(`Incident number required.\n\n${USAGE}`));

switch (command) {
  case "list": {
    const { incidents } = (await call("GET", "/api/admin/incidents")) as {
      incidents: {
        id: number;
        title: string;
        impact: string;
        source: string;
        startedAt: string;
        components: string[];
      }[];
    };
    if (!incidents.length) console.log("[incident] No open incidents.");
    for (const i of incidents) {
      console.log(
        `#${i.id}  ${i.impact.padEnd(11)} ${i.source.padEnd(6)} ${i.startedAt}  ${i.title}  (${i.components.join(", ")})`,
      );
    }
    break;
  }
  case "open": {
    const r = await call("POST", "/api/admin/incidents", {
      title: values.title,
      impact: values.impact,
      components: values.components
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      body: values.body,
      ...(values.label ? { label: values.label } : {}),
    });
    console.log(`[incident] Opened: #${String(r.id)}`);
    break;
  }
  case "update":
    await call("POST", `/api/admin/incidents/${needId()}/updates`, {
      label: values.label,
      body: values.body,
    });
    console.log(`[incident] #${id} updated.`);
    break;
  case "resolve":
    await call("POST", `/api/admin/incidents/${needId()}/resolve`, { body: values.body });
    console.log(`[incident] #${id} resolved.`);
    break;
  default:
    fail(USAGE);
}
