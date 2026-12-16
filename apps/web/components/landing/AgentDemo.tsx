"use client";

/**
 * The live demo on the home page.
 * On the left the user tells Detectline what to test and the agent replies.
 * On the right a browser opens; the cursor clicks and types in the sample store and finds the bug.
 *
 * Everything is derived from a single clock (t): which message is visible, where the cursor
 * is, which step is done. To change the timeline, changing the T constants is
 * enough.
 */
import Image from "next/image";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Logo } from "@/components/site/Logo";
import { useLoopClock } from "./useLoopClock";

const CYCLE = 19000;
const PROMPT = "Test checkout with a coupon on PR #142.";
const COUPON = "WELCOME10";

const T = {
  prompt: 400,
  ai1: 2900,
  ai2: 4000,
  load: 4300,
  cursorIn: 5200,
  add: 6300,
  cart: 6800,
  toCoupon: 7300,
  typeCoupon: 8000,
  toApply: 9000,
  apply: 9700,
  check: 10600,
  bug: 11900,
  ai3: 12500,
  blocked: 13300,
  fadeOut: CYCLE - 700,
};

const STILL = 15000; // the moment shown with reduced motion

type Target = "add" | "coupon" | "apply" | "total";
type StepState = "run" | "ok" | "fail";

const typed = (text: string, t: number, start: number, speed: number) =>
  t < start ? "" : text.slice(0, Math.floor((t - start) / speed));

const pressed = (t: number, at: number) => t >= at - 120 && t < at + 180;

