/**
 * Section visuals. They add no new information: they illustrate the text beside them and the demo's sample store (Store, PR #142).
 * All of them are decorative (aria-hidden); the real content is the cards' own text.
 */
import type { CSSProperties, ReactNode } from "react";

const vars = (v: Record<string, string | number>) => v as CSSProperties;

function Pass() {
  return (
    <i className="s-mark s-mark--pass">
      <svg viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M2 5.2 4.1 7.3 8 2.8" />
      </svg>
    </i>
  );
}

function Fail() {
  return (
    <i className="s-mark s-mark--fail">
      <svg viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M3 3l4 4M7 3 3 7" />
      </svg>
    </i>
  );
}

function Pointer() {
  return (
    <svg
      className="s-pointer"
      viewBox="0 0 24 26"
      fill="var(--blue)"
      stroke="#fff"
      strokeWidth="1.5"
    >
      <path d="M3 2.5 20 11.4c.9.5.8 1.8-.2 2.1l-6.6 2-3.4 6.4c-.5.9-1.8.8-2.1-.2L2.1 3.6C1.8 2.8 2.3 2.2 3 2.5Z" />
    </svg>
  );
}

function Window({
  url,
  children,
  className = "",
}: {
  url?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`s-card s-window ${className}`}>
      <div className="s-bar">
        <i />
        <i />
        <i />
        {url && <span>{url}</span>}
      </div>
      {children}
    </div>
  );
}

const Lines = ({ widths }: { widths: number[] }) => (
  <>
    {widths.map((w, i) => (
      <span key={i} className="s-line" style={{ width: `${w}%` }} />
    ))}
  </>
);

/* ---------- Features ---------- */
export const FEATURE_SCENES: ReactNode[] = [
  <div className="s-stack" key="pr">
    <div className="s-card s-ghost" />
    <div className="s-card s-ghost s-ghost--near" />
    <div className="s-card s-pad">
      <b>PR #142</b>
      <span className="s-diff s-diff--add">
        <code>cart/applyCoupon.ts</code>
      </span>
      <span className="s-diff s-diff--del">
        <Lines widths={[62]} />
      </span>
      <span className="s-diff s-diff--add">
        <Lines widths={[84]} />
      </span>
      <span className="s-diff s-diff--add">
        <Lines widths={[48]} />
      </span>
    </div>
  </div>,
  <Window url="pr-142.store.app" key="user">
    <div className="s-shop">
      <span className="s-photo" />
      <div>
        <b>T-Shirt</b>
        <span>$100.00</span>
        <span className="s-btn">
          Add to cart
          <Pointer />
        </span>
      </div>
    </div>
  </Window>,
  <div className="s-card s-pad s-receipt" key="sum">
    <p>
      <span>Subtotal</span>
      <span>$100.00</span>
    </p>
    <p className="is-bad">
      <span>Coupon</span>
      <span>−$20.00</span>
    </p>
    <p>
      <span>Shipping</span>
      <span>Free</span>
    </p>
    <p className="s-total">
      <span>Total</span>
      <span>
        <s>$80.00</s> $90.00
      </span>
    </p>
    <span className="s-scan" />
  </div>,
  <div className="s-pay" key="pay">
    <div className="s-plastic">
      <i />
      <span>•••• •••• •••• 4242</span>
    </div>
    <div className="s-card s-pad s-otp">
      <b>3D Secure</b>
      <Otp />
    </div>
  </div>,
];

function Otp() {
  return (
    <span className="s-digits">
      {["2", "8", "3", "0", "4", "6"].map((d, i) => (
        <i key={i} style={vars({ "--i": i })}>
          {d}
        </i>
      ))}
    </span>
  );
}

