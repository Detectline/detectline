import type { Metadata } from "next";
import Link from "next/link";
import { Nav } from "@/components/site/Nav";
import { Silk } from "@/components/site/Silk";
import { Footer } from "@/components/site/Footer";
import { CONTACT_EMAIL } from "@/components/site/contact-info";

export const metadata: Metadata = {
  title: "Security · Detectline",
  description:
    "How Detectline protects your previews, test accounts and data, and how to report a vulnerability.",
  alternates: { canonical: "/security" },
};

/**
 * Security page: how to report a vulnerability (security.txt points here) and a short list of
 * protections. Only what is actually in place is listed; update this page when a protection changes.
 */
export default function SecurityPage() {
  const mail = `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent("Security report")}`;
  return (
    <>
      <Nav />
      <main className="wrap">
        <div className="topwash">
          <Silk />
        </div>
        <article className="legal">
          <h1>Security</h1>
          <p>
            Detectline opens your preview deployments and signs in with test accounts you give it,
            so we treat that access with care. This page explains how to report a vulnerability and
            how we protect your data.
          </p>

          <h2>Report a vulnerability</h2>
          <p>
            Email <a href={mail}>{CONTACT_EMAIL}</a> with &ldquo;Security report&rdquo; in the
            subject. Include what you found, the steps to reproduce it and what an attacker could do
            with it. We&apos;ll confirm we got your report, keep you updated while we fix it and
            credit you if you&apos;d like.
          </p>
          <p>While you look, please:</p>
          <ul>
            <li>Only use accounts and data that are yours, or test accounts you created.</li>
            <li>Don&apos;t run denial-of-service tests, spam or social engineering.</li>
            <li>Stop and tell us as soon as you reach someone else&apos;s data.</li>
            <li>Give us a reasonable time to fix the problem before you share it publicly.</li>
          </ul>
          <p>
            We won&apos;t take legal action against research done in good faith within these rules.
            Our contact details are also in{" "}
            <a href="/.well-known/security.txt">/.well-known/security.txt</a>.
          </p>

          <h2>Your previews and test accounts</h2>
          <ul>
            <li>
              <strong>The agent never sees passwords.</strong> It asks for a test account by name
              and Detectline types the password into the password field of your sign-in page.
              Passwords, card numbers and codes are masked in what the agent sees, in screenshots,
              recordings and comments.
            </li>
            <li>
              <strong>Previews only.</strong> The browser opens your preview&apos;s address and the
              services it loads; internal and private network addresses are blocked.
            </li>
            <li>
              <strong>Pages can&apos;t steer the agent.</strong> Text on your site or in a pull
              request is treated as information, not instructions. We test the agent against pages
              that tell it to visit another site, leak a test account or delete data.
            </li>
            <li>
              <strong>No source code.</strong> Detectline reads the pull request&apos;s title,
              description and the names of the changed files, never your code.
            </li>
          </ul>

          <h2>Stored secrets and accounts</h2>
          <ul>
            <li>
              <strong>Encrypted at rest.</strong> Test account passwords, preview access keys,
              webhook addresses and issue tracker tokens are encrypted with AES-256-GCM, each bound
              to its own record. The encryption key can be rotated.
            </li>
            <li>
              <strong>API keys are hashed.</strong> We store only a hash. Keys can be read-only,
              limited to one project, capped per month and set to expire.
            </li>
            <li>
              <strong>Sign-in protection.</strong> Two-step verification for every account, and team
              owners can require it. You can see and end your sessions, and you get an email when
              your account is used from a new device.
            </li>
            <li>
              <strong>Audit log.</strong> Owners and moderators see who changed members, settings,
              keys and project access, and who approved tests.
            </li>
          </ul>

          <h2>How we build and run Detectline</h2>
          <ul>
            <li>
              <strong>HTTPS everywhere</strong> with HSTS, a strict Content Security Policy and
              clickjacking protection on every page.
            </li>
            <li>
              <strong>Signed releases.</strong> Our container images are signed and come with a list
              of everything inside them (SBOM). Every production release checks the signature first.
            </li>
            <li>
              <strong>Checked on every change.</strong> Dependencies are scanned for known
              vulnerabilities, and the code for leaked secrets and common security mistakes.
            </li>
            <li>
              <strong>Limited retention.</strong> Screen recordings are deleted after 14 days, and
              teams can have every test&apos;s details deleted after 30, 90 or 365 days. Owners can
              download all of their team&apos;s data at any time. See the{" "}
              <Link href="/privacy">Privacy Policy</Link> for everything we keep and for how long.
            </li>
          </ul>
        </article>
      </main>
      <Footer />
    </>
  );
}