export function AgentDemo() {
  const frameRef = useRef<HTMLDivElement>(null);
  const t = useLoopClock(CYCLE, STILL, frameRef);

  const stageRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const couponRef = useRef<HTMLDivElement>(null);
  const applyRef = useRef<HTMLButtonElement>(null);
  const totalRef = useRef<HTMLDivElement>(null);

  // --- Scene state at this moment ---
  const promptText = typed(PROMPT, t, T.prompt, 42);
  const promptDone = promptText.length === PROMPT.length;
  const thinking = promptDone && t < T.ai1;

  const view = t < T.cart ? "product" : "cart";
  const loading = t >= T.load && t < T.cursorIn;
  const progress = loading ? ((t - T.load) / (T.cursorIn - T.load)) * 100 : 0;

  const target: Target | null =
    t < T.cursorIn
      ? null
      : t < T.toCoupon
        ? "add"
        : t < T.toApply
          ? "coupon"
          : t < T.check
            ? "apply"
            : "total";

  const couponText = typed(COUPON, t, T.typeCoupon, 85);
  const applied = t >= T.apply + 150;
  const scanning = t >= T.check && t < T.bug;
  const bug = t >= T.bug;

  const clicking = pressed(t, T.add) || pressed(t, T.apply) || pressed(t, T.typeCoupon - 250);
  const clickKey = t < T.toCoupon ? "a" : t < T.toApply ? "b" : "c";

  const steps: { label: ReactNode; from: number; state: StepState }[] = [
    { label: "Open the product page", from: T.cursorIn, state: t < T.add ? "run" : "ok" },
    { label: "Add to cart", from: T.add, state: t < T.cart ? "run" : "ok" },
    {
      label: (
        <>
          Apply coupon <code>{COUPON}</code>
        </>
      ),
      from: T.toCoupon,
      state: applied ? "ok" : "run",
    },
    { label: "Check the order total", from: T.check, state: bug ? "fail" : "run" },
  ];

  // --- Cursor position: move to the center of the target element ---
  const [cursor, setCursor] = useState({ x: 0, y: 0 });
  const measure = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const s = stage.getBoundingClientRect();
    const el =
      target === "add"
        ? addRef.current
        : target === "coupon"
          ? couponRef.current
          : target === "apply"
            ? applyRef.current
            : target === "total"
              ? totalRef.current
              : null;
    if (!el) {
      setCursor({ x: s.width * 0.62, y: s.height * 0.86 });
      return;
    }
    const r = el.getBoundingClientRect();
    const xFactor = target === "total" ? 0.85 : 0.55;
    setCursor({ x: r.left - s.left + r.width * xFactor, y: r.top - s.top + r.height * 0.6 });
  }, [target]);

  useLayoutEffect(() => {
    measure();
  }, [measure, view]);

  useLayoutEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  const cursorVisible = t >= T.cursorIn && t < T.fadeOut;

  return (
    <div className="demo__frame" ref={frameRef} aria-label="Detectline testing a checkout flow">
      {/* ---------- Left: Detectline chat panel ---------- */}
      <div className="console">
        <div className="console__head">
          <Logo width={116} height={20} />
        </div>

        <div className="console__body" aria-live="polite">
          {t >= T.prompt && (
            <div className="msg msg--user">
              {promptText}
              {!promptDone && <span className="caret" aria-hidden />}
            </div>
          )}

          {thinking && (
            <div className="typing" aria-hidden>
              <span />
              <span />
              <span />
            </div>
          )}

          {t >= T.ai1 && (
            <div className="msg msg--ai">
              PR #142 changes <code>cart/applyCoupon.ts</code>. I&apos;ll run the coupon checkout
              flow on its preview.
            </div>
          )}

          {t >= T.ai2 && (
            <div className="msg msg--ai">
              Opening <code>pr-142.store.app</code>
            </div>
          )}

          {t >= T.ai3 && (
            <div className="msg msg--ai msg--bug">
              Found a bug. The coupon is applied twice, so a $100 order costs $80 instead of $90.
              Video and repro steps are on the PR.
            </div>
          )}
        </div>

        {t >= T.cursorIn && (
          <div className="steps">
            {steps
              .filter((s) => t >= s.from)
              .map((s, i) => (
                <div key={i} className={`step step--${s.state}`}>
                  <span className="step__icon" aria-hidden>
                    {s.state === "ok" && <Check />}
                    {s.state === "fail" && <Cross />}
                  </span>
                  {s.label}
                </div>
              ))}
          </div>
        )}

        <div className="pr-status">
          <span>PR #142</span>
          <span className={`pr-status__badge${t >= T.blocked ? " pr-status__badge--blocked" : ""}`}>
            {t >= T.blocked ? "Merge blocked" : t >= T.ai1 ? "Checks running" : "Waiting"}
          </span>
        </div>
      </div>

      {/* ---------- Right: browser ---------- */}
      <div className="browser">
        <div className="browser__bar">
          <span className="browser__lights" aria-hidden>
            <i />
            <i />
            <i />
          </span>
          <span className="browser__url">
            {t >= T.load
              ? `pr-142.store.app${view === "cart" ? "/cart" : "/t-shirt"}`
              : "about:blank"}
          </span>
        </div>
        <span className="browser__progress" style={{ width: `${progress}%` }} />

        <div className="browser__stage" ref={stageRef}>
          {t >= T.load && (
            <div className="shop" key={view}>
              <div className="shop__top">
                <span className="shop__brand">Store</span>
                <span className="shop__menu">
                  <span>Shirts</span>
                  <span>Journal</span>
                  <span>Cart ({t >= T.cart ? 1 : 0})</span>
                </span>
              </div>

              {view === "product" ? (
                <div className="shop__product">
                  <div className="shop__photo" aria-hidden>
                    <Image src="/landing/tshirt.png" alt="" fill unoptimized priority />
                  </div>
                  <div>
                    <div className="shop__title">T-Shirt</div>
                    <div className="shop__price">$100.00</div>
                    <div className="shop__sizes">
                      <span>S</span>
                      <span className="is-active">M</span>
                      <span>L</span>
                    </div>
                    <button
                      ref={addRef}
                      type="button"
                      tabIndex={-1}
                      className={`shop__button${pressed(t, T.add) ? " is-pressed" : ""}`}
                    >
                      Add to cart
                    </button>
                  </div>
                </div>
              ) : (
                <div className="shop__cart">
                  <div>
                    <div className="shop__h">Your cart</div>
                    <div className="shop__line">
                      <span className="shop__thumb" aria-hidden>
                        <Image src="/landing/tshirt.png" alt="" fill unoptimized />
                      </span>
                      <span style={{ flex: 1 }}>T-Shirt, M</span>
                      <span>$100.00</span>
                    </div>
                    <div className="shop__coupon">
                      <div className="shop__input" ref={couponRef}>
                        {couponText}
                      </div>
                      <button
                        ref={applyRef}
                        type="button"
                        tabIndex={-1}
                        className={`shop__apply${pressed(t, T.apply) ? " is-pressed" : ""}`}
                      >
                        Apply
                      </button>
                    </div>
                  </div>

                  <div className="shop__summary">
                    <div className="shop__row">
                      <span>Subtotal</span>
                      <span>$100.00</span>
                    </div>
                    {applied && (
                      <div className={`shop__row${bug ? " is-bug" : ""}`}>
                        <span>Coupon {COUPON}</span>
                        <span>−$20.00</span>
                      </div>
                    )}
                    <div className="shop__row">
                      <span>Shipping</span>
                      <span>Free</span>
                    </div>
                    <div
                      ref={totalRef}
                      className={`shop__row shop__row--total${scanning ? " is-scanning" : ""}${bug ? " is-bug" : ""}`}
                    >
                      <span>Total</span>
                      <span>{applied ? "$80.00" : "$100.00"}</span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {bug && (
            <div className="bug-card" role="status">
              <strong>Bug: coupon applied twice</strong>
              Expected total $90.00, got $80.00.
              <br />
              <code>Cart page, step 4</code>
            </div>
          )}

          <div
            className="cursor"
            aria-hidden
            style={{
              transform: `translate(${cursor.x}px, ${cursor.y}px)`,
              opacity: cursorVisible ? 1 : 0,
            }}
          >
            {clicking && <span className="ripple" key={clickKey} />}
            <CursorIcon />
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------- Small icons ---------- */

function Check() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden>
      <path
        d="M2 5.2 4.1 7.3 8 2.8"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Cross() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden>
      <path d="M3 3l4 4M7 3 3 7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function CursorIcon() {
  return (
    <svg width="24" height="26" viewBox="0 0 24 26" fill="none">
      <defs>
        <linearGradient id="dl-cursor" x1="0" y1="0" x2="24" y2="26" gradientUnits="userSpaceOnUse">
          <stop stopColor="#4f5cf0" />
          <stop offset="1" stopColor="#9a6bff" />
        </linearGradient>
      </defs>
      <path
        d="M3 2.5 20 11.4c.9.5.8 1.8-.2 2.1l-6.6 2-3.4 6.4c-.5.9-1.8.8-2.1-.2L2.1 3.6C1.8 2.8 2.3 2.2 3 2.5Z"
        fill="url(#dl-cursor)"
        stroke="#fff"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}
