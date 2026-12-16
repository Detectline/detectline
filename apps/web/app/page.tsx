import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AgentDemo } from "@/components/landing/AgentDemo";
import { LayerStack } from "@/components/landing/LayerStack";
import { KeySetup } from "@/components/landing/KeySetup";
import {
  EDGE_SCENES,
  FEATURE_SCENES,
  FIT_SCENES,
  LOCAL_SCENES,
  PROMISE_SCENES,
  STEP_SCENES,
} from "@/components/landing/Scenes";
import { ButtonLink } from "@/components/site/ButtonLink";
import { GITHUB_URL } from "@/components/site/contact-info";
import { Footer } from "@/components/site/Footer";
import { Nav } from "@/components/site/Nav";
import { RevealHeading } from "@/components/site/RevealHeading";
import { Silk } from "@/components/site/Silk";
import {
  CHECKS,
  MEMORY,
  EDGE,
  FEATURES,
  FITS,
  HOW_STEPS,
  LOCAL,
  PROMISES,
  SETUP_STEPS,
  type Item,
} from "@/lib/landing-content";
import Link from "next/link";

export const metadata: Metadata = { alternates: { canonical: "/" } };

export default function Home() {
  return (
    <>
      <Nav />
      <main>
        <section className="hero">
          <Silk fade="hero" staticImage />
          <div className="hero__grid" aria-hidden />
          <div className="wrap">
            <RevealHeading
              as="h1"
              className="hero__title"
              text="Nothing broken crosses the line."
            />
            <p className="hero__lede">
              Detectline tests every pull request&apos;s preview like a real user, checks the
              numbers, and flags broken changes before they reach production.
            </p>
            <div className="actions">
              <ButtonLink href="/sign-up" variant="holo" arrow>
                Get started
              </ButtonLink>
              <ButtonLink href="#demo" variant="outline">
                Watch it find a bug
              </ButtonLink>
            </div>

            <div className="mat" id="demo">
              <AgentDemo />
            </div>
            <p className="hero__note">
              This is an illustration. In Detectline, each run appears as a map of connected steps
              that shows what the agent is doing right now, what passed and what failed.
            </p>
          </div>
        </section>

        <section className="section wrap ground ground--features" aria-labelledby="demo-title">
          <SectionHead
            id="demo-title"
            title="Watch it find a bug."
            lede="Tell Detectline what to test in plain words. It opens the preview, clicks through like a customer, checks the math, and blocks the merge when something is wrong."
          />
          <Columns items={FEATURES} count={4} scenes={FEATURE_SCENES} className="columns--scenes" />
        </section>

        <section className="section ground ground--how" id="how" aria-labelledby="how-title">
          <div className="band">
            <div className="band__inner wrap">
              <SectionHead
                id="how-title"
                title="Only what your change touches."
                lede="Detectline reads each pull request and the list of files it changes, then tests the flows they most likely affect on the preview. Pull requests get an answer in minutes."
              />
              <LayerStack />
            </div>
          </div>
          <div className="wrap">
            <NumberedSteps steps={HOW_STEPS} scenes={STEP_SCENES} className="numbered--row" />
          </div>
        </section>

        <section className="section wrap memory" id="memory" aria-labelledby="memory-title">
          <div className="memory__grid">
            <div>
              <SectionHead
                id="memory-title"
                title="Knows what's new since the last test."
                lede="Detectline keeps a memory of every bug it finds in your repository. Each report tells you which problems are new in this pull request and which changed files likely caused them, what came back, and what was already broken before your change."
              />
              <ul className="memory__points">
                {MEMORY.map(({ title, text }) => (
                  <li key={title}>
                    <h3>{title}</h3>
                    <p>{text}</p>
                  </li>
                ))}
              </ul>
            </div>

            {/* Simplified example of the PR comment (api: github/run-report.ts) */}
            <figure
              className="memory__report"
              aria-label="Example Detectline report on a pull request"
            >
              <div className="memory__comment">
                <p className="memory__head">
                  <b>Detectline:</b> 2 problems found
                </p>
                <p className="memory__meta">
                  Tested a41c9e2 on the preview (Checkout with a coupon)
                </p>

                <p className="memory__label">Where these problems come from</p>
                <ul>
                  <li className="is-bad">
                    <span aria-hidden>●</span> <b>New in this pull request:</b> coupon total on{" "}
                    <code>/checkout</code>. Not seen in earlier tests. Changed files that may cause
                    it: <code>src/cart/applyCoupon.ts</code>
                  </li>
                  <li className="is-warn">
                    <span aria-hidden>●</span> <b>Seen before this pull request:</b> order email on{" "}
                    <code>/thanks</code>. Probably not caused by this change.
                  </li>
                </ul>

                <p className="memory__label">Regression checks (bugs fixed earlier)</p>
                <ul>
                  <li className="is-ok">
                    <span aria-hidden>✓</span> still fixed: shipping fee on <code>/cart</code>
                  </li>
                </ul>

                <p className="memory__label">Compared with the last passing test</p>
                <ul>
                  <li>
                    <code>/pricing</code>: about 18% of the screen looks different
                  </li>
                  <li>
                    <code>/checkout</code>: loads 1.4 s slower than earlier tests
                  </li>
                </ul>
              </div>
              <figcaption>Illustration of a pull request comment.</figcaption>
            </figure>
          </div>
        </section>

        <section
          className="section wrap ground ground--edge"
          id="different"
          aria-labelledby="different-title"
        >
          <SectionHead
            id="different-title"
            title="Code review reads the change. Detectline uses it."
            lede="An AI reviewer sees the diff and the CI results. Detectline opens the preview, signs in as your test user and goes through your flows the way a customer would, so it catches what only shows up when the product runs."
          />

          <div className="frame">
            <ul className="cells">
              {EDGE.map(({ title, text }, i) => (
                <li key={title} className="cell">
                  <h3>{title}</h3>
                  <p>{text}</p>
                  <div className="cell__scene" aria-hidden>
                    {EDGE_SCENES[i]}
                  </div>
                </li>
              ))}
            </ul>
            <div className="ship">
              <div className="ship__copy">
                <h3>Use it with Claude Ship</h3>
                <p>
                  Claude Ship reviews, fixes and approves the code. Detectline tests what that code
                  builds. Require both checks and a pull request merges only when the code reads
                  right and the preview works.
                </p>
                <Link href="/docs#claude-ship" className="link">
                  Set up both checks
                </Link>
              </div>
              <ul className="ship__checks" aria-label="Example checks on a pull request">
                {CHECKS.map(({ title, text }) => (
                  <li key={title}>
                    <span className="ship__dot" aria-hidden />
                    <b>{title}</b>
                    <span>{text}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <Columns
            items={FITS}
            count={4}
            label="Works with your tools"
            scenes={FIT_SCENES}
            className="columns--fits"
          />
        </section>

        <section className="section local" id="local" aria-labelledby="local-title">
          <div className="wrap">
            <SectionHead
              id="local-title"
              title="Built for the checkout your customers really use."
              lede="Most testing tools stop at the payment page. Detectline goes through the provider's sandbox, the 3D Secure step and checks the math behind every total."
            />
            <ul className="local__list">
              {LOCAL.map(({ title, text }, i) => (
                <li key={title}>
                  <span className="local__icon" aria-hidden>
                    {LOCAL_SCENES[i]}
                  </span>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section
          className="section wrap ground ground--pricing"
          id="get-started"
          aria-labelledby="get-started-title"
        >
          <SectionHead
            id="get-started-title"
            title="Bring your own key. Testing in minutes."
            lede="Detectline is open source and runs on your Anthropic API key. No subscription, no prepaid credit: you pay Anthropic directly for what your tests use."
          />
          <div className="pricing">
            <NumberedSteps steps={SETUP_STEPS} />
            <div className="setup-mat">
              <KeySetup />
            </div>
          </div>
          <div className="promise">
            <h3>You stay in control of the bill.</h3>
            <Columns
              items={PROMISES}
              count={4}
              scenes={PROMISE_SCENES}
              className="columns--promises"
            />
          </div>
        </section>

        <section className="closing" aria-labelledby="closing-title">
          <Silk flutes={40} fade="closing" palette="holo" />
          <div className="closing__copy">
            <RevealHeading id="closing-title" className="title" text="Deploy on a Friday." />
            <p>Detectline will tell you if you shouldn&apos;t.</p>
            <div className="actions">
              <ButtonLink href="/sign-up" arrow>
                Get started
              </ButtonLink>
              <ButtonLink href={GITHUB_URL} variant="outline">
                View on GitHub
              </ButtonLink>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}

function SectionHead({ id, title, lede }: { id: string; title: string; lede: string }) {
  return (
    <div className="head">
      <RevealHeading id={id} className="title" text={title} />
      <p className="lede">{lede}</p>
    </div>
  );
}

function Columns({
  items,
  count,
  label,
  scenes,
  className = "",
}: {
  items: Item[];
  count: 3 | 4;
  label?: string;
  scenes: ReactNode[];
  className?: string;
}) {
  return (
    <ul className={`columns columns--${count} ${className}`} aria-label={label}>
      {items.map(({ title, text }, i) => (
        <li key={title}>
          <div className="pane" aria-hidden>
            {scenes[i]}
          </div>
          <h3>{title}</h3>
          <p>{text}</p>
        </li>
      ))}
    </ul>
  );
}

function NumberedSteps({
  steps,
  scenes,
  className = "",
}: {
  steps: Item[];
  scenes?: ReactNode[];
  className?: string;
}) {
  return (
    <ol className={`numbered ${className}`}>
      {steps.map(({ title, text }, i) => (
        <li key={title}>
          {scenes && (
            <div className="step-scene" aria-hidden>
              {scenes[i]}
            </div>
          )}
          <h3>{title}</h3>
          <p>{text}</p>
        </li>
      ))}
    </ol>
  );
}
