import assert from "node:assert/strict";
import { describe, it } from "node:test";

// notify reads env: placeholder values for the test (no database connection)
for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
// Link URLs are tested against this value (overrides the development value)
process.env.WEB_ORIGIN = "https://app.detectline.test";
const { buildAlert, emailText, postToSlack, SLACK_WEBHOOK_RE, slackText } =
  await import("./notify");

const run = {
  id: "11111111-1111-4111-8111-111111111111",
  repoFullName: "acme/shop",
  prNumber: 42,
  device: "galaxy_s24",
} as unknown as Parameters<typeof buildAlert>[0];

describe("notifications", () => {
  it("the Slack text escapes mentions from the page and gives the test and PR links", () => {
    const alert = buildAlert(run, "Total is wrong <!channel> & VAT", [
      { target: "Grand total", page: "/cart" },
    ]);
    const text = slackText(alert);
    assert.match(text, /^\*Detectline found problems in acme\/shop #42 \(Galaxy S24\)\*/);
    assert.match(text, /Total is wrong &lt;!channel&gt; &amp; VAT/);
    assert.doesNotMatch(text, /<!channel>/);
    assert.match(text, /• Grand total \(\/cart\)/);
    assert.match(
      text,
      /<https:\/\/app\.detectline\.test\/dashboard\/runs\/1{8}-1{4}-41{3}-81{3}-1{12}\|View the test> · <https:\/\/github\.com\/acme\/shop\/pull\/42\|Open the pull request>$/,
    );
  });

  it("the email subject is one line, the body lists the problems", () => {
    const { subject, text } = emailText(buildAlert(run, "Coupon applied twice.", []));
    assert.equal(subject, "Detectline found problems in acme/shop #42 (Galaxy S24)");
    assert.match(text, /Coupon applied twice\./);
    assert.match(text, /Pull request: https:\/\/github\.com\/acme\/shop\/pull\/42/);
  });

  it("only sends to hooks.slack.com webhook URLs", async () => {
    assert.ok(
      SLACK_WEBHOOK_RE.test("https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXXXXXXXXXX"),
    );
    for (const bad of [
      "http://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXXXXXX",
      "https://hooks.slack.com.evil.test/services/T000/B000/XXXXXXXXXXXXXXXX",
      "https://169.254.169.254/latest/meta-data/xxxxxxxxxxxxxx",
      "https://hooks.slack.com/services/../../x?y=zzzzzzzzzzzzzzzzzzzzzzz",
    ]) {
      assert.ok(!SLACK_WEBHOOK_RE.test(bad), bad);
      await assert.rejects(postToSlack(bad, "x"), /invalid Slack webhook/);
    }
  });

  it("approval request message: the approval page in Detectline, PR and preview; text escaped", async () => {
    const { approvalSlackText } = await import("./notify");
    const text = approvalSlackText({
      id: "11111111-2222-3333-4444-555555555555",
      repo: "acme/shop",
      prNumber: 42,
      previewUrl: "https://pr-42.acme.dev/?a=<b>",
      estimateUsd: 0.4,
    });
    assert.match(text, /\*acme\/shop #42 is ready to test\*/);
    assert.match(text, /Estimated API cost: \$0\.40/);
    assert.match(
      text,
      /\/dashboard\/approve\/11111111-2222-3333-4444-555555555555\|Approve in Detectline>/,
    );
    assert.match(text, /<https:\/\/github\.com\/acme\/shop\/pull\/42\|Open the pull request>/);
    assert.ok(text.includes("&lt;b&gt;"), "< > in the preview URL are escaped");
  });

  it("Discord: text without formatting or mentions, links without previews; discord.com only", async () => {
    const { discordText, postToChat, DISCORD_WEBHOOK_RE } = await import("./notify");
    const alert = buildAlert(run, "Total is *wrong* @everyone [x](https://evil.test)", [
      { target: "Grand_total", page: "/cart" },
    ]);
    const text = discordText(alert);
    assert.match(text, /^\*\*Detectline found problems in acme\/shop #42 \(Galaxy S24\)\*\*/m);
    assert.ok(text.includes("Total is \\*wrong\\* @everyone \\[x\\]\\(https://evil.test\\)"));
    assert.ok(text.includes("• Grand\\_total (/cart)"));
    assert.match(
      text,
      /\[View the test\]\(<https:\/\/app\.detectline\.test\/dashboard\/runs\/[0-9a-f-]+>\)/,
    );
    const good =
      "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_-0123";
    assert.ok(DISCORD_WEBHOOK_RE.test(good));
    let sent: { url: string; body: Record<string, unknown> } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(String(init.body)) };
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await postToChat("discord", good, { discord: text }, f);
    assert.deepEqual(sent!.body.allowed_mentions, { parse: [] }, "nobody is mentioned");
    for (const bad of [
      "https://discord.com.evil.test/api/webhooks/123456789/abcdefghijklmnopqrstuvwxyz",
      "http://discord.com/api/webhooks/123456789/abcdefghijklmnopqrstuvwxyz",
      "https://169.254.169.254/api/webhooks/123456789/abcdefghijklmnopqrstuvwxyz",
    ])
      await assert.rejects(postToChat("discord", bad, { discord: "x" }, f), /invalid discord/);
  });

  it("Teams: the Adaptive Card Workflows expects; Microsoft addresses only", async () => {
    const { teamsCard, postToChat, TEAMS_WEBHOOK_RE } = await import("./notify");
    const card = teamsCard(buildAlert(run, "VAT is [off]", [{ target: "VAT", page: "/checkout" }]));
    assert.equal(card.type, "message");
    assert.equal(card.attachments[0]!.contentType, "application/vnd.microsoft.card.adaptive");
    const body = card.attachments[0]!.content.body.map((b) => b.text);
    assert.equal(body[0], "Detectline found problems in acme/shop #42 (Galaxy S24)");
    assert.equal(body[1], "VAT is \\[off\\]");
    assert.match(
      body.at(-1)!,
      /^\[View the test\]\(https:\/\/app\.detectline\.test\/dashboard\/runs\//,
    );
    for (const ok of [
      "https://prod-12.westus.logic.azure.com:443/workflows/abc123/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=AbC-123_x",
      "https://default1234.ab.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/abc/triggers/manual/paths/invoke?api-version=1&sig=xyz",
    ])
      assert.ok(TEAMS_WEBHOOK_RE.test(ok), ok);
    const f = (async () => new Response(null, { status: 202 })) as unknown as typeof fetch;
    for (const bad of [
      "https://logic.azure.com.evil.test/workflows/abcdefghijk",
      "https://evil.test/x.logic.azure.com/workflows/abcdefghijk",
    ])
      await assert.rejects(postToChat("teams", bad, { teams: card }, f), /invalid teams/);
  });
});
