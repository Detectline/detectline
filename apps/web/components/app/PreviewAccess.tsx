"use client";

/**
 * "Preview access" on the repository page: Vercel protection token and test accounts.
 * Passwords and tokens are only sent, never read back (the api stores them encrypted).
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import {
  ISSUE_TRACKER_LABEL,
  type IssueTrackerView,
  type PreviewAccess as Access,
  type TestAccountView,
} from "@/lib/account-format";
import type { MobileDevice, ModelTier } from "@detectline/shared";
import { useAskDelete, useConfirm } from "./ConfirmDialog";

const ERRORS: Record<string, string> = {
  duplicate: "There's already an account with that name.",
  limit: "You can add up to 5 test accounts.",
  invalid: "Check the fields: the sign-in page must start with / or https://.",
  secrets_disabled: "Saving secrets isn't set up on this server yet (SECRETS_KEY).",
  not_found: "That item no longer exists. The page has been refreshed.",
  invalid_instructions: "Use up to 10 instructions, each up to 500 characters.",
  invalid_browser: "Pick a language like en-US and a time zone like Europe/Berlin.",
  invalid_slack_url:
    "Paste a Slack Incoming Webhook address. It starts with https://hooks.slack.com/services/.",
  slack_failed: "Slack didn't accept the message. Check that the webhook still exists.",
  invalid_discord_url:
    "Paste a Discord webhook address. It starts with https://discord.com/api/webhooks/.",
  discord_failed: "Discord didn't accept the message. Check that the webhook still exists.",
  invalid_teams_url:
    "Paste the address of a Teams workflow (Workflows → Post to a channel when a webhook request is received).",
  teams_failed: "Teams didn't accept the message. Check that the workflow is still on.",
  invalid_basic_auth: "Enter a username without a colon (:) and a password.",
  invalid_issue_tracker:
    "Check the fields: a Linear team key like ENG, or a Jira site like https://acme.atlassian.net, an email and a project key like SHOP.",
  missing_secret: "Paste the API key or token.",
  invalid_auto_approve: "Enter an amount between $0.01 and $1,000, or turn it off.",
  forbidden_role: "Only the team's owner can change this.",
  invalid_cf_access:
    "Paste the service token's Client ID (it ends in .access) and its Client Secret.",
};

export function PreviewAccess({ repoId, access }: { repoId: number; access: Access }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/me/projects/${repoId}`;

  async function call(key: string, path: string, method: string, body?: unknown) {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        credentials: "include",
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(ERRORS[data.error ?? ""] ?? "Something went wrong. Try again.");
        if (res.status === 404) router.refresh();
        return false;
      }
      router.refresh();
      return true;
    } catch {
      setError("Couldn't reach Detectline. Check your connection and try again.");
      return false;
    } finally {
      setBusy(null);
    }
  }

  const disabled = !access.secretsEnabled;

  return (
    <div className="notes access">
      <ErrorToast message={error} />
      {disabled && (
        <p className="notice notice--warn">
          Saving passwords and keys isn&apos;t set up on this server yet. Set SECRETS_KEY on the api
          to turn it on.
        </p>
      )}

      <section className="card">
        <div className="card__head">
          <h2>Test accounts</h2>
          <span className="muted">{access.accounts.length} of 5</span>
        </div>
        <p className="card__note card__note--top">
          For flows that need a signed-in user. The agent types these in for you and never sees the
          password. Use accounts made for testing, not real customers.
        </p>
        {access.accounts.length > 0 && (
          <ul className="notes__list">
            {access.accounts.map((a) => (
              <AccountRow key={a.id} account={a} busy={busy} disabled={disabled} call={call} />
            ))}
          </ul>
        )}
        {access.accounts.length < 5 && (
          <AccountForm
            busy={busy === "add"}
            disabled={disabled}
            onSubmit={(v) => call("add", "/accounts", "POST", v)}
          />
        )}
      </section>
      {/* Protected previews: three cards side by side, same height; inputs aligned at the bottom */}
      <div className="access__protect">
        <VercelCard access={access} busy={busy} disabled={disabled} call={call} />
        <BasicAuthCard access={access} busy={busy} disabled={disabled} call={call} />
        <CloudflareAccessCard access={access} busy={busy} disabled={disabled} call={call} />
      </div>
      <InstructionsCard access={access} busy={busy} call={call} />
      <AutoApproveCard access={access} busy={busy} call={call} />
      <MobileCard access={access} busy={busy} call={call} />
      <BrowserCard access={access} busy={busy} call={call} />
      <DoubleSubmitCard access={access} busy={busy} call={call} />
      <ReportLanguageCard access={access} busy={busy} call={call} />
      <BadgeCard access={access} busy={busy} call={call} />
      <ModelCard access={access} busy={busy} call={call} />
      <NotificationsCard access={access} busy={busy} disabled={disabled} call={call} />
      <IssueTrackerCard access={access} busy={busy} disabled={disabled} call={call} />
      <TrainingCard access={access} busy={busy} call={call} />
    </div>
  );
}

const MODEL_OPTIONS: { value: ModelTier; label: string; note: string }[] = [
  {
    value: "haiku",
    label: "Claude Haiku 5.5",
    note: "Fast and the cheapest. Right for most pull requests.",
  },
  {
    value: "sonnet",
    label: "Claude Sonnet 5.5",
    note: "More careful on long flows and unusual pages. Costs 3x per step.",
  },
  {
    value: "opus",
    label: "Claude Opus 5.5",
    note: "The most careful, for critical flows like checkout. Costs 6x per step.",
  },
];

