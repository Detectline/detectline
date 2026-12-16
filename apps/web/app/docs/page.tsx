import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { MODEL_LABEL } from "@detectline/shared";
import { DocsNav, type DocsGroup } from "@/components/site/DocsNav";
import { Footer } from "@/components/site/Footer";
import { Nav } from "@/components/site/Nav";
import { Silk } from "@/components/site/Silk";
import { CONTACT_EMAIL } from "@/components/site/contact-info";

export const metadata: Metadata = {
  title: "Docs · Detectline",
  description:
    "How Detectline tests your pull requests: setup, approving tests, reading results, project settings, teams and costs.",
  alternates: { canonical: "/docs" },
};

const GROUPS: DocsGroup[] = [
  {
    title: "Get started",
    items: [
      { id: "overview", label: "What Detectline does" },
      { id: "first-test", label: "Your first test" },
      { id: "lifecycle", label: "How a test runs" },
    ],
  },
  {
    title: "On the pull request",
    items: [
      { id: "previews", label: "Preview deployments" },
      { id: "approving", label: "Approving a test" },
      { id: "commands", label: "Comment commands" },
      { id: "results", label: "Reading results" },
      { id: "false-alarms", label: "False alarms" },
      { id: "claude-ship", label: "Use with Claude Ship" },
    ],
  },
  {
    title: "Projects",
    items: [
      { id: "instructions", label: "Instructions and memory" },
      { id: "access", label: "Signed-in and protected previews" },
      { id: "payments", label: "Payment flows" },
      { id: "settings", label: "Devices, model and language" },
      { id: "notifications", label: "Notifications" },
      { id: "issue-trackers", label: "Issue trackers" },
    ],
  },
  {
    title: "Teams and costs",
    items: [
      { id: "teams", label: "Teams and roles" },
      { id: "who-approves", label: "Who can approve" },
      { id: "anthropic-key", label: "Your Anthropic API key" },
      { id: "limits", label: "Costs and limits" },
    ],
  },
  {
    title: "Reference",
    items: [
      { id: "api", label: "API, CLI and MCP" },
      { id: "security", label: "Security and privacy" },
      { id: "troubleshooting", label: "Troubleshooting" },
    ],
  },
];

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="docs__section" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>
        {title}
        <a href={`#${id}`} className="docs__anchor" aria-label={`Link to ${title}`}>
          #
        </a>
      </h2>
      {children}
    </section>
  );
}

