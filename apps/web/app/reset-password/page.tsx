import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { Silk } from "@/components/site/Silk";
import { ResetPasswordForm } from "@/components/site/PasswordReset";

export const metadata: Metadata = {
  title: "Choose a new password · Detectline",
  // The URL carries a token: keep it away from search engines and other sites
  robots: { index: false },
  referrer: "no-referrer",
};

/**
 * Reached from the reset link in the email. The api checks the token and redirects here with
 * ?token=… (valid) or ?error=INVALID_TOKEN (expired or already used).
 */
export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; error?: string }>;
}) {
  const { token, error } = await searchParams;
  return (
    <>
      <Nav />
      <main className="hero--fill hero--auth">
        <Silk staticImage />
        <div className="wrap">
          <ResetPasswordForm token={token ?? null} invalid={Boolean(error)} />
        </div>
      </main>
    </>
  );
}