/** The model for tests. Step cost depends on the model; a change applies to new approval requests. */
function ModelCard({ access, busy, call }: { access: Access; busy: string | null; call: Call }) {
  const current = access.modelTier ?? "haiku";
  const selected = MODEL_OPTIONS.find((o) => o.value === current) ?? MODEL_OPTIONS[0]!;
  return (
    <section className="card">
      <div className="card__head">
        <h2>Model</h2>
      </div>
      <p className="card__note card__note--top">
        The model the agent uses on this project. Each run also has a model spending limit, so a
        long test stops instead of running up its cost. A change applies to approval requests opened
        after it.
      </p>
      <div className="notes__addrow">
        <label className="sr-only" htmlFor="model-tier">
          Model
        </label>
        <select
          id="model-tier"
          className="notes__select"
          value={current}
          disabled={busy !== null}
          onChange={(e) =>
            void call("model", "/access/model", "PUT", { modelTier: e.target.value })
          }
        >
          {MODEL_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        {busy === "model" && <span className="muted">Saving…</span>}
      </div>
      <p className="card__note">{selected.note}</p>
    </section>
  );
}

/** "Problem found" notifications: the account email, Slack, Discord and Teams channels. */
function NotificationsCard({
  access,
  busy,
  disabled,
  call,
}: {
  access: Access;
  busy: string | null;
  disabled: boolean;
  call: Call;
}) {
  const askDelete = useAskDelete();
  const [url, setUrl] = useState("");
  const [tested, setTested] = useState(false);
  const saved = access.slack;
  const anyOn = Boolean(access.notifyEmail || saved || access.discord || access.teams);

  async function save(e: FormEvent) {
    e.preventDefault();
    setTested(false);
    if (await call("slack", "/access/slack", "PUT", { url: url.trim() })) setUrl("");
  }

  async function test() {
    setTested(false);
    if (await call("slack-test", "/access/slack/test", "POST", {})) setTested(true);
  }

  return (
    <section className="card">
      <div className="card__head">
        <h2>Notifications</h2>
        <span className={`badge badge--${anyOn ? "pass" : "muted"}`}>{anyOn ? "On" : "Off"}</span>
      </div>
      <p className="card__note card__note--top">
        Get a message when a test finds problems, with the summary and a link to the test. Passing
        tests don&apos;t send anything. The result is always posted on the pull request too.
      </p>
      <label className="notes__addrow">
        <input
          type="checkbox"
          checked={access.notifyEmail ?? false}
          disabled={busy !== null}
          onChange={(e) =>
            void call("notify-email", "/access/notify-email", "PUT", {
              enabled: e.target.checked,
            })
          }
        />{" "}
        Email me
        {busy === "notify-email" && <span className="muted"> Saving…</span>}
      </label>
      <p className="card__note">
        To post in a Slack channel, create an Incoming Webhook for it in Slack (Apps → Incoming
        Webhooks → Add to Slack) and paste its address here.
      </p>
      {saved && (
        <p className="access__saved">
          Slack webhook ending in <code>{saved.last4 ?? "····"}</code>
          <button
            type="button"
            className="btn btn--glass btn--small notes__delete"
            disabled={disabled || busy !== null}
            onClick={() => void test()}
          >
            {busy === "slack-test" ? "Sending…" : tested ? "Sent" : "Send a test message"}
          </button>
          <button
            type="button"
            className="btn btn--glass btn--small notes__delete"
            disabled={busy !== null}
            onClick={() =>
              askDelete(
                "Remove the Slack connection?",
                "Detectline stops posting test results to Slack.",
                "Remove",
                () => call("slack-del", "/access/slack", "DELETE"),
              )
            }
          >
            Remove
          </button>
        </p>
      )}
      {saved && (
        <label className="notes__addrow">
          <input
            type="checkbox"
            checked={access.slackApprovals ?? false}
            disabled={busy !== null}
            onChange={(e) =>
              void call("slack-approvals", "/access/slack-approvals", "PUT", {
                enabled: e.target.checked,
              })
            }
          />{" "}
          Also post approval requests, with a link to approve the test in Detectline
          {busy === "slack-approvals" && <span className="muted"> Saving…</span>}
        </label>
      )}
      <form className="notes__addrow" onSubmit={save}>
        <label className="sr-only" htmlFor="slack-webhook">
          Slack webhook address
        </label>
        <input
          id="slack-webhook"
          className="notes__input"
          type="password"
          autoComplete="off"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder={
            saved ? "Paste a new address to replace it" : "https://hooks.slack.com/services/…"
          }
          disabled={disabled}
        />
        <button
          type="submit"
          className="btn btn--dark btn--small"
          disabled={disabled || busy !== null || !url.trim().startsWith("https://hooks.slack.com/")}
        >
          {busy === "slack" ? "Saving…" : "Save"}
        </button>
      </form>
      <ChatWebhook
        channel="discord"
        label="Discord"
        saved={access.discord ?? null}
        placeholder="https://discord.com/api/webhooks/…"
        help="In Discord: channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL."
        busy={busy}
        disabled={disabled}
        call={call}
      />
      <ChatWebhook
        channel="teams"
        label="Microsoft Teams"
        saved={access.teams ?? null}
        placeholder="https://…logic.azure.com/workflows/…"
        help="In Teams: the channel's … menu → Workflows → Post to a channel when a webhook request is received, then copy the address it shows."
        busy={busy}
        disabled={disabled}
        call={call}
      />
    </section>
  );
}

/** Training use: when off, test traces aren't collected and existing traces are deleted. */
function TrainingCard({ access, busy, call }: { access: Access; busy: string | null; call: Call }) {
  const allowed = !access.trainingOptOut;
  return (
    <section className="card">
      <div className="card__head">
        <h2>Improving Detectline</h2>
        <span className={`badge badge--${allowed ? "pass" : "muted"}`}>
          {allowed ? "Allowed" : "Off"}
        </span>
      </div>
      <p className="card__note card__note--top">
        Detectline can learn from this project&apos;s tests to get better at testing: the page text
        the agent saw and the steps it took, with passwords, card numbers, codes, names, emails,
        phone numbers and addresses removed. Your code is never read. Turn this off and no further
        test of this project is recorded for training; records collected before that are kept.
      </p>
      <label className="notes__addrow">
        <input
          type="checkbox"
          checked={allowed}
          disabled={busy !== null}
          onChange={(e) =>
            void call("training", "/access/training", "PUT", { optOut: !e.target.checked })
          }
        />{" "}
        Use this project&apos;s tests to improve Detectline
        {busy === "training" && <span className="muted"> Saving…</span>}
      </label>
    </section>
  );
}

/** Standing team instructions: one per line, added to every test. */
function InstructionsCard({
  access,
  busy,
  call,
}: {
  access: Access;
  busy: string | null;
  call: Call;
}) {
  const saved = (access.teamInstructions ?? []).join("\n");
  const [text, setText] = useState(saved);
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const tooMany = lines.length > 10 || lines.some((l) => l.length > 500);

  async function save(e: FormEvent) {
    e.preventDefault();
    await call("instructions", "/access/instructions", "PUT", { instructions: lines });
  }

  return (
    <section className="card">
      <div className="card__head">
        <h2>Instructions for every test</h2>
        <span className="muted">{(access.teamInstructions ?? []).length} of 10</span>
      </div>
      <p className="card__note card__note--top">
        Things the agent should always do in this project, on top of what each pull request needs.
        One instruction per line, for example &quot;Always finish a payment with a test card&quot;
        or &quot;Check the cart total on the phone layout too&quot;. They apply to tests started
        after you save.
      </p>
      <form onSubmit={save}>
        <label className="sr-only" htmlFor="team-instructions">
          Instructions for every test
        </label>
        <textarea
          id="team-instructions"
          className="notes__input"
          rows={4}
          value={text}
          maxLength={5100}
          onChange={(e) => setText(e.target.value)}
          placeholder="Always finish a payment with a test card"
        />
        <div className="notes__addrow">
          {tooMany && <span className="muted">Use up to 10 lines of 500 characters each.</span>}
          <button
            type="submit"
            className="btn btn--dark btn--small"
            disabled={busy !== null || tooMany || text === saved}
          >
            {busy === "instructions" ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </section>
  );
}

const LOCALE_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Your site's language" },
  { value: "en-US", label: "English (United States)" },
  { value: "en-GB", label: "English (United Kingdom)" },
  { value: "de-DE", label: "German" },
  { value: "fr-FR", label: "French" },
  { value: "es-ES", label: "Spanish" },
  { value: "nl-NL", label: "Dutch" },
  { value: "ar-SA", label: "Arabic" },
];
const TIMEZONE_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Server time (default)" },
  { value: "Europe/Istanbul", label: "Istanbul" },
  { value: "Europe/London", label: "London" },
  { value: "Europe/Berlin", label: "Berlin" },
  { value: "America/New_York", label: "New York" },
  { value: "America/Los_Angeles", label: "Los Angeles" },
  { value: "Asia/Dubai", label: "Dubai" },
  { value: "UTC", label: "UTC" },
];

