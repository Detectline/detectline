/**
 * Admin panel (/admin/<secret key>?tab=...). Never linked from anywhere.
 * The protection layers live in the api: admin/guard.ts. This page shows 404 on 404 and asks for a code when locked.
 */
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AdminShell } from "@/components/admin/AdminShell";
import { DailyBars, type DayPoint } from "@/components/admin/DailyBars";
import { Silk } from "@/components/site/Silk";
import {
  AdminUnlock,
  BanToggle,
  CreateUserForm,
  TeamActions,
} from "@/components/admin/AdminClient";
import { usd, when } from "@/lib/account-format";
import { adminGet, adminKeyMatches } from "@/lib/admin";

const NOT_FOUND_TITLE = "404: This page could not be found.";

const TABS = [
  ["overview", "Overview"],
  ["usage", "Usage"],
  ["users", "Users"],
  ["teams", "Teams"],
  ["anomalies", "Anomalies"],
  ["logs", "Logs"],
] as const;
type Tab = (typeof TABS)[number][0];

const CATEGORY_TONE: Record<string, string> = {
  security: "fail",
  auth: "live",
  user: "live",
  team: "live",
  limits: "pass",
  view: "muted",
  runs: "muted",
  project: "muted",
  data: "live",
};

type Search = Record<string, string | undefined>;
type AdminSession = { email: string; unlocked: boolean; method?: string };

// The tab title says "Admin" only to people with access; others see the 404 page's title
// (so the title doesn't reveal that the panel exists)
export async function generateMetadata({
  params,
}: {
  params: Promise<{ key: string }>;
}): Promise<Metadata> {
  const { key } = await params;
  if (!adminKeyMatches(key)) return { title: NOT_FOUND_TITLE };
  const session = await adminGet<AdminSession>("/admin/session", key);
  return { title: session.status === 200 ? "Admin · Detectline" : NOT_FOUND_TITLE };
}

export default async function AdminPage({
  params,
  searchParams,
}: {
  params: Promise<{ key: string }>;
  searchParams: Promise<Search>;
}) {
  const { key } = await params;
  const sp = await searchParams;
  const session = await adminGet<AdminSession>("/admin/session", key);
  if (session.status !== 200 || !session.data) notFound();
  if (!session.data.unlocked) {
    return (
      <main className="hero--fill hero--auth admin-unlock-page">
        <Silk staticImage />
        <div className="wrap">
          <AdminUnlock
            adminKey={key}
            email={session.data.email}
            method={session.data.method === "email" ? "email" : "totp"}
          />
        </div>
      </main>
    );
  }
  const tab: Tab = TABS.some(([t]) => t === sp.tab) ? (sp.tab as Tab) : "overview";
  const base = `/admin/${key}`;

  return (
    <AdminShell adminKey={key} email={session.data.email} tabs={TABS} tab={tab}>
      {tab === "overview" && <Overview adminKey={key} base={base} />}
      {tab === "usage" && <Usage adminKey={key} days={sp.days} base={base} />}
      {tab === "users" && <Users adminKey={key} q={sp.q} base={base} />}
      {tab === "teams" && (
        <Teams adminKey={key} q={sp.q} blocked={sp.blocked === "1"} base={base} />
      )}
      {tab === "anomalies" && <Anomalies adminKey={key} base={base} />}
      {tab === "logs" && (
        <Logs adminKey={key} base={base} source={sp.source} category={sp.category} q={sp.q} />
      )}
    </AdminShell>
  );
}

/** The lock closed (423) or access was lost: reloading the page brings up the code screen. */
function Expired() {
  return (
    <section className="card">
      <p className="card__note">The panel locked. Reload the page to unlock it again.</p>
    </section>
  );
}

const money = (n: number) => <td className="num">{usd(n)}</td>;