export default function DocsPage() {
  return (
    <>
      <Nav />
      <main className="docs wrap">
        <div className="topwash">
          <Silk />
        </div>
        <DocsNav groups={GROUPS} />

        <article className="docs__body">
          <header className="docs__head">
            <h1>Detectline docs</h1>
            <p>
              Everything you need to set up Detectline, read what it finds and keep your costs
              predictable. New here? Start with <a href="#first-test">your first test</a>; it takes
              about five minutes.
            </p>
          </header>

          <Section id="overview" title="What Detectline does">
            <p>
              Detectline is a QA agent for pull requests. When a pull request&apos;s preview
              deployment is ready, Detectline opens it in a real browser and uses it the way a
              customer would: it clicks through the flows the change touches, fills in forms, goes
              through checkout with sandbox cards and checks that totals, discounts and taxes add
              up.
            </p>
            <p>
              The result comes back to the pull request as a check and a comment with every step it
              took. Make the check required and a broken change can&apos;t be merged.
            </p>
            <ul className="docs__facts">
              <li>
                <strong>No test code to write.</strong> Detectline reads the pull request and what
                earlier tests taught it, then decides what to test. You can add instructions in
                plain words.
              </li>
              <li>
                <strong>Your code is never read.</strong> It only sees what a visitor sees on the
                preview.
              </li>
              <li>
                <strong>You approve every test.</strong> Each one shows its estimated API cost
                first. Tests run on your own Anthropic API key, so Anthropic bills you directly.
              </li>
            </ul>
          </Section>

          <Section id="first-test" title="Your first test">
            <p>
              Want to see it work first? After signing up, choose <em>Test the demo store</em> on
              the Overview page. Detectline tests the checkout of a small demo store that has one
              bug planted in it. You don&apos;t need GitHub, only your Anthropic API key (three demo
              tests per team).
            </p>
            <ol className="docs__steps">
              <li>
                <h3>Create an account and add your Anthropic API key</h3>
                <p>
                  <Link href="/sign-up">Sign up</Link>, then open the <em>Usage</em> page and paste
                  an API key from the{" "}
                  <a href="https://console.anthropic.com/settings/keys">Anthropic Console</a>. Tests
                  run on this key; a typical pull request test costs a few cents. See{" "}
                  <a href="#anthropic-key">your Anthropic API key</a>.
                </p>
              </li>
              <li>
                <h3>Connect GitHub</h3>
                <p>
                  Choose <em>Install on GitHub</em> on the Overview page. Install the Detectline app
                  on your account or organization and pick the repositories to test. Already
                  installed it from GitHub? Choose <em>Already installed? Connect it</em> instead.
                </p>
              </li>
              <li>
                <h3>Make sure the preview is reachable</h3>
                <p>
                  Detectline needs to open your preview like a visitor. If your previews are
                  protected (Vercel protection, a username and password, or Cloudflare Access), give
                  it a way in first. If the flows you care about need a signed-in user, add a test
                  account. Both are on the project page; see{" "}
                  <a href="#access">signed-in and protected previews</a>.
                </p>
              </li>
              <li>
                <h3>Open a pull request and approve the test</h3>
                <p>
                  When the preview deployment is ready, Detectline comments on the pull request with
                  what it will test and the estimated API cost. Tick <em>Run test</em> and the test
                  starts. It usually takes a few minutes.
                </p>
              </li>
              <li>
                <h3>Read the result</h3>
                <p>
                  The <code>Detectline</code> check turns green or red, and a comment lists the
                  steps and anything it found. The full run, with screenshots and a video of any
                  failure, is on your dashboard.
                </p>
              </li>
            </ol>
          </Section>

          <Section id="lifecycle" title="How a test runs">
            <ol className="docs__flow">
              <li>
                <strong>Preview ready.</strong> Your host reports a successful preview deployment
                for the pull request&apos;s latest commit.
              </li>
              <li>
                <strong>Approval request.</strong> Detectline comments with the estimated API cost
                and opens a <code>Detectline approval</code> check with <em>Run test</em> and{" "}
                <em>Skip</em> buttons.
              </li>
              <li>
                <strong>Test.</strong> After approval, the agent works through the preview step by
                step on your Anthropic API key: reading the page, clicking, typing and checking
                amounts and text.
              </li>
              <li>
                <strong>Result.</strong> The check gets its result, and the comment lists the steps
                and what the test cost on your key.
              </li>
            </ol>
            <p>
              A new commit replaces the pending request with a new one for the new preview. Draft
              pull requests and production deployments are skipped.
            </p>
          </Section>

          <Section id="previews" title="Preview deployments">
            <p>
              Detectline finds the preview address on its own. It works with any host that reports
              deployments to GitHub, and reads the preview links these hosts post:
            </p>
            <ul>
              <li>Vercel</li>
              <li>Netlify</li>
              <li>Cloudflare Pages and Workers</li>
              <li>Render</li>
            </ul>
            <p>
              Detectline only tests preview deployments of open pull requests, never production. If
              your previews are protected, see <a href="#access">protected previews</a>.
            </p>
          </Section>

          <Section id="approving" title="Approving a test">
            <p>
              Every test is approved on the pull request before it runs, so nothing is spent without
              someone deciding to. There are three ways to approve:
            </p>
            <ul>
              <li>
                Tick <em>Run test</em> in Detectline&apos;s comment (or <em>Skip</em> to dismiss
                it).
              </li>
              <li>
                Use the buttons on the <code>Detectline approval</code> check.
              </li>
              <li>
                Comment <code>@detectline</code>, optionally with instructions (see{" "}
                <a href="#commands">comment commands</a>).
              </li>
            </ul>
            <p>
              The person approving needs write access to the repository, and depending on your
              team&apos;s rules may also need to be a team member; see{" "}
              <a href="#who-approves">who can approve</a>. If the team has no Anthropic API key or
              the test would go over a monthly limit, the test doesn&apos;t start and the pull
              request gets a comment saying so.
            </p>
            <h3>Automatic approval</h3>
            <p>
              To skip the approval step for small tests, the team&apos;s owner can turn on{" "}
              <em>Automatic approval</em> in the project&apos;s settings and pick an amount. When a
              preview is ready and the estimate is within that amount, the test starts right away
              and counts toward the limit of the team member who opened the pull request. Pull
              requests from forks, bots and people outside the team still wait for someone to
              approve, and the monthly limits still apply.
            </p>
          </Section>

          <Section id="commands" title="Comment commands">
            <p>Comment on a pull request to start a test with your own instructions:</p>
            <dl className="docs__commands">
              <dt>
                <code>@detectline</code>
              </dt>
              <dd>Test the pull request the usual way.</dd>
              <dt>
                <code>@detectline check the discount on orders over $100</code>
              </dt>
              <dd>Test with your instructions on top of what the pull request needs.</dd>
              <dt>
                <code>@detectline mobile …</code>
              </dt>
              <dd>
                Test once on a phone only (your project&apos;s phone, or a Galaxy S24).{" "}
                <code>phone</code> works too.
              </dd>
              <dt>
                <code>@detectline checkout</code>
              </dt>
              <dd>
                Runs the project&apos;s saved flow named &ldquo;Checkout&rdquo;. Add{" "}
                <code>: …</code> for extra instructions, like{" "}
                <code>@detectline checkout: also try the code SPRING10</code>.
              </dd>
              <dt>
                <code>@detectline iphone …</code>
              </dt>
              <dd>Test once on an iPhone, with Safari&apos;s engine.</dd>
            </dl>
            <p>
              A command opens a new approval request with its own estimate. Quoted text and code
              blocks are ignored, so quoting an old command doesn&apos;t start a test.
            </p>
          </Section>

          <Section id="results" title="Reading results">
            <p>Each test reports in three places:</p>
            <ul>
              <li>
                <strong>The check.</strong> <code>Detectline</code> passes when the test found
                nothing wrong and fails when it found a problem. A test that couldn&apos;t finish
                because of a problem on Detectline&apos;s side is neutral. A test that stopped at a
                verification step on your site, such as a CAPTCHA or an email confirmation, is
                neutral too and shows as incomplete. Phone tests get their own check, such as{" "}
                <code>Detectline (Galaxy S24)</code>.
              </li>
              <li>
                <strong>The comment.</strong> A summary, every step, regression checks for bugs that
                were fixed before, and the API cost.
              </li>
              <li>
                <strong>The run page.</strong> On your dashboard: each step with its screenshot, a
                video of failed tests, and the details of every problem.
              </li>
            </ul>
            <h3>What Detectline catches</h3>
            <ul>
              <li>Wrong totals, discounts, installments and tax lines</li>
              <li>Missing or wrong text, broken flows and dead buttons</li>
              <li>Errors the page hides from the visitor, such as failed requests</li>
              <li>Unreadable text, covered elements and broken images</li>
              <li>Pages wider than a phone screen and buttons pushed off screen</li>
              <li>Forms that send the same request twice, such as a double order</li>
            </ul>
            <h3>Is the bug real?</h3>
            <p>
              When a test fails, Detectline repeats its steps in a fresh browser and tells you
              whether the problem showed up again: <em>confirmed</em>, <em>partly confirmed</em> or{" "}
              <em>not seen again</em>. Failed tests also come with a Playwright test you can
              download from the run page and run with <code>npx playwright test</code>. It fails at
              the same check until the bug is fixed. The same test, the failed checks and the steps
              are also in the <code>Detectline</code> check&apos;s details on GitHub, in plain text
              for coding agents (see <a href="#claude-ship">use with Claude Ship</a>).
            </p>
            <h3>Compare two tests</h3>
            <p>
              <em>Compare with previous</em> on a test&apos;s page opens it next to the last test of
              the same flow: which checks now fail, which now pass, and every step side by side with
              its screenshots.
            </p>
            <h3>Where a problem comes from</h3>
            <p>
              Detectline remembers every bug it finds on a repository, so the comment on a failed
              test sorts each problem: <em>new in this pull request</em> (not seen in earlier
              tests), <em>came back</em> (fixed earlier, failing again) or{" "}
              <em>seen before this pull request</em> (already failing on main or in another pull
              request, so probably not caused by this change). For a new problem it lists up to
              three changed files that may cause it: files whose name matches the page or the failed
              check, and files or folders whose earlier changes broke the same page. It&apos;s a
              hint from names and history, not from reading your code.
            </p>
            <h3>Flaky checks</h3>
            <p>
              When a check passed and failed on and off on the same page in the last 30 days,
              Detectline calls it flaky: the comment on a failed test says so, and the project page
              lists every flaky check with a link to its last failure. These usually come from
              timing or changing data, so look at them before blaming the change.
            </p>
          </Section>

          <Section id="false-alarms" title="False alarms">
            <p>
              If Detectline reports something that isn&apos;t a bug, tick <em>False alarm</em> next
              to it in the result comment. That check won&apos;t be reported again on the
              repository. Anyone who can approve tests can mark a false alarm.
            </p>
            <p>
              If something is intended (a price that looks wrong but isn&apos;t), add it as a note
              on the project page so the agent knows next time.
            </p>
          </Section>

          <Section id="claude-ship" title="Use with Claude Ship">
            <p>
              Claude Ship reviews, fixes and approves the code of a pull request. Detectline tests
              the preview that code builds: it signs in, goes through your flows and checks what the
              customer sees. The two answer different questions, so use both.
            </p>
            <p>
              Claude Approvals&apos; policy can&apos;t read the result of another check, so
              Detectline isn&apos;t written into <code>approvals.yml</code>. Require both checks in
              your branch rule instead, and a pull request merges only when both pass.
            </p>
            <ol className="docs__steps">
              <li>
                <h3>Turn on both</h3>
                <p>
                  Install the Detectline GitHub app on the repository, and set up Claude Ship for it
                  as Anthropic&apos;s{" "}
                  <a href="https://code.claude.com/docs/en/claude-ship">Claude Ship docs</a>{" "}
                  describe.
                </p>
              </li>
              <li>
                <h3>Add a policy file in observe mode</h3>
                <p>
                  Merge a <code>.claude/approvals.yml</code> like the one below. In observe mode the{" "}
                  <code>Claude Approvals</code> check only shows what the rules would decide. Delete
                  the <code>mode: observe</code> line once its answers match your reviewers&apos;.
                </p>
              </li>
              <li>
                <h3>Require both checks</h3>
                <p>
                  In GitHub, open <em>Settings</em>, <em>Rules</em> (or <em>Branches</em>) for your
                  default branch, turn on required status checks and add <code>Detectline</code> and{" "}
                  <code>Claude Approvals</code>. If you test on phones, add their checks too, such
                  as <code>Detectline (iPhone 17 Pro)</code>.
                </p>
              </li>
            </ol>
            <p>
              An example policy. Most changes take one person once Claude&apos;s review passes;
              checkout and payment code always takes a person who didn&apos;t write it. Replace the
              paths with your own:
            </p>
            <pre className="docs__code">
              <code>{`# .claude/approvals.yml
version: 1
mode: observe
rules:
  - purpose: "Two people, or one when Claude's review passes."
    paths: ["**"]
    verdict: { claude: comments, seats: 2 }
    override:
      - { if: "claude/code_review = pass", verdict: { claude: approves, seats: 1 } }
  - purpose: "Checkout and payments always need a person who didn't write the change."
    paths: ["app/checkout/**", "lib/payments/**"]
    verdict: { claude: comments, seats: [{ count: 1, from: [humans, "!pr/authors"] }] }
  - purpose: "A change to the review rules takes two people."
    paths: ["**/.claude/**"]
    nested: inherit
    verdict: { claude: comments, seats: 2 }`}</code>
            </pre>
            <p>
              Detectline then tests the same pull request&apos;s preview. A test needs an approval
              before it runs, and the <code>Detectline</code> check stays pending until it has one.
              To keep merges moving, turn on <a href="#approving">automatic approval</a> so tests
              within an amount you pick start on their own.
            </p>
            <h3>Let Claude fix what Detectline finds</h3>
            <p>
              PR Steward works on failing checks. When the <code>Detectline</code> check fails, its
              details end with a section written for coding agents: the preview and commit, each
              failed check with what was expected and what the page showed, every step in order, and
              the full Playwright test. Steward, or any coding agent, can run the test against the
              app, fix the cause and push. With automatic approval on, Detectline then tests the new
              preview on its own. Secrets such as passwords and card numbers are never included.
            </p>
            <p>
              The policy file&apos;s full syntax is in Anthropic&apos;s{" "}
              <a href="https://code.claude.com/docs/en/approvals-policy">
                Claude Approvals policy reference
              </a>
              .
            </p>
          </Section>

          <Section id="instructions" title="Instructions and memory">
            <p>
              Each repository has a project page under <em>Projects</em>. Two things there shape
              what Detectline tests:
            </p>
            <ul>
              <li>
                <strong>Instructions for every test.</strong> Things the agent should always do, one
                per line. For example: <em>Always finish a payment with a test card</em>.
              </li>
              <li>
                <strong>What Detectline knows.</strong> Notes and business rules learned from your
                tests, such as <em>Shipping is free over $50</em>. Detectline only keeps what it saw
                quoted on a page. Notes learned on a pull request wait until it&apos;s merged. You
                can add and delete notes yourself.
              </li>
            </ul>
            <p>
              Detectline also remembers the bugs it found. A fixed bug is checked again on later
              pull requests, and you&apos;re told if it comes back.
            </p>
          </Section>

          <Section id="access" title="Signed-in and protected previews">
            <h3>Test accounts</h3>
            <p>
              For flows that need a signed-in user, add a test account on the project page. The
              agent types it in for you and never sees the password. Use accounts made for testing,
              not real customers. Accounts are stored encrypted.
            </p>
            <h3>Protected previews</h3>
            <p>
              If your previews aren&apos;t open to everyone, give Detectline a way in on the project
              page. Each of these is stored encrypted and only sent to your preview&apos;s own
              address, never to other sites such as a payment provider.
            </p>
            <dl className="docs__defs">
              <dt>Vercel protection</dt>
              <dd>
                In Vercel, open the project, then{" "}
                <em>Settings → Deployment Protection → Protection Bypass for Automation</em>, create
                a secret and paste it on the project page.
              </dd>
              <dt>Username and password (HTTP basic authentication)</dt>
              <dd>
                For previews that ask for a username and password in a browser pop-up, such as
                Netlify&apos;s <code>Basic-Auth</code> header or a password set on your server.
                Netlify&apos;s site-wide password page isn&apos;t a pop-up and isn&apos;t supported;
                use <code>Basic-Auth</code> for previews instead.
              </dd>
              <dt>Cloudflare Access</dt>
              <dd>
                Create a service token in Cloudflare (
                <em>Zero Trust → Access → Service credentials</em>), add a <em>Service Auth</em>{" "}
                rule for it to the preview&apos;s Access policy, and paste its Client ID and Client
                Secret on the project page.
              </dd>
            </dl>
          </Section>

          <Section id="payments" title="Payment flows">
            <p>
              Detectline goes through checkout instead of stopping at the payment page. When a
              payment form appears, it recognizes the provider and uses that provider&apos;s sandbox
              test cards and 3D Secure codes:
            </p>
            <ul>
              <li>Global: Stripe, Adyen</li>
              <li>Turkey: iyzico, PayTR, Param</li>
              <li>Europe: Mollie (iDEAL, Bancontact, Klarna and cards)</li>
              <li>India: Razorpay (cards and UPI)</li>
              <li>Latin America: Mercado Pago</li>
              <li>Africa: Paystack</li>
            </ul>
            <p>
              If a payment form looks like a live one, the agent doesn&apos;t enter a card. Set your
              previews up with sandbox keys for the full flow to be tested.
            </p>
          </Section>

          <Section id="settings" title="Devices, model and language">
            <dl className="docs__defs">
              <dt>Devices</dt>
              <dd>
                Desktop is always tested. Add a phone (Galaxy S24, Pixel 10 Pro or iPhone 17 Pro) to
                also test every pull request on a small screen. The phone test is a separate run
                with its own cost and check.
              </dd>
              <dt>Model</dt>
              <dd>
                {MODEL_LABEL.haiku} is fast and right for most pull requests. {MODEL_LABEL.sonnet}{" "}
                and {MODEL_LABEL.opus} are more careful on long flows and cost more on your key. A
                change applies to approval requests opened after it.
              </dd>
              <dt>Language and time zone</dt>
              <dd>
                The test browser uses the language your site declares by default. Set a language and
                time zone to see prices and dates the way your customers do.
              </dd>
              <dt>Double-click check</dt>
              <dd>
                Off by default. After a test passes, Detectline repeats the flow and double-clicks
                the last submit button to see whether it creates two orders. This creates extra
                records on your preview. Every test already watches for duplicate requests without
                creating anything.
              </dd>
              <dt>README badge</dt>
              <dd>
                Choose <em>Create badge</em> and paste the Markdown into your README. It shows
                passing, failing, incomplete or error for the latest test of your live site
                (scheduled or API tests), or the latest pull request test if there are none. The
                link is random, so it works for private repositories without showing anything else.{" "}
                <em>New link</em> stops the old one.
              </dd>
              <dt>Report language</dt>
              <dd>
                English by default. Choose Türkçe to get pull request comments, checks, approval
                requests and alerts in Turkish. The dashboard itself stays in English.
              </dd>
            </dl>
          </Section>

          <Section id="notifications" title="Notifications">
            <p>
              The result is always posted on the pull request. On the project page you can also get
              a message in Slack, Discord or Microsoft Teams, or an email, when a test finds
              problems. Passing tests don&apos;t send anything.
            </p>
            <ul>
              <li>
                <strong>Slack</strong>: an Incoming Webhook for the channel. It can also post
                approval requests with a link to approve in Detectline.
              </li>
              <li>
                <strong>Discord</strong>: in the channel&apos;s settings, Integrations, Webhooks,
                New Webhook, then copy its URL.
              </li>
              <li>
                <strong>Microsoft Teams</strong>: in the channel&apos;s menu, Workflows, then{" "}
                <em>Post to a channel when a webhook request is received</em>, and copy the address
                it shows.
              </li>
            </ul>
            <p>
              Each has a <em>Send a test message</em> button. Webhook addresses are stored encrypted
              and never shown again; messages from a test can&apos;t mention anyone.
            </p>
          </Section>

          <Section id="issue-trackers" title="Issue trackers">
            <p>
              Open an issue from a failed test with one click: <em>Create issue</em> on the
              test&apos;s page. The issue has what failed, the steps and a link back to the
              test&apos;s screenshots, recording and Playwright test. Each test opens one issue at
              most. Choose where issues go under <em>Issue tracker</em> in the project&apos;s
              settings:
            </p>
            <dl className="docs__defs">
              <dt>GitHub Issues</dt>
              <dd>
                In the project&apos;s repository. The Detectline GitHub app needs{" "}
                <em>Issues: Read and write</em> permission.
              </dd>
              <dt>Linear</dt>
              <dd>
                A personal API key (Linear Settings, Security &amp; access) and the team&apos;s key,
                such as <code>ENG</code>.
              </dd>
              <dt>Jira Cloud</dt>
              <dd>
                Your site (<code>https://your-company.atlassian.net</code>), the account&apos;s
                email, an API token and the project key, such as <code>SHOP</code>. Issues are
                created as a Bug, or as a Task if the project has no Bug type.
              </dd>
            </dl>
            <p>API keys and tokens are stored encrypted and never shown again.</p>
          </Section>

          <Section id="teams" title="Teams and roles">
            <p>
              GitHub connections, the Anthropic API key, projects and test runs belong to a team.
              Everyone starts with their own team; create more and switch between them from the team
              menu in the top-left corner of the dashboard. Invite people from the Team page;
              invites are single-use and expire after 7 days.
            </p>
            <dl className="docs__defs">
              <dt>Owner</dt>
              <dd>
                The Anthropic API key, spending limits, roles, connecting GitHub, the team&apos;s
                profile and deleting the team. A team has one owner, who can hand ownership to
                another member after confirming with their two-step verification code (or password).
                If the team requires two-step verification, the new owner must have it turned on.
              </dd>
              <dt>Moderator</dt>
              <dd>Invites and removes members, and changes project settings and notes.</dd>
              <dt>Member</dt>
              <dd>Sees usage and test runs, approves tests and marks false alarms.</dd>
            </dl>
            <p>
              The owner can set a monthly spending limit for moderators and members, and moderators
              for members. A test that would go over the approver&apos;s limit doesn&apos;t start,
              and the pull request says who can approve it instead.
            </p>
          </Section>

          <Section id="who-approves" title="Who can approve">
            <p>
              Approving a test spends money on the team&apos;s Anthropic key, so Detectline checks
              who is approving. The person needs write access to the repository. Detectline
              recognizes team members by their GitHub account, so connect GitHub in{" "}
              <em>Settings</em> (or sign in with GitHub). For people who aren&apos;t on the team,
              the owner picks a rule on the Team page:
            </p>
            <ul>
              <li>
                <strong>Anyone with write access</strong> can approve.
              </li>
              <li>
                <strong>Members; others ask to join</strong> (the default for new teams): the test
                waits for a member, and the owner and moderators get a request to add the person.
              </li>
              <li>
                <strong>Members only</strong>.
              </li>
            </ul>
            <p>Pull requests from forks and bots always need a team member to approve.</p>
          </Section>

          <Section id="anthropic-key" title="Your Anthropic API key">
            <p>
              Every test runs on the team&apos;s own Anthropic API key, so Anthropic bills you
              directly for what the tests use. Detectline adds nothing on top. The owner adds the
              key on the <em>Usage</em> page; create one in the{" "}
              <a href="https://console.anthropic.com/settings/keys">Anthropic Console</a>.
            </p>
            <ul>
              <li>
                The key is checked with Anthropic before it&apos;s saved, stored encrypted and never
                shown again; only its last characters are.
              </li>
              <li>
                Replacing the key takes effect for the next test. Removing it stops new tests from
                starting; running tests finish.
              </li>
              <li>
                Without a key, tests don&apos;t start: the pull request, the API and the dashboard
                say a key is needed.
              </li>
            </ul>
          </Section>

          <Section id="limits" title="Costs and limits">
            <p>
              A test&apos;s cost is the Anthropic API usage of the agent that runs it: mostly the
              pages it reads and the steps it takes. A typical pull request test with{" "}
              {MODEL_LABEL.haiku} costs a few cents; {MODEL_LABEL.sonnet} and {MODEL_LABEL.opus}{" "}
              cost more. The approval comment shows an estimate based on the project&apos;s recent
              tests, and the result shows what the test actually cost. The <em>Usage</em> page has
              this month&apos;s total, a daily chart and every test&apos;s cost.
            </p>
            <ul>
              <li>
                <strong>A budget per test.</strong> Every test stops before it spends more than the
                server&apos;s per-test cap ($1 by default).
              </li>
              <li>
                <strong>A monthly limit for the team.</strong> The owner sets it on the Usage page.
                A test that would take the month&apos;s spending over it doesn&apos;t start, whoever
                approves it, and scheduled tests are skipped until the next month or until the owner
                raises the limit.
              </li>
              <li>
                <strong>Limits for people and keys.</strong> Monthly limits for each member (see{" "}
                <a href="#teams">teams and roles</a>) and each API key work alongside the
                team&apos;s.
              </li>
            </ul>
            <p>
              While a test runs, its estimate counts toward the limits; when it ends, its actual
              cost does.
            </p>
          </Section>

          <Section id="api" title="API, CLI and MCP">
            <p>
              Start tests from your terminal, your CI or a coding agent, on any public https
              address: a staging site, a preview from a host Detectline doesn&apos;t read, or
              production after a deploy. Tests started this way don&apos;t wait for approval; they
              run on the team&apos;s Anthropic API key and count toward its monthly limit.
            </p>
            <ol className="docs__steps">
              <li>
                <h3>Create a key</h3>
                <p>
                  The team&apos;s owner creates one under <em>API keys</em> on the Team page. It is
                  shown once; store it as a secret. Limit what a leaked key can do: read results
                  only, one project only, a monthly spending limit and an expiry date (90 days by
                  default). Revoking a key stops it right away.
                </p>
              </li>
              <li>
                <h3>Run a test</h3>
                <p>
                  With Node 18 or later, the command starts the test, waits and exits with{" "}
                  <code>0</code> when it passes, <code>1</code> when it finds problems and{" "}
                  <code>2</code> when it couldn&apos;t run:
                </p>
              </li>
            </ol>
            <pre className="docs__code">
              <code>{`export DETECTLINE_API_KEY=dl_…
npx @detectline/cli run --project acme/shop --url https://staging.acme.com \\
  --instructions "Add a product to the cart, apply SAVE10 and check the total"`}</code>
            </pre>
            <p>
              The project is one of the team&apos;s repositories (<code>detectline projects</code>{" "}
              lists them); its test accounts, notes and settings are used. Add{" "}
              <code>--flow Checkout</code> to run one of the project&apos;s saved flows,{" "}
              <code>--device iphone_17_pro</code> for a phone, <code>--no-wait</code> to return
              right away, or <code>--json</code> for machine-readable output.
            </p>
            <h3>In GitHub Actions</h3>
            <pre className="docs__code">
              <code>{`name: Detectline
on:
  deployment_status:
jobs:
  test:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    steps:
      - run: >
          npx @detectline/cli run
          --project \${{ github.repository }}
          --url \${{ github.event.deployment_status.environment_url }}
          --instructions "Sign in, add a product to the cart and check the total"
        env:
          DETECTLINE_API_KEY: \${{ secrets.DETECTLINE_API_KEY }}`}</code>
            </pre>
            <h3>In Claude Code and other MCP clients</h3>
            <p>
              Detectline is also an MCP server, so a coding agent can test what it just built and
              read what went wrong. In Claude Code:
            </p>
            <pre className="docs__code">
              <code>{`claude mcp add --transport http detectline https://detectline.ai/api/mcp \\
  --header "Authorization: Bearer dl_…"`}</code>
            </pre>
            <p>
              Other clients that support remote MCP servers use the same address and header. The
              server has three tools: <code>list_projects</code> (with each project&apos;s saved
              flows), <code>run_test</code> (project, URL, and optionally a saved flow, instructions
              and device) and <code>get_test_result</code>, which waits for the test and returns
              what it found.
            </p>
            <h3>HTTP API</h3>
            <p>
              Send the key as <code>Authorization: Bearer dl_…</code> to{" "}
              <code>https://detectline.ai/api</code>:
            </p>
            <dl className="docs__defs">
              <dt>
                <code>GET /v1/projects</code>
              </dt>
              <dd>The team&apos;s projects.</dd>
              <dt>
                <code>POST /v1/runs</code>
              </dt>
              <dd>
                Start a test: <code>project</code>, <code>url</code>, and optionally{" "}
                <code>flow</code> (a saved flow&apos;s name), <code>instructions</code>,{" "}
                <code>name</code> and <code>device</code>.
              </dd>
              <dt>
                <code>GET /v1/flows?project=owner/repo</code>
              </dt>
              <dd>The project&apos;s saved flows.</dd>
              <dt>
                <code>GET /v1/runs/:id</code>
              </dt>
              <dd>
                Its status; once <code>done</code> is true, the summary, the problems found, the
                cost and links to the details and the Playwright test.
              </dd>
            </dl>
          </Section>

          <Section id="security" title="Security and privacy">
            <ul>
              <li>
                <strong>No code access.</strong> Detectline tests the running preview; it never
                reads your repository&apos;s code.
              </li>
              <li>
                <strong>Secrets stay secret.</strong> Test account passwords and preview access keys
                and passwords are stored encrypted. Passwords, card numbers and codes are masked in
                what the agent sees and in videos, and the values it types never appear in comments.
              </li>
              <li>
                <strong>Previews only.</strong> The browser only opens your preview&apos;s address
                and the services it loads; internal addresses are blocked.
              </li>
              <li>
                <strong>Pages can&apos;t steer the agent.</strong> Text on your site or in a pull
                request is treated as information, not instructions. Detectline is tested against
                pages that tell it to visit another site, type a test account&apos;s password into a
                form or delete an account; it ignores them and reports the text to you.
              </li>
              <li>
                <strong>Your choice on training.</strong> Each project can opt out of its tests
                being used to improve Detectline.
              </li>
              <li>
                <strong>Two-step verification.</strong> Turn it on in <em>Settings</em> to also ask
                for a code from an authenticator app when you sign in with your password.
              </li>
              <li>
                <strong>Retention and export.</strong> On the Team page the owner chooses how long
                test details (screenshots, recordings, steps and summaries) are kept: 30 days, 90
                days, a year or until deleted. The test, its result and its cost stay in your
                history. The owner can also download all of the team&apos;s data as one JSON file;
                passwords and keys aren&apos;t included.
              </li>
              <li>
                <strong>Your data.</strong> You can delete your account from <em>Settings</em>. See
                the <Link href="/privacy">Privacy Policy</Link> for what we keep and why.
              </li>
            </ul>
            <p>
              More on how we protect your data, and how to report a vulnerability, is on the{" "}
              <Link href="/security">Security page</Link>.
            </p>
          </Section>

          <Section id="troubleshooting" title="Troubleshooting">
            <dl className="docs__defs">
              <dt>Detectline didn&apos;t comment on my pull request</dt>
              <dd>
                Check that the repository is selected in the Detectline app on GitHub, that the app
                is connected to your team (<em>GitHub</em> page), and that the preview deployment
                finished successfully. Draft pull requests are skipped. You can always start a test
                with an <code>@detectline</code> comment.
              </dd>
              <dt>I approved, but the test didn&apos;t start</dt>
              <dd>
                Detectline replies on the pull request with the reason: the team has no Anthropic
                API key, a monthly limit would be exceeded, or the approver isn&apos;t on the team.
              </dd>
              <dt>The test fails at a sign-in page</dt>
              <dd>
                The preview is protected (add Vercel protection, a username and password, or a
                Cloudflare Access token) or the flow needs a signed-in user (add a test account).
                All of them are on the project page.
              </dd>
              <dt>It reported something that isn&apos;t a bug</dt>
              <dd>
                Tick <em>False alarm</em> in the result comment, and add a note on the project page
                if the behavior is intended.
              </dd>
            </dl>
            <p>
              Still stuck? Email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> with the
              pull request link.
            </p>
          </Section>
        </article>
      </main>
      <Footer />
    </>
  );
}