/** Browser language and time zone for tests: the site opens the way its own users see it. */
function BrowserCard({ access, busy, call }: { access: Access; busy: string | null; call: Call }) {
  const locale = access.browserLocale ?? "";
  const timezone = access.browserTimezone ?? "";
  const save = (next: { locale: string; timezone: string }) =>
    void call("browser", "/access/browser", "PUT", {
      locale: next.locale || null,
      timezone: next.timezone || null,
    });
  const withCurrent = (opts: { value: string; label: string }[], v: string) =>
    v && !opts.some((o) => o.value === v) ? [...opts, { value: v, label: v }] : opts;
  return (
    <section className="card">
      <div className="card__head">
        <h2>Browser language and time zone</h2>
      </div>
      <p className="card__note card__note--top">
        The language and time zone the test browser uses, so prices, dates and translated pages look
        the way your customers see them. By default Detectline uses the language your site declares{" "}
        {access.detectedLocale ? (
          <>
            (last seen: <code>{access.detectedLocale}</code>)
          </>
        ) : (
          "(Turkish until the first test reads it)"
        )}
        .
      </p>
      <div className="notes__addrow">
        <label className="sr-only" htmlFor="browser-locale">
          Language
        </label>
        <select
          id="browser-locale"
          className="notes__select"
          value={locale}
          disabled={busy !== null}
          onChange={(e) => save({ locale: e.target.value, timezone })}
        >
          {withCurrent(LOCALE_OPTIONS, locale).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <label className="sr-only" htmlFor="browser-timezone">
          Time zone
        </label>
        <select
          id="browser-timezone"
          className="notes__select"
          value={timezone}
          disabled={busy !== null}
          onChange={(e) => save({ locale, timezone: e.target.value })}
        >
          {withCurrent(TIMEZONE_OPTIONS, timezone).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        {busy === "browser" && <span className="muted">Saving…</span>}
      </div>
    </section>
  );
}

/** Discord or Teams webhook: save, send a test message, remove (the URL is never read back). */
function ChatWebhook({
  channel,
  label,
  saved,
  placeholder,
  help,
  busy,
  disabled,
  call,
}: {
  channel: "discord" | "teams";
  label: string;
  saved: { last4: string | null } | null;
  placeholder: string;
  help: string;
  busy: string | null;
  disabled: boolean;
  call: Call;
}) {
  const askDelete = useAskDelete();
  const [url, setUrl] = useState("");
  const [tested, setTested] = useState(false);
  const path = `/access/chat/${channel}`;
  return (
    <div className="chat-hook">
      <h3>{label}</h3>
      <p className="card__note">{help}</p>
      {saved && (
        <p className="access__saved">
          Webhook ending in <code>{saved.last4 ?? "····"}</code>
          <button
            type="button"
            className="btn btn--glass btn--small notes__delete"
            disabled={disabled || busy !== null}
            onClick={async () => {
              setTested(false);
              if (await call(`${channel}-test`, `${path}/test`, "POST", {})) setTested(true);
            }}
          >
            {busy === `${channel}-test` ? "Sending…" : tested ? "Sent" : "Send a test message"}
          </button>
          <button
            type="button"
            className="btn btn--glass btn--small notes__delete"
            disabled={busy !== null}
            onClick={() =>
              askDelete(
                "Remove this webhook?",
                "Detectline stops sending test results to it.",
                "Remove",
                () => call(`${channel}-del`, path, "DELETE"),
              )
            }
          >
            Remove
          </button>
        </p>
      )}
      <form
        className="notes__addrow"
        onSubmit={async (e) => {
          e.preventDefault();
          setTested(false);
          if (await call(channel, path, "PUT", { url: url.trim() })) setUrl("");
        }}
      >
        <label className="sr-only" htmlFor={`${channel}-webhook`}>
          {label} webhook address
        </label>
        <input
          id={`${channel}-webhook`}
          className="notes__input"
          type="password"
          autoComplete="off"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder={saved ? "Paste a new address to replace it" : placeholder}
          disabled={disabled}
        />
        <button
          type="submit"
          className="btn btn--dark btn--small"
          disabled={disabled || busy !== null || !url.trim().startsWith("https://")}
        >
          {busy === channel ? "Saving…" : "Save"}
        </button>
      </form>
    </div>
  );
}

/**
 * Issue tracker: one-click issues in GitHub Issues, Linear or Jira from a test that found a problem
 * (api: issues/trackers.ts). Keys and tokens are stored encrypted and never read back.
 */
function IssueTrackerCard({
  access,
  busy,
  disabled,
  call,
}: {
  access: Access;
  busy: string | null;
  disabled: boolean;
  call: Call;
}) {
  const askDelete = useAskDelete();
  const saved = access.issueTracker ?? null;
  const [tracker, setTracker] = useState<IssueTrackerView["tracker"] | "">(saved?.tracker ?? "");
  const linear = saved?.tracker === "linear" ? saved : null;
  const jira = saved?.tracker === "jira" ? saved : null;
  const [teamKey, setTeamKey] = useState(linear?.teamKey ?? "");
  const [apiKey, setApiKey] = useState("");
  const [site, setSite] = useState(jira?.site ?? "");
  const [email, setEmail] = useState(jira?.email ?? "");
  const [projectKey, setProjectKey] = useState(jira?.projectKey ?? "");
  const [apiToken, setApiToken] = useState("");
  const keepSecret = saved?.tracker === tracker;
  const needsSecrets = tracker === "linear" || tracker === "jira";

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const body =
      tracker === "github"
        ? { tracker }
        : tracker === "linear"
          ? { tracker, teamKey, ...(apiKey.trim() && { apiKey: apiKey.trim() }) }
          : {
              tracker,
              site,
              email,
              projectKey,
              ...(apiToken.trim() && { apiToken: apiToken.trim() }),
            };
    if (await call("issues", "/access/issues", "PUT", body)) {
      setApiKey("");
      setApiToken("");
    }
  }

  return (
    <section className="card">
      <div className="card__head">
        <h2>Issue tracker</h2>
        <span className={`badge badge--${saved ? "pass" : "muted"}`}>
          {saved ? ISSUE_TRACKER_LABEL[saved.tracker] : "Off"}
        </span>
      </div>
      <p className="card__note card__note--top">
        Open an issue from a failed test with one click. The issue has what failed, the steps and a
        link to the test&apos;s screenshots, recording and Playwright test.
      </p>
      <form className="issues-form" onSubmit={save}>
        <label className="issues-form__row">
          <span>Create issues in</span>
          <select
            className="notes__select"
            value={tracker}
            disabled={busy !== null}
            onChange={(e) => setTracker(e.target.value as IssueTrackerView["tracker"] | "")}
          >
            <option value="">Choose…</option>
            <option value="github">GitHub Issues (the project&apos;s repository)</option>
            <option value="linear">Linear</option>
            <option value="jira">Jira Cloud</option>
          </select>
        </label>
        {tracker === "github" && (
          <p className="card__note">
            The Detectline GitHub app needs <em>Issues: Read and write</em> permission on the
            repository. If GitHub asks you to accept a new permission, accept it in your GitHub
            settings.
          </p>
        )}
        {tracker === "linear" && (
          <>
            <label className="issues-form__row">
              <span>Team key</span>
              <input
                className="notes__input"
                value={teamKey}
                onChange={(e) => setTeamKey(e.target.value)}
                placeholder="ENG"
                maxLength={10}
              />
            </label>
            <label className="issues-form__row">
              <span>API key</span>
              <input
                className="notes__input"
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={
                  linear?.keyLast4
                    ? `Saved, ends in ${linear.keyLast4}. Paste a new one to replace it`
                    : "lin_api_…"
                }
                disabled={disabled}
              />
            </label>
            <p className="card__note">
              Create a personal API key in Linear under Settings → Security &amp; access. Issues are
              created as that person.
            </p>
          </>
        )}
        {tracker === "jira" && (
          <>
            <label className="issues-form__row">
              <span>Site</span>
              <input
                className="notes__input"
                value={site}
                onChange={(e) => setSite(e.target.value)}
                placeholder="https://acme.atlassian.net"
              />
            </label>
            <label className="issues-form__row">
              <span>Project key</span>
              <input
                className="notes__input"
                value={projectKey}
                onChange={(e) => setProjectKey(e.target.value)}
                placeholder="SHOP"
              />
            </label>
            <label className="issues-form__row">
              <span>Account email</span>
              <input
                className="notes__input"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            <label className="issues-form__row">
              <span>API token</span>
              <input
                className="notes__input"
                type="password"
                autoComplete="off"
                value={apiToken}
                onChange={(e) => setApiToken(e.target.value)}
                placeholder={jira ? "Saved. Paste a new one to replace it" : ""}
                disabled={disabled}
              />
            </label>
            <p className="card__note">
              Create an API token at id.atlassian.com under Security. Issues are created as a Bug,
              or as a Task if the project has no Bug type.
            </p>
          </>
        )}
        <div className="issues-form__actions">
          <button
            type="submit"
            className="btn btn--dark btn--small"
            disabled={
              busy !== null ||
              !tracker ||
              (needsSecrets && disabled) ||
              (tracker === "linear" && (!teamKey.trim() || (!apiKey.trim() && !keepSecret))) ||
              (tracker === "jira" &&
                (!site.trim() ||
                  !email.trim() ||
                  !projectKey.trim() ||
                  (!apiToken.trim() && !keepSecret)))
            }
          >
            {busy === "issues" ? "Saving…" : "Save"}
          </button>
          {saved && (
            <button
              type="button"
              className="btn btn--glass btn--small"
              disabled={busy !== null}
              onClick={() =>
                askDelete(
                  "Remove the issue tracker?",
                  "Detectline stops opening issues for bugs it finds. Issues already opened stay.",
                  "Remove",
                  () => call("issues-del", "/access/issues", "DELETE"),
                )
              }
            >
              Remove
            </button>
          )}
        </div>
      </form>
    </section>
  );
}

/**
 * Auto-approve: when the preview is ready, tests within the estimate limit start right away on
 * behalf of the team member who opened the PR (api: github/auto-approve.ts). Only the owner changes it.
 */
function AutoApproveCard({
  access,
  busy,
  call,
}: {
  access: Access;
  busy: string | null;
  call: Call;
}) {
  const current = access.autoApproveMaxUsd ?? null;
  const [value, setValue] = useState(current === null ? "1" : String(current));
  const on = current !== null;
  return (
    <section className="card">
      <div className="card__head">
        <h2>Automatic approval</h2>
        <span className={`badge badge--${on ? "pass" : "muted"}`}>
          {on ? `Up to $${current.toFixed(2)}` : "Off"}
        </span>
      </div>
      <p className="card__note card__note--top">
        When a preview is ready, tests estimated up to this amount start right away, counted against
        the limit of the team member who opened the pull request, so a required Detectline check
        doesn&apos;t wait for someone to tick a box. Pull requests from forks, bots and people
        outside the team still wait for approval, and the team&apos;s and each person&apos;s monthly
        limits still apply.
      </p>
      <form
        className="notes__addrow notes__addrow--inline"
        onSubmit={(e) => {
          e.preventDefault();
          void call("auto-approve", "/access/auto-approve", "PUT", { maxUsd: Number(value) });
        }}
      >
        <label htmlFor="auto-approve-max">Start tests automatically up to $</label>
        <input
          id="auto-approve-max"
          className="notes__input notes__input--narrow"
          type="number"
          min={0.01}
          max={1000}
          step={0.01}
          inputMode="decimal"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <button
          type="submit"
          className="btn btn--glass btn--small"
          disabled={busy !== null || !(Number(value) > 0) || Number(value) === current}
        >
          {on ? "Save" : "Turn on"}
        </button>
        {on && (
          <button
            type="button"
            className="btn btn--glass btn--small"
            disabled={busy !== null}
            onClick={() =>
              void call("auto-approve", "/access/auto-approve", "PUT", { maxUsd: null })
            }
          >
            Turn off
          </button>
        )}
        {busy === "auto-approve" && <span className="muted"> Saving…</span>}
      </form>
    </section>
  );
}

/** README badge: the result of the project's latest test, behind an unguessable link. */
function BadgeCard({ access, busy, call }: { access: Access; busy: string | null; call: Call }) {
  const askDelete = useAskDelete();
  const token = access.badgeToken ?? null;
  // The site's address from the browser (set afterwards to avoid a server render mismatch)
  const [origin, setOrigin] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => setOrigin(window.location.origin), []);
  const url = token && origin ? `${origin}/badge/${token}.svg` : "";
  const markdown = url ? `[![Detectline](${url})](${origin})` : "";
  return (
    <section className="card">
      <div className="card__head">
        <h2>README badge</h2>
        <span className={`badge badge--${token ? "pass" : "muted"}`}>{token ? "On" : "Off"}</span>
      </div>
      <p className="card__note card__note--top">
        Show the latest result in your README: passing, failing or error. It follows the latest test
        of your live site (scheduled or API tests), or the latest pull request test if the project
        has none. Anyone with the link sees only that one word, so it&apos;s safe for private
        repositories too. GitHub refreshes it every few minutes.
      </p>
      {token ? (
        <>
          {url && (
            <>
              {/* eslint-disable-next-line @next/next/no-img-element -- badge SVG, not optimized */}
              <img src={url} alt="Detectline badge preview" height={20} className="badge-preview" />
              <div className="apikey__copy">
                <code>{markdown}</code>
                <button
                  type="button"
                  className="btn btn--glass btn--small"
                  onClick={() =>
                    void navigator.clipboard?.writeText(markdown).then(() => setCopied(true))
                  }
                >
                  {copied ? "Copied" : "Copy Markdown"}
                </button>
              </div>
            </>
          )}
          <div className="notes__addrow">
            <button
              type="button"
              className="btn btn--glass btn--small"
              disabled={busy !== null}
              onClick={() => {
                setCopied(false);
                void call("badge", "/access/badge", "POST");
              }}
            >
              New link
            </button>
            <button
              type="button"
              className="link"
              disabled={busy !== null}
              onClick={() =>
                askDelete(
                  "Turn off the README badge?",
                  "Badges already added to a README stop showing a result.",
                  "Turn off",
                  () => call("badge", "/access/badge", "DELETE"),
                )
              }
            >
              Turn off
            </button>
            <span className="muted">A new link stops the old one from working.</span>
            {busy === "badge" && <span className="muted"> Saving…</span>}
          </div>
        </>
      ) : (
        <div className="notes__addrow">
          <button
            type="button"
            className="btn btn--dark btn--small"
            disabled={busy !== null}
            onClick={() => void call("badge", "/access/badge", "POST")}
          >
            Create badge
          </button>
          {busy === "badge" && <span className="muted"> Saving…</span>}
        </div>
      )}
    </section>
  );
}

