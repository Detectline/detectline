/**
 * Landing "Get started": what setting Detectline up looks like. A picture of the three things
 * a team does (Anthropic key, GitHub app, the first approval comment), not a working form.
 */
function Check() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
      <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

export function KeySetup() {
  return (
    <div
      className="keysetup"
      role="img"
      aria-label="An Anthropic API key and a GitHub app connected, and a pull request comment with the estimated API cost"
    >
      <div className="keysetup__row">
        <span className="keysetup__label">Anthropic API key</span>
        <span className="keysetup__value">
          <code>sk-ant-api03-••••••••a1b2</code>
          <span className="keysetup__ok">
            <Check /> Connected
          </span>
        </span>
      </div>
      <div className="keysetup__row">
        <span className="keysetup__label">GitHub app</span>
        <span className="keysetup__value">
          <code>acme/shop</code>
          <span className="keysetup__ok">
            <Check /> Installed
          </span>
        </span>
      </div>
      <div className="keysetup__comment">
        <div className="keysetup__who">
          <span className="keysetup__avatar" aria-hidden />
          <strong>detectline</strong> commented on #42
        </div>
        <p>
          The preview for <code>a1c9f2e</code> is ready.
        </p>
        <p>
          <strong>Estimated Anthropic API cost: $0.04</strong> (billed to your own key).
        </p>
        <p className="keysetup__box">
          <span className="keysetup__tick">
            <Check />
          </span>
          Run test
        </p>
      </div>
    </div>
  );
}
