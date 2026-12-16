import assert from "node:assert/strict";
import { test } from "node:test";

test("two-step verification email HTML: the code shows, the name is escaped", async () => {
  // env.ts requires its variables; this test doesn't connect to any of them
  process.env.DATABASE_URL ??= "postgres://unused";
  process.env.REDIS_URL ??= "redis://unused";
  process.env.INTERNAL_API_TOKEN ??= "x".repeat(32);
  process.env.BETTER_AUTH_SECRET ??= "x".repeat(32);
  const { twoFactorCodeHtml } = await import("./mailer");
  const html = twoFactorCodeHtml('Eve <img src=x onerror="alert(1)">', "Use this code:", "482913");
  assert.match(html, />482913</);
  assert.match(html, /\/brand\/mark\.png"/);
  assert.ok(!html.includes("<img src=x"), "the name must not be rendered as HTML");
  assert.match(html, /Eve &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
});