/** Language of PR comments, checks and notifications. The dashboard stays in English. */
function ReportLanguageCard({
  access,
  busy,
  call,
}: {
  access: Access;
  busy: string | null;
  call: Call;
}) {
  const current = access.reportLanguage ?? "en";
  return (
    <section className="card">
      <div className="card__head">
        <h2>Report language</h2>
      </div>
      <p className="card__note card__note--top">
        The language Detectline writes in on your pull requests (comments, checks, approval
        requests) and in Slack, Discord, Teams and email alerts. The test summary is written in this
        language too. Page text the agent quotes stays as it appears on your site.
      </p>
      <label className="notes__addrow" htmlFor="report-language">
        Write reports in{" "}
        <select
          id="report-language"
          className="notes__select"
          value={current}
          disabled={busy !== null}
          onChange={(e) =>
            void call("report-language", "/access/report-language", "PUT", {
              language: e.target.value,
            })
          }
        >
          <option value="en">English</option>
          <option value="tr">Türkçe</option>
        </select>
        {busy === "report-language" && <span className="muted"> Saving…</span>}
      </label>
    </section>
  );
}

/** Double-click check: after a passing test, the final submit button is double-clicked in a clean browser. */
function DoubleSubmitCard({
  access,
  busy,
  call,
}: {
  access: Access;
  busy: string | null;
  call: Call;
}) {
  const on = access.doubleSubmitProbe ?? false;
  return (
    <section className="card">
      <div className="card__head">
        <h2>Double-click check</h2>
        <span className={`badge badge--${on ? "pass" : "muted"}`}>{on ? "On" : "Off"}</span>
      </div>
      <p className="card__note card__note--top">
        After a test passes, Detectline repeats the flow in a fresh browser and double-clicks the
        last submit button (place order, pay, sign up) to see whether it creates two orders or
        charges. This creates extra records on your preview, such as a second test order or a
        sandbox payment, and is never tried against live payment forms. Every test also watches for
        duplicate requests on its own, with nothing extra created.
      </p>
      <label className="notes__addrow">
        <input
          type="checkbox"
          checked={on}
          disabled={busy !== null}
          onChange={(e) =>
            void call("double-submit", "/access/double-submit", "PUT", {
              enabled: e.target.checked,
            })
          }
        />{" "}
        Double-click the submit button after passing tests
        {busy === "double-submit" && <span className="muted"> Saving…</span>}
      </label>
    </section>
  );
}