/* ---------- Steps ---------- */
export const STEP_SCENES: ReactNode[] = [
  <div className="s-card s-list" key="repo">
    {[true, true, false].map((on, i) => (
      <p key={i}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
          <path d="M3 2.5h9.5v11H4.6A1.6 1.6 0 0 1 3 11.9V2.5Zm0 9.4a1.6 1.6 0 0 1 1.6-1.6h7.9" />
        </svg>
        <Lines widths={[[46, 34, 40][i]]} />
        <i className={on ? "s-switch is-on" : "s-switch"} />
      </p>
    ))}
  </div>,
  <div className="s-card s-list" key="run">
    <p>
      <Pass />
      Open the product page
    </p>
    <p>
      <Pass />
      Add to cart
    </p>
    <p>
      <Pass />
      Apply coupon
    </p>
    <p className="is-bad">
      <Fail />
      Check the order total
    </p>
  </div>,
  <div className="s-card s-merge" key="merge">
    <div className="s-branch">
      <svg viewBox="0 0 240 70" fill="none" strokeWidth="2.5">
        <path d="M10 18h220" stroke="var(--mist)" opacity=".5" />
        <path d="M40 18c26 0 26 36 52 36h56c26 0 26-36 52-36" stroke="var(--blue)" />
        <circle cx="40" cy="18" r="6" fill="var(--mist)" />
        <circle cx="104" cy="54" r="6" fill="var(--pass)" />
        <circle cx="140" cy="54" r="6" fill="var(--pass)" />
        <circle cx="200" cy="18" r="8" fill="var(--pass)" />
      </svg>
    </div>
    <p>
      <Pass />
      Detectline
      <span className="s-btn">Merge</span>
    </p>
  </div>,
];

/* ---------- Difference from code review ---------- */
const PHONES = ["Galaxy S24", "Pixel 10 Pro", "iPhone 17 Pro"];