async function Overview({ adminKey, base }: { adminKey: string; base: string }) {
  const { data } = await adminGet<{
    users: { total: number; new30: number; banned: number };
    teams: { total: number; blocked: number };
    runs: { last24: number; active: number; failed24: number; errors24: number };
    last30: { modelCostUsd: number };
    problems: number | null;
  }>("/admin/overview", adminKey);
  if (!data) return <Expired />;
  const usage = await adminGet<{ series: DayPoint[] }>("/admin/usage?days=30", adminKey);
  const tile = (label: string, value: string | number, sub?: string, extra = "") => (
    <div className={`tile${extra}`}>
      <span className="tile__label">{label}</span>
      <span className="tile__value">{value}</span>
      {sub && <span className="tile__sub">{sub}</span>}
    </div>
  );
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Overview</h1>
          <p>
            Claude API cost is what teams&apos; tests spent on their own Anthropic keys in the last
            30 days.
          </p>
        </div>
      </header>
      {usage.data && (
        <section className="card">
          <div className="card__head">
            <h2>Claude API cost by day</h2>
            <span className="muted">{usd(data.last30.modelCostUsd)} in 30 days</span>
            <Link className="link" href={`${base}?tab=usage`}>
              Full breakdown
            </Link>
          </div>
          <DailyBars series={usage.data.series} label="Claude API cost by day, last 30 days" />
        </section>
      )}
      <div className="tiles">
        {tile("Users", data.users.total, `${data.users.new30} new, ${data.users.banned} suspended`)}
        {tile("Teams", data.teams.total, `${data.teams.blocked} with runs paused`)}
        {tile(
          "Tests, 24 hours",
          data.runs.last24,
          `${data.runs.failed24} found bugs, ${data.runs.errors24} errors`,
        )}
        {tile("Open problems", data.problems ?? "?", `${data.runs.active} tests queued or running`)}
      </div>
      {(data.teams.blocked > 0 || (data.problems ?? 0) > 0) && (
        <section className="card">
          <p className="card__note">
            {data.teams.blocked > 0 && (
              <>
                {data.teams.blocked} team(s) have runs paused.{" "}
                <Link className="link" href={`${base}?tab=teams&blocked=1`}>
                  Review them
                </Link>
                .{" "}
              </>
            )}
            {(data.problems ?? 0) > 0 && (
              <Link className="link" href={`${base}?tab=anomalies`}>
                See the open problems
              </Link>
            )}
          </p>
        </section>
      )}
    </>
  );
}