const MOBILE_OPTIONS: { value: MobileDevice | ""; label: string }[] = [
  { value: "", label: "Desktop only" },
  { value: "galaxy_s24", label: "Desktop and Galaxy S24" },
  { value: "pixel_10_pro", label: "Desktop and Pixel 10 Pro" },
  { value: "iphone_17_pro", label: "Desktop and iPhone 17 Pro (Safari)" },
];

/** Test devices: desktop always; if selected, every approved test also runs on a phone. */
function MobileCard({ access, busy, call }: { access: Access; busy: string | null; call: Call }) {
  const current = access.mobileDevice ?? "";
  return (
    <section className="card">
      <div className="card__head">
        <h2>Devices</h2>
      </div>
      <p className="card__note card__note--top">
        The screens every approved pull request is tested on. Desktop is always included. Add a
        phone to also catch problems that only show up on small screens, such as hidden menus, pages
        wider than the screen and buttons pushed off screen. The phone test is a separate run with
        its own cost and its own check on the pull request. To test once on a phone only, comment{" "}
        <code>@detectline mobile</code>, or <code>@detectline iphone</code> for Safari on an iPhone.
      </p>
      <div className="notes__addrow">
        <label className="sr-only" htmlFor="mobile-device">
          Devices
        </label>
        <select
          id="mobile-device"
          className="notes__select"
          value={current}
          disabled={busy !== null}
          onChange={(e) =>
            void call("device", "/access/device", "PUT", {
              mobileDevice: e.target.value || null,
            })
          }
        >
          {MOBILE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        {busy === "device" && <span className="muted">Saving…</span>}
      </div>
    </section>
  );
}

type Call = (key: string, path: string, method: string, body?: unknown) => Promise<boolean>;

function VercelCard({
  access,
  busy,
  disabled,
  call,
}: {
  access: Access;
  busy: string | null;
  disabled: boolean;
  call: Call;
}) {
  const askDelete = useAskDelete();
  const [secret, setSecret] = useState("");
  const saved = access.vercelBypass;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (await call("vercel", "/access/vercel", "PUT", { secret })) setSecret("");
  }

  return (
    <section className="card">
      <div className="card__head">
        <h2>Vercel protection</h2>
        <span className={`badge badge--${saved ? "pass" : "muted"}`}>
          {saved ? "Key saved" : "Not set"}
        </span>
      </div>
      <p className="card__note card__note--top">
        If your previews ask visitors to sign in to Vercel, Detectline needs a bypass key. In Vercel
        open the project, then Settings → Deployment Protection → Protection Bypass for Automation,
        create a secret and paste it here. It&apos;s only sent to your preview.
      </p>
      {saved && (
        <p className="access__saved">
          Saved key ending in <code>{saved.last4 ?? "····"}</code>
          <button
            type="button"
            className="btn btn--glass btn--small notes__delete"
            disabled={busy !== null}
            onClick={() =>
              askDelete(
                "Remove the Vercel bypass key?",
                "Detectline can no longer open protected Vercel previews.",
                "Remove",
                () => call("vercel-del", "/access/vercel", "DELETE"),
              )
            }
          >
            Remove
          </button>
        </p>
      )}
      <form className="notes__addrow" onSubmit={save}>
        <label className="sr-only" htmlFor="vercel-secret">
          Bypass secret
        </label>
        <input
          id="vercel-secret"
          className="notes__input"
          type="password"
          autoComplete="off"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder={saved ? "Paste a new secret to replace it" : "Bypass secret"}
          disabled={disabled}
        />
        <button
          type="submit"
          className="btn btn--dark btn--small"
          disabled={disabled || busy !== null || secret.trim().length < 8}
        >
          {busy === "vercel" ? "Saving…" : "Save"}
        </button>
      </form>
    </section>
  );
}

