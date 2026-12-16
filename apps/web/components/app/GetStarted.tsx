import Link from "next/link";

export type Onboarding = {
  modelKey: boolean;
  githubConnected: boolean;
  firstRun: boolean;
};

type Step = {
  title: string;
  body: React.ReactNode;
  done: boolean;
  action?: React.ReactNode;
};

/**
 * The "Get started" card on Overview: what a new team does before its first test, in order.
 * It disappears once all three are done. Steps come from the api's /me/onboarding; adding the
 * key and connecting GitHub are the owner's, other members are told who does it.
 */
export function GetStarted({
  state,
  canLink,
  canSetKey,
}: {
  state: Onboarding;
  canLink: boolean;
  canSetKey: boolean;
}) {
  if (state.modelKey && state.githubConnected && state.firstRun) return null;

  const steps: Step[] = [
    {
      title: "Add your Anthropic API key",
      done: state.modelKey,
      body: (
        <>
          Tests run on your own key, so you pay Anthropic directly for what they use. Create one in
          the Anthropic Console; a typical pull request test costs a few cents.
        </>
      ),
      action: canSetKey ? (
        <span className="getstarted__actions">
          <Link href="/dashboard/usage#anthropic-key" className="btn btn--dark btn--small">
            Add API key
          </Link>
          <a
            href="https://console.anthropic.com/settings/keys"
            target="_blank"
            rel="noreferrer"
            className="link"
          >
            Get a key
          </a>
        </span>
      ) : (
        <span className="muted">Your team&apos;s owner adds the key.</span>
      ),
    },
    {
      title: "Connect GitHub",
      done: state.githubConnected,
      body: (
        <>
          Install the Detectline app on your GitHub account or organization and pick the
          repositories to test.
        </>
      ),
      action: canLink ? (
        <span className="getstarted__actions">
          <a href="/api/github/install" className="btn btn--dark btn--small">
            Install on GitHub
          </a>
          <a href="/api/github/install?existing=1" className="link">
            Already installed? Connect it
          </a>
        </span>
      ) : (
        <span className="muted">Your team&apos;s owner connects GitHub.</span>
      ),
    },
    {
      title: "Run your first test",
      done: state.firstRun,
      body: (
        <>
          Open a pull request in a connected repository. When its preview deployment is ready,
          Detectline comments with the estimated API cost; tick the box to approve and the result
          comes back as a check. Previews protected by Vercel, a password or Cloudflare Access? Add
          access on the{" "}
          <Link href="/dashboard/projects" className="link">
            project page
          </Link>{" "}
          first.
        </>
      ),
      action: (
        <Link href="/docs#first-test" className="link">
          How the first test works
        </Link>
      ),
    },
  ];

  const doneCount = steps.filter((s) => s.done).length;
  // The first unfinished step is highlighted
  const current = steps.findIndex((s) => !s.done);

  return (
    <section className="card getstarted" aria-labelledby="getstarted-title">
      <div className="getstarted__head">
        <h2 id="getstarted-title">Get started</h2>
        <span className="getstarted__count">
          {doneCount} of {steps.length} done
        </span>
      </div>
      <div
        className="getstarted__bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={steps.length}
        aria-valuenow={doneCount}
        aria-label="Setup progress"
      >
        <span style={{ width: `${(doneCount / steps.length) * 100}%` }} />
      </div>
      <ol className="getstarted__list">
        {steps.map((s, i) => (
          <li
            key={s.title}
            className={`getstarted__step${s.done ? " is-done" : ""}${i === current ? " is-current" : ""}`}
          >
            <span className="getstarted__mark" aria-hidden>
              {s.done ? (
                <svg width="14" height="14" viewBox="0 0 16 16">
                  <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2" />
                </svg>
              ) : (
                i + 1
              )}
            </span>
            <div className="getstarted__text">
              <h3>
                {s.title}
                {s.done && <span className="sr-only"> (done)</span>}
              </h3>
              {!s.done && <p>{s.body}</p>}
              {!s.done && i === current && s.action && (
                <div className="getstarted__action">{s.action}</div>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
