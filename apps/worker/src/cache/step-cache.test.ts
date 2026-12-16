import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFlowCacheKey, normalizeCachedStep } from "./step-cache";

const base = "https://pr-42.preview.example";

describe("step cache", () => {
  it("never caches finish, look and sensitive fill steps", () => {
    assert.equal(normalizeCachedStep("finish", { passed: true }, base), null);
    assert.equal(normalizeCachedStep("look", {}, base), null);
    assert.equal(normalizeCachedStep("fill", { name: "Şifre", value: "x" }, base), null);
    assert.equal(
      normalizeCachedStep("fill", { name: "E-posta", value: "a@b.c" }, base, true),
      null,
    );
  });

  it("turns a same-origin goto address into a relative path", () => {
    assert.deepEqual(normalizeCachedStep("goto", { url: `${base}/cart?x=1` }, base), {
      tool: "goto",
      input: { url: "/cart?x=1" },
    });
  });

  it("the key comes from the repo + flow digest, independent of the preview address", () => {
    const flow = { name: "Sepet", instructions: "TEST10 uygula" };
    const github = {
      installationId: 1,
      repo: "Org/Shop",
      prNumber: 1,
      prTitle: "",
      prBody: "",
      headSha: "a",
    };
    const runId = "00000000-0000-4000-8000-000000000000";
    const a = buildFlowCacheKey({ runId, baseUrl: "https://pr-1.x.app", flow, github });
    const b = buildFlowCacheKey({ runId, baseUrl: "https://pr-2.x.app", flow, github });
    assert.equal(a, b);
    assert.ok(a.startsWith("dl:stepcache:org/shop:"));
  });

  it("a mobile run gets a separate key; the desktop key stays the same as before", () => {
    const job = {
      runId: "00000000-0000-4000-8000-000000000000",
      baseUrl: "https://pr-1.x.app",
      flow: { name: "Sepet", instructions: "TEST10 uygula" },
    };
    const old = buildFlowCacheKey(job);
    assert.equal(buildFlowCacheKey({ ...job, device: "desktop" }), old);
    assert.match(old, /^dl:stepcache:pr-1\.x\.app:[0-9a-f]{16}$/);
    const phone = buildFlowCacheKey({ ...job, device: "galaxy_s24" });
    assert.equal(phone, `${old}:galaxy_s24`);
    assert.notEqual(buildFlowCacheKey({ ...job, device: "pixel_10_pro" }), phone);
  });
});