/**
 * Password-protected preview (HTTP Basic auth: the browser's username and password prompt).
 * Basic-Auth in Netlify's _headers file, an nginx/Apache password, etc. The credentials are only
 * sent to the preview's own address.
 */
function BasicAuthCard({
  access,
  busy,
  disabled,
  call,
}: {
  access: Access;
  busy: string | null;
  disabled: boolean;
  call: Call;
}) {
  const askDelete = useAskDelete();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const saved = access.basicAuth ?? null;
  const colon = username.includes(":");

  async function save(e: FormEvent) {
    e.preventDefault();
    if (await call("basic", "/access/basic-auth", "PUT", { username: username.trim(), password })) {
      setUsername("");
      setPassword("");
    }
  }

  return (
    <section className="card">
      <div className="card__head">
        <h2>Password protection</h2>
        <span className={`badge badge--${saved ? "pass" : "muted"}`}>
          {saved ? "Saved" : "Not set"}
        </span>
      </div>
      <p className="card__note card__note--top">
        If your previews ask for a username and password in a browser pop-up (HTTP basic
        authentication, such as Netlify&apos;s <code>Basic-Auth</code> header or a server password),
        enter them here. They&apos;re only sent to your preview, never to other sites.
      </p>
      {saved && (
        <p className="access__saved">
          Saved for <code>{saved.username}</code>
          <button
            type="button"
            className="btn btn--glass btn--small notes__delete"
            disabled={busy !== null}
            onClick={() =>
              askDelete(
                "Remove the basic auth password?",
                "Detectline can no longer open previews behind this password.",
                "Remove",
                () => call("basic-del", "/access/basic-auth", "DELETE"),
              )
            }
          >
            Remove
          </button>
        </p>
      )}
      <form className="access__form" onSubmit={save}>
        <label className="sr-only" htmlFor="basic-user">
          Username
        </label>
        <input
          id="basic-user"
          className="notes__input"
          autoComplete="off"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder={saved ? "New username" : "Username"}
          disabled={disabled}
        />
        <label className="sr-only" htmlFor="basic-pass">
          Password
        </label>
        <input
          id="basic-pass"
          className="notes__input"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Password"
          disabled={disabled}
        />
        <button
          type="submit"
          className="btn btn--dark btn--small"
          disabled={disabled || busy !== null || !username.trim() || !password || colon}
        >
          {busy === "basic" ? "Saving…" : saved ? "Replace" : "Save"}
        </button>
      </form>
      {colon && <p className="access__hint">A username can&apos;t contain a colon (:).</p>}
    </section>
  );
}

