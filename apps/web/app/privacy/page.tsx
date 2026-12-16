import type { Metadata } from "next";
import { PRIVACY_POLICY_VERSION } from "@detectline/shared";
import { Nav } from "@/components/site/Nav";
import { Silk } from "@/components/site/Silk";
import { Footer } from "@/components/site/Footer";
import { CONTACT_EMAIL } from "@/components/site/contact-info";

export const metadata: Metadata = {
  title: "Privacy Policy · Detectline",
  description: "What Detectline collects when it tests your pull requests, and how it's used.",
  alternates: { canonical: "/privacy" },
};

// When this text changes, also bump PRIVACY_POLICY_VERSION in packages/shared/src/legal.ts
const updated = new Date(`${PRIVACY_POLICY_VERSION}T00:00:00Z`).toLocaleDateString("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export default function PrivacyPage() {
  return (
    <>
      <Nav />
      <main className="wrap">
        <div className="topwash">
          <Silk />
        </div>
        <article className="legal">
          <h1>Privacy Policy</h1>
          <p className="legal__meta">Last updated {updated}</p>

          <p>
            Detectline tests pull requests by opening their preview deployments in a real browser.
            This policy explains what we collect while doing that, why, how long we keep it and what
            you can change.
          </p>

          <h2>What we collect</h2>
          <ul>
            <li>
              <strong>Your account:</strong> your name, email address and a hash of your password.
              We store when you accepted this policy.
            </li>
            <li>
              <strong>GitHub data:</strong> the repositories you install the Detectline GitHub App
              on, and for tested pull requests their title, description, the names of the changed
              files and the commit. We never read your source code.
            </li>
            <li>
              <strong>Test results:</strong> the steps the agent took, the text it read on your
              preview pages, screenshots of failed steps and a screen recording of tests that found
              a problem.
            </li>
            <li>
              <strong>Access you give us:</strong> a Vercel protection bypass key and test account
              credentials, if you add them. They are stored encrypted and used only to open your
              previews.
            </li>
            <li>
              <strong>Your Anthropic API key:</strong> stored encrypted and used only to run your
              tests. We keep what each test cost on it so you can see your usage.
            </li>
          </ul>

          <h2>How we use it</h2>
          <ul>
            <li>To run the tests you approve and report the results on your pull requests.</li>
            <li>
              To learn how your application works (notes, business rules stated on your pages, a map
              of its pages and the bugs found) so later tests of the same project are better.
            </li>
            <li>To show your usage and enforce the spending limits you set.</li>
            <li>To improve Detectline, as described below.</li>
          </ul>

          <h2>Improving Detectline</h2>
          <p>
            We may use records of tests (the page text the agent saw and the steps it took) to train
            and evaluate Detectline&apos;s own testing model. Before a record is stored, passwords,
            card numbers, one-time codes, tokens, names, email addresses, phone numbers and street
            addresses are removed. Your code is never part of it.
          </p>
          <p>
            You can turn this off for each project on its project page. From then on no test of that
            project is recorded for training. Records collected before you turned it off are kept
            and may still be used.
          </p>

          <h2>Who processes it</h2>
          <ul>
            <li>Anthropic, which runs the Claude models the agent uses, on your own API key.</li>
            <li>
              Cloudflare, which stores training records (R2) and counts visits to our public pages
              (Web Analytics). It sets no cookies and doesn&apos;t run on the dashboard.
            </li>
            <li>GitHub, where results are posted.</li>
            <li>Our hosting provider, which runs our servers and database.</li>
          </ul>
          <p>We don&apos;t sell your data or share it for advertising.</p>

          <h2>How long we keep it</h2>
          <ul>
            <li>Screen recordings: 14 days.</li>
            <li>Training records on our servers: 7 days; the stored copy is kept until deleted.</li>
            <li>Account, test results and usage records: while your account is open.</li>
          </ul>

          <h2>Your rights</h2>
          <p>
            You can ask for a copy of your data, its correction or deletion, or object to its use,
            by writing to <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. You may also
            complain to your data protection authority.
          </p>

          <h2>Contact</h2>
          <p>
            <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
          </p>
        </article>
      </main>
      <Footer />
    </>
  );
}
