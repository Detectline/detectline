import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isOwnSignOut, isSignInPath, sessionDropNote, sessionDropSummary } from "./session-drop";

describe("dropped session", () => {
  it("sign-in page: the path where sign-in happened or a typical sign-in path; password change doesn't count", () => {
    assert.ok(isSignInPath("/login"));
    assert.ok(isSignInPath("/users/sign_in"));
    assert.ok(isSignInPath("/auth/signin"));
    assert.ok(isSignInPath("/giris"));
    assert.ok(isSignInPath("/hesap", "/hesap"));
    assert.ok(!isSignInPath("/account/password"));
    assert.ok(!isSignInPath("/register"));
    assert.ok(!isSignInPath("/blog/logins-explained-part-2x"));
  });

  it("the agent's own sign-out: a sign-out click or going to the sign-in/sign-out page", () => {
    assert.ok(isOwnSignOut("click", { role: "link", name: "Log out" }));
    assert.ok(isOwnSignOut("click", { role: "button", name: "Sign Out" }));
    assert.ok(isOwnSignOut("click", { role: "button", name: "Çıkış yap" }));
    assert.ok(isOwnSignOut("goto", { url: "/login" }));
    assert.ok(isOwnSignOut("goto", { url: "https://shop.test/logout" }));
    assert.ok(!isOwnSignOut("click", { role: "link", name: "Orders" }));
    assert.ok(!isOwnSignOut("goto", { url: "/orders" }));
    assert.ok(!isOwnSignOut("fill", { name: "Log out reason" }));
  });

  it("the note to the model and the report sentence", () => {
    const drop = { step: 4, path: "/login", account: "Customer", relogin: "succeeded" } as const;
    assert.match(sessionDropNote(drop), /signed back in as "Customer" automatically/);
    assert.match(sessionDropNote({ ...drop, relogin: "failed" }), /didn't work/);
    assert.match(sessionDropNote({ ...drop, relogin: "skipped" }), /already signed back in once/);

    assert.equal(sessionDropSummary([]), "");
    assert.equal(
      sessionDropSummary([drop]),
      "Note: the site signed the test account out during the test (on /login after step 4); Detectline signed back in automatically.",
    );
    assert.equal(
      sessionDropSummary([drop, { ...drop, step: 7, relogin: "skipped" }]),
      "Note: the site signed the test account out during the test 2 times (first on /login after step 4); Detectline signed back in automatically.",
    );
    assert.match(sessionDropSummary([{ ...drop, relogin: "failed" }]), /didn't work\.$/);
  });
});