/**
 * Preview behind Cloudflare Access: a service token (Client ID and Client Secret). The app's
 * Access policy must grant this token "Service Auth".
 */
function CloudflareAccessCard({
  access,
  busy,
  disabled,
  call,
}: {
  access: Access;
  busy: string | null;
  disabled: boolean;
  call: Call;
}) {
  const askDelete = useAskDelete();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const saved = access.cloudflareAccess ?? null;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (
      await call("cf", "/access/cloudflare", "PUT", {
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
      })
    ) {
      setClientId("");
      setClientSecret("");
    }
  }

  return (
    <section className="card">
      <div className="card__head">
        <h2>Cloudflare Access</h2>
        <span className={`badge badge--${saved ? "pass" : "muted"}`}>
          {saved ? "Token saved" : "Not set"}
        </span>
      </div>
      <p className="card__note card__note--top">
        If your previews sit behind Cloudflare Access, create a service token in Cloudflare (Zero
        Trust → Access → Service credentials), add a <em>Service Auth</em> rule for it to the
        preview&apos;s Access policy, and paste its Client ID and Client Secret here.
      </p>
      {saved && (
        <p className="access__saved">
          Client ID <code>{saved.clientId}</code>
          <button
            type="button"
            className="btn btn--glass btn--small notes__delete"
            disabled={busy !== null}
            onClick={() =>
              askDelete(
                "Remove the Cloudflare Access token?",
                "Detectline can no longer open previews behind Cloudflare Access.",
                "Remove",
                () => call("cf-del", "/access/cloudflare", "DELETE"),
              )
            }
          >
            Remove
          </button>
        </p>
      )}
      <form className="access__form" onSubmit={save}>
        <label className="sr-only" htmlFor="cf-id">
          Client ID
        </label>
        <input
          id="cf-id"
          className="notes__input"
          autoComplete="off"
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          placeholder="Client ID (….access)"
          disabled={disabled}
        />
        <label className="sr-only" htmlFor="cf-secret">
          Client Secret
        </label>
        <input
          id="cf-secret"
          className="notes__input"
          type="password"
          autoComplete="off"
          value={clientSecret}
          onChange={(e) => setClientSecret(e.target.value)}
          placeholder="Client Secret"
          disabled={disabled}
        />
        <button
          type="submit"
          className="btn btn--dark btn--small"
          disabled={
            disabled ||
            busy !== null ||
            clientId.trim().length < 8 ||
            clientSecret.trim().length < 16
          }
        >
          {busy === "cf" ? "Saving…" : saved ? "Replace" : "Save"}
        </button>
      </form>
    </section>
  );
}

