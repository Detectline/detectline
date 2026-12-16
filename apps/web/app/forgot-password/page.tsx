import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { Silk } from "@/components/site/Silk";
import { ForgotPasswordForm } from "@/components/site/PasswordReset";

export const metadata: Metadata = { title: "Reset your password · Detectline" };

/** Forgot password: a reset link is sent by email. */
export default async function ForgotPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string }>;
}) {
  const email = (await searchParams).email?.slice(0, 320);
  return (
    <>
      <Nav />
      <main className="hero--fill hero--auth">
        <Silk staticImage />
        <div className="wrap">
          <ForgotPasswordForm email={email} />
        </div>
      </main>
    </>
  );
}
