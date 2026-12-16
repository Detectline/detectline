/** Home page copy. */
export type Item = { title: string; text: string };

export const FEATURES: Item[] = [
  {
    title: "Knows your product",
    text: "Reads each pull request and what earlier tests taught it to decide what to test.",
  },
  {
    title: "Tests like a user",
    text: "A real browser, real clicks, flows written in plain words.",
  },
  {
    title: "Checks the numbers",
    text: "Totals, discounts, installments and taxes, not just buttons.",
  },
  {
    title: "Speaks local checkout",
    text: "Sandbox cards and 3D Secure codes for local payment providers.",
  },
];

export const HOW_STEPS: Item[] = [
  {
    title: "Connect your repository",
    text: "Install the GitHub app and pick your repositories. If your app needs a sign-in, add a test account; the agent never sees its password.",
  },
  {
    title: "Open a pull request",
    text: "Each preview gets tested in a real browser. The result and every step land on the PR.",
  },
  {
    title: "Merge when it's green",
    text: "Make the Detectline check required and a broken checkout can't be merged.",
  },
];

export const EDGE: Item[] = [
  {
    title: "Signs in like your users",
    text: "Add a test account once. The agent signs in and tests the pages behind the login, without ever seeing the password.",
  },
  {
    title: "Goes through whole flows",
    text: "Sign-up, cart, checkout, settings: it fills the forms and clicks through each flow your change touches, to the last step.",
  },
  {
    title: "Tests on phone screens",
    text: "Galaxy S24, Pixel 10 Pro and iPhone 17 Pro profiles, with buttons pushed off screen and pages wider than the phone reported.",
  },
  {
    title: "Sees what the page hides",
    text: "JavaScript errors, failed server requests and forms that send the same order twice, even when the visitor sees nothing wrong.",
  },
  {
    title: "Notices what changed",
    text: "Compares each page with earlier runs and points out layout changes and pages that got heavier or slower.",
  },
  {
    title: "Proves every bug",
    text: "Repeats the failing steps in a fresh browser, records a video and gives you a Playwright test that fails until the bug is fixed.",
  },
];

export const CHECKS: Item[] = [
  { title: "Claude Approvals", text: "Code reviewed, approved by Claude and 1 person" },
  { title: "Detectline", text: "Signed in and checked out on the preview, 18 steps" },
  { title: "Detectline (iPhone 17 Pro)", text: "Same flow on a phone screen, 21 steps" },
];

export const FITS: Item[] = [
  {
    title: "Starts on its own",
    text: "Tests within an amount you set run without waiting for approval.",
  },
  {
    title: "Hands bugs to agents",
    text: "A failed check spells out the fix for PR Steward, Claude Code or your CI.",
  },
  { title: "Files the issue", text: "One click opens it in GitHub Issues, Linear or Jira." },
  {
    title: "Runs from anywhere",
    text: "CLI, API and MCP server, with alerts in Slack, Discord or Teams.",
  },
];

export const LOCAL: Item[] = [
  {
    title: "Local payment providers",
    text: "Sandbox cards, payment iframes and callbacks, starting with iyzico in Türkiye. More providers are on the way.",
  },
  { title: "3D Secure", text: "Verification codes are read and entered automatically." },
  {
    title: "Installments and tax",
    text: "Installment amounts, VAT and local tax lines are calculated and checked against the rules on the page and in your project notes.",
  },
  {
    title: "Signed-in flows",
    text: "Test accounts are stored encrypted. The agent signs in without ever seeing the password.",
  },
  {
    title: "Your language",
    text: "Reads labels, errors and specs in your language, not just English.",
  },
];

export const SETUP_STEPS: Item[] = [
  {
    title: "Create an account",
    text: "Sign up on detectline.ai, or run your own copy with Docker Compose. Both work the same way.",
  },
  {
    title: "Paste your Anthropic API key",
    text: "Create a key in the Anthropic Console and add it on the Usage page. It's checked with Anthropic, stored encrypted and never shown again.",
  },
  {
    title: "Install the GitHub app",
    text: "Pick the repositories to test. On the next pull request with a preview, Detectline comments with the estimated API cost. Tick the box and the result comes back as a check.",
  },
];

export const PROMISES: Item[] = [
  {
    title: "Your key, your bill.",
    text: "Tests run on your Anthropic API key, so Anthropic bills you directly for what they use. A typical pull request test costs a few cents.",
  },
  {
    title: "Monthly limits.",
    text: "Cap the team, each member and each API key. A test that would go over a limit doesn't start, whoever approves it.",
  },
  {
    title: "A budget per test.",
    text: "Every test has a hard spending cap and stops before it goes over, so a stuck page can't run up the bill.",
  },
  {
    title: "Open source.",
    text: "Read the code, run it on your own servers and change what you need. Your previews and test data stay where you put them.",
  },
];

/** The "what changed since the last test" section (bug-memory, flaky, visual, perf-compare) */
export const MEMORY: Item[] = [
  {
    title: "Points to the likely cause",
    text: "A bug that wasn't there in earlier tests is marked new, with the changed files that most likely caused it, matched by name and by what broke this page before.",
  },
  {
    title: "Remembers every bug",
    text: "Bugs it found and you fixed are checked again on later pull requests. If one comes back, the report says so.",
  },
  {
    title: "Separates old, flaky and new",
    text: "Bugs already failing before this pull request and checks that pass and fail on and off are marked, so you don't chase them as if your change caused them.",
  },
  {
    title: "Compares with earlier runs",
    text: "Each page's layout and speed are compared with its last passing test, so you see what this change made different.",
  },
];