interface AccountValues {
  label: string;
  username: string;
  password: string;
  loginUrl: string;
  notes: string;
}

function AccountForm({
  initial,
  busy,
  disabled,
  onSubmit,
  onCancel,
}: {
  initial?: TestAccountView;
  busy: boolean;
  disabled: boolean;
  onSubmit: (v: Partial<AccountValues>) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const [v, setV] = useState<AccountValues>({
    label: initial?.label ?? "",
    username: initial?.username ?? "",
    password: "",
    loginUrl: initial?.loginUrl ?? "",
    notes: initial?.notes ?? "",
  });
  const editing = Boolean(initial);
  const set = (k: keyof AccountValues) => (e: { target: { value: string } }) =>
    setV({ ...v, [k]: e.target.value });
  const ready = v.label.trim() && v.username.trim() && (editing || v.password);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const body: Partial<AccountValues> = { ...v };
    if (editing && !v.password) delete body.password; // empty: password unchanged
    if (await onSubmit(body)) {
      if (!editing) setV({ label: "", username: "", password: "", loginUrl: "", notes: "" });
      onCancel?.();
    }
  }

  return (
    <form className="account-form" onSubmit={submit}>
      {!editing && <h3>Add an account</h3>}
      <div className="account-form__grid">
        <label>
          <span>Name</span>
          <input
            className="notes__input"
            value={v.label}
            onChange={set("label")}
            maxLength={40}
            placeholder="Customer"
            disabled={disabled}
          />
        </label>
        <label>
          <span>Username or email</span>
          <input
            className="notes__input"
            value={v.username}
            onChange={set("username")}
            maxLength={200}
            autoComplete="off"
            placeholder="qa@yourshop.com"
            disabled={disabled}
          />
        </label>
        <label>
          <span>Password{editing && " (leave empty to keep)"}</span>
          <input
            className="notes__input"
            type="password"
            value={v.password}
            onChange={set("password")}
            maxLength={500}
            autoComplete="new-password"
            disabled={disabled}
          />
        </label>
        <label>
          <span>Sign-in page (optional)</span>
          <input
            className="notes__input"
            value={v.loginUrl}
            onChange={set("loginUrl")}
            maxLength={500}
            placeholder="/login"
            disabled={disabled}
          />
        </label>
        <label className="account-form__wide">
          <span>Notes for the agent (optional)</span>
          <input
            className="notes__input"
            value={v.notes}
            onChange={set("notes")}
            maxLength={300}
            placeholder="Has a saved address and 2 orders"
            disabled={disabled}
          />
        </label>
      </div>
      <div className="account-form__actions">
        <button
          type="submit"
          className="btn btn--dark btn--small"
          disabled={disabled || busy || !ready}
        >
          {busy ? "Saving…" : editing ? "Save" : "Add account"}
        </button>
        {onCancel && (
          <button type="button" className="btn btn--glass btn--small" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function AccountRow({
  account,
  busy,
  disabled,
  call,
}: {
  account: TestAccountView;
  busy: string | null;
  disabled: boolean;
  call: Call;
}) {
  const [editing, setEditing] = useState(false);
  const ask = useConfirm();
  if (editing) {
    return (
      <li className="note note--form">
        <AccountForm
          initial={account}
          busy={busy === `edit-${account.id}`}
          disabled={disabled}
          onSubmit={(v) => call(`edit-${account.id}`, `/accounts/${account.id}`, "PATCH", v)}
          onCancel={() => setEditing(false)}
        />
      </li>
    );
  }
  return (
    <li className="note">
      {ask.dialog}
      <div className="note__body">
        <span className="note__text">
          <strong>{account.label}</strong> · {account.username}
        </span>
        <span className="note__meta">
          Password saved
          {account.loginUrl && ` · signs in at ${account.loginUrl}`}
          {account.notes && ` · ${account.notes}`}
        </span>
      </div>
      <div className="note__actions">
        <button
          type="button"
          className="btn btn--glass btn--small"
          disabled={busy !== null || disabled}
          onClick={() => setEditing(true)}
        >
          Edit
        </button>
        <button
          type="button"
          className="btn btn--glass btn--small notes__delete"
          disabled={busy !== null}
          onClick={() =>
            ask.open({
              title: `Delete the test account "${account.label}"?`,
              body: "Its saved sign-in details are deleted. Tests that need this account can't sign in until you add it again.",
              confirmLabel: "Delete account",
              danger: true,
              run: async () => {
                await call(`del-${account.id}`, `/accounts/${account.id}`, "DELETE");
                return null;
              },
            })
          }
        >
          Delete
        </button>
      </div>
    </li>
  );
}