async function Usage({ adminKey, days, base }: { adminKey: string; days?: string; base: string }) {
  type Row = { date: string; runs: number; modelCostUsd: number };
  const { data } = await adminGet<{
    days: number;
    series: Row[];
    totals: { runs: number; modelCostUsd: number };
    teams: { teamId: string; name: string; runs: number; modelCostUsd: number }[];
  }>(`/admin/usage?days=${encodeURIComponent(days ?? "30")}`, adminKey);
  if (!data) return <Expired />;
  const t = data.totals;
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Usage</h1>
          <p>
            Last {data.days} days, by UTC day: tests and the Claude API cost they ran up on
            teams&apos; own Anthropic keys.
          </p>
        </div>
        <div className="admin-row-actions">
          {[7, 30, 90, 365].map((d) => (
            <Link
              key={d}
              className={`btn btn--small ${d === data.days ? "btn--dark" : "btn--glass"}`}
              href={`${base}?tab=usage&days=${d}`}
            >
              {d} days
            </Link>
          ))}
        </div>
      </header>
      <section className="card">
        <div className="card__head">
          <h2>Claude API cost by day</h2>
          <span className="muted">
            {usd(t.modelCostUsd)} over {t.runs} tests
          </span>
        </div>
        <DailyBars series={data.series} label={`Claude API cost by day, last ${data.days} days`} />
      </section>
      <section className="card">
        <div className="card__head">
          <h2>By day</h2>
        </div>
        <div className="table-wrap">
          <table className="dtable dtable--compact">
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col" className="num">
                  Tests
                </th>
                <th scope="col" className="num">
                  Claude API cost
                </th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Total</th>
                <td className="num">{t.runs}</td>
                {money(t.modelCostUsd)}
              </tr>
              {[...data.series].reverse().map((r) => (
                <tr key={r.date}>
                  <td className="muted">{r.date}</td>
                  <td className="num">{r.runs}</td>
                  {money(r.modelCostUsd)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section className="card">
        <div className="card__head">
          <h2>By team</h2>
          <span className="muted">25 teams with the highest API cost</span>
        </div>
        <div className="table-wrap">
          <table className="dtable dtable--compact">
            <thead>
              <tr>
                <th scope="col">Team</th>
                <th scope="col" className="num">
                  Tests
                </th>
                <th scope="col" className="num">
                  Claude API cost
                </th>
              </tr>
            </thead>
            <tbody>
              {data.teams.map((r) => (
                <tr key={r.teamId}>
                  <td>
                    <Link
                      className="link"
                      href={`${base}?tab=teams&q=${encodeURIComponent(r.name)}`}
                    >
                      {r.name}
                    </Link>
                  </td>
                  <td className="num">{r.runs}</td>
                  {money(r.modelCostUsd)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function SearchForm({
  base,
  tab,
  q,
  placeholder,
  extra,
}: {
  base: string;
  tab: string;
  q?: string;
  placeholder: string;
  extra?: React.ReactNode;
}) {
  return (
    <form className="admin-form" action={base} method="get">
      <input type="hidden" name="tab" value={tab} />
      <input
        className="admin-input"
        name="q"
        defaultValue={q}
        placeholder={placeholder}
        aria-label={placeholder}
      />
      {extra}
      <button className="btn btn--glass btn--small">Search</button>
    </form>
  );
}

async function Users({ adminKey, q, base }: { adminKey: string; q?: string; base: string }) {
  const { data } = await adminGet<{
    users: {
      id: string;
      name: string;
      email: string;
      emailVerified: boolean;
      twoFactorEnabled: boolean | null;
      bannedAt: string | null;
      banReason: string | null;
      createdAt: string;
      teams: number;
      lastSeenAt: string | null;
      isAdmin: boolean;
    }[];
  }>(`/admin/users${q ? `?q=${encodeURIComponent(q)}` : ""}`, adminKey);
  if (!data) return <Expired />;
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Users</h1>
          <p>
            Suspending signs the person out everywhere and blocks sign-in, including with GitHub.
          </p>
        </div>
      </header>
      <section className="card">
        <div className="card__head">
          <h2>Create a user</h2>
        </div>
        <p className="admin-note">
          The account is created verified and gets its own team. Share the password over a secure
          channel and ask them to change it.
        </p>
        <CreateUserForm adminKey={adminKey} />
      </section>
      <section className="card">
        <div className="card__head">
          <h2>{q ? `Users matching “${q}”` : "Newest users"}</h2>
          <SearchForm base={base} tab="users" q={q} placeholder="Email or name" />
        </div>
        <div className="table-wrap">
          <table className="dtable dtable--compact">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">
                  Teams
                </th>
                <th scope="col">Joined</th>
                <th scope="col">Last seen</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.users.map((u) => (
                <tr key={u.id}>
                  <td>
                    <strong>{u.name}</strong>
                    <div className="muted">{u.email}</div>
                  </td>
                  <td>
                    <div className="admin-row-actions">
                      {u.isAdmin && <span className="badge badge--live">Admin</span>}
                      {u.bannedAt ? (
                        <span className="badge badge--fail" title={u.banReason ?? undefined}>
                          Suspended
                        </span>
                      ) : (
                        <span className="badge badge--pass">Active</span>
                      )}
                      {!u.emailVerified && <span className="badge badge--muted">Unverified</span>}
                      {u.twoFactorEnabled && <span className="badge badge--muted">2FA</span>}
                    </div>
                    {u.bannedAt && u.banReason && <div className="muted">{u.banReason}</div>}
                  </td>
                  <td className="num">{u.teams}</td>
                  <td className="muted">{when(u.createdAt)}</td>
                  <td className="muted">{u.lastSeenAt ? when(u.lastSeenAt) : "–"}</td>
                  <td>
                    {!u.isAdmin && (
                      <BanToggle
                        adminKey={adminKey}
                        userId={u.id}
                        email={u.email}
                        banned={Boolean(u.bannedAt)}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

async function Teams({
  adminKey,
  q,
  blocked,
  base,
}: {
  adminKey: string;
  q?: string;
  blocked: boolean;
  base: string;
}) {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (blocked) params.set("blocked", "1");
  const { data } = await adminGet<{
    teams: {
      id: string;
      name: string;
      personal?: boolean;
      createdAt: string;
      runsBlockedAt: string | null;
      runsBlockedReason: string | null;
      hasModelKey: boolean;
      runs30: number;
      members: {
        userId: string;
        name: string;
        email: string;
        role: string;
        twoFactorEnabled: boolean | null;
        bannedAt: string | null;
      }[];
    }[];
  }>(`/admin/teams${params.size ? `?${params}` : ""}`, adminKey);
  if (!data) return <Expired />;
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Teams</h1>
          <p>
            Paused teams can&apos;t start tests from pull requests, schedules, the API or MCP. They
            see a message that we&apos;ll contact them.
          </p>
        </div>
      </header>
      <section className="card">
        <div className="card__head">
          <h2>{blocked ? "Teams with runs paused" : q ? `Teams matching “${q}”` : "Teams"}</h2>
          <SearchForm
            base={base}
            tab="teams"
            q={q}
            placeholder="Team name or member email"
            extra={
              <label className="admin-form">
                <input type="checkbox" name="blocked" value="1" defaultChecked={blocked} /> Paused
                only
              </label>
            }
          />
        </div>
        <div className="table-wrap">
          <table className="dtable dtable--compact">
            <thead>
              <tr>
                <th scope="col">Team</th>
                <th scope="col">Members</th>
                <th scope="col">Anthropic key</th>
                <th scope="col" className="num">
                  Tests, 30 days
                </th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.teams.map((t) => (
                <tr key={t.id}>
                  <td>
                    <strong>{t.name}</strong>{" "}
                    {t.personal && <span className="badge badge--muted">Personal</span>}
                    <div className="muted">
                      <code>{t.id}</code>
                    </div>
                    {t.runsBlockedAt && (
                      <div>
                        <span className="badge badge--fail">Runs paused</span>{" "}
                        <span className="muted">
                          {when(t.runsBlockedAt)}
                          {t.runsBlockedReason ? `: ${t.runsBlockedReason}` : ""}
                        </span>
                      </div>
                    )}
                  </td>
                  <td>
                    <div className="admin-members">
                      {t.members.map((m) => (
                        <span key={m.userId}>
                          {m.name} <span className="muted">{m.email}</span>{" "}
                          <span className="badge badge--muted">{m.role}</span>
                          {m.bannedAt && <span className="badge badge--fail">Suspended</span>}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    {t.hasModelKey ? (
                      <span className="badge badge--pass">Set</span>
                    ) : (
                      <span className="muted">None</span>
                    )}
                  </td>
                  <td className="num">{t.runs30}</td>
                  <td>
                    <TeamActions
                      adminKey={adminKey}
                      teamId={t.id}
                      name={t.name}
                      blocked={Boolean(t.runsBlockedAt)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

async function Anomalies({ adminKey, base }: { adminKey: string; base: string }) {
  const { data } = await adminGet<{
    problems: { kind: string; message: string }[] | null;
    blocked: { id: string; name: string; at: string; reason: string | null }[];
    security: {
      id: string;
      createdAt: string;
      action: string;
      actorEmail: string | null;
      ip: string | null;
      details: Record<string, unknown> | null;
    }[];
  }>("/admin/anomalies", adminKey);
  if (!data) return <Expired />;
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Anomalies</h1>
          <p>What the monitor sees right now, teams with runs paused, and access attempts.</p>
        </div>
      </header>
      <section className="card">
        <div className="card__head">
          <h2>Open problems</h2>
        </div>
        {data.problems === null ? (
          <p className="card__note">The monitor couldn&apos;t check (database or Redis error).</p>
        ) : data.problems.length === 0 ? (
          <p className="card__note">Nothing is wrong right now.</p>
        ) : (
          <ul className="admin-members">
            {data.problems.map((p) => (
              <li key={p.kind}>
                <span className="badge badge--fail">{p.kind}</span>{" "}
                <span style={{ whiteSpace: "pre-wrap" }}>{p.message}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card">
        <div className="card__head">
          <h2>Teams with runs paused</h2>
        </div>
        {data.blocked.length === 0 ? (
          <p className="card__note">No team has runs paused.</p>
        ) : (
          <ul className="admin-members">
            {data.blocked.map((t) => (
              <li key={t.id}>
                <Link className="link" href={`${base}?tab=teams&q=${encodeURIComponent(t.name)}`}>
                  {t.name}
                </Link>{" "}
                <span className="muted">
                  since {when(t.at)}
                  {t.reason ? `: ${t.reason}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card">
        <div className="card__head">
          <h2>Admin access attempts (7 days)</h2>
        </div>
        {data.security.length === 0 ? (
          <p className="card__note">No denied or failed attempts.</p>
        ) : (
          <div className="table-wrap">
            <table className="dtable dtable--compact">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">What</th>
                  <th scope="col">Who</th>
                  <th scope="col">IP</th>
                  <th scope="col">Details</th>
                </tr>
              </thead>
              <tbody>
                {data.security.map((s) => (
                  <tr key={s.id}>
                    <td className="muted">{when(s.createdAt)}</td>
                    <td>{s.action}</td>
                    <td>{s.actorEmail ?? "–"}</td>
                    <td>
                      <code>{s.ip ?? "–"}</code>
                    </td>
                    <td className="admin-details">{s.details ? JSON.stringify(s.details) : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

const ADMIN_CATEGORIES = ["auth", "user", "team", "view", "security"];
const TEAM_CATEGORIES = ["team", "limits", "security", "runs", "project", "data"];

async function Logs({
  adminKey,
  base,
  source,
  category,
  q,
}: {
  adminKey: string;
  base: string;
  source?: string;
  category?: string;
  q?: string;
}) {
  const src = source === "team" ? "team" : "admin";
  const params = new URLSearchParams({ source: src });
  if (category) params.set("category", category);
  if (q) params.set("q", q);
  const { data } = await adminGet<{
    entries: {
      id: string;
      at: string;
      category: string;
      action: string;
      actor: string;
      target: string | null;
      details: Record<string, unknown> | null;
      ip: string | null;
      team?: string;
    }[];
  }>(`/admin/logs?${params}`, adminKey);
  if (!data) return <Expired />;
  const cats = src === "admin" ? ADMIN_CATEGORIES : TEAM_CATEGORIES;
  const link = (o: Record<string, string | undefined>) => {
    const p = new URLSearchParams({ tab: "logs", source: src });
    for (const [k, v] of Object.entries(o))
      if (v) p.set(k, v);
      else p.delete(k);
    return `${base}?${p}`;
  };
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Logs</h1>
          <p>
            Admin actions (including every page viewed here) and every team&apos;s own activity.
            Logs can&apos;t be edited or deleted.
          </p>
        </div>
        <div className="admin-row-actions">
          <Link
            className={`btn btn--small ${src === "admin" ? "btn--dark" : "btn--glass"}`}
            href={`${base}?tab=logs&source=admin`}
          >
            Admin actions
          </Link>
          <Link
            className={`btn btn--small ${src === "team" ? "btn--dark" : "btn--glass"}`}
            href={`${base}?tab=logs&source=team`}
          >
            Team activity
          </Link>
        </div>
      </header>
      <section className="card">
        <div className="card__head">
          <div className="admin-row-actions">
            <Link
              className={`badge ${!category ? "badge--live" : "badge--muted"}`}
              href={link({ category: undefined, q })}
            >
              All
            </Link>
            {cats.map((c) => (
              <Link
                key={c}
                className={`badge ${category === c ? "badge--live" : "badge--muted"}`}
                href={link({ category: c, q })}
              >
                {c}
              </Link>
            ))}
          </div>
          <form className="admin-form" action={base} method="get">
            <input type="hidden" name="tab" value="logs" />
            <input type="hidden" name="source" value={src} />
            {category && <input type="hidden" name="category" value={category} />}
            <input
              className="admin-input"
              name="q"
              defaultValue={q}
              placeholder="Action, person, target"
              aria-label="Search logs"
            />
            <button className="btn btn--glass btn--small">Search</button>
          </form>
        </div>
        {data.entries.length === 0 ? (
          <p className="card__note">No entries.</p>
        ) : (
          <div className="table-wrap">
            <table className="dtable dtable--compact">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Category</th>
                  <th scope="col">Action</th>
                  <th scope="col">By</th>
                  {src === "team" && <th scope="col">Team</th>}
                  <th scope="col">Target</th>
                  {src === "admin" && <th scope="col">IP</th>}
                  <th scope="col">Details</th>
                </tr>
              </thead>
              <tbody>
                {data.entries.map((e) => (
                  <tr key={e.id}>
                    <td className="muted">{when(e.at)}</td>
                    <td>
                      <span className={`badge badge--${CATEGORY_TONE[e.category] ?? "muted"}`}>
                        {e.category}
                      </span>
                    </td>
                    <td>
                      <code>{e.action}</code>
                    </td>
                    <td>{e.actor}</td>
                    {src === "team" && <td>{e.team}</td>}
                    <td>{e.target ?? "–"}</td>
                    {src === "admin" && (
                      <td>
                        <code>{e.ip ?? "–"}</code>
                      </td>
                    )}
                    <td
                      className="admin-details"
                      title={e.details ? JSON.stringify(e.details) : ""}
                    >
                      {e.details ? JSON.stringify(e.details) : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
