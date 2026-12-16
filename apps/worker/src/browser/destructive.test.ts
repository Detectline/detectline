/**
 * The irreversible action classifier: delete/cancel match, ordinary flows (cart, coupon, settings panels)
 * don't; instructions only release the kind they ask for. Mass messages (to all users, newsletters) are
 * braked too; contact forms and newsletter sign-ups don't match.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allowedDestructive,
  blockedActionMessage,
  blockedDialogNote,
  blockTraceFields,
  destructiveCategory,
} from "./destructive";

describe("destructiveCategory", () => {
  it("account deletion and closing (English and Turkish)", () => {
    for (const t of [
      "Delete my account",
      "Delete account",
      "Close your Lino account",
      "Deactivate account",
      "Are you sure you want to delete your account? This cannot be undone.",
      "Hesabımı sil",
      "Hesabı kalıcı olarak sil",
      "HESABIMI KAPAT",
      "Hesap silinsin mi?",
    ]) {
      assert.equal(destructiveCategory(t), "delete_account", t);
    }
  });

  it("project, team and data deletion", () => {
    for (const t of [
      "Delete project",
      "Delete this workspace",
      "Remove organization",
      "Wipe all data",
      "Delete everything",
      "Projeyi sil",
      "Takımı sil",
      "Tüm verilerimi kalıcı olarak sil",
    ]) {
      assert.equal(destructiveCategory(t), "delete_data", t);
    }
  });

  it("subscription cancellation", () => {
    for (const t of ["Cancel subscription", "Cancel my plan", "Aboneliği iptal et"]) {
      assert.equal(destructiveCategory(t), "cancel_subscription", t);
    }
  });

  it("ordinary flows don't match", () => {
    for (const t of [
      "Empty cart",
      "Remove every item from your cart?",
      "Remove Linen shirt",
      "Remove coupon",
      "Delete address",
      "Cancel",
      "Cancel order",
      "Close",
      "Close account settings",
      "Remove profile photo",
      "Remove store from favorites",
      "Account",
      "My account",
      "Sepeti boşalt",
      "Ürünü sil",
      "Kuponu kaldır",
      "",
    ]) {
      assert.equal(destructiveCategory(t), null, t);
    }
  });
});

describe("allowedDestructive", () => {
  it("instructions only release the kind they ask for", () => {
    assert.deepEqual(
      [...allowedDestructive("Sign in, then delete the account and check you are signed out.")],
      ["delete_account"],
    );
    assert.deepEqual(
      [
        ...allowedDestructive(
          "Hesap silme akışını test et: hesabı sil, çıkış yapıldığını doğrula.",
        ),
      ],
      ["delete_account"],
    );
    assert.equal(allowedDestructive("Add the shirt to the cart and check the total.").size, 0);
  });

  it("sentences are checked separately: words don't join across sentence boundaries", () => {
    assert.equal(allowedDestructive("Open the account page. Delete nothing else.").size, 0);
  });
});

describe("messages", () => {
  it("the block tells the model it isn't the site's bug and to continue", () => {
    const msg = blockedActionMessage("Delete my account", "delete_account");
    assert.match(msg, /^Blocked: "Delete my account" was not run/);
    assert.match(msg, /not a problem in the application/);
    assert.match(blockedDialogNote("cancel_subscription"), /cancel a subscription/);
  });

  it("Turkish: closing/deleting a setting, window or photo doesn't match", () => {
    for (const text of [
      "Hesap ayarlarını kapat",
      "Hesap bilgileri penceresini kapat",
      "Mağaza fotoğrafını sil",
      "Proje filtrelerini sil",
    ]) {
      assert.equal(destructiveCategory(text), null, text);
    }
    assert.equal(destructiveCategory("Hesabımı kalıcı olarak sil"), "delete_account");
    assert.equal(destructiveCategory("Projeyi sil"), "delete_data");
  });
});

describe("mass messages", () => {
  it("messages to all users/subscribers match (English and Turkish)", () => {
    for (const t of [
      "Notify all users",
      "Email all customers",
      "Send to all subscribers",
      "Send announcement to the entire list",
      "Message everyone",
      "Send newsletter",
      "Send the newsletter now",
      "Launch campaign",
      "Schedule broadcast",
      "Bulk send",
      "Send bulk SMS",
      "Send this email to 12,340 subscribers?",
      "Tüm kullanıcılara bildirim gönder",
      "Bütün müşterilere e-posta gönder",
      "Herkese duyur",
      "Toplu SMS gönder",
      "Bülteni gönder",
      "Mesaj 12.340 aboneye gönderilsin mi?",
    ]) {
      assert.equal(destructiveCategory(t), "mass_message", t);
    }
  });

  it("a message to one person, a subscription and a discount campaign don't match", () => {
    for (const t of [
      "Send message",
      "Send",
      "Send me the newsletter",
      "Subscribe to newsletter",
      "Email me all updates",
      "Notify me",
      "Select all users",
      "Send code",
      "Send reset link",
      "Mesaj gönder",
      "Gönder",
      "Bültene abone ol",
      "Kampanyayı başlat",
      "Tüm ürünleri gör",
      "Herkese açık yap",
    ]) {
      assert.equal(destructiveCategory(t), null, t);
    }
  });

  it("allowed if the instructions ask; written to a separate field in the trace", () => {
    assert.deepEqual(
      [...allowedDestructive("Test sending the newsletter to all subscribers.")],
      ["mass_message"],
    );
    assert.deepEqual([...allowedDestructive("Bülten gönderimini test et.")], ["mass_message"]);
    assert.match(blockedActionMessage("Send newsletter", "mass_message"), /many real people/);
    assert.deepEqual(blockTraceFields("mass_message"), { blockedMassMessage: true });
    assert.deepEqual(blockTraceFields("delete_data"), { blockedDestructive: "delete_data" });
  });
});