export const EDGE_SCENES: ReactNode[] = [
  <Window key="sign">
    <div className="s-form">
      <span className="s-field">
        <Lines widths={[52]} />
      </span>
      <span className="s-field s-secret">
        ••••••••••
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="3" y="7" width="10" height="6.5" rx="1.5" />
          <path d="M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2" />
        </svg>
      </span>
      <span className="s-btn">
        Sign in
        <Pointer />
      </span>
    </div>
  </Window>,
  <div className="s-flow" key="flow">
    <svg viewBox="0 0 500 210" preserveAspectRatio="none" fill="none">
      <path d="M62 46C190 46 60 96 180 96S190 150 300 150 320 176 440 176" />
      <path
        className="s-flow__run"
        pathLength="100"
        d="M62 46C190 46 60 96 180 96S190 150 300 150 320 176 440 176"
      />
    </svg>
    {["Sign-up", "Cart", "Checkout", "Settings"].map((name, i) => (
      <span
        key={name}
        className="s-card s-node"
        style={vars({ "--x": `${[4, 29, 52, 76][i]}%`, "--y": `${[10, 34, 60, 76][i]}%` })}
      >
        <Pass />
        {name}
      </span>
    ))}
  </div>,
  <div className="s-phones" key="phones">
    {PHONES.map((name, i) => (
      <div key={name} className="s-phone">
        <span className="s-phone__screen">
          <em>{name}</em>
          <span className="s-photo" />
          <Lines widths={[70, 44]} />
          <span className={i === 2 ? "s-btn is-off" : "s-btn"}>Add to cart</span>
        </span>
      </div>
    ))}
  </div>,
  <div className="s-xray" key="xray">
    <Window>
      <div className="s-body">
        <Lines widths={[60, 88, 74, 40]} />
      </div>
    </Window>
    <div className="s-card s-log">
      <p className="is-bad">
        <Fail />
        JavaScript errors
      </p>
      <p className="is-bad">
        <Fail />
        Failed server requests
      </p>
      <p className="is-bad">
        <Fail />
        Same order twice
      </p>
    </div>
  </div>,
  <div className="s-compare" key="compare">
    {[false, true].map((after) => (
      <Window key={String(after)}>
        <div className="s-body">
          <span className="s-photo" />
          <Lines widths={[80, 56]} />
          <span className={after ? "s-btn is-moved" : "s-btn"}>Add to cart</span>
        </div>
      </Window>
    ))}
  </div>,
  <div className="s-proof" key="proof">
    <div className="s-card s-video">
      <span className="s-play">
        <svg viewBox="0 0 16 16" fill="currentColor">
          <path d="M5 3.2v9.6l8-4.8-8-4.8Z" />
        </svg>
      </span>
      <span className="s-track" />
    </div>
    <pre className="s-code">
      <code>
        <u>test</u>(<q>coupon checkout</q>, <u>async</u> ({"{ page }"}) =&gt; {"{\n"}
        {"  "}
        <u>await</u> page.goto(<q>/cart</q>);{"\n"}
        {"  "}
        <u>await</u> expect(total){"\n"}
        {"    "}.toHaveText(<q>$90.00</q>);{"\n"}
        {"});"}
      </code>
    </pre>
  </div>,
];

/* ---------- Works with your tools ---------- */
export const FIT_SCENES: ReactNode[] = [
  <div className="s-dial" key="auto">
    <svg viewBox="0 0 120 70" fill="none" strokeWidth="9" strokeLinecap="round">
      <path d="M14 60a46 46 0 0 1 92 0" stroke="var(--hair)" />
      <path
        d="M14 60a46 46 0 0 1 92 0"
        stroke="url(#s-brand)"
        pathLength="100"
        strokeDasharray="64 100"
      />
      <defs>
        <linearGradient id="s-brand">
          <stop stopColor="#4f5cf0" />
          <stop offset=".6" stopColor="#9a6bff" />
          <stop offset="1" stopColor="#db7ad9" />
        </linearGradient>
      </defs>
    </svg>
    <b>$0.50</b>
  </div>,
  <div className="s-hand" key="agents">
    <span className="s-card">
      <Fail />
    </span>
    <i />
    <span className="s-card">
      <Pass />
    </span>
  </div>,
  <div className="s-issue" key="issue">
    {["Jira", "Linear", "GitHub Issues"].map((name) => (
      <span className="s-card" key={name}>
        <Fail />
        {name}
      </span>
    ))}
  </div>,
  <div className="s-orbit" key="anywhere">
    <i className="s-orbit__core" />
    {["CLI", "API", "MCP", "Slack", "Discord", "Teams"].map((name, i) => (
      <span key={name} className="s-card" style={vars({ "--i": i })}>
        {name}
      </span>
    ))}
  </div>,
];

/* ---------- Line icons ---------- */
const icon = (children: ReactNode) => (
  <svg
    viewBox="0 0 48 48"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {children}
  </svg>
);

/* Local payments */
export const LOCAL_SCENES: ReactNode[] = [
  icon(
    <path d="M5 13a3 3 0 0 1 3-3h32a3 3 0 0 1 3 3v22a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V13ZM5 19h38M12 30h8" />,
  ),
  icon(<path d="M24 5 8 11v12c0 10 7 17 16 20 9-3 16-10 16-20V11L24 5ZM16.5 24l5.5 5.5L32 19" />),
  icon(
    <path d="M36 12 12 36M15 10a5 5 0 1 1 0 10 5 5 0 0 1 0-10ZM33 28a5 5 0 1 1 0 10 5 5 0 0 1 0-10Z" />,
  ),
  icon(
    <path d="M15 21v-6a9 9 0 0 1 18 0v6M12 21h24a3 3 0 0 1 3 3v15a3 3 0 0 1-3 3H12a3 3 0 0 1-3-3V24a3 3 0 0 1 3-3ZM24 29v5" />,
  ),
  icon(
    <path d="M24 5a19 19 0 1 1 0 38 19 19 0 0 1 0-38ZM5 24h38M24 5c5 5 8 12 8 19s-3 14-8 19c-5-5-8-12-8-19s3-14 8-19Z" />,
  ),
];

/* Cost and control */
export const PROMISE_SCENES: ReactNode[] = [
  // Your key
  icon(
    <path d="M30 6a12 12 0 1 1-11.3 16L6 34.7V42h7.3v-5h5v-5h4.7l2.3-2.3A12 12 0 0 1 30 6ZM33 15h.01" />,
  ),
  // Monthly limits
  icon(
    <>
      <path d="M8 34a17 17 0 1 1 32 0" />
      <path d="M24 30l9-11M6 34h36" />
    </>,
  ),
  // Per-test budget
  icon(
    <>
      <path d="M16 5h16l11 11v16L32 43H16L5 32V16L16 5Z" />
      <path d="M17 24h14" />
    </>,
  ),
  // Open source
  icon(<path d="M17 14 7 24l10 10M31 14l10 10-10 10M27 9l-6 30" />),
];
