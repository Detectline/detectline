/** The connect card shown while GitHub isn't connected. The team owner connects it. */
export function ConnectGitHub({ canLink = true }: { canLink?: boolean }) {
  return (
    <section className="card card--onboard">
      <div>
        <h2>Connect GitHub to start testing</h2>
        <ol className="steps">
          <li>
            <strong>Install the Detectline app</strong> on your GitHub account or organization and
            pick the repositories to test.
          </li>
          <li>
            <strong>Open a pull request.</strong> When its preview deployment is ready, Detectline
            comments with the price of the test.
          </li>
          <li>
            <strong>Approve the run</strong> on the pull request. The result appears as a check and
            here in your dashboard.
          </li>
        </ol>
      </div>
      {canLink ? (
        <div className="card__actions">
          <a href="/api/github/install" className="btn btn--dark">
            Install on GitHub
          </a>
          <a href="/api/github/install?existing=1" className="link">
            Already installed? Connect it
          </a>
        </div>
      ) : (
        <p className="card__note">Only the team owner can connect GitHub to this team.</p>
      )}
    </section>
  );
}
